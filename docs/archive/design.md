# GuardPerp: Frontend & Keeper Bot Design Specification

**Project:** GuardPerp: Risk-First Solana Perpetual DEX  
**Hackathon Track:** Perpetuals (Perp DEXs, Margin & Risk Engines, Liquidations & Keepers)  
**Target Environment:** Localhost (`http://localhost:3000`) connected to **Solana Devnet**

---

## 1. Deployed On-Chain References (Devnet)

- **Program ID:** `Ae5bviJU9wabFhoaqwZjEUVjLUT1nykRDJfLahw3zibk`
- **Market PDA (`["market", authority]`):** `DggnaAWuoWisbVs8zunQerfkrHqHRRayCEcuUrkVgV9M`
- **Vault PDA (`["vault", market]`):** `8u56328gqpQ7Y1H2gG8njBoux4jW2rsWd8EcHiRPm4zp`
- **Market Authority:** `DCQeaVZMLGaNGDaAY3LaKy3g3KChM1PPtnYFpnXwsTyu` (`~/.config/solana/id.json`)
- **IDL File:** `target/idl/guard_perps.json`
  - **CRITICAL IDL NOTE:** After security patches in `PATCHES_VERIFIED.md`, `liquidate` takes ONLY `[market, vault, position, liquidator, system_program]` (no `owner` account). `execute_tp_sl` still takes `owner` (`UncheckedAccount`).
- **Live Price Source (Pyth Sponsored On-Chain `PriceUpdateV2` Account on Devnet):**
  - Account Address: `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`
  - Expected Program Owner: `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1V25N3F92r9F2` (Pyth Solana Receiver)
  - Expected Feed ID: `0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d` (SOL/USD)
  - **Do NOT call `hermes.pyth.network` over HTTP** (it returns `401 Unauthorized` without an API key). Read `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE` directly via Solana Devnet RPC (`connection.getAccountInfo`).

---

## 2. Tech Stack & Package Compatibility

- **Frontend Framework:** Next.js (App Router), React, TypeScript, Tailwind CSS (`web/`)
- **Wallet Integration:**
  - `@solana/wallet-adapter-base`, `@solana/wallet-adapter-react`, `@solana/wallet-adapter-react-ui`
  - `@metamask/connect-solana` (register via `createSolanaClient` and gate `<WalletProvider>` until `ready === true`)
- **Solana / Anchor Client:**
  - Match the exact `@coral-xyz/anchor` and `@solana/web3.js` (v1) versions already working in root `package.json` (used by `scripts/verify-devnet.ts`).
- **Charting:** `lightweight-charts` (TradingView open-source) or clean custom SVG/Canvas real-time price chart with horizontal price overlay lines (Entry, Guardian Rescue, Liquidation, TP/SL).
- **Keeper Bot (`scripts/keeper.ts`):** Node.js / TypeScript (`tsx` or `ts-node` matching root `package.json`).

---

## 3. Repository Structure

