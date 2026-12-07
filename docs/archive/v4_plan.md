# GuardPerp V2 (Checkpoint v4) Implementation Plan

**Goal:** Upgrade `guard_perps` into a multi-pair (`SOL-USD`, `BTC-USD`, `ETH-USD`), fee-sustainable Perpetual DEX with a single shared SOL `GlobalVault`, unlimited non-guarded positions vs. 1 guarded position per wallet, Pyth Mainnet RPC anti-stale pricing, live offset demo mode, and an upgraded interactive candlestick chart with on-chain Risk/Guardian lines.

**Toolchain Rules (CRITICAL: DO NOT BREAK):**
- Keep existing Program ID `Ae5bviJU9wabFhoaqwZjEUVjLUT1nykRDJfLahw3zibk` (upgrade in place on Devnet; 0 open positions exist).
- Enable `features = ["init-if-needed"]` on `anchor-lang` in `programs/guard_perps/Cargo.toml`.
- Keep Anchor 1.x `.key()` style in `CpiContext::new` / `CpiContext::new_with_signer`.
- Build ONLY with `cd ~/guard_perps/programs/guard_perps && cargo build-sbf --arch v3`.
- Regenerate IDL with `anchor idl build -o target/idl/guard_perps.json` and copy to `web/src/idl/guard_perps.json`.
- Deploy upgrade with `solana program deploy target/deploy/guard_perps.so --program-id target/deploy/guard_perps-keypair.json --url devnet`.

---

## PHASE A: Smart Contract V2 Upgrade (`programs/guard_perps/src/lib.rs`)

Use **new V2 PDA seeds** so the legacy `Market` (`DggnaA...`) / `Vault` (`8u5632...`) accounts on Devnet do not collide:
- `GlobalPool`: `seeds = [b"pool_v2", authority.key().as_ref()]`
- `GlobalVault` (`SystemAccount`): `seeds = [b"vault_v2", pool.key().as_ref()]`
- `Market` (1 per pair): `seeds = [b"market_v2", pool.key().as_ref(), &feed_id]`
- `UserGuardState`: `seeds = [b"user_guard", pool.key().as_ref(), owner.key().as_ref()]`
- `Position`: `seeds = [b"position_v2", market.key().as_ref(), owner.key().as_ref(), &position_id.to_le_bytes()]`

### A.1 State Accounts
1. **`GlobalPool`:**
   - `authority: Pubkey`
   - `sol_feed_id: [u8; 32]` (SOL/USD Pyth feed ID)
   - `sol_oracle_price: u64` (6-decimal USD, used for SOL <-> USD collateral conversion across ALL pairs)
   - `sol_last_updated: i64`
   - `base_fee_bps: u16` (e.g., `10` = 0.10% of `size_usd`)
   - `borrow_rate_bps_per_hour: u16` (e.g., `2` = 0.02%/hr of `size_usd`)
   - `max_skew_fee_bps: u16` (e.g., `10` = up to +0.10% surcharge on heavy side / -0.08% discount on balancing side; floor open fee at `2` bps)
   - `total_fees_collected_usd: u64`
   - `bump: u8`, `vault_bump: u8`
2. **`Market`:**
   - `pool: Pubkey`
   - `feed_id: [u8; 32]` (Pyth feed ID for SOL-USD, BTC-USD, or ETH-USD)
   - `symbol: [u8; 16]` (e.g., `"SOL-USD"`, `"BTC-USD"`, `"ETH-USD"`)
   - `oracle_price: u64` (6-decimal USD price of this pair)
   - `last_updated: i64`
   - `max_leverage: u8`
   - `maintenance_margin_bps: u16` (e.g., `1000` = 10%)
   - `total_long_size_usd: u64`
   - `total_short_size_usd: u64`
   - `bump: u8`
3. **`UserGuardState`:**
   - `owner: Pubkey`
   - `pool: Pubkey`
   - `has_active_guard: bool` (true if user currently has an open position using Guardian)
   - `next_position_id: u64` (auto-incremented on every `open_position`)
   - `bump: u8`
