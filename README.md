<p align="center">
  <img src="web/public/logo.png" alt="GuardPerp logo" width="96" />
</p>

<h1 align="center">GuardPerp: Risk-First Solana Perpetual DEX</h1>

<p align="center">
  SOL, BTC and ETH perpetuals on Solana devnet with an optional Guardian airbag that halves your leverage on-chain instead of letting the position get liquidated.
</p>

| | |
|---|---|
| **Network** | Solana devnet |
| **Program ID** | [`Ae5bviJU9wabFhoaqwZjEUVjLUT1nykRDJfLahw3zibk`](https://explorer.solana.com/address/Ae5bviJU9wabFhoaqwZjEUVjLUT1nykRDJfLahw3zibk?cluster=devnet) |
| **Program version** | V3 (`_v3` PDA seeds), upgraded in place at slot 530389196 |
| **Stack** | Anchor 1.2.2, Rust 1.89, Next.js 16, React 19, `@solana/web3.js` 1.99 |

### Live devnet accounts

| Account | Address |
|---|---|
| Pool (`pool_v3`) | [`AptxD5p31tuD1BFffxYw1tfbPvJzgR5KssvjjLP2dWs9`](https://explorer.solana.com/address/AptxD5p31tuD1BFffxYw1tfbPvJzgR5KssvjjLP2dWs9?cluster=devnet) |
| Vault (`vault_v3`) | [`DURGtRXm9xkzEE4kh18MJP1AfDGKbfNg3h122uDjLZvQ`](https://explorer.solana.com/address/DURGtRXm9xkzEE4kh18MJP1AfDGKbfNg3h122uDjLZvQ?cluster=devnet) |
| SOL-USD market | [`8oAMyk3gjCJNFmwRgZFp4MbZKqyx2GkYNMiCWJUSkQdK`](https://explorer.solana.com/address/8oAMyk3gjCJNFmwRgZFp4MbZKqyx2GkYNMiCWJUSkQdK?cluster=devnet) |
| BTC-USD market | [`8at5PPjZkEH3Q3tNDQAUuq9xYqYeqRJD6JfL6uSDKLJJ`](https://explorer.solana.com/address/8at5PPjZkEH3Q3tNDQAUuq9xYqYeqRJD6JfL6uSDKLJJ?cluster=devnet) |
| ETH-USD market | [`6PSwZQ9jG4hjHGqM2rXKakur8VAM6YR3SpVK4hwHtdUE`](https://explorer.solana.com/address/6PSwZQ9jG4hjHGqM2rXKakur8VAM6YR3SpVK4hwHtdUE?cluster=devnet) |

---

## The problem

On a perpetual DEX, a leveraged position that moves against you runs until it hits maintenance margin, and then it is liquidated: the trader loses what is left, and a liquidator takes a cut. For retail traders using high leverage, the outcome is binary. A temporary wick can erase a position that would have survived at lower leverage.

## Our wedge: the Guardian airbag

When you open a position, you can turn on the **Guardian** and pick a drawdown: **-25%**, **-50%**, **-75%**, or **Custom**. If the position's net equity falls by that much, any keeper can call `guardian_rescue`, which **halves the leverage on-chain** (for example **10x to 5x**) and keeps the position open, instead of waiting for a liquidation.

| Rule | On-chain behaviour (`lib.rs`) |
|---|---|
| Trigger | Net equity (collateral + PnL - borrow fee) at or below `collateral x (1 - drawdown)`, and still above maintenance |
| Effect | New leverage = old leverage / 2. New collateral = equity - keeper fee. New size = new collateral x new leverage. Entry resets to the current price |
| Limits | One rescue per position. Needs leverage of at least 2x. Drawdown from 5% up to the maintenance line (under 90% at the 10% maintenance margin) |
| Keeper fee | 1% of equity, clamped to what the vault can pay; the trader is charged only what the keeper actually received |
| Guarded slots | **1 guarded position per wallet** at a time. **Unguarded positions are unlimited** |

The Guardian is best-effort: a price gap that jumps straight from above the trigger to below maintenance between two price updates skips the rescue, and the position is liquidated as usual ([audit I-6](docs/audit_v2.md)).

## Why Solana

The Guardian only works if a keeper acts quickly and cheaply, on positions as small as 0.01 SOL of collateral.

- **Speed.** Solana's ~400 ms slots let the bundled keeper ([`scripts/keeper.ts`](scripts/keeper.ts)) scan every open position every **3 s** and land a rescue within seconds of the trigger.
- **Cost.** Sub-cent transaction fees mean a keeper fee of 1% of equity still pays for a rescue on a small retail position.
- **Permissionless keepers.** `guardian_rescue`, `execute_tp_sl` and `liquidate` need no owner signature, so anyone can run a keeper and earn the fee. The web app's **Keeper & Risk Radar** tab lets any connected wallet do it by hand.

---

## Architecture and economics

```
             +-------------------- GlobalPool (pool_v3) --------------------+
             |  fees, borrow rate, SOL price, global OI, locked collateral   |
             +-------------------------------+-------------------------------+
                                             |
      +--------------------+-----------------+-----------------+
      |                    |                                   |
  SOL-USD market       BTC-USD market                     ETH-USD market
  (market_v3)          (market_v3)                        (market_v3)
      |                    |                                   |
      +--------------------+------ one shared SOL vault -------+
                                   (vault_v3, SystemAccount)
```

- **3 markets, 1 vault.** SOL-USD, BTC-USD and ETH-USD share a single SOL `GlobalVault` that takes the other side of every trade (peer-to-pool).
- **Collateral** is SOL, valued in USD at open. PnL is settled in SOL at the current SOL price.
- **Prices** are pushed by the pool authority with `update_price` (the keeper reads Pyth mainnet, Pyth devnet and Hyperliquid, freshest first). Every instruction that prices a position rejects prices older than **60 s**.

| Parameter | Value |
|---|---|
| Max leverage | 10x |
| Maintenance margin | 10% of collateral (1000 bps) |
| Open fee | Base 10 bps, plus or minus a skew term of up to 10 bps: **2 to 20 bps**. Trades that rebalance the market pay less |
| Borrow fee | **2 bps per hour** on position size, charged per second |
| Close fee | **10 bps** of position size |
| TP/SL execution | 1% of the payout to the keeper |
| Liquidation | At or below maintenance; **20% of the remaining equity** to the liquidator, plus the position's rent |
| Minimum hold | Voluntary close only **15 s** after open or after a rescue. TP/SL, rescue and liquidation are never delayed |
| Global OI cap | Total open interest across **all markets** + new size must fit within **free LP** = vault value - locked trader collateral |
| Minimum collateral | 0.01 SOL |

**Instructions:** `initialize_pool`, `initialize_market`, `fund_pool`, `update_price`, `open_position`, `close_position`, `guardian_rescue`, `execute_tp_sl`, `liquidate`, `migrate_v2_to_v3` (one-shot, already run).

---

## Security audit and verification

| Review | Scope | Result |
|---|---|---|
| Trail of Bits Solana patterns (V3) | Arbitrary CPI, PDA validation, ownership checks, signer checks, sysvar spoofing, instruction introspection | **6 of 6 patterns, no findings**: 5 clear, 1 not applicable (the program never reads the instructions sysvar). Manual review plus `cargo clippy`; the `solana-lints` tooling was not run |
| V1 scan ([PATCHES_VERIFIED.md](docs/PATCHES_VERIFIED.md)) | 5 findings | 4 fixed, 1 partly fixed. **9/9** devnet checks; finding #1 reproduced before the patch and verified after |
| V2 audit ([audit_v2.md](docs/audit_v2.md)) | Full economic and state-machine review | 0 critical, 2 high, 4 medium, 6 low, 9 informational |
| V3 upgrade ([v5.md](docs/v5.md)) | Fixes for the V2 audit | **H-1, M-1, L-1, L-2 fixed; L-3 fixed for bundling; H-2 mitigated** |
| Devnet verification (`npm run verify:devnet`) | Every V3 fix plus the full position lifecycle, on-chain | **46/46** pass |
| Headless Chrome QA (`scripts/qa/browser-qa-v3.mjs`) | Real open and close signed in the browser, 15 s countdown, global-cap block, console and network | **19/19** pass |

What V3 changed:

| Finding | Fix |
|---|---|
| H-1 Stale-price latency arbitrage | Price limit cut from 300 s to **60 s**; **15 s minimum hold** before a voluntary close |
| M-1 Per-market OI cap against a vault that counted trader collateral | One **global** OI cap against vault value minus locked collateral |
| L-1 Two SOL prices could diverge | `update_sol_price` removed; only the SOL-USD market moves the pool's SOL price |
| L-2 Trader over-charged when the keeper fee was clamped | Trader pays only the fee the keeper received |
| L-3 Rescue and TP/SL bundled in one transaction | `execute_tp_sl` refuses to run in the same second as a rescue |

### Roadmap: H-2 and SPL USDC collateral (V4)

**H-2 is mitigated, not fixed.** Collateral is SOL valued in USD at open, so the vault carries SOL/USD exposure on every position. The 60 s price limit and the 15 s hold narrow the stale-SOL-price window but do not remove the exposure. The planned fix for mainnet is **SPL USDC collateral** via `anchor-spl`, which is a new account layout and therefore a `_v4` seed migration like the V2 to V3 one.

Also still open, as documented in [audit_v2.md](docs/audit_v2.md) and [v5.md](docs/v5.md): partial payouts in a thin vault (M-2), borrow accruing through oracle outages (M-3), SL-versus-liquidation drift under borrow (L-4), liquidation and bad-debt accounting (L-5), and LP withdrawals (L-6). Prices are signed by the pool authority, which is a trust assumption outside the audit's scope. Phantom, Solflare and MetaMask have not yet been click-tested by a person; the browser QA used an injected test wallet.

---

## Quick start

Everything runs in an **Ubuntu (WSL) terminal** unless marked otherwise.

### Prerequisites

| Tool | Version | Needed for |
|---|---|---|
| Node.js | 24 (for example via `nvm`) | Web app, keeper, scripts |
| Solana CLI | Configured for **devnet** | Keeper and verification |
| Rust + Anchor | Rust 1.89 (`rust-toolchain.toml`), Anchor 1.2.2 | Only to rebuild the program |

The Solana CLI may default to mainnet. Point it at devnet before running anything:

```bash
solana config set --url devnet
```

### 1. Install and configure

```bash
git clone https://github.com/FLAFAV999/guard_perps.git && cd guard_perps
npm install                       # keeper and scripts
(cd web && npm install)           # web app

cp .env.example .env.local        # RPC URLs for the scripts
cp web/.env.example web/.env.local

# The scripts load the IDL from target/, which is not committed
mkdir -p target/idl && cp web/src/idl/guard_perps.json target/idl/guard_perps.json
```

Put a devnet RPC URL (for example Helius) in both `.env.local` files. Without one, the public RPCs are used and rate-limit under keeper load. `NEXT_PUBLIC_RPC_URL` is inlined into the browser bundle, so use a domain-restricted key for any public deploy.

### 2. Run the keeper

```bash
npm run keeper
```

The keeper syncs prices for all three markets (refreshing any market that is 25 s old or has moved 0.05%) and runs rescue, TP/SL and liquidation. Price sync is signed with `~/.config/solana/id.json`, which **must be the pool authority**; the keeper actions themselves are permissionless.

### 3. Run the web app

```bash
cd web && npm run dev             # http://localhost:3000
```

Set your browser wallet to devnet. Under `npm run dev` a **Demo** tab appears that can shift oracle prices to trigger a Guardian rescue (it signs with the local authority key, so it never ships in a production build).

**Guardian demo:** open a 10x long with the Guardian on at -25%, then press -5% in the Demo tab. Within about 3 s the keeper runs `guardian_rescue` and the position goes from 10x to 5x and stays open.

### 4. Verify

```bash
cd web && npx tsc --noEmit && npm run build
npm run verify:devnet             # from the repo root: 46 on-chain checks, about 6 minutes
```

`verify:devnet` needs the pool authority key, uses about 1 SOL in throwaway wallets and sweeps it back. Stop the keeper first: the run lets prices go stale on purpose.

---

## Repository layout

| Path | Contents |
|---|---|
| [`programs/guard_perps/`](programs/guard_perps/) | Anchor program (`src/lib.rs`) and Rust tests |
| [`web/`](web/) | Next.js trading terminal: Trade, Keeper & Risk Radar, Audit & Architecture tabs |
| [`scripts/`](scripts/) | Keeper, devnet setup and verification, price sources, browser QA. Old V1 and V2 scripts are kept in `legacy-v1/` and `legacy-v2/` |
| [`docs/`](docs/) | Current checkpoint ([v5.md](docs/v5.md)), audit ([audit_v2.md](docs/audit_v2.md)), V1 patch record ([PATCHES_VERIFIED.md](docs/PATCHES_VERIFIED.md)); older checkpoints and plans in [`docs/archive/`](docs/archive/) |

GuardPerp runs on devnet only, with test SOL and no real funds.
