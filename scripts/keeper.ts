// GuardPerp V3 keeper: oracle sync for SOL/BTC/ETH + guardian rescue / TP-SL / liquidation.
//
//   node scripts/keeper.ts
//
// Every 5s it reads live prices (Pyth mainnet, then Pyth devnet, then Hyperliquid, freshest first),
// multiplies each by the demo offset in .demo-offset.json (1.00 unless the web Demo tab changed it)
// and pushes update_price for every market that drifted >= 0.05% or is >= 25s old, all in one
// transaction. V3 rejects prices older than 60s, so the 25s heartbeat keeps every market well inside
// that limit even if a tick or two fails. The SOL-USD update is the only thing that moves the pool's
// SOL collateral price (V3 removed update_sol_price).
// Uses ~/.config/solana/id.json, which must be the pool authority for price sync. Keeper actions
// (rescue, TP/SL, liquidate) are permissionless.
import {
  SystemProgram, setup, setPrices, sendTx, retry, explorerTx, usd, MAX_ORACLE_AGE_S, POSITION_ACCOUNT_SIZE, RPC_HOST,
} from "./common.ts";
import { fetchReferencePrices, readDemoOffset, type PairSymbol } from "./prices.ts";
import { MAINNET_RPC_URL, rpcHost } from "./env.ts";

const PRICE_INTERVAL_MS = 5_000;
const POSITION_INTERVAL_MS = 3_000;
const DRIFT_THRESHOLD = 0.0005; // 0.05%
const REFRESH_AGE_S = 25; // heartbeat; MAX_ORACLE_AGE_S on-chain is 60
const JITTER = 0.0008; // +-0.08% when the Demo tab turns micro-jitter on
const FAILURE_COOLDOWN_MS = 20_000;

const ctx = setup();
const { program, connection, wallet, pool, vault, markets, userStateOf } = ctx;

const time = () => new Date().toISOString().slice(11, 19);
const log = (...args: unknown[]) => console.log(time(), ...args);
const short = (k: any) => {
  const s = k.toBase58();
  return `${s.slice(0, 4)}..${s.slice(-4)}`;
};
const big = (v: any) => BigInt(v.toString());
const nowS = () => Math.floor(Date.now() / 1000);

function errorText(e: any): string {
  if (e?.error?.errorMessage) return `${e.error.errorCode?.code ?? "AnchorError"}: ${e.error.errorMessage}`;
  const logLine = (e?.logs ?? e?.transactionLogs ?? []).find((l: string) => l.includes("Error Message:"));
  if (logLine) return logLine.slice(logLine.indexOf("Error Message:") + 15);
  return String(e?.message ?? e).split("\n")[0];
}

async function fetchState(): Promise<{ pool: any; markets: any[] }> {
  const poolState = await retry<any>(() => program.account.globalPool.fetch(pool));
  const marketStates = await retry<any[]>(() => program.account.market.fetchMultiple(markets.map((m) => m.market)));
  return { pool: poolState, markets: marketStates };
}

// ---- Exact on-chain math (i128 integer division truncates toward zero, as BigInt does) ----
function netEquity(p: any, price: bigint, borrowRateBpsPerHour: number, now: number): bigint {
  const entry = big(p.entryPrice);
  const diff = p.isLong ? price - entry : entry - price;
  const pnl = (big(p.sizeUsd) * diff) / entry;
  const elapsed = BigInt(Math.max(0, now - Number(p.openedAt.toString())));
  const borrow = (big(p.sizeUsd) * BigInt(borrowRateBpsPerHour) * elapsed) / (10_000n * 3_600n);
  return big(p.collateralUsd) + pnl - borrow;
}
const maintenanceThreshold = (p: any, mmBps: number) => (big(p.collateralUsd) * BigInt(mmBps)) / 10_000n;
const guardThreshold = (p: any) => (big(p.collateralUsd) * BigInt(10_000 - p.guardLossBps)) / 10_000n;
function tpSlCrossed(p: any, price: bigint): boolean {
  const tp = big(p.takeProfitPrice);
  const sl = big(p.stopLossPrice);
  if (p.isLong) return (tp > 0n && price >= tp) || (sl > 0n && price <= sl);
  return (tp > 0n && price <= tp) || (sl > 0n && price >= sl);
}