4. **`Position`:**
   - Keep all existing fields (`owner`, `market`, `is_long`, `collateral_lamports`, `collateral_usd`, `size_usd`, `entry_price`, `take_profit_price`, `stop_loss_price`, `guard_loss_bps`, `leverage`, `rescue_count`, `opened_at`)
   - Add `position_id: u64`
   - Add `had_guard_slot: bool` (**CRITICAL:** set `true` if `guard_loss_bps > 0` at open; stays `true` even after `guardian_rescue` sets `guard_loss_bps = 0`, so closing/liquidating a rescued position ALWAYS resets `user_state.has_active_guard = false`!)

### A.2 Instructions & Fee / Risk Mechanics
1. **`initialize_pool(sol_feed_id, initial_sol_price, base_fee_bps, borrow_rate_bps_per_hour, max_skew_fee_bps)`**: Creates `GlobalPool` and derives `GlobalVault`.
2. **`initialize_market(feed_id, symbol, initial_price, max_leverage, maintenance_margin_bps)`**: Admin creates `Market` PDA for `SOL-USD`, `BTC-USD`, or `ETH-USD`. (If `feed_id == pool.sol_feed_id`, also refreshes `pool.sol_oracle_price`).
3. **`fund_pool(amount)`**: Transfers SOL from `funder` into `GlobalVault`.
4. **`update_price(new_price)`**: Updates `market.oracle_price` & `market.last_updated`. If `market.feed_id == pool.sol_feed_id`, **automatically updates `pool.sol_oracle_price` and `pool.sol_last_updated`** in the same call! (Also allow optional `update_sol_price(new_sol_price)` just in case).
5. **`open_position(is_long, collateral_lamports, leverage, take_profit_price, stop_loss_price, guard_loss_bps)`**:
   - Check staleness (`<= 300s`) on **both** `market.last_updated` AND `pool.sol_last_updated`.
   - `UserGuardState` (`init_if_needed`, `seeds = [b"user_guard", pool, owner]`):
     - If `guard_loss_bps > 0`: require `!user_state.has_active_guard` (new error `ActiveGuardianPositionExists`), validate `leverage >= 2` and `guard_loss_bps` range, then set `user_state.has_active_guard = true`.
     - If `guard_loss_bps == 0`: skip active guard check, so the user can open unlimited unguarded positions!
   - Derive `Position` using `user_state.next_position_id`, then increment `user_state.next_position_id += 1`.
   - Convert `collateral_lamports` to `gross_collateral_usd` using **`pool.sol_oracle_price`**.
   - **Dynamic Skew + Open Fee:**
     - Calculate `preliminary_size_usd = gross_collateral_usd * leverage`.
     - Compare `market.total_long_size_usd` vs `market.total_short_size_usd` to compute `open_fee_bps` (`base_fee_bps` +/- skew adjustment, clamped `[2, base + max_skew]`).
     - `open_fee_usd = preliminary_size_usd * open_fee_bps / 10_000`.
     - `net_collateral_usd = gross_collateral_usd - open_fee_usd` (require `net_collateral_usd > 0`).
     - `size_usd = net_collateral_usd * leverage`.
     - Add `open_fee_usd` to `pool.total_fees_collected_usd`, and add `size_usd` to `market.total_long_size_usd` (or `total_short_size_usd`).
   - Validate TP/SL against `market.oracle_price` and `maintenance_threshold`.
   - Log structured `msg!` including both `Size USD` and `Collateral Lamports`.
6. **Shared Equity + Hourly Borrow Fee Helper (`calculate_net_equity_usd`):**
   - `pnl_usd` uses **`market.oracle_price`** vs `position.entry_price`.
   - `elapsed_secs = max(0, now - position.opened_at)`.
   - `borrow_fee_usd = position.size_usd * pool.borrow_rate_bps_per_hour * elapsed_secs / (10_000 * 3600)`.
   - `net_equity_usd = collateral_usd + pnl_usd - borrow_fee_usd`.
