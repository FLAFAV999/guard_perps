# Guard Perps V2: Security Audit

| | |
|---|---|
| **Target** | `programs/guard_perps/src/lib.rs` (1,268 lines) |
| **Program ID** | `Ae5bviJU9wabFhoaqwZjEUVjLUT1nykRDJfLahw3zibk` |
| **Framework** | Anchor `anchor-lang` 1.2.2 (Cargo.lock), Solana 3.x crates (`solana-sysvar` 3.1.1, `solana-instruction` 3.5.1 / 4.0.0) |
| **Method** | Manual line-by-line review against the 6 Trail of Bits Solana patterns, plus economic and state-machine review of every instruction |
| **Date** | 2026-12-07 |
| **Out of scope** | Trust in the authority as price publisher (`update_price`, `update_sol_price`). Price staleness, SOL↔USD conversion and price-movement effects **are** in scope. |

The code was reviewed by reading it. No test, fuzzer or local validator was run for this report. `programs/problem.md` was not modified.

> **V3 status (added 2026-12-07, see [v5.md](v5.md)).** The program was upgraded in place to V3 with new PDA seeds (`pool_v3`, `vault_v3`, `market_v3`, `user_guard_v3`, `position_v3`), and the V2 vault's SOL was migrated into `vault_v3`. The findings below describe V2 and are kept as written.
>
> | ID | V3 status | Change |
> |---|---|---|
> | H-1 | Fixed | `MAX_ORACLE_AGE_SECONDS` 300 → 60. `close_position` requires `MIN_HOLD_SECONDS = 15` since `opened_at` (`MinHoldTimeNotMet`). Rescue, TP/SL and liquidation are not delayed. |
> | H-2 | **Mitigated, not fixed** | Collateral is still SOL valued in USD at open, kept for 1-click devnet UX. The 60 s price limit and the 15 s hold shrink the stale-SOL-price window; the structural SOL exposure remains. The planned fix is SPL USDC collateral via `anchor-spl` in the mainnet version (V4). |
> | M-1 | Fixed | `GlobalPool` tracks `total_open_interest_usd` and `total_locked_collateral_usd`. `open_position` requires global OI + size ≤ vault value − locked collateral, across all markets. |
> | L-1 | Fixed | `update_sol_price` removed. Only `update_price` on the SOL-USD market moves `pool.sol_oracle_price`. |
> | L-2 | Fixed | `guardian_rescue` deducts the USD value of the lamports actually paid to the keeper. |
> | L-3 | Fixed (bundling) | `execute_tp_sl` refuses to run in the same second as a rescue (`CannotExecuteSameSecondAsRescue`). A rescue followed by an SL in a later second is still possible on-chain; the bundled keeper avoids it by running a crossed TP/SL instead of the rescue. |
> | M-2, M-3, M-4, L-4, L-5, L-6, I-* | Unchanged | Still open or accepted as listed below. M-4 is moot: zero V2 positions existed at migration. |

---

## 0. Summary

No Critical issues were found. The account-validation layer is sound: every PDA uses a seeds constraint with a canonical or stored bump, every CPI goes to a typed `Program<System>`, and every privileged action requires a `Signer`. The Guardian slot state machine holds: a wallet can't hold two guarded positions, and it can't be permanently locked out of the Guardian.

The serious risks are **economic** and come from three design choices working together:

1. Prices can be up to 300 s old, and a position can be opened and closed in the same block.
2. Collateral is fixed in USD at open, while the vault holds SOL.
3. The open-interest cap applies per market and is measured against a vault that includes traders' own collateral.

Together these allow risk-free extraction from the shared vault (H-1, H-2) and can leave the vault insolvent (H-2, M-1). Insolvency then turns into a first-come-first-served bank run (M-2).

| Severity | Count | IDs |
|---|---|---|
| Critical | 0 | none |
| High | 2 | H-1, H-2 |
| Medium | 4 | M-1 … M-4 |
| Low | 6 | L-1 … L-6 |
| Informational | 9 | I-1 … I-9 |