// ---- Oracle sync loop ----
let priceRunning = false;
let priceSyncDisabled = false;
let lastSourceLine = "";

async function priceTick() {
  if (priceRunning || priceSyncDisabled) return;
  priceRunning = true;
  try {
    const [state, quotes] = await Promise.all([fetchState(), fetchReferencePrices()]);
    if (!state.pool.authority.equals(wallet.publicKey)) {
      priceSyncDisabled = true;
      log(`price sync disabled: keeper wallet ${short(wallet.publicKey)} is not the pool authority ${short(state.pool.authority)}`);
      return;
    }
    const offset = readDemoOffset();
    const sourceLine = markets.map((m) => `${m.symbol} ${quotes[m.symbol]?.source ?? "none"}`).join(", ");
    if (sourceLine !== lastSourceLine) {
      log(`sources: ${sourceLine}`);
      lastSourceLine = sourceLine;
    }

    const updates: { market: any; price: number; symbol: PairSymbol; from: number; reason: string }[] = [];
    markets.forEach((m, i) => {
      const q = quotes[m.symbol];
      const onchain = state.markets[i];
      if (!q || !onchain) return;
      const jitter = offset.jitter ? 1 + (Math.random() * 2 - 1) * JITTER : 1;
      const target = Math.round(q.price * offset[m.symbol] * jitter);
      const current = Number(onchain.oraclePrice.toString());
      const drift = Math.abs(target - current) / current;
      const age = nowS() - Number(onchain.lastUpdated.toString());
      if (drift >= DRIFT_THRESHOLD || age >= REFRESH_AGE_S) {
        const reason = drift >= DRIFT_THRESHOLD ? `drift ${(drift * 100).toFixed(3)}%` : `age ${age}s`;
        updates.push({ market: m.market, price: target, symbol: m.symbol, from: current, reason });
      }
    });
    for (const m of markets) if (!quotes[m.symbol]) log(`${m.symbol}: every price source failed this tick`);
    if (updates.length === 0) return;

    const sig = await setPrices(ctx, updates);
    const offsets = updates.map((u) => (offset[u.symbol] !== 1 ? ` x${offset[u.symbol].toFixed(2)}` : "")).join("");
    log(`update_price ${updates.map((u) => `${u.symbol} ${usd(u.from)} -> ${usd(u.price)} (${u.reason})`).join("; ")}${offsets ? ` demo offset${offsets}` : ""}  ${explorerTx(sig)}`);
  } catch (e) {
    log("price sync error:", errorText(e));
  } finally {
    priceRunning = false;
  }
}

// ---- Position monitoring loop ----
let positionsRunning = false;
const cooldownUntil = new Map<string, number>();
let lastStaleWarning = 0;

async function act(label: string, position: any, builder: any) {
  try {
    const sig = await sendTx(ctx, await builder.transaction());
    log(`${label} ${short(position)}  ${explorerTx(sig)}`);
  } catch (e) {
    cooldownUntil.set(position.toBase58(), Date.now() + FAILURE_COOLDOWN_MS);
    log(`${label} ${short(position)} failed: ${errorText(e)} (retry in ${FAILURE_COOLDOWN_MS / 1000}s)`);
  }
}