7. **`close_position`** & **`execute_tp_sl`**:
   - Compute `net_equity_usd` (after borrow fee). Enforce `net_equity_usd > maintenance_threshold` (`AlreadyLiquidatable`).
   - Deduct `close_fee_usd = position.size_usd * pool.base_fee_bps / 10_000` from `net_equity_usd` (add to `pool.total_fees_collected_usd`).
   - Convert remaining USD equity to lamports using **`pool.sol_oracle_price`**!
   - Check `payout <= available_vault_lamports(vault)`.
   - Decrement `market.total_long_size_usd` / `total_short_size_usd` by `position.size_usd`.
   - If `position.had_guard_slot`, set `user_state.has_active_guard = false`.
   - Log `msg!` including **both USD value and lamports** for clean UI formatting.
8. **`guardian_rescue`**:
   - Compute `net_equity_usd` (after borrow fee), verify `maintenance_threshold < net_equity_usd <= guard_threshold`.
   - Deduct 1% keeper fee (clamped to `available_vault_lamports`, paid in SOL using `pool.sol_oracle_price`).
   - Halve leverage (`old_lev / 2`), reset `entry_price = market.oracle_price`, reset `opened_at = now` (so borrow fee restarts cleanly!), update `market.total_long/short_size_usd` by subtracting `(old_size - new_size)`, set `guard_loss_bps = 0`, `rescue_count += 1` (keep `had_guard_slot` unchanged!).
9. **`liquidate`**:
   - Requires `net_equity_usd <= maintenance_threshold`.
   - Drops unused `owner` account (`close = liquidator`), pays 20% of remaining equity (converted via `pool.sol_oracle_price`, clamped to `available_vault_lamports`).
   - Decrements `market.total_long/short_size_usd` by `position.size_usd`.
   - Includes `user_state` (`mut`, seeds `[b"user_guard", pool, position.owner]`) and resets `user_state.has_active_guard = false` if `position.had_guard_slot` is true!

### A.3 Audit, Deploy & Verify Phase A
1. Build with `cargo build-sbf --arch v3` and regenerate `target/idl/guard_perps.json`.
2. Run Trail of Bits `solana-vulnerability-scanner` on the updated `lib.rs` and fix any High/Medium issues before deploying.
3. Deploy upgrade to Devnet (`Ae5bviJU...`).
4. Run a setup & verification script (`scripts/setup-and-verify-v2.ts`):
   - Call `initialize_pool`, `initialize_market` for `SOL-USD`, `BTC-USD`, and `ETH-USD`, and `fund_pool` with **`2.0 SOL`** from Authority wallet (`3.89 SOL` available).
   - Verify: (a) 2+ simultaneous unguarded positions work, (b) 2nd guarded position fails with `ActiveGuardianPositionExists` until the 1st guarded position closes/rescues-then-closes, (c) BTC-USD opened with SOL collateral pays out accurate SOL PnL using `pool.sol_oracle_price`, (d) Open/Close + Borrow + Skew fees update `pool.total_fees_collected_usd`, (e) `guardian_rescue` + `liquidate` pass cleanly.

---

## PHASE B: Off-Chain & UI Upgrades (`scripts/keeper.ts` & `web/`)

### B.1 Fix #5: Anti-Stale Pyth Pricing (Read Mainnet Pyth RPC + Shared Demo Offset)
- Update `lib/pyth.ts` & `scripts/keeper.ts` to read the 3 Pyth `PriceUpdateV2` accounts (`7UVimff...`, `4cSM2e...`, `42amVS...`) from **Solana Mainnet RPC** (`https://api.mainnet-beta.solana.com`, read-only `getMultipleAccountsInfo`, which updates every ~400ms and eliminates the 134s-310s Devnet Pyth staleness bug!). Fallback to Devnet Pyth (or public spot API like Coinbase `api.coinbase.com/v2/prices/{PAIR}/spot`) if Mainnet RPC rate-limits.
- Create a shared local dev offset file `.demo-offset.json` (e.g., `{ "SOL-USD": 1.0, "BTC-USD": 1.0, "ETH-USD": 1.0, "jitter": false }`) used by both `scripts/keeper.ts` and `/api/demo-price`:
  - When the user clicks **`Simulate -5% drop`** in Demo mode, `.demo-offset.json` sets multiplier `0.95` (and optional subtle jitter).
  - `keeper.ts` continues polling live Mainnet Pyth prices every 5-10s, multiplies by `.demo-offset.json`, and pushes `update_price` to all 3 Devnet `Market` PDAs, so **the chart and on-chain oracle KEEP MOVING LIVE** around `-5%` instead of freezing!

