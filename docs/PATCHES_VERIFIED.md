# Guard Perps: Patches Verified on Devnet

**Program:** [`Ae5bviJU9wabFhoaqwZjEUVjLUT1nykRDJfLahw3zibk`](https://explorer.solana.com/address/Ae5bviJU9wabFhoaqwZjEUVjLUT1nykRDJfLahw3zibk?cluster=devnet)
**Market:** [`DggnaAWuoWisbVs8zunQerfkrHqHRRayCEcuUrkVgV9M`](https://explorer.solana.com/address/DggnaAWuoWisbVs8zunQerfkrHqHRRayCEcuUrkVgV9M?cluster=devnet) · **Vault:** [`8u56328gqpQ7Y1H2gG8njBoux4jW2rsWd8EcHiRPm4zp`](https://explorer.solana.com/address/8u56328gqpQ7Y1H2gG8njBoux4jW2rsWd8EcHiRPm4zp?cluster=devnet)
**Upgrade authority:** `DCQeaVZMLGaNGDaAY3LaKy3g3KChM1PPtnYFpnXwsTyu`
**Date:** 2026-12-04
**References:** [`problem.md`](archive/problem.md) (findings) · [`solutions.md`](archive/solutions.md) (patch plan)

## Result

**All 9 checks passed** on the upgraded program. Finding #1 was first **reproduced on the unpatched program**, and the exact position it left stuck was **liquidated after the upgrade**.

| Finding | Severity | Status |
|---|---|---|
| #1 `assign` makes a position impossible to liquidate or TP/SL | High | Fixed, reproduced before and verified after |
| #2 Zero-reward liquidations | Medium | Fixed, liquidator always receives the position rent |
| #3 Liquidation penalty bypass | Medium | Fixed, self-close and deep SL both rejected |
| #4 Silent vault-capped payouts | Medium | Partly fixed, see [Known MVP trade-off](#known-mvp-trade-off-pooled-collateral-finding-4) |
| #5 Vault rent-exempt dust | Low | Fixed, rent minimum always kept in the vault |

---

## 1. Finding #1 reproduced on the unpatched program

A throwaway wallet funded with 0.015 SOL opened a 0.01 SOL 10x long, reassigned itself to the Memo program, and the price was pushed 9.5% below entry. That's liquidatable (equity is 5% of collateral, the maintenance margin is 10%). **`liquidate` was rejected:**

```
Program log: AnchorError caused by account: owner. Error Code: AccountNotSystemOwned.
Error Number: 3011. Error Message: The given account is not owned by the system program.
```

| Step | Transaction |
|---|---|
| `initialize_market` (10x max, 10% maintenance margin) | [4nF5JG…sGJ2nR](https://explorer.solana.com/tx/4nF5JGs2tQwA5YVPuEbP1Nhy47y3w9MRe1UUfjaTWQtxwSTn68Q1tgVE3DU97Toqq3S6AZ9PNZJ9tjSGpJsGJ2nR?cluster=devnet) |
| `fund_pool` 0.5 SOL | [4a7nL9…TQEfSB](https://explorer.solana.com/tx/4a7nL95PP1wattKj68wi8GmPcwKgW2fTWFiaeHMsoGxexPDm9pz66fu3AMaE9ubSvFB6MMY8MvXRdUt9mrTQEfSB?cluster=devnet) |
| Fund throwaway `5Yyx2z…` with 0.015 SOL | [5YRcp8…erQ49AW](https://explorer.solana.com/tx/5YRcp8cgLwVmjbhH8TrPW7QXs4v6WUHajfSudhgUHJczFQ2bPumyiNJCRLsZ3KCiGFXf2KJ148hzfEgHyerQ49AW?cluster=devnet) |
| `open_position` 10x long at $66.4954 | [3JzY4t…UPZT2rZa](https://explorer.solana.com/tx/3JzY4tKqdJDcaeQB3yuWPMu96dTECzdtCSu8wS9zJxcvin2vXurcjSriR2dwKJNd3nHeNvuVh5MX11ccUPZT2rZa?cluster=devnet) |
| `SystemProgram.assign` throwaway → Memo program | [4KNbBS…oNcXstcT](https://explorer.solana.com/tx/4KNbBSF5BLEVfShUd1CYw5ufryJvXxkTsTvdiywSoxw8PvpPumDMRVAK7Rvejfx528UwdHP6RVqqerWFoNcXstcT?cluster=devnet) |
| `update_price` → $60.1784 (−9.5%) | [3QHDtY…EywDqxwgBfi](https://explorer.solana.com/tx/3QHDtY6wbAkjkJFzNbVZhCHXnwVx77GHTMVgFoyrB4dhKMSunpbhxoedjk9zcEaQoCzPK6gwUw5n3EywDqxwgBfi?cluster=devnet) |
| **`liquidate` fails: `AccountNotSystemOwned` (3011)** | [4o7gDy…eupAJ](https://explorer.solana.com/tx/4o7gDyAycppxYVpx6Zni7gsUJEuzvCTPZTRG4HFGRqB7YQomCCJNrN7nfeKwTLP1aNPL1r82Uzf76kKEdgeupAJ?cluster=devnet) |
| `update_price` restored to live price | [3FG8aj…M2W2KM9p](https://explorer.solana.com/tx/3FG8ajaP93Bg2r5L9GY3kRqAetKM7UiFnzFQ42wc4MzE5Bey4CdYzMy91iAC6rAQRE9BfwMYDLqn7oDSM2W2KM9p?cluster=devnet) |

## 2. Program upgrade

Patches 1-5 were applied to [`guard_perps/src/lib.rs`](../programs/guard_perps/src/lib.rs), built with `cargo build-sbf --arch v3` (SBPFv3, 216,872 bytes), the IDL was regenerated, and the program was upgraded in place.

| Step | Transaction |
|---|---|
| Program upgrade | [394tTT…EEaDAs](https://explorer.solana.com/tx/394tTT5jDJ4BhzbgGwTwwG2dc87DD2hbgcJZEdV2EE3eoPKz2ifvC2E3qU6dkc1YxFGYQtSVzV7c2YkWfDEEaDAs?cluster=devnet) |

### What changed in `lib.rs`

| Patch | Change |
|---|---|
| 1 | `ExecuteTpSl.owner`: `SystemAccount` → `UncheckedAccount` (address still pinned by `has_one = owner`). |
| 1 + 2 | `Liquidate`: the unused `owner` account and its `has_one = owner` are **removed**. The position now closes with `close = liquidator`, so its rent is a guaranteed reward. |
| 3 | New helpers `calculate_equity_at_price` and `maintenance_threshold_usd`, shared by every risk check. `close_position` and `execute_tp_sl` now fail with `AlreadyLiquidatable` when equity ≤ maintenance. `open_position` rejects a stop-loss at or beyond the liquidation price (`InvalidTpSl`). |
| 4 + 5 | New `available_vault_lamports` (vault balance minus `Rent::get()?.minimum_balance(0)`). `close_position` / `execute_tp_sl` fail with the new **`InsufficientPoolLiquidity`** error instead of truncating. `guardian_rescue` and `liquidate` **clamp** their keeper/liquidator reward to the available amount, so neither is ever blocked. |
| n/a | `InsufficientPoolLiquidity` was added **at the end** of `PerpError` (code 6015). Codes 6000-6014 are unchanged. |

**Client-facing change:** `liquidate` now takes `market, vault, position, liquidator, system_program` (no `owner`). Bots must use the regenerated `target/idl/guard_perps.json`.

## 3. Verification on the upgraded program (`scripts/verify-devnet.ts`)

| # | Check | Result | Transactions |
|---|---|---|---|
| A1 | **Guardian rescue 10x → 5x.** 0.02 SOL long, −25% guard. Price −5% ($66.3157 → $62.9999), then `guardian_rescue`. | Leverage 10x → 5x, collateral $1.3263 → $0.6565 (equity minus 1% keeper fee), size $13.2631 → $3.2826, entry reset to $62.9999 | [open](https://explorer.solana.com/tx/3nBdwsCjJ5fUSnfcoxAb2q9UhDUWPbXQJvMJRKgccjzTXErxYLPWnAYEgww4k9t47VCmiQUH1HzEvqUUE6djkPZJ?cluster=devnet) · [price −5%](https://explorer.solana.com/tx/5wnuwr1XzWXRNo4synmdM2zPtCMpBPfV4oFdUqaYN2BK6koC1stVp83gZDsDG3DCGDcD6KQsvQfqgXpFvvS2joM6?cluster=devnet) · [rescue](https://explorer.solana.com/tx/2yuDgJ67fvzwQYs5wYY1yGXkQD2hw7dESgCbX32maBDxudCxLyUvvXXpfvhWVU8iiMZcamZ49f3uHifPqkk8SWgd?cluster=devnet) |
| A2 | Position stays open after the rescue | `5oQgcx…BFenE` still existed | n/a |
| A3 | Rescued position closes cleanly | Owner received 0.011088 SOL (payout + rent − fee) | [close](https://explorer.solana.com/tx/gmJyV8w6PiHedZqyAHUXQxd18bvkY9T64UgdNd7C6Nf2dxvFxk9ubsMXuqCWWzGABixREztmfJAV3mew6HqSbPX?cluster=devnet) |
| B | **The position stuck before the upgrade (`62DC7P…`) is now liquidatable**, even though its owner wallet is still owned by the Memo program | Liquidated at $60.1784 | [price](https://explorer.solana.com/tx/2wGncnMG8v2QPKSoEQWgHMFcL5BEa7LDvWfDbcXwJrMBtaX93MQrkkPpgmRKFSLPNtD8zenPerLwfK4bFibEqAz7?cluster=devnet) · [**liquidate**](https://explorer.solana.com/tx/5Tf2RM7U8DLi8fQJ3ErEy8GUBSkCdV2jNgzMnsnE22DWN7j9YzxfTbZjDpaea8ybmBKqcidb7uLg1TddyvMXxWbA?cluster=devnet) |
| C1 | Fresh throwaway `HhMitJ…` opens a 10x long and is reassigned to the Memo program | Owner = `MemoSq4g…` | [fund](https://explorer.solana.com/tx/2DZMWLdeCUj1jANpLey6kTKZgPkNpNKXiKkJe6Gyj67yU6QmU2fEz9JosHLvchz1Yjk4GfLrCkDbV4gQTAjrmTgZ?cluster=devnet) · [open](https://explorer.solana.com/tx/31JkrX59skXGrNiJ2thd2ZfSr415kwqvZyAJyzGeux2YoPFjk34wp3ArSXtuMXmuwd8VspGK3U2q2oedvnWV5bcS?cluster=devnet) · [assign](https://explorer.solana.com/tx/4kUZv16VPhyRkroRKD6CE5EEEboi6NswXZ8Ui6SKqPBaLNFKfZotpudqycVCfXWYPguZTModU1quSwTV6fykWDPh?cluster=devnet) · [price −9.5%](https://explorer.solana.com/tx/2HgMhQRmKYZ316ZRJe9GczCnWFus9ekaaY7Eabr3AT1SwR3VzfuZEv4WFtdgZxXJwLmZGGhfie4xeGNrNhbqJGC6?cluster=devnet) |
| C2 | **The owner cannot dodge liquidation with `close_position`** | Rejected: `AlreadyLiquidatable` (6011) | [refused close](https://explorer.solana.com/tx/5DqVPP7DrxPAJPeMomb3Jdz4mtLkoX3W6LZakwew2VBeTFf9sSXGKgB77AsTQcV1DoZuLZSAMr72sXjgn9Yvqsi5?cluster=devnet) |
| C3 | **Liquidation succeeds despite the reassigned owner wallet** | Position closed, rent + reward paid to the liquidator | [**liquidate**](https://explorer.solana.com/tx/Ye5AHvTMUSohJMa1SFtaKaZ3AtJyRcN52TdJ9ghaZHvizSPyExrQZY567bqKWCHoK7L5nFPuyDm9NMuTH9YC6WQ?cluster=devnet) |
| D | **A stop-loss beyond the liquidation price is rejected at open** (10x long, SL −15%) | Rejected: `InvalidTpSl` (6005) | [rejected open](https://explorer.solana.com/tx/2QJJkbDntAmrLFEzkPQzoeC2xypx6Zsk5NzZBGmnaRxmAeyhi7CeAUetz3JnD86u4KyZgmCX8MDAktSyU7Ao21sG?cluster=devnet) |
| E | Oracle restored to the live Pyth SOL/USD price | $66.3768 | [restore](https://explorer.solana.com/tx/HT8fpEtNp9gj1xKYtX6FEjQtF3GZkh3WujnpNy6DpEPrRQgzTVvXh1UPGdEsCGeJDAhrR4KSiRVWsEutvq1UydE?cluster=devnet) |

### Liquidation payout breakdown (from on-chain balance changes)

Both liquidations (B and C3) produced identical balance changes:

| Account | Change (lamports) |
|---|---|
| Position account (closed, rent → liquidator) | −672,075 |
| Vault (20% of the remaining $0.0332 equity → liquidator) | −110,498 |
| Liquidator (net, after the 5,000 lamport fee) | **+777,573** |

Even when equity is ≤ 0 and the 20% reward is zero, the 672,075 lamports of rent alone pays a liquidator over 100× the transaction fee.

---

## Known MVP trade-off: pooled collateral (finding #4)

Patch 4 **does not** separate the pool's solvency from traders' collateral. That's a deliberate choice, to keep the `Market` account layout unchanged for the devnet MVP.

**What is guaranteed now**
- A payout is either paid **in full** or the transaction fails with `InsufficientPoolLiquidity`. Traders are never silently short-changed.
- When a payout fails, the position **stays open** and can be closed later, after `fund_pool` tops up the vault.
- The vault never drops below its rent-exempt minimum.

**What is *not* guaranteed**
- The vault holds **every trader's collateral and the LP funds together**. `available_vault_lamports` counts all of it as payable, so a large winner can be paid out of *other traders'* collateral.
- A later trader with a perfectly healthy position can therefore hit `InsufficientPoolLiquidity` until the pool is refilled. Payouts are first come, first served.
- Nothing limits position size or open interest relative to pool liquidity.

**Before mainnet:** track `total_collateral` and open interest on `Market`, cap new positions so the worst-case payout fits within free liquidity, and only let pool funds (not other traders' collateral) back winning payouts.

---

## Notes and deviations from `solutions.md`

- **Price source.** Pyth's public Hermes HTTP endpoint now returns `401 unauthorized` without an API key. The scripts read the **same SOL/USD feed** (`ef0d8b6f…b56d`) from Pyth's sponsored on-chain `PriceUpdateV2` account `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE` instead. Before trusting a price they check the account owner (Pyth receiver `rec5EKMG…`), the feed ID, and that it's under 120 s old.
- **Rent on devnet** is lower than the classic figures in `problem.md`: 672,075 lamports for a position account and 329,600 for the empty vault. The program uses `Rent::get()`, so it follows the cluster's actual values.
- **Local tests.** `cargo test` still can't load SBPFv3 binaries (LiteSVM 0.10). Upgrading LiteSVM was skipped by decision, so verification for now is the devnet script above.
- **Throwaway wallets** `5Yyx2z…` and `HhMitJ…` are permanently owned by the Memo program. Their remaining ~0.003 SOL each can't be recovered; that was expected.
- Wallet balance used: about 0.52 SOL net (0.5 SOL pool funding + 2 × 0.015 SOL throwaways + fees + program data growth). The pool vault ended at 0.529 SOL.

## Re-running

```bash
cd ~/guard_perps
npm install
node scripts/poc-assign-prepatch.ts   # only meaningful against an unpatched build
node scripts/verify-devnet.ts         # Guardian rescue + all patch checks; restores the live price at the end
```

The main wallet must not have an open position in this market when `verify-devnet.ts` starts. Raw results, including every signature, are saved in `scripts/.results/`.
