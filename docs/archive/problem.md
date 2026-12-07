# Guard Perps: Security Scan Findings

**Program:** `guard_perps` (`Ae5bviJU9wabFhoaqwZjEUVjLUT1nykRDJfLahw3zibk`, devnet)
**File scanned:** [`guard_perps/src/lib.rs`](../../programs/guard_perps/src/lib.rs)
**Framework:** Anchor 1.2.2 (Solana 3.x crates)
**Scan date:** 2026-12-04

The oracle price is set by the market `authority` in `update_price`. This is an intentional MVP design and is **out of scope** here.

The scan was done by reading the code. Nothing has been reproduced in a test yet: LiteSVM 0.10 can't load the deployed SBPFv3 binary.

---

## Summary

| # | Severity | Finding | Location |
|---|----------|---------|----------|
| 1 | High | Wallet `assign` makes a position impossible to liquidate or TP/SL | `lib.rs:648`, `lib.rs:671` |
| 2 | Medium | Liquidating a position with zero or negative equity pays nothing, so underwater positions stay open | `lib.rs:435-453` |
| 3 | Medium | Owners can dodge the liquidation penalty | `lib.rs:192-231`, `lib.rs:119-134` |
| 4 | Medium | Payouts are silently capped at the vault balance | `lib.rs:207-210`, `371-374`, `440-441` |
| 5 | Low | Payouts can fail on the vault's rent-exempt minimum | `lib.rs:500-523` |
| 6 | Info | Rounding behaviour (not exploitable) | `lib.rs:467-498` |

**Fix #1 before the program holds real funds.**

---

## Solana vulnerability pattern coverage

All six Solana-specific patterns came out clean. The real problems are in which account types were chosen and in the liquidation and payout logic.

| # | Pattern | Verdict | Evidence |
|---|---------|---------|----------|
| 1 | Arbitrary CPI | clear | The only CPI is `system_program::transfer`. Every `system_program` account is `Program<'info, System>`. No raw `invoke`/`invoke_signed`. |
| 2 | Improper PDA validation | clear | `market`/`position` use `init + seeds + bump` (canonical). `vault` is re-derived from `seeds = [b"vault", market]` with the stored canonical `vault_bump`. |
| 3 | Missing ownership check | clear | `market`/`position` are `Account<'info, T>` (owning program and type marker checked). `vault` is `SystemAccount`. Every position use has `has_one = market`. |
| 4 | Missing signer check | clear | `update_price`: `Signer` + `has_one = authority`. `close_position`: `Signer` + `has_one = owner`. Rescue, TP/SL and liquidate are permissionless by design. |
| 5 | Sysvar account check | clear | Solana 3.x (past the 1.8.1 fix). Clock is read through the `Clock::get()` syscall; no sysvar account is passed in. |
| 6 | Instruction introspection | n/a | The Instructions sysvar is never used. |

---

## 1. High: A trader can make their own position impossible to liquidate or TP/SL