### B.2 Fix #4: Separate `Demo` Tab in Top Navigation
- Top nav tabs: **`Trade`** | **`Keeper & Risk Radar`** | **`Demo`** *(dev mode only)* | **`Audit & Architecture`**.
- Remove `DemoSimulator` from `Keeper & Risk Radar` so the main app and Keeper Radar strictly represent real protocol behavior, while **`Demo`** provides a clean pitch control center (pair selector, Live Pyth + Offset Multiplier controls `-5% / -10% / +10% / Reset 1.00x`, and optional live micro-jitter toggle).

### B.3 Fix #6: Upgraded `lightweight-charts` Main Chart (Histories + Live Guard/Entry/TP/SL Lines)
- Set **Guard Chart (`lightweight-charts`)** as the **primary chart** (and keep TradingView `tv.js` as a secondary `"TV External"` tab for extra drawing tools).
- Fetch initial historical OHLC candles (e.g., 200 candles for `1m`, `5m`, `15m`, `1h`, `4h`) via a lightweight Next.js API route `/api/candles?pair=SOL-USD&tf=15m` (e.g., from Coinbase Exchange public candles API / CryptoCompare, with clean fallback) so the chart is **instantly full of candlesticks on page load**.
- Stream live Mainnet Pyth ticks onto the active candle and draw **all horizontal price lines (`Entry`, Cyan `Guardian Rescue`, Rose `Liquidation`, `TP`, `SL`)** directly on the candlestick chart (with timeframe switcher, Candles/Line toggle, EMA overlay toggle, and Fullscreen!).

### B.4 Fix #3 & Multi-Position / Fee UI Updates
- **Consistent Units (`$ + SOL`):** Update `activityFormat.tsx` and `lib/activity.ts` so every row in **Trades** and **Trade History** consistently formats Size/Payout as **`$XX.XX (0.XXXX SOL)`**.
- **Pair Selector (`SOL-USD`, `BTC-USD`, `ETH-USD`):** All 3 pairs are now **LIVE on Devnet**! Show each market's Skew ratio (`Long % / Short %`) and dynamic Open Fee (`e.g. 0.12%` vs `0.04%` balancing discount) in `TradePanel.tsx` Risk Preview, plus Hourly Borrow Rate (`0.02%/hr`).
- **Multi-Position Table (`BottomPanel.tsx`):** Support displaying **multiple open positions** for the connected wallet (e.g., 1 guarded position + multiple unguarded positions), with per-position Guardian status, live Borrow Fee accrued, Health bar, and individual `Close` buttons.
- **Cross / Isolated:** Keep `Isolated` active with a clear disabled `Cross (V2)` badge so users aren't confused.
- **Strict `anti-slop` Compliance:** Preserve IBM Plex Sans + IBM Plex Mono, WCAG AA contrast (>= 4.5:1), Cyan `#06B6D4` strictly for Guardian, Emerald/Rose strictly for Long/Short & PnL, zero emojis, zero em-dashes.

### B.5 Final Verification
- Run `npx tsc --noEmit` and `npm run build` in `web/`.
- Verify `scripts/keeper.ts` updates all 3 markets from Mainnet Pyth with zero stale errors.
- Run headless Chrome QA across all 4 tabs (`Trade`, `Keeper & Risk Radar`, `Demo`, `Audit`) and save final checkpoint **`v4.md`**.