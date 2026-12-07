# GuardPerp V3 Upgrade Plan (Security Hardening & Dynamic Global OI)

**Goal:** Resolve `audit_v2.md` findings **H-1**, **M-1** (fully dynamic global OI cap + locked-collateral isolation), **L-1**, **L-2**, and **L-3** cleanly via `pool_v3` / `vault_v3`, migrate all SOL from `vault_v2` (`D15e62TiJA8W87a71EGm9ZoXVAoJkfQt8YuPAZNbmK72`) into `vault_v3`, and sync `scripts/keeper.ts` + `web/`.

**Toolchain Rules (CRITICAL):**
- Keep existing Program ID `Ae5bviJU9wabFhoaqwZjEUVjLUT1nykRDJfLahw3zibk` (0 open positions exist in V2).
- Keep Anchor 1.x `.key()` style in `CpiContext::new` / `CpiContext::new_with_signer`.
- Build ONLY with `cd ~/guard_perps/programs/guard_perps && cargo build-sbf --arch v3`.
- Regenerate IDL with `anchor idl build -o target/idl/guard_perps.json` and copy to `web/src/idl/guard_perps.json`.
- Deploy upgrade with `solana program deploy target/deploy/guard_perps.so --program-id target/deploy/guard_perps-keypair.json --url devnet`.

---

## PHASE A: Smart Contract V3 (`programs/guard_perps/src/lib.rs`)

### A.1 Clean V3 PDA Seeds (Prevents Layout Collisions With V2 Accounts)
- `GlobalPool`: `seeds = [b"pool_v3", authority.key().as_ref()]`
- `GlobalVault`: `seeds = [b"vault_v3", pool.key().as_ref()]`
- `Market`: `seeds = [b"market_v3", pool.key().as_ref(), &feed_id]`
- `UserGuardState`: `seeds = [b"user_guard_v3", pool.key().as_ref(), owner.key().as_ref()]`
- `Position`: `seeds = [b"position_v3", market.key().as_ref(), owner.key().as_ref(), &position_id.to_le_bytes()]`
*(Note: Keep `owner` and `market` as the first two fields of `Position` so client `getProgramAccounts` memcmp offsets `8` and `40` remain identical.)*

### A.2 `GlobalPool` Additions (Solves M-1 Dynamically)
Add two `u64` fields to `GlobalPool`:
- `pub total_open_interest_usd: u64`: Sum of `size_usd` across **all** open positions in **all** markets.
- `pub total_locked_collateral_usd: u64`: Sum of `collateral_usd` across **all** open positions in **all** markets.

### A.3 Security Fixes to Apply
1. **Fix H-1 (Stale-Price Front-Running):**
   - Lower `MAX_ORACLE_AGE_SECONDS` from `300` to **`60`** seconds.
   - Add `const MIN_HOLD_SECONDS: i64 = 15;` and enforce `require!(now.saturating_sub(position.opened_at) >= MIN_HOLD_SECONDS, PerpError::MinHoldTimeNotMet);` inside **`close_position`**.
   - Do **NOT** put `MIN_HOLD_SECONDS` on `guardian_rescue`, `execute_tp_sl`, or `liquidate` so risk protection and liquidations always remain immediate.
2. **Fix M-1 (Dynamic Global OI Cap + Separate Trader Collateral From LP Funds):**
   - In **`open_position`**:
     - Compute `vault_value_usd` (before transferring new collateral in).
     - Compute `free_lp_usd = vault_value_usd.saturating_sub(pool.total_locked_collateral_usd as u128)`.
     - Require `(pool.total_open_interest_usd as u128).checked_add(size_usd as u128).ok_or(PerpError::MathOverflow)? <= free_lp_usd`, else `PerpError::OpenInterestCapExceeded`.
     - Add `size_usd` to `pool.total_open_interest_usd` AND `collateral_usd` (net after open fee) to `pool.total_locked_collateral_usd`.
   - In **`close_position`**, **`execute_tp_sl`**, and **`liquidate`**:
     - `saturating_sub` `position.size_usd` from `pool.total_open_interest_usd` and `position.collateral_usd` from `pool.total_locked_collateral_usd`.
   - In **`guardian_rescue`**:
     - Update `pool.total_open_interest_usd` by subtracting `old_size_usd` and adding `new_size_usd`.
     - Update `pool.total_locked_collateral_usd` by subtracting `old_collateral_usd` and adding `new_collateral_usd`.
3. **Fix L-1 (Single Source of Truth for SOL Price):**
   - Remove the standalone `update_sol_price` instruction so `pool.sol_oracle_price` can ONLY be updated via `update_price` on the `SOL-USD` market (`feed_id == pool.sol_feed_id`).
4. **Fix L-2 (Fair Keeper Fee Deduction When Vault Is Thin):**
   - In **`guardian_rescue`**: compute `final_keeper_fee` (`keeper_fee_lamports.min(available)`) first, then compute the actual USD deducted from the trader (`actual_keeper_fee_usd = (final_keeper_fee as u128 * sol_price as u128) / LAMPORTS_PER_SOL_U128`) capped at `keeper_fee_usd`, so the trader is never charged for an unpaid keeper fee.