---

## 1. Trail of Bits Pattern Coverage

| # | Pattern | Verdict | Evidence |
|---|---------|---------|----------|
| 1 | Arbitrary CPI | `clear` | There are exactly 4 CPI sites, all `system_program::transfer` (`lib.rs:112`, `:236`, `:627`, `:826`). Each takes its program id from `ctx.accounts.system_program.key()`, typed `Program<'info, System>` in every context (`:868`, `:902`, `:972`, `:1010`, `:1040`, `:1083`, `:1122`, `:1148`). No `invoke`/`invoke_signed` on a user-supplied program. |
| 2 | Improper PDA Validation | `clear` | Every PDA account has an Anchor `seeds` constraint. `init`/`init_if_needed` accounts use the canonical `bump` (`:860-861`, `:885-886`, `:953-954`, `:961-967`). Existing accounts re-derive with the **stored** bump (`bump = pool.bump`, `market.bump`, `position.bump`, `user_state.bump`, `pool.vault_bump`). The legacy PDAs in `MigrateLegacyVault` use bare `bump`, which makes Anchor run `find_program_address` (canonical) (`:1140-1144`). No `create_program_address` with a user-supplied bump. The seed byte lengths (38/39/40/41/74/75/84) are all different, so no two seed schemes can collide when concatenated. Details are in §2. |
| 3 | Missing Ownership Check | `clear` | All state is `Account<'info, T>` (owner and discriminator checked). The two `UncheckedAccount`s are covered: `ExecuteTpSl.owner` (`:1079-1080`) is bound by `has_one = owner` on `position` (`:1060`) and only ever *receives* lamports. `MigrateLegacyVault.legacy_market` (`:1137-1143`) has an explicit `owner = crate::ID` plus a canonical-seed constraint, is never deserialized, and is closed in the same instruction. `SystemAccount` vaults are checked as System-owned. |
| 4 | Missing Signer Check | `clear` | Authority paths: `InitializePool.authority`, `InitializeMarket.authority`, `UpdatePrice.authority`, `UpdateSolPrice.authority` and `MigrateLegacyVault.authority` are all `Signer` and bound by `has_one = authority` plus the `pool_v2` seeds. User funds: `OpenPosition.owner` and `ClosePosition.owner` are `Signer`. Permissionless keeper paths (`guardian_rescue`, `execute_tp_sl`, `liquidate`) take a `Signer` keeper or liquidator only as the fee recipient, and no owner signature is needed because each acts only on objective, on-chain conditions. |
| 5 | Sysvar Account Check | `clear` | No sysvar is passed as an account. `Clock::get()` and `Rent::get()` use the syscall (`:41`, `:80`, `:129`, `:151`, `:166`, `:342`, `:393`, `:493`, `:563`, `:803`), so they can't be spoofed. The program targets Solana 3.x crates (`solana-sysvar` 3.1.1), well past the 1.8.1 fix. |
| 6 | Improper Instruction Introspection | `n/a` | The program never reads the Instructions sysvar (`load_instruction_at*`, `load_current_index*` and `get_instruction_relative` don't appear anywhere). |

---

## 2. Account and PDA Review (focus items)

### 2.1 `init_if_needed` on `UserGuardState` (`lib.rs:949-956`, `:182-187`)
- Re-initialization is **not possible**. Anchor only runs `create_account` when the PDA is still System-owned. Otherwise it deserializes, checks the discriminator and owner, and re-checks the seeds.
- The handler fills `owner`, `pool` and `bump` only when `owner == Pubkey::default()` (`:183`), which is true only on the first creation. `has_active_guard` and `next_position_id` are never reset.
- If someone pre-funds the PDA address with lamports, Anchor's `init` falls back to `transfer`/`allocate`/`assign`, so a donation can't block creation (no DoS).
- **Verdict: safe.**

### 2.2 `Position` seeds using `user_state.next_position_id` (`:957-968`, `:203-206`)
- Anchor validates fields in declaration order, so `user_state` is created or loaded before `position`'s seeds are evaluated. The seed is the *pre-increment* id. The handler then reads the same value (`:203`) and increments it with `checked_add`. The seeds and the stored `position_id` always agree.
- The id is per `(pool, owner)` and the seeds are `(market, owner, id)`, so ids are unique across markets too. An id is never reused, which rules out revival or overwrite of a closed position.
- Later instructions re-derive from the stored `position.position_id`, `position.bump` and `market` (`:993-999`, `:1029-1035`, `:1061-1067`, `:1105-1111`), together with `has_one = market`. Feeding a position from market A with market B's accounts fails.
- **Verdict: safe.**

### 2.3 `migrate_legacy_vault` (`:621-658`, `:1125-1149`)
- `legacy_market`: `owner = crate::ID` with canonical seeds `[b"market", authority]`. It's closed by moving its lamports to the authority, then `assign(system_program)` followed by `resize(0)` (`:641-650`), the same sequence Anchor's own `close` uses.
- **Double migration is impossible.** On a second call `legacy_market` is System-owned (or gone), so `owner = crate::ID` fails.
- **Revival is impossible.** Lamports sent back to the closed address leave it System-owned. No V2 instruction can recreate a program-owned account at `[b"market", authority]`.
- `legacy_vault` signs with the canonical bump from `ctx.bumps` (`:625-626`) and is drained completely, rent included. That's fine, because the account is simply garbage-collected.
- Residual issues are covered in **M-4** (stranded v1 positions) and **I-7** (SOL sent after migration, empty V2 vault edge case).

### 2.4 `ExecuteTpSl.owner: UncheckedAccount` (`:1076-1080`)
- Its address is pinned by `has_one = owner`. It's used only as a transfer destination and as the `close =` target, and the System Program can credit any writable account. Using `UncheckedAccount` here is the right call, because it stops an owner from blocking TP/SL by reassigning their wallet.
- If the owner's wallet was drained to 0 lamports, a payout below the rent minimum could in principle fail the rent-state check. In practice it doesn't: `close = owner` credits the Position's rent (~0.0019 SOL for 143 bytes) in the same transaction, which is above the ~0.00089 SOL minimum for a 0-byte account.
- **Verdict: safe.**

---

## 3. Guardian Slot State Machine

States: `UserGuardState.has_active_guard` (H) and `Position.had_guard_slot` (S) / `guard_loss_bps` (G).

| Transition | Code | H | S | G |
|---|---|---|---|---|
| `open_position(guard>0)` | `:188-202`, `:319` | requires `false`, then sets `true` | `true` | `>0` |
| `open_position(guard=0)` | `:188` skipped | unchanged | `false` | `0` |
| `guardian_rescue` | `:473` | unchanged (slot stays taken) | unchanged `true` | `0` |
| `close_position` | `:373-375` | `false` if S | closed | n/a |
| `execute_tp_sl` | `:542-544` | `false` if S | closed | n/a |
| `liquidate` | `:604-606` | `false` if S | closed | n/a |

**Bypass of the one-guarded-position rule: not possible.**
- Within one transaction, a second `open_position(guard>0)` sees `H = true` because Anchor writes `user_state` back after each instruction.
- `S` is set from the same `guard_loss_bps > 0` test that sets `H`, so the two flags can't diverge.
- A rescued position keeps `S = true` and therefore keeps the slot.
- Unguarded positions never touch `H`.
- The rule is scoped per pool. Since `initialize_pool` is permissionless (I-1), a wallet can hold one guarded position in *each* pool, but each pool has its own vault, so this isn't a bypass of the rule inside a pool.

**Permanent lockout: not possible.**
- `settle` requires `net > maintenance` (`:736-739`) and `liquidate` requires `net <= maintenance` (`:579-582`). These are exact complements, so a slot-holding position can always leave through one of the two paths.
- Temporary lockouts exist:
  - **(a)** `close_position` and `execute_tp_sl` revert with `InsufficientPoolLiquidity` while the vault is thin (M-2).
  - **(b)** Every path reverts while either price is older than 300 s.
- In both cases `liquidate` stays available once the position becomes unhealthy, because its reward is clamped rather than reverting. The slot is therefore always eventually freed.

---

## 4. Findings

### HIGH

#### H-1: The 300 s staleness window plus same-block open/close allows risk-free latency arbitrage against the vault
**Location:** `lib.rs:10`, `:677-687`, `:167`/`:208` (entry = current stored price), `:343`/`:345` (exit = current stored price)

**Description:** `require_fresh_prices` accepts any price up to `MAX_ORACLE_AGE_SECONDS = 300` old. Entry and exit both use the stored price, there's no minimum hold time, and no rule says the exit price must come from a later publish than the entry. Whenever the real market has moved away from the last published price, a trader can open at the stale price in the known direction and close right after the next `update_price`. The vault takes the other side.

**Exploit scenario** (base fee 10 bps, balanced market, 20x BTC-USD):
1. The last published BTC price is $100,000. CEX BTC is now $100,500 (+0.5%), which is normal within a 1-5 min window.
2. The attacker opens a 20x long with 10 SOL (SOL $200, $2,000 collateral). Open fee ≈ $40, so net collateral is $1,960 and size is $39,200.
3. The authority publishes $100,500. In the next slot the attacker closes: PnL = $196, close fee = $39.20.
4. Net gain ≈ **$117 (≈5.9% of collateral)**, with only the risk that the publisher has stalled. This can be repeated every update, limited only by the OI cap.

**Recommendation** (pick one or more):
- Cut `MAX_ORACLE_AGE_SECONDS` to the real publish cadence (e.g. 15-30 s).
- Require `market.last_updated > position.opened_at` (a strictly newer price) for a voluntary `close_position`, i.e. a minimum hold of one publish.
- Use a two-step request/execute open and close (the keeper fills at the *next* price).
- Add a confidence or price-impact spread proportional to price age.

#### H-2: USD-fixed collateral leaves the vault with unhedged SOL exposure, extractable risk-free through a stale `sol_oracle_price`
**Location:** `:230-251` (collateral valued in USD at open), `:309` (`collateral_usd` is the only collateral used for equity), `:748` (payout converted at the *current* SOL price), `:442`, `:467`, `:589`

**Description:** At open, SOL collateral is converted once to USD (`collateral_usd`). From then on equity is pure USD, and every payout is `usd / sol_oracle_price_now`. Each position is effectively a SOL→USD swap, with the LP vault as counterparty. `collateral_lamports` is stored but never used for settlement.

Consequences:
- **Stale SOL price arbitrage.** If real SOL has fallen below the published `sol_oracle_price`, a trader deposits SOL at the inflated value and withdraws more lamports after the next update. BTC/ETH exposure can be cancelled with an opposing long and short in the same market.
- **Structural insolvency.** When SOL falls, the lamport liability of *every* open position rises, even when its PnL on the pair is zero.

**Exploit scenario** (stale price):
1. The published SOL price is $200. Real SOL is $194 (−3%), still within the 300 s window.
2. The attacker opens a 1x BTC long with 50 SOL and a 1x BTC short with 50 SOL. Collateral is $20,000, so BTC delta ≈ 0. Fees are ≈$20 to open (the second leg rebalances, so it can pay near `MIN_OPEN_FEE_BPS`).
3. After `update_sol_price($194)`, the attacker closes both legs: ≈$19,960 / $194 ≈ **102.9 SOL back for 100 SOL in**.

**Insolvency scenario:**
1. The vault holds 1,000 SOL of LP funds plus 1,000 SOL of trader collateral, with SOL at $200 and every trader flat.
2. SOL falls to $100. Trader liabilities become $200,000 / $100 = 2,000 SOL, which equals the entire vault, so the LP capital is gone.
3. Any further SOL decline, or any trader profit, makes the vault insolvent. M-2 then decides who gets paid.

**Recommendation:** Make collateral coin-margined. Keep `collateral_lamports` as the source of truth and compute `equity_lamports = collateral_lamports + pnl_usd / sol_price_now − fees_usd / sol_price_now`. Value collateral at the *current* SOL price for margin checks only. If USD-fixed collateral is a deliberate product feature, the LP needs an explicit SOL hedge, and H-1's staleness fixes must also cover `sol_last_updated`.

---

### MEDIUM

#### M-1: The open-interest cap is per market, gross, and measured against a vault that includes trader collateral
**Location:** `:229-234`, `:289-296`

**Description:**
- **Per market:** each of the 3 markets may reach `OI ≤ vault_value_usd`, so aggregate notional can reach **3× the vault**. A correlated move (BTC and ETH rallying together while longs dominate) can create more PnL than the vault holds.
- **Gross of trader collateral:** `available_vault_lamports` (`:231`) counts other traders' collateral, which is a liability, as if it were backing capacity. Every new deposit raises the cap for everyone.
- **Gross long + short, no limit on the profitable side:** a long's payout is unbounded, so `OI ≤ vault` doesn't bound the worst-case liability. Meanwhile a balanced book (low risk) uses up cap as fast as a one-sided one.

**Scenario:** LP funds 1,000 SOL (SOL $200, $200k). Traders open $200k of BTC longs and $200k of ETH longs. A 25% rise in both gives $100k of trader PnL, half of all LP capital, through two markets that each looked "within cap".

**Recommendation:** Track `pool.total_collateral_lamports` (incremented on open and decremented on settle, rescue and liquidate) and derive `lp_capital = vault − total_collateral`. Enforce a **global** cap on Σ net skew across markets, e.g. `Σ |long − short| ≤ k · lp_capital`, optionally with per-market sub-caps.

#### M-2: All-or-nothing payouts in a thin vault: profitable traders can't exit and keep accruing borrow fees until they're liquidated
**Location:** `:351-355`, `:508-512` (revert), versus `:441-444` and `:590` (clamp)

**Description:** `close_position` and `execute_tp_sl` revert unless the *full* payout fits in `available_vault_lamports`. Rescue and liquidation clamp instead. When the vault is short (H-2, M-1):
- Payouts go to whoever closes first.
- Late, profitable traders are stuck. `position_equity` keeps charging borrow fees per second (`:713-718`) and price may revert. If equity falls to maintenance, they're liquidated, while the liquidator's clamped reward goes through.
- TP orders can't execute, so take-profits are silently lost.

**Recommendation:** Allow a partial payout plus a recorded IOU, or socialize the shortfall pro rata. At minimum, stop borrow accrual while `InsufficientPoolLiquidity` holds, and gate new opens on a solvency ratio.

#### M-3: Borrow fees keep accruing through oracle outages when nobody can close, and positions become liquidatable when prices resume
**Location:** `:713` (`elapsed = now − opened_at`, wall-clock), `:677-687`

**Description:** If the publisher stops for more than 300 s, `close_position`, `execute_tp_sl` and `guardian_rescue` all revert with `StalePrice` or `StaleSolPrice`, but the borrow fee keeps accruing on wall-clock time. At the maximum `borrow_rate_bps_per_hour = 100`, a 20x position loses 20% of its collateral per hour of outage. The first fresh price can make many positions instantly liquidatable (with a liquidator bonus) for time the user had no way to exit. Guardian rescue can't run in between, so the Guardian promise fails exactly when it matters.

**Recommendation:** Accrue borrow only over intervals where prices were fresh. For example, keep `pool.cumulative_borrow_index` advanced only by price updates (`index += rate × min(Δt, MAX_ORACLE_AGE)`), store the index at open, and charge `size × (index_now − index_open)`. Alternatively, add a grace period after an outage during which only `close_position` and `guardian_rescue` are allowed.

#### M-4: `migrate_legacy_vault` strands any open v1 positions and their rent (conditional)
**Location:** `:620-658`

**Description:** The instruction sweeps the whole v1 vault, which holds v1 traders' collateral, into the V2 pool and deletes the v1 Market. V2 has no instruction that can read, settle or close v1 `Position` accounts:
- v1 traders lose their claim. Their collateral becomes V2 LP funds.
- v1 Position accounts stay program-owned forever with no close path, so their rent is stuck.

If v1 only ever ran on devnet, or had no open positions at migration time, this is Informational.

**Recommendation:** Before migrating, check off-chain that `getProgramAccounts` returns no v1 Positions, or add a `close_legacy_position(legacy_position)` instruction that refunds collateral and rent at the last v1 price.

---

### LOW

#### L-1: `update_sol_price` can desynchronise the SOL-USD market price from `pool.sol_oracle_price`
**Location:** `:146-154` versus `:134-137`

**Description:** `update_price` on the SOL market moves both prices. `update_sol_price` moves only the pool's. If a SOL-USD market exists, the protocol can carry two different SOL prices at once:
- Positions on the SOL market get PnL at one price and payout conversion at the other.
- The gap can be traded in the same way as H-2.

**Recommendation:** Store `pool.sol_market: Option<Pubkey>` at `initialize_market`. Make `update_sol_price` fail when it's set, or require the market account and update both.

#### L-2: `guardian_rescue` charges the trader the full keeper fee even when the keeper is paid less
**Location:** `:427-428` versus `:442-444`

**Description:** `new_collateral_usd = equity − keeper_fee_usd` is computed before the clamp `final_keeper_fee = min(keeper_fee_lamports, available)`. In a thin vault the trader loses the full 1% and the keeper gets less. The difference stays in the vault as undisclosed LP income.

**Recommendation:** Convert `final_keeper_fee` back to USD and deduct only that amount, i.e. `new_collateral = equity − lamports_to_usd(final_keeper_fee)`.

#### L-3: Stacked keeper fees when a rescue and an SL trigger at the same price
**Location:** `:470-473` (entry reset, TP/SL kept), `:500-505`

**Description:** After a rescue, `entry_price` is reset but `take_profit_price` and `stop_loss_price` aren't re-checked. For a long whose SL sits above the rescue price, which happens if the SL was never executed or the price gapped through it, a keeper can bundle `guardian_rescue` (1% of equity) followed by `execute_tp_sl` (1% of payout) in one transaction. The trader pays two keeper fees plus the close fee, and the rescue achieves nothing.

**Recommendation:** In `guardian_rescue`, fail with `TriggerConditionNotMet`-style logic if the SL is already triggered (forcing `execute_tp_sl` first), or clear the TP/SL that the new entry makes invalid.

#### L-4: The "SL fires before liquidation" invariant only holds at open time
**Location:** `:281-287`, `:735-739`

**Description:** The check ignores borrow fees. As borrow accrues, the liquidation price drifts toward the SL. Once it passes the SL, `execute_tp_sl` reverts with `AlreadyLiquidatable` and the position is liquidated: the trader loses 100% of the remaining equity instead of being stopped out.

**Recommendation:** Document this, or let `execute_tp_sl` fall through to a reduced-penalty settlement when an SL was set. Tests should cover a long-held SL position.

#### L-5: `liquidate` updates no accounting and bad debt is invisible
**Location:** `:562-618`

**Description:**
- `total_fees_collected_usd` doesn't include the realized borrow fee or the 80% residual that stays in the vault. The counter under-reports compared with `close_position`, `execute_tp_sl` and `guardian_rescue`.
- When `net_equity ≤ 0`, the shortfall is silently absorbed by LPs and recorded nowhere.

**Recommendation:** Add `borrow_fee_usd` and the retained equity to `total_fees_collected_usd` (or a separate `liquidation_revenue_usd`), and add a `bad_debt_usd` counter.

#### L-6: No withdrawal path: LP deposits and protocol fees are permanently locked
**Location:** `:109-124` (`fund_pool`), whole program

**Description:** SOL leaves the vault only as trader payouts and keeper or liquidator rewards. There's no LP-share accounting, no LP withdrawal and no fee sweep, so `total_fees_collected_usd` is a statistic with no lamports behind it that anyone can claim. Funds sent with `fund_pool` can never be recovered by the funder or the authority. This is acceptable for an MVP but should be explicit to funders.

---

### INFORMATIONAL

| ID | Topic | Location | Note |
|---|---|---|---|
| I-1 | Permissionless `initialize_pool` | `:854-869` | Anyone can create a `pool_v2` for their own key, with its own markets and vault. Clients must pin the canonical pool PDA or authority and never take a pool address from user input. |
| I-2 | Fee and risk parameters are immutable | `:20-57`, `:60-107` | There's no `update_fees`, `set_max_leverage` or pause instruction. A wrong `borrow_rate_bps_per_hour` (up to 100 bps/h on notional) can only be fixed by redeploying. |
| I-3 | Maintenance margin is relative to collateral, not notional | `:797-799` | `mm = 200 bps` means liquidation only at 98% collateral loss. With 20x leverage that's a 4.9% adverse move, leaving a ~0.1% price cushion before bad debt, which a gap or a stale price easily crosses. Consider `maintenance = size_usd × mm_bps`. |
| I-4 | `open_fee_bps` skew and clamp | `:757-775` | The math is correct: imbalance ∈ [−10,000, 10,000], adjusted ∈ [base − skew, base + skew], clamped to [2, base + skew], and `u16::try_from` can't fail (max 200). The skew is computed from `preliminary_size` (gross collateral × leverage), which is slightly larger than the final size, so the fee runs a few bps high. The fee is charged on the same preliminary size, which is consistent. Rebalancing trades pay as little as 2 bps. A long-short wash still costs ≥ base on round trip, so there's no fee-farming loop. |
| I-5 | Rounding directions | `:697-701`, `:714-718`, `:741`, `:807-813` | `pnl_at_price` truncates toward zero (losses rounded in the trader's favour by < 1 µUSD). Borrow, close and open fees floor (trader-favourable by < 1 µUSD). `usd_to_lamports` floors (vault-favourable). Every amount is sub-cent with `MIN_COLLATERAL_LAMPORTS = 0.01 SOL`, so none is exploitable. |
| I-6 | Guardian is best-effort | `:416-423` | A price gap from above `guard_threshold` to at or below `maintenance` between two publishes skips the rescue entirely. It's also keeper-dependent, and rescue doesn't charge a close fee on the reduced half of the size. |
| I-7 | Migration edge cases | `:623-638` | (a) SOL sent to the legacy vault *after* migration is stuck, because `legacy_market` can't be re-validated. (b) If the V2 vault is empty and the legacy balance is below the 0-byte rent minimum (~890,880 lamports), the transfer fails the rent-state check. Fund the V2 vault first. |
| I-8 | Liquidator receives the Position rent | `:1103` | ~0.0019 SOL paid by the owner at open goes to the liquidator, by design (comment at `:1099-1100`). Users should be told. |
| I-9 | `available_vault_lamports` is correct | `:802-805` | It keeps `Rent::minimum_balance(0)` in the vault, so a payout can never take the vault below rent exemption, and every outflow is bounded by it (`:352`, `:444`, `:509`, `:590`). The vault is never closed and no SOL is stranded by the rent reserve beyond ~0.00089 SOL. |

---

## 5. How prices interact with each instruction (scope item)

| Instruction | Pair price used | SOL price used | Staleness gate | Risk |
|---|---|---|---|---|
| `open_position` | entry (`:208`), SL check | collateral value, OI cap (`:230`) | both ≤ 300 s | H-1, H-2, M-1 |
| `close_position` | PnL | payout conversion (`:748`) | both ≤ 300 s | H-1, H-2, M-2 |
| `guardian_rescue` | PnL, new entry | keeper fee, `collateral_lamports` | both ≤ 300 s | M-3, L-2, L-3 |
| `execute_tp_sl` | trigger, PnL | payout | both ≤ 300 s | M-2, L-4 |
| `liquidate` | PnL | reward | both ≤ 300 s | M-3, L-5 |
| `migrate_legacy_vault`, `fund_pool` | none | none | none | none |

A staleness gate on the *SOL* price also blocks BTC-USD and ETH-USD users. One missed `update_sol_price` freezes every market (M-3).

---

## 6. Actionable Fixes vs Accepted MVP Trade-offs

### Actionable fixes (recommended before mainnet or real funds)

| ID | Fix | Effort |
|---|---|---|
| H-1 | Shorten `MAX_ORACLE_AGE_SECONDS`, and require a price newer than `opened_at` to close (or two-step orders) | S-M |
| H-2 | Settle in lamports from `collateral_lamports` (coin-margined), or explicitly hedge the vault's SOL exposure | M |
| M-1 | Track `total_collateral_lamports`, and enforce a global net-skew cap against LP capital | M |
| M-2 | Partial payouts or pro-rata shortfall handling, and a solvency gate on new opens | M |
| M-3 | Borrow index advanced only on fresh price updates, or a grace period after an outage | M |
| L-1 | Stop `update_sol_price` from diverging from the SOL market | S |
| L-2 | Deduct only the keeper fee that was actually paid | S |
| L-3 | Make rescue fail, or clear the TP/SL, when the SL is already triggered | S |
| L-5 | Count borrow and retained equity on liquidation, and track bad debt | S |

### Accepted MVP trade-offs (document, no code change required now)

| ID / topic | Rationale |
|---|---|
| Authority-signed oracle (`update_price`, `update_sol_price`) | Out of scope by design. Centralized price trust. |
| M-4 Legacy migration strands v1 positions | Acceptable if v1 had no live positions (devnet). Verify before calling. |
| L-4 SL-vs-liquidation drift under borrow | Document. Users should re-check their SL on long holds. |
| L-6 No LP or fee withdrawal | Vault is a donation pool for the MVP. Disclose to funders. |
| I-1 Permissionless pools | Harmless on-chain. Clients pin the canonical pool. |
| I-2 Immutable fee and risk params | Redeploy to change. Add an admin setter later. |
| I-3 Maintenance relative to collateral | Product choice. Gap and bad-debt risk is borne by LPs. |
| I-6 Guardian is best-effort and keeper-dependent | Inherent to a keeper-triggered design. |
| I-7, I-8, I-9 | Edge cases and by-design behaviour, already bounded. |

---

## 7. Suggested regression tests (`programs/guard_perps/tests/test_guard_perps.rs`)

1. Open and close in consecutive slots across a price update: profit must be impossible without a newer-price requirement (H-1).
2. Open a delta-neutral long and short on BTC, drop the SOL price 3%, close both: lamports out must not exceed lamports in minus fees (H-2).
3. Fill all 3 markets to cap and assert Σ OI ≤ LP capital (M-1).
4. Drain the vault and attempt close: the position must not become liquidatable solely from borrow accrued while it was blocked (M-2, M-3).
5. Guardian lifecycle: open guarded → rescue → open a second guarded position (must fail) → close → open guarded (must succeed). Repeat with liquidate and execute_tp_sl as the exit.
6. Rescue with `available_vault_lamports < keeper_fee`: trader deduction must equal the keeper payment (L-2).
7. Call `migrate_legacy_vault` twice: the second call must fail with an owner-constraint error.