**Where:** `ExecuteTpSl.owner` ([lib.rs:648](../../programs/guard_perps/src/lib.rs#L648)) and `Liquidate.owner` ([lib.rs:671](../../programs/guard_perps/src/lib.rs#L671))

### What's wrong
Both instructions declare the position owner like this:

```rust
#[account(mut)]
pub owner: SystemAccount<'info>,   // fails unless owner == System Program
```

Anchor's `SystemAccount` rejects any account that isn't owned by the System Program (`AccountNotSystemOwned`). After opening a position, a trader can use the System Program's `assign` instruction to hand their wallet to a different program.

From then on:

- `liquidate` and `execute_tp_sl` **always fail** at the account-validation stage.
- `close_position` **still works**: it declares the owner as `Signer`, and signing depends only on the private key, not on which program owns the account.

### How it can be abused
1. Open a 20x long from wallet `K`.
2. Send `SystemProgram::assign(K, <any program id>)`, signed by `K`, with another wallet paying the fee.
3. The price drops far enough that the position should be liquidated. Every liquidation attempt reverts.
4. The price recovers. Call `close_position` and collect the full profit from the vault.

The trader gets a **free option**: losses are capped at their collateral, gains are unlimited, and other traders and the pool pay for it.

### Fix
These instructions only need the owner's **address**, to receive rent and the payout. They don't need its owning program checked:

```rust
/// CHECK: address enforced by `has_one = owner` on `position`; only receives lamports
#[account(mut)]
pub owner: UncheckedAccount<'info>,
```

`has_one = owner` on `position` already pins the correct address, and `transfer_from_vault` already accepts any `&AccountInfo`.

---

## 2. Medium: Liquidating a position with zero or negative equity pays nothing, so it stays open

**Where:** `liquidate` ([lib.rs:435-453](../../programs/guard_perps/src/lib.rs#L435-L453))

### What's wrong
The liquidator's reward is **20% of the remaining equity**. If the price gaps past the point where equity reaches zero, the reward is **0**, and the position's rent refund goes to the owner (`close = owner`). No bot has a reason to pay a transaction fee to liquidate it.

The position therefore stays open. If the price later comes back, the owner closes at a profit. That's the same free option as #1, and here it needs no action from the attacker. Price gaps are common because prices are pushed in jumps.

### Fix
- Pay the liquidator a minimum reward, e.g. `max(20% of equity, FIXED_LAMPORTS)`, capped by the vault, **or**
- Send the position's rent to the liquidator: `close = liquidator`.
- Optionally make `close_position` / `execute_tp_sl` refuse a position that is already liquidatable (see #3).

---

## 3. Medium: Owners can dodge the liquidation penalty

**Where:** `close_position` ([lib.rs:192-231](../../programs/guard_perps/src/lib.rs#L192-L231)) and SL validation in `open_position` ([lib.rs:119-134](../../programs/guard_perps/src/lib.rs#L119-L134))

### What's wrong
Liquidation is meant to keep **80% of the remaining equity in the pool**. Owners can avoid that in two ways:

- **Self-close:** `close_position` doesn't check the maintenance margin. A liquidatable owner can close first, ahead of the liquidation, and take **100%** of the equity.
- **Deep stop-loss:** an SL is only checked against the entry price. It can be set *past* the liquidation price. When it triggers, `execute_tp_sl` pays the owner **99%** instead of the 20/80 liquidation split.

### Fix
- In `close_position` and `execute_tp_sl`: if `equity_usd <= maintenance_threshold`, either fail with `AlreadyLiquidatable` or apply the same 80% pool retention.
- In `open_position`: reject a stop-loss beyond the liquidation price.

---

## 4. Medium: Payouts are silently capped at the vault balance

**Where:** [lib.rs:207-210](../../programs/guard_perps/src/lib.rs#L207-L210), [lib.rs:371-374](../../programs/guard_perps/src/lib.rs#L371-L374), [lib.rs:440-441](../../programs/guard_perps/src/lib.rs#L440-L441)

### What's wrong
All trader collateral and all pool liquidity sit in **one vault**. When a winner's payout is larger than the vault balance:

- the payout is **reduced to whatever is left**,
- the position is **still closed**,
- the shortfall is **lost**, with no error.

Winners are paid first come, first served, including from **other traders' locked collateral**. A later trader whose position is perfectly healthy can find the vault empty. Nothing limits position size or total open interest relative to pool liquidity.

### Fix
- **Minimum:** return an error instead of truncating, so the position stays open and can be closed after `fund_pool` tops up the vault.
- **Better:** track `total_collateral` and open interest on `Market`, and in `open_position` require the worst-case payout to fit within available liquidity.

---

## 5. Low: Payouts can fail on the vault's rent-exempt minimum

**Where:** `transfer_from_vault` ([lib.rs:500-523](../../programs/guard_perps/src/lib.rs#L500-L523))

### What's wrong
The vault is a system account with no data, whose rent-exempt minimum is about **890,880 lamports**. Solana rejects any transaction that leaves an account with a balance **between 0 and that minimum**.

A close, TP/SL, rescue or liquidation that would leave only "dust" in the vault fails, and the position can't settle until someone calls `fund_pool`. Today's cap-to-balance logic leaves exactly 0, which is allowed, so this only happens when the vault is nearly empty.

### Fix
Always keep the rent minimum in the vault:

```rust
let rent_min = Rent::get()?.minimum_balance(0);
let available = vault.lamports().saturating_sub(rent_min);
// cap payouts to `available` instead of `vault.lamports()`
```

---

## 6. Info: Rounding

No action needed. Recorded for completeness:

- `calculate_equity_usd` uses integer division, which rounds toward zero. Profits round down (favoring the pool). Losses also round toward zero, which favors the trader by **less than $0.000001**. With the 0.01 SOL minimum, this can't be exploited.
- Opening and closing at the same price rounds down twice in `usd_to_lamports`, so a round trip returns **at most** the deposit. No dust-extraction loop is possible.
- All arithmetic uses `checked_*`, values fit in their types (u64 × u64 < i128), and `entry_price > 0` is guaranteed. I found no overflow or divide-by-zero paths.

---

## Next steps

1. Fix **#1** (a one-line change on `ExecuteTpSl` and `Liquidate`).
2. Decide on the liquidation design for **#2** and **#3**.
3. Add pool-solvency checks for **#4** and the rent buffer for **#5**.
4. Upgrade LiteSVM so the tests can load SBPFv3 binaries, and add a proof-of-concept test for #1 (open → `assign` → `liquidate` must fail before the fix and succeed after).
5. Rebuild and upgrade the devnet program:

   ```bash
   cd ~/guard_perps/programs/guard_perps
   cargo build-sbf --arch v3
   cd ~/guard_perps
   solana program deploy target/deploy/guard_perps.so \
     --program-id target/deploy/guard_perps-keypair.json --url devnet
   ```