```text
~/guard_perps/
├── programs/guard_perps/src/lib.rs   # Audited & patched Anchor program (deployed)
├── target/idl/guard_perps.json       # Source of truth IDL
├── scripts/
│   ├── verify-devnet.ts              # Existing Devnet test script
│   └── keeper.ts                     # NEW: Off-chain Price + Rescue/TP-SL/Liquidator Bot
└── web/                              # NEW: Next.js Frontend (localhost:3000)
    ├── src/
    │   ├── idl/guard_perps.json      # Copied from target/idl/guard_perps.json
    │   ├── lib/
    │   │   ├── constants.ts          # Program ID, Market PDA, Vault PDA, Pyth account, RPC URL
    │   │   ├── pyth.ts               # PriceUpdateV2 binary decoder + owner/feed/staleness checks
    │   │   ├── perpMath.ts           # Exact client-side PnL, Health Factor, Guard & Liq prices
    │   │   └── anchorClient.ts       # Read-only & wallet-connected Anchor Program helpers
    │   ├── components/
    │   │   ├── SolanaProvider.tsx    # MetaMask + Wallet Standard + Devnet ConnectionProvider
    │   │   ├── HeaderBar.tsx         # Nav tabs, Live Pyth SOL/USD, Vault TVL, Oracle Age, Wallet btn
    │   │   ├── PriceChart.tsx        # Real-time Pyth chart + Entry/Guard/Liq price markers
    │   │   ├── TradePanel.tsx        # Order form + Guardian Airbag presets (-25%/-50%/-75%) + Risk Preview
    │   │   ├── PositionCard.tsx      # Connected user's active Position PDA + live PnL + Close btn
    │   │   ├── KeeperRadar.tsx       # All open positions, Health Factor bars, 1-click Keeper actions
    │   │   └── DemoSimulator.tsx     # Local-dev-only Devnet pitch controls (-5%, -10%, Restore Live)
    │   ├── app/
    │   │   ├── api/demo-price/route.ts  # Local dev only (reads ~/.config/solana/id.json)
    │   │   ├── layout.tsx
    │   │   └── page.tsx
```

---

## 4. Visual & UX Design Specification

### Color Palette & Styling
- **Theme:** Sleek dark institutional DeFi terminal
- **Background:** `#0B0E14` (page), `#131823` (cards), `#1A2232` (inputs/hover), `border-slate-800`
- **Semantic Accents:**
  - **Long / Profit / Safe:** Emerald (`#10B981`)
  - **Short / Loss / Danger:** Rose (`#F43F5E`)
  - **Guardian Airbag Shield:** Cyan/Sky (`#06B6D4`) & Amber (`#F59E0B`) for warnings

### Top Header Bar (`HeaderBar.tsx`)
- Left: Brand logo **`GuardPerp`** + Devnet pill badge + Tab Switcher:
  1. **`Trade`** (Main Trading + Active Position view)
  2. **`Keeper & Risk Radar`** (Judge/Infrastructure view showing all open protocol positions & live Keeper triggers)
  3. **`Audit & Architecture`** (Clean summary of `PATCHES_VERIFIED.md` + Explorer links for judges)
- Center:
  - **Pyth Live SOL/USD** (updates every 2s)
  - **On-Chain Market Oracle** (`$XX.XX` + live countdown badge e.g. `Updated 12s ago / 300s max`, turning Amber if >180s)
  - **Vault Pool TVL** (SOL balance of `8u5632...` minus rent minimum)
- Right: **`<WalletMultiButton />`** (supports MetaMask, Phantom, Solflare)

### Tab 1: `Trade` View (2-Column Grid: 65% Left / 35% Right)

#### Left Column:
1. **`PriceChart.tsx`:**
   - Displays streaming SOL/USD ticks read from Pyth `PriceUpdateV2` (`7UVimff...`) + shows current on-chain `Market.oracle_price`.
   - Draws clean horizontal reference lines whenever a position is open (or being previewed in the Trade Panel):
     - White/Gray dashed: **Entry Price**
     - Cyan dashed: **Guardian Auto-Rescue Trigger Price**
     - Rose dashed: **Liquidation Price**
     - Green dashed (if set): **Take-Profit Price**
2. **`PositionCard.tsx`:**
   - Queries `["position", market, connectedWallet]` PDA.
   - If no position is open: clean empty state explaining *"1 active position per wallet. Try opening a 10x trade with Guardian enabled."*
   - If a position is open:
     - Badges: `LONG` / `SHORT`, Leverage (`10x` or `5x`), and Guardian status badge:
       - If `guardLossBps > 0`: **`Guardian Active (-25%)`**
       - If `rescueCount > 0`: **`Rescued (Airbag Deployed)`**
       - If neither: **`Unprotected`**
     - Metrics: Collateral (SOL & USD), Position Size (USD), Entry Price, Current Oracle Price, **Unrealized PnL ($ and % ROI)**, and a visual **Health Factor Progress Bar** (100% safe $\rightarrow$ 0% liquidation).
     - Action: **`Close Position`** button (disabled with helpful tooltip if `equity <= maintenance_threshold` since `AlreadyLiquidatable` applies, prompting Liquidation instead) + Explorer link on tx success.