5. **Fix L-3 (Block Same-Second Rescue + TP/SL Double-Fee):**
   - In **`execute_tp_sl`**: if `position.rescue_count > 0`, require `now > position.opened_at` (`PerpError::CannotExecuteSameSecondAsRescue`) so a keeper cannot bundle `guardian_rescue` and `execute_tp_sl` in the exact same block/timestamp to collect both fees.
6. **One-Shot V2 -> V3 Migration (`migrate_v2_to_v3`):**
   - Replace `migrate_legacy_vault` with **`migrate_v2_to_v3`** (authority-only):
     - Transfers all SOL from `vault_v2` (`["vault_v2", pool_v2]`) into `vault_v3` (`["vault_v3", pool_v3]`) via `system_program::transfer` with `vault_v2` signer seeds.
     - Closes `pool_v2` (`["pool_v2", authority]`) and the 3 `market_v2` accounts (`SOL-USD`, `BTC-USD`, `ETH-USD`, passed as `UncheckedAccount` with `owner = crate::ID` and verified `seeds`) by transferring their rent lamports to `authority`, setting lamports to 0, assigning to `system_program::ID`, and resizing to 0 (confirming zero open V2 positions first!).
7. **Append New Error Variants at the End of `PerpError`:**
   - `MinHoldTimeNotMet` (`"Position must be held for at least 15 seconds before manual close."`)
   - `CannotExecuteSameSecondAsRescue` (`"TP/SL cannot execute in the same second as a Guardian rescue."`)
8. **Document H-2 Transparently:**
   - Keep SOL collateral + USD-settled accounting in V3 for 1-click Devnet UX, and update `audit_v2.md` / `AuditView.tsx` noting H-2 is sharply mitigated by `MAX_ORACLE_AGE_SECONDS = 60` + `MIN_HOLD_SECONDS = 15`, with full resolution (SPL `USDC` collateral via `anchor-spl`) slated for V4 Mainnet.

### A.4 Deploy, Migrate & Verify V3
1. Build (`cargo build-sbf --arch v3`), regenerate `target/idl/guard_perps.json`, run Trail of Bits check on updated `lib.rs`, and deploy to `Ae5bviJU9wabFhoaqwZjEUVjLUT1nykRDJfLahw3zibk`.
2. Run `scripts/setup-and-verify-v3.ts` to:
   - Call `initialize_pool` (`pool_v3`), `initialize_market` for `SOL-USD`, `BTC-USD`, `ETH-USD` (`market_v3`), and `migrate_v2_to_v3` (sweeping ~3.658 SOL into `vault_v3` and closing `pool_v2`/`market_v2`).
   - Run regression tests verifying:
     - **H-1:** Stale > 60s fails (`StalePrice`); closing within `< 15s` fails (`MinHoldTimeNotMet`), closing after `>= 15s` succeeds.
     - **M-1:** Opening across multiple pairs hits the **global** `free_lp_usd` cap (counting `total_open_interest_usd` across SOL + BTC + ETH and excluding `total_locked_collateral_usd` from LP liquidity), and opening a 4th/arbitrary market wouldn't bypass it.
     - **L-1, L-2, L-3** checks + full Guardian rescue (`10x -> 5x`), TP/SL, and Liquidation checks (and ensure `total_open_interest_usd` & `total_locked_collateral_usd` return to `0` at the end!).

---

## PHASE B: Off-Chain Sync (`scripts/keeper.ts` & `web/`)

1. **`scripts/keeper.ts` & `scripts/common.ts`:**
   - Update PDA derivation to `pool_v3`, `vault_v3`, `market_v3`, `user_guard_v3`, `position_v3` and update `Position` `getProgramAccounts` `dataSize` to match `8 + Position::INIT_SPACE`.
   - **CRITICAL HEARTBEAT UPDATE:** Because `MAX_ORACLE_AGE_SECONDS` is now **`60s`**, update the keeper's price loop so any market aged **`>= 25s`** (or drifted `>= 0.05%`) is refreshed immediately, keeping all 3 markets well below 60s at all times!
   - Remove any references to `update_sol_price`.
2. **`web/` Frontend Updates:**
   - Copy updated `target/idl/guard_perps.json` to `web/src/idl/guard_perps.json`.
   - Update PDA helpers & `constants.ts` to V3 seeds and `MAX_ORACLE_AGE_SECONDS = 60` (amber aging warning at `>= 40s`, stale at `> 60s`).
   - Update `TradePanel.tsx` & `MarketBar.tsx`:
     - Compute `freeLpUsd = vaultUsd - pool.totalLockedCollateralUsd` and remaining global OI capacity `remainingOiUsd = freeLpUsd - pool.totalOpenInterestUsd` for accurate client-side `OpenInterestCapExceeded` pre-checks!
     - Display `Global OI / Free LP` cleanly in `MarketBar` / `TradePanel`.
   - Update `BottomPanel.tsx`:
     - On each open position row, if `now - position.openedAt < 15`, show a live countdown on the **Close** button (`Wait 12s`) matching `MinHoldTimeNotMet`.
   - Update `AuditView.tsx` to reflect V3 fixes (`H-1`, `M-1` global OI + locked collateral isolation, `L-1`, `L-2`, `L-3`) and the documented H-2 V4 SPL-USDC roadmap.
   - Run `npx tsc --noEmit`, `npm run build`, scripts typecheck, and headless Chrome QA, then save checkpoint **`v5.md`**.