async function positionsTick() {
  if (positionsRunning) return;
  positionsRunning = true;
  try {
    const [state, positions] = await Promise.all([
      fetchState(),
      retry<any[]>(() => program.account.position.all([{ dataSize: POSITION_ACCOUNT_SIZE }])),
    ]);
    const now = nowS();
    const solAge = now - Number(state.pool.solLastUpdated.toString());
    const rate = Number(state.pool.borrowRateBpsPerHour);

    for (const { publicKey: position, account: p } of positions) {
      if ((cooldownUntil.get(position.toBase58()) ?? 0) > Date.now()) continue;
      const i = markets.findIndex((m) => m.market.equals(p.market));
      if (i < 0) continue; // a market from another pool
      const m = state.markets[i];
      const age = now - Number(m.lastUpdated.toString());
      if (age > MAX_ORACLE_AGE_S || solAge > MAX_ORACLE_AGE_S) {
        if (Date.now() - lastStaleWarning > 60_000) {
          lastStaleWarning = Date.now();
          log(`${markets[i].symbol} oracle ${age}s / SOL collateral price ${solAge}s old (limit ${MAX_ORACLE_AGE_S}s): actions wait for a price update`);
        }
        continue;
      }
      const price = big(m.oraclePrice);
      const equity = netEquity(p, price, rate, now);
      const mt = maintenanceThreshold(p, m.maintenanceMarginBps);
      const accounts = { pool, market: p.market, vault, position, systemProgram: SystemProgram.programId };
      const tag = `${markets[i].symbol}#${p.positionId}`;

      if (equity <= mt) {
        log(`${tag} liquidatable: net equity ${usd(equity)} <= maintenance ${usd(mt)}`);
        await act(
          "liquidate",
          position,
          program.methods.liquidate().accountsStrict({ ...accounts, userState: userStateOf(p.owner), liquidator: wallet.publicKey }),
        );
      } else if (
        p.guardLossBps > 0 && p.rescueCount === 0 && p.leverage >= 2 && equity <= guardThreshold(p) && !tpSlCrossed(p, price)
      ) {
        // When the owner's TP/SL is already crossed it wins: their own exit, one keeper fee. Rescuing
        // first and then running the SL a few seconds later would charge two (audit L-3).
        log(`${tag} guardian zone: net equity ${usd(equity)} <= guard ${usd(guardThreshold(p))}, ${p.leverage}x`);
        await act("guardian_rescue", position, program.methods.guardianRescue().accountsStrict({ ...accounts, keeper: wallet.publicKey }));
      } else if (tpSlCrossed(p, price)) {
        log(`${tag} TP/SL crossed at ${usd(price)}`);
        await act(
          "execute_tp_sl",
          position,
          program.methods
            .executeTpSl()
            .accountsStrict({ ...accounts, userState: userStateOf(p.owner), owner: p.owner, keeper: wallet.publicKey }),
        );
      }
    }
  } catch (e) {
    log("position scan error:", errorText(e));
  } finally {
    positionsRunning = false;
  }
}

log(`GuardPerp V3 keeper | program ${ctx.programId.toBase58()} | pool ${pool.toBase58()}`);
log(`markets ${markets.map((m) => `${m.symbol} ${short(m.market)}`).join(", ")}`);
const publicRpc = RPC_HOST === "api.devnet.solana.com" || rpcHost(MAINNET_RPC_URL) === "api.mainnet-beta.solana.com";
log(`rpc devnet ${RPC_HOST} | pyth mainnet ${rpcHost(MAINNET_RPC_URL)}${publicRpc ? " (public RPCs rate-limit: set SOLANA_RPC_URL / MAINNET_RPC_URL in .env.local)" : ""}`);
log(`keeper wallet ${wallet.publicKey.toBase58()} | balance ${((await connection.getBalance(wallet.publicKey)) / 1e9).toFixed(4)} SOL`);
log(`oracle sync every ${PRICE_INTERVAL_MS / 1000}s (drift >= ${DRIFT_THRESHOLD * 100}% or age >= ${REFRESH_AGE_S}s), demo offset from .demo-offset.json`);
log(`scanning positions every ${POSITION_INTERVAL_MS / 1000}s`);

await priceTick();
setInterval(priceTick, PRICE_INTERVAL_MS);
await positionsTick();
setInterval(positionsTick, POSITION_INTERVAL_MS);

process.on("SIGINT", () => {
  log("keeper stopped");
  process.exit(0);
});