#### Right Column (`TradePanel.tsx`):
1. **Side Toggle:** `Long` (Emerald) / `Short` (Rose)
2. **Collateral Input:** Amount in SOL (`>= 0.01 SOL`), quick buttons (`0.02`, `0.05`, `0.1`, `MAX` leaving gas buffer)
3. **Leverage Slider:** `1x` to `max_leverage` (`10x`), numeric display
4. **Guardian Airbag Card (Core Wedge Feature):**
   - Toggle Switch: **ON / OFF** (auto-disabled with note if `leverage === 1`, since `GuardRequiresHigherLeverage` requires `>= 2x`)
   - Preset Buttons when ON: **`-25%`** (`2500` bps) | **`-50%`** (`5000` bps) | **`-75%`** (`7500` bps) | **`Custom %`** (5%-89%)
   - Micro-copy: *"If sudden chop hits this drawdown, Keepers automatically halve your leverage instead of letting you get liquidated."*
5. **Optional TP / SL Collapsible Section:**
   - Take-Profit Price ($) and Stop-Loss Price ($), validated client-side against Entry Price and strictly safer than Liquidation Price (matching `InvalidTpSl` on-chain).
6. **Pre-Trade Live Risk Preview Box:**
   - Shows before signing:
     - **Position Size:** `$XXX.XX`
     - **Guardian Rescue Trigger:** `$XX.XX` (`Cuts leverage 10x → 5x`)
     - **Est. Liquidation Price:** `$XX.XX` (`90% margin loss`)
7. **Submit Button:** **`Open Long/Short Position`** (handles loading spinner, error toast decoding `PerpError` messages, and Solana Explorer tx link).

### Tab 2: `Keeper & Risk Radar` View (`KeeperRadar.tsx` + `DemoSimulator.tsx`)
1. **Protocol Risk Summary Cards:** Open Positions Count, Positions in Guardian Danger Zone, Liquidatable Positions, Vault Available Liquidity (SOL).
2. **All Open Positions Table (`program.account.position.all()`):**
   - Columns: Owner (short pubkey), Side & Leverage, Size USD, Entry Price, Live Equity & Health %, Guardian / TP / SL Status, **Action**.
   - **Permissionless 1-Click Keeper Buttons** (callable by ANY connected wallet, including MetaMask!):
     - **`Rescue (1% Fee)`**: highlighted whenever `maintenance < equity <= guard_threshold`
     - **`Execute TP/SL (1% Fee)`**: highlighted whenever TP or SL crossed
     - **`Liquidate (Rent + 20%)`**: highlighted whenever `equity <= maintenance_threshold`
3. **Local Devnet Demo Simulator (`DemoSimulator.tsx`, visible ONLY in `NODE_ENV === "development"`):**
   - Calls `POST /api/demo-price` (server-side Next.js route using `~/.config/solana/id.json` so MetaMask traders can test crashes during a live pitch without switching wallets!).
   - Buttons: **`Sync Live Pyth Price`**, **`Simulate -5% Drop`**, **`Simulate -10% Crash`**, **`Simulate +10% Pump`**.
   - Clear label: *"Local Devnet Pitch Simulator: triggers real on-chain `update_price` so you can watch the Keeper Bot execute `guardian_rescue` / `liquidate` live."*

---

## 5. Exact Client-Side Math Formulas (`perpMath.ts`)

All USD values on-chain use **6 decimals** (`1e6`). SOL uses **9 decimals** (`1e9` lamports).

- **Equity USD:**
  ```ts
  priceDiff = isLong ? (currentPrice - entryPrice) : (entryPrice - currentPrice);
  pnlUsd = (sizeUsd * priceDiff) / entryPrice;
  equityUsd = collateralUsd + pnlUsd;
  ```
- **Maintenance Threshold USD:**
  ```ts
  maintenanceUsd = (collateralUsd * maintenanceMarginBps) / 10000;
  ```
- **Health Factor % (0% = Liquidation, 100% = Healthy Entry):**
  ```ts
  healthPct = Math.max(0, Math.min(100,
    ((equityUsd - maintenanceUsd) / (collateralUsd - maintenanceUsd)) * 100
  ));
  ```
- **Guardian Trigger Price (Preview & Chart):**
  Let `lossRatio = guardLossBps / 10000` (e.g., `0.25` for `-25%`):
  ```ts
  guardPrice = isLong
    ? entryPrice * (1 - lossRatio / leverage)
    : entryPrice * (1 + lossRatio / leverage);
  ```
- **Liquidation Price (Preview & Chart):**
  Let `liqLossRatio = 1 - (maintenanceMarginBps / 10000)` (e.g., `0.90` for `10%` maintenance):
  ```ts
  liqPrice = isLong
    ? entryPrice * (1 - liqLossRatio / leverage)
    : entryPrice * (1 + liqLossRatio / leverage);
  ```

---

## 6. Off-Chain Keeper & Price Bot Specification (`scripts/keeper.ts`)

1. **Dependencies & Config:** Uses `~/.config/solana/id.json`, `target/idl/guard_perps.json`, Devnet RPC, and `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`.
2. **Oracle Sync Loop (with Demo-Safe Mode):**
   - Supports an optional CLI flag `--no-price-sync` (for when the user wants to use the UI Demo Simulator without the bot immediately overwriting simulated crash prices!).
   - In normal mode (`npx tsx scripts/keeper.ts`), reads Pyth `PriceUpdateV2` every 15s (verifying owner `rec5EKMG...`, feed ID, and `publish_time <= 120s`), and calls `update_price` whenever `Market.oracle_price` differs by `>= 0.1%` OR `last_updated` is older than `180s` (preventing `StalePrice` > `300s`).
3. **Position Monitoring Loop (every 3 seconds):**
   - Uses an `isRunning` mutex so loops never overlap.
   - Fetches `program.account.position.all()` + `Market` state.
   - Evaluates each position in priority order:
     1. If `equity_usd <= maintenance_threshold` $\rightarrow$ call **`liquidate`** (accounts: `market`, `vault`, `position`, `liquidator`, `systemProgram`; NO `owner`!).
     2. Else if `guard_loss_bps > 0 && rescue_count === 0 && leverage >= 2 && equity_usd <= guard_threshold` $\rightarrow$ call **`guardian_rescue`** (accounts: `market`, `vault`, `position`, `keeper`, `systemProgram`).
     3. Else if TP/SL crossed $\rightarrow$ call **`execute_tp_sl`** (accounts: `market`, `vault`, `position`, `owner: position.owner`, `keeper`, `systemProgram`).
   - Logs signature + Solana Explorer URL on every execution, and catches/logs transient RPC errors without crashing the loop.

---

## 7. End-to-End Verification Checklist Before Demo

1. `cd web && npm run build` passes with zero TypeScript or Next.js build errors.
2. Start Keeper Bot in Terminal 1 (`npx tsx scripts/keeper.ts --no-price-sync` during crash demo, or default live mode).
3. Start Frontend in Terminal 2 (`cd web && npm run dev`) and open `http://localhost:3000`.
4. Connect **MetaMask Extension** (or Phantom on Devnet) and confirm wallet address + Devnet SOL balance appear.
5. Open a `0.02 SOL` `10x` Long with **Guardian `-25%`**.
6. Click **`Simulate -5% Drop`** in the local Demo Simulator $\rightarrow$ watch `keeper.ts` (or click Rescue in Keeper Radar) execute **`guardian_rescue`** on-chain (`10x → 5x`), keeping the position alive!
7. Click **`Sync Live Pyth Price`**, verify PnL updates cleanly, and click **`Close Position`** to receive SOL back into MetaMask.