// GuardPerp V3: devnet setup, V2 -> V3 migration and regression tests (safe to re-run).
//   Setup: initialize_pool (pool_v3), initialize_market x3 (market_v3), migrate_v2_to_v3
//   H-1  prices older than 60 s are refused; a manual close needs 15 s since open; keeper paths don't
//   M-1  one global OI cap across all markets, measured against LP capital (vault minus locked collateral)
//   L-1  update_sol_price is gone; only the SOL-USD update_price moves the pool's SOL price
//   L-2  a rescue charges the trader only the keeper fee actually paid (throwaway thin-vault pool)
//   L-3  guardian_rescue + execute_tp_sl in one transaction is refused
//   plus the V2 lifecycle: skew fee, one guarded slot, rescue 10x -> 5x, BTC paid in SOL, TP, liquidation,
//   fee counter reconciliation, and pool totals that always equal the open positions and end at 0.
// Throwaway trader wallets are funded from ~/.config/solana/id.json and swept back at the end.
//
//   node scripts/setup-and-verify-v3.ts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  BN, LAMPORTS_PER_SOL, KEYS_DIR, SystemProgram, Keypair, Transaction, POOL_PARAMS, MARKET_PARAMS, MIN_HOLD_S,
  MAX_ORACLE_AGE_S, POSITION_ACCOUNT_SIZE, web3, setup, loadKeypair, saveKeypair, saveResults, transferSol, setPrices,
  openPositionTx, sendExpectingFailure, txLogs, logField, symbolBytes, sendTx, retry, explorerTx, usd, sol, step,
  chainTime, waitForChainTime, type Ctx, type OpenArgs,
} from "./common.ts";
import { fetchReferencePrices, PAIR_INFO } from "./prices.ts";

const ctx = setup();
const { program, connection, wallet, pool, vault, marketOf, v2 } = ctx;
const SOLM = marketOf("SOL-USD").market;
const BTCM = marketOf("BTC-USD").market;
const ETHM = marketOf("ETH-USD").market;
const MAIN_MARKETS = ctx.markets.map((m) => m.market);

const results: any = {
  program: ctx.programId.toBase58(),
  pool: pool.toBase58(),
  vault: vault.toBase58(),
  markets: Object.fromEntries(ctx.markets.map((m) => [m.symbol, m.market.toBase58()])),
  v2: { pool: v2.pool.toBase58(), vault: v2.vault.toBase58() },
  checks: [],
  txs: {},
};

function check(name: string, ok: boolean, detail: string) {
  results.checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
  if (!ok) process.exitCode = 1;
}

const exists = async (addr: any) => (await retry(() => connection.getAccountInfo(addr))) !== null;
const big = (v: any) => BigInt(v.toString());
const poolStateOf = (c: Ctx): Promise<any> => retry(() => c.program.account.globalPool.fetch(c.pool));
const poolState = () => poolStateOf(ctx);
const poolFees = async () => big((await poolState()).totalFeesCollectedUsd);
const userState = (owner: any, c: Ctx = ctx): Promise<any> => retry(() => c.program.account.userGuardState.fetch(c.userStateOf(owner)));
const fetchPosition = (p: any): Promise<any> => retry(() => program.account.position.fetch(p));
const marketState = (m: any): Promise<any> => retry(() => program.account.market.fetch(m));
const marketPrice = async (m: any) => big((await marketState(m)).oraclePrice);
const balance = (k: any) => retry(() => connection.getBalance(k));
const RENT_MIN_0 = BigInt(await retry(() => connection.getMinimumBalanceForRentExemption(0)));
async function allExist(addrs: any[]) {
  for (const a of addrs) if (!(await exists(a))) return false;
  return true;
}

// ---- Keeping prices fresh (60 s limit): re-push the on-chain prices when any is 30 s old ----
type PoolScope = { c: Ctx; markets: any[]; auth: any[] };
const MAIN: PoolScope = { c: ctx, markets: MAIN_MARKETS, auth: [] };
let autoFresh = true;

async function touchPrices(s: PoolScope = MAIN) {
  const ms: any[] = await retry(() => s.c.program.account.market.fetchMultiple(s.markets));
  return setPrices(s.c, s.markets.map((m, i) => ({ market: m, price: big(ms[i].oraclePrice) })), s.auth);
}

async function ensureFresh(s: PoolScope = MAIN) {
  if (!autoFresh) return;
  const [now, p, ms] = await Promise.all([
    chainTime(s.c),
    poolStateOf(s.c),
    retry<any[]>(() => s.c.program.account.market.fetchMultiple(s.markets)),
  ]);
  const ages = [now - Number(p.solLastUpdated), ...ms.map((m: any) => now - Number(m.lastUpdated))];
  if (Math.max(...ages) >= 30) await touchPrices(s);
}

// Every fee the program logs, so the pool fee counter can be reconciled per transaction.
let feesExpected = 0n;
async function send(label: string, tx: any, signers: any[] = [], s: PoolScope = MAIN) {
  await ensureFresh(s);
  const before = s === MAIN ? await poolFees() : 0n;
  const sig = await sendTx(ctx, tx, signers);
  const logs = await txLogs(ctx, sig);
  const after = s === MAIN ? await poolFees() : 0n;
  results.txs[label] = sig;
  const logged =
    (logField(logs, "Open Fee USD") ?? 0n) + (logField(logs, "Close Fee USD") ?? 0n) + (logField(logs, "Borrow Fee USD") ?? 0n);
  if (s === MAIN) feesExpected += logged;
  console.log(`   ${label}: ${explorerTx(sig)}`);
  return { sig, logs, feeDelta: after - before, feeLogged: logged };
}

async function expectError(label: string, tx: any, signers: any[], errorNames: string | string[], s: PoolScope = MAIN) {
  await ensureFresh(s);
  const r = await sendExpectingFailure(ctx, tx, signers);
  results.txs[label] = r.sig;
  const names = Array.isArray(errorNames) ? errorNames : [errorNames];
  const hit = names.find((n) => r.logs.some((l: string) => l.includes(`Error Code: ${n}`)));
  console.log(`   ${label} (expected failure${hit ? `: ${hit}` : ""}): ${explorerTx(r.sig)}`);
  if (!hit) console.log(r.logs.filter((l: string) => /Error|failed/.test(l)).join("\n"));
  return r.err !== null && hit !== undefined;
}

async function open(label: string, owner: any, market: any, a: OpenArgs, s: PoolScope = MAIN) {
  const { tx, id, position } = await openPositionTx(s.c, owner.publicKey, market, a);
  const r = await send(label, tx, [owner], s);
  return { ...r, id, position };
}

const accounts = (market: any, c: Ctx = ctx) => ({ pool: c.pool, market, vault: c.vault, systemProgram: SystemProgram.programId });

function closeTx(owner: any, market: any, position: any, c: Ctx = ctx) {
  return c.program.methods
    .closePosition()
    .accountsStrict({ ...accounts(market, c), position, userState: c.userStateOf(owner.publicKey), owner: owner.publicKey })
    .transaction();
}
function rescueIx(market: any, position: any, c: Ctx = ctx) {
  return c.program.methods.guardianRescue().accountsStrict({ ...accounts(market, c), position, keeper: wallet.publicKey });
}
function tpSlIx(market: any, position: any, owner: any, c: Ctx = ctx) {
  return c.program.methods
    .executeTpSl()
    .accountsStrict({ ...accounts(market, c), position, userState: c.userStateOf(owner), owner, keeper: wallet.publicKey });
}
function liquidateIx(market: any, position: any, owner: any, c: Ctx = ctx) {
  return c.program.methods
    .liquidate()
    .accountsStrict({ ...accounts(market, c), position, userState: c.userStateOf(owner), liquidator: wallet.publicKey });
}

/** Waits (on the cluster clock) until a manual close of `position` clears MIN_HOLD_SECONDS. */
async function waitHold(position: any) {
  const p = await fetchPosition(position);
  await waitForChainTime(ctx, Number(p.openedAt) + MIN_HOLD_S + 1);
}

/** Pool totals must equal the sums over its open positions (getProgramAccounts by market). */
async function checkTotals(label: string, s: PoolScope = MAIN, expectZero = false) {
  const p = await poolStateOf(s.c);
  let size = 0n;
  let coll = 0n;
  let n = 0;
  for (const m of s.markets) {
    const ps: any[] = await retry(() =>
      s.c.program.account.position.all([{ dataSize: POSITION_ACCOUNT_SIZE }, { memcmp: { offset: 40, bytes: m.toBase58() } }]),
    );
    for (const { account } of ps) {
      size += big(account.sizeUsd);
      coll += big(account.collateralUsd);
      n++;
    }
  }
  const oi = big(p.totalOpenInterestUsd);
  const locked = big(p.totalLockedCollateralUsd);
  const ok = oi === size && locked === coll && (!expectZero || (oi === 0n && locked === 0n && n === 0));
  check(
    `Pool totals match open positions (${label})`,
    ok,
    `total_open_interest_usd ${usd(oi)} vs sum ${usd(size)}, total_locked_collateral_usd ${usd(locked)} vs sum ${usd(coll)}, ${n} open`,
  );
}

function trader(name: string) {
  const file = path.join(KEYS_DIR, `v3-${name}.json`);
  if (fs.existsSync(file)) return loadKeypair(file);
  const kp = Keypair.generate();
  saveKeypair(file, kp);
  return kp;
}

const feedBytes = (hex: string) => Array.from(Buffer.from(hex, "hex"));
const anchorDisc = (name: string) => crypto.createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);

/** Exact program math for an open into a market: returns size_usd and collateral_usd. */
function predictOpen(lamports: bigint, solPrice: bigint, lev: bigint, feeBps: bigint) {
  const gross = (lamports * solPrice) / 1_000_000_000n;
  const fee = (gross * lev * feeBps) / 10_000n;
  const net = gross - fee;
  return { size: net * lev, collateral: net };
}
/** Collateral lamports whose open lands near `targetSize` (empty market: fee = base + max skew). */
function lamportsForSize(targetSize: bigint, solPrice: bigint, lev: bigint, feeBps: bigint) {
  const gross = (targetSize * 10_000n) / (lev * (10_000n - lev * feeBps));
  return (gross * 1_000_000_000n) / solPrice + 1n;
}

// =============================================================================================
step("Setup: live prices, pool_v3, market_v3 x3");
const live = await fetchReferencePrices();
for (const p of PAIR_INFO) {
  const q = live[p.symbol];
  if (!q) throw new Error(`no live price for ${p.symbol}`);
  console.log(`${p.symbol} ${usd(q.price)} from ${q.source}${q.ageS === null ? "" : ` (${q.ageS}s old)`}`);
}
results.livePricesStart = live;

if (!(await exists(pool))) {
  const sig = await program.methods
    .initializePool(feedBytes(PAIR_INFO[0].feedId), new BN(live["SOL-USD"]!.price), POOL_PARAMS.baseFeeBps, POOL_PARAMS.borrowRateBpsPerHour, POOL_PARAMS.maxSkewFeeBps)
    .accountsStrict({ pool, vault, authority: wallet.publicKey, systemProgram: SystemProgram.programId })
    .transaction().then((tx: any) => sendTx(ctx, tx));
  results.txs.initializePool = sig;
  console.log("initialize_pool (pool_v3)", explorerTx(sig));
}
for (const m of ctx.markets) {
  if (await exists(m.market)) continue;
  const sig = await program.methods
    .initializeMarket(feedBytes(m.feedId), symbolBytes(m.symbol), new BN(live[m.symbol]!.price), MARKET_PARAMS.maxLeverage, MARKET_PARAMS.maintenanceMarginBps)
    .accountsStrict({ pool, market: m.market, authority: wallet.publicKey, systemProgram: SystemProgram.programId })
    .transaction().then((tx: any) => sendTx(ctx, tx));
  results.txs[`initializeMarket ${m.symbol}`] = sig;
  console.log(`initialize_market ${m.symbol} (market_v3)`, explorerTx(sig));
}
results.txs.pricesLive = await setPrices(ctx, ctx.markets.map((m) => ({ market: m.market, price: live[m.symbol]!.price })));
const ps = await poolState();
check(
  "Pool V3 + 3 markets live",
  big(ps.solOraclePrice) === BigInt(live["SOL-USD"]!.price) && (await allExist(MAIN_MARKETS)),
  `pool_v3 ${pool.toBase58()}, vault_v3 ${vault.toBase58()}, fees ${ps.baseFeeBps} bps base / ${ps.borrowRateBpsPerHour} bps per hour / ${ps.maxSkewFeeBps} bps max skew`,
);

// =============================================================================================
step("Migration: migrate_v2_to_v3 (vault_v2 SOL -> vault_v3, close pool_v2 + market_v2 x3)");
const v2MarketList = PAIR_INFO.map((p) => v2.markets[p.symbol]);
const migrateTx = () =>
  program.methods
    .migrateV2ToV3(...PAIR_INFO.map((p) => feedBytes(p.feedId)))
    .accountsStrict({
      pool, vault, poolV2: v2.pool, vaultV2: v2.vault,
      marketV2Sol: v2.markets["SOL-USD"], marketV2Btc: v2.markets["BTC-USD"], marketV2Eth: v2.markets["ETH-USD"],
      authority: wallet.publicKey, systemProgram: SystemProgram.programId,
    })
    .transaction();
if (await exists(v2.pool)) {
  let v2Positions = 0;
  for (const m of v2MarketList) {
    const ps = await retry(() =>
      connection.getProgramAccounts(ctx.programId, { filters: [{ dataSize: POSITION_ACCOUNT_SIZE }, { memcmp: { offset: 40, bytes: m.toBase58() } }] }),
    );
    v2Positions += ps.length;
  }
  check("Zero open V2 positions before migrating", v2Positions === 0, `${v2Positions} position_v2 accounts on the 3 V2 markets`);
  if (v2Positions > 0) throw new Error("V2 positions are still open; refusing to migrate");
  const v2Amount = await balance(v2.vault);
  const v3Before = await balance(vault);
  const rentV2 = (await balance(v2.pool)) + (await Promise.all(v2MarketList.map(balance))).reduce((a, b) => a + b, 0);
  const authBefore = await balance(wallet.publicKey);
  const sig = await sendTx(ctx, await migrateTx());
  results.txs.migrateV2ToV3 = sig;
  const logs = await txLogs(ctx, sig);
  const fee = (await retry(() => connection.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })))?.meta?.fee ?? 0;
  const v3After = await balance(vault);
  const closed = !(await exists(v2.pool)) && !(await exists(v2.vault)) && !(await Promise.all(v2MarketList.map(exists))).some(Boolean);
  results.migration = { v2Amount, v3Before, v3After, rentReturned: rentV2, sig };
  saveResults("migrate-v2-to-v3", results.migration); // one-shot: later runs report it from this file
  check(
    "V2 vault SOL migrated into vault_v3",
    v3After - v3Before === v2Amount && v2Amount > 0 && logField(logs, "Vault Amount") === BigInt(v2Amount),
    `${sol(v2Amount)} moved from ${v2.vault.toBase58()} to ${vault.toBase58()} (vault_v3 now ${sol(v3After)}): ${explorerTx(sig)}`,
  );
  check(
    "pool_v2 + 3 market_v2 closed, rent to authority",
    closed && (await balance(wallet.publicKey)) - authBefore === rentV2 - fee && logField(logs, "Rent Returned") === BigInt(rentV2),
    `${sol(rentV2)} rent returned, vault_v2 emptied`,
  );
} else {
  const file = path.join(import.meta.dirname, ".results", "migrate-v2-to-v3.json");
  results.migration = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  console.log(`pool_v2 already closed: migrated in an earlier run${results.migration ? ` (${explorerTx(results.migration.sig)})` : ""}`);
  check(
    "V2 accounts gone (migrated earlier)",
    !(await exists(v2.pool)) && !(await exists(v2.vault)) && !(await Promise.all(v2MarketList.map(exists))).some(Boolean),
    results.migration ? `${sol(results.migration.v2Amount)} moved into vault_v3` : "pool_v2, vault_v2 and the 3 market_v2 accounts no longer exist",
  );
}
check(
  "Second migration refused",
  await expectError("migrate_v2_to_v3 replay (refused)", await migrateTx(), [], ["ConstraintOwner", "AccountNotInitialized"]),
  "pool_v2 is no longer program-owned",
);

// =============================================================================================
step("L-1: one source of truth for the SOL price");
const idl = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "target", "idl", "guard_perps.json"), "utf8"));
const legacyIx = new web3.TransactionInstruction({
  programId: ctx.programId,
  keys: [
    { pubkey: pool, isSigner: false, isWritable: true },
    { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
  ],
  data: Buffer.concat([anchorDisc("update_sol_price"), new BN(1_000_000).toArrayLike(Buffer, "le", 8)]),
});
check(
  "L-1 update_sol_price removed",
  !idl.instructions.some((i: any) => i.name === "update_sol_price") &&
    (await expectError("update_sol_price (removed)", new Transaction().add(legacyIx), [], "InstructionFallbackNotFound")),
  "absent from the IDL; the old instruction discriminator is rejected on-chain",
);
const solBefore = big((await poolState()).solOraclePrice);
const btcNow = await marketPrice(BTCM);
await setPrices(ctx, [{ market: BTCM, price: btcNow + 1n }]);
const afterBtc = await poolState();
const solNow0 = await marketPrice(SOLM);
await setPrices(ctx, [{ market: SOLM, price: solNow0 + 1n }]);
const [afterSol, solMkt] = [await poolState(), await marketState(SOLM)];
check(
  "L-1 SOL price moves only with the SOL-USD market",
  big(afterBtc.solOraclePrice) === solBefore &&
    big(afterSol.solOraclePrice) === big(solMkt.oraclePrice) &&
    big(afterSol.solLastUpdated) === big(solMkt.lastUpdated),
  `BTC update left pool SOL at ${usd(solBefore)}; SOL-USD update set pool SOL = market = ${usd(solMkt.oraclePrice)} at the same timestamp`,
);

// =============================================================================================
step("Traders and cleanup");
const A = trader("traderA");
const B = trader("traderB");
const C = trader("traderC");
for (const [kp, want] of [[A, 0.25], [B, 0.25], [C, 0.6]] as const) {
  const bal = await balance(kp.publicKey);
  if (bal < want * 0.8 * LAMPORTS_PER_SOL) await transferSol(ctx, kp.publicKey, Math.round(want * LAMPORTS_PER_SOL) - bal);
}
results.traders = { A: A.publicKey.toBase58(), B: B.publicKey.toBase58(), C: C.publicKey.toBase58() };

// A re-run starts clean: close (or liquidate) whatever an interrupted earlier run left open.
for (const kp of [A, B, C]) {
  for (const m of MAIN_MARKETS) {
    const ps: any[] = await retry(() =>
      program.account.position.all([
        { dataSize: POSITION_ACCOUNT_SIZE },
        { memcmp: { offset: 8, bytes: kp.publicKey.toBase58() } },
        { memcmp: { offset: 40, bytes: m.toBase58() } },
      ]),
    );
    for (const { publicKey: position } of ps) {
      await waitHold(position);
      try {
        await send(`cleanup close ${position.toBase58()}`, await closeTx(kp, m, position), [kp]);
      } catch {
        await send(`cleanup liquidate ${position.toBase58()}`, await liquidateIx(m, position, kp.publicKey).transaction());
      }
    }
  }
}
await checkTotals("start", MAIN, true);
const feesStart = await poolFees();
feesExpected = 0n; // reconcile only this run's test transactions, not the cleanup above

// =============================================================================================
step("H-1: prices older than 60 s are refused");
await touchPrices();
autoFresh = false;
const staleFrom = Math.max(...(await Promise.all(MAIN_MARKETS.map(marketState))).map((m: any) => Number(m.lastUpdated)));
console.log(`waiting for every price to pass ${MAX_ORACLE_AGE_S} s on the cluster clock...`);
await waitForChainTime(ctx, staleFrom + MAX_ORACLE_AGE_S + 2);
await setPrices(ctx, [{ market: BTCM, price: await marketPrice(BTCM) }]); // BTC fresh, SOL collateral price stale
const staleBtc = await openPositionTx(ctx, A.publicKey, BTCM, { isLong: true, collateralLamports: 20_000_000, leverage: 2 });
check(
  "H-1 stale SOL collateral price (> 60 s) refused",
  await expectError("open BTC with SOL price > 60 s old (refused)", staleBtc.tx, [A], "StaleSolPrice"),
  "StaleSolPrice",
);
const staleEth = await openPositionTx(ctx, A.publicKey, ETHM, { isLong: true, collateralLamports: 20_000_000, leverage: 2 });
check(
  "H-1 stale pair price (> 60 s) refused",
  await expectError("open ETH with ETH price > 60 s old (refused)", staleEth.tx, [A], "StalePrice"),
  "StalePrice",
);
autoFresh = true;

step("H-1: 15 s minimum hold on manual close");
await touchPrices();
const h0 = await open("A open SOL long 2x (min-hold test)", A, SOLM, { isLong: true, collateralLamports: 20_000_000, leverage: 2 });
const early = await closeTx(A, SOLM, h0.position);
check(
  "H-1 close within 15 s refused",
  await expectError("close A min-hold position immediately (refused)", early, [A], "MinHoldTimeNotMet"),
  "MinHoldTimeNotMet",
);
await waitHold(h0.position);
const openedAt = Number((await fetchPosition(h0.position)).openedAt);
const hc = await send("close A min-hold position after 15 s", await closeTx(A, SOLM, h0.position), [A]);
const closeTime = (await retry(() => connection.getTransaction(hc.sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })))?.blockTime ?? 0;
check(
  "H-1 close after >= 15 s succeeds",
  !(await exists(h0.position)) && closeTime - openedAt >= MIN_HOLD_S,
  `held ${closeTime - openedAt} s`,
);

// =============================================================================================
step("M-1: one global OI cap against LP capital");
await touchPrices();
async function capState() {
  const p = await poolState();
  const solPx = big(p.solOraclePrice);
  const vaultValue = ((BigInt(await balance(vault)) - RENT_MIN_0) * solPx) / 1_000_000_000n;
  const locked = big(p.totalLockedCollateralUsd);
  const oi = big(p.totalOpenInterestUsd);
  const freeLp = vaultValue - locked;
  return { solPx, vaultValue, locked, oi, freeLp, remaining: freeLp - oi };
}
const cap0 = await capState();
console.log(`vault ${usd(cap0.vaultValue)}, locked ${usd(cap0.locked)}, free LP ${usd(cap0.freeLp)}, OI ${usd(cap0.oi)}`);
const target = (cap0.remaining * 35n) / 100n;
const m0 = await open("C open SOL long 10x (~35% of the global cap)", C, SOLM, {
  isLong: true, collateralLamports: Number(lamportsForSize(target, cap0.solPx, 10n, 20n)), leverage: 10,
});
const m1 = await open("C open BTC short 10x (~35% of the global cap)", C, BTCM, {
  isLong: false, collateralLamports: Number(lamportsForSize(target, cap0.solPx, 10n, 20n)), leverage: 10,
});
await checkTotals("after SOL + BTC opens");
const cap1 = await capState();
const ethOi = await marketState(ETHM);
// Size between the global remaining capacity and remaining + locked collateral: V2's rules (per market,
// vault including trader collateral) would accept it; V3 must refuse it.
const failLamports = lamportsForSize(cap1.remaining + cap1.locked / 2n, cap1.solPx, 10n, 20n);
const failPred = predictOpen(failLamports, cap1.solPx, 10n, 20n);
const v2WouldAllow = big(ethOi.totalLongSizeUsd) + big(ethOi.totalShortSizeUsd) + failPred.size <= cap1.vaultValue;
const overCap = await openPositionTx(ctx, C.publicKey, ETHM, { isLong: true, collateralLamports: Number(failLamports), leverage: 10 });
const refused = await expectError("C open ETH 10x over the global cap (refused)", overCap.tx, [C], "OpenInterestCapExceeded");
check(
  "M-1 global cap spans markets: an empty ETH market cannot add capacity",
  refused && failPred.size > cap1.remaining && v2WouldAllow,
  `ETH order ${usd(failPred.size)} > remaining ${usd(cap1.remaining)} (free LP ${usd(cap1.freeLp)} - OI ${usd(cap1.oi)}); ETH's own OI is 0 and the V2 per-market rule would have allowed it`,
);
check(
  "M-1 locked trader collateral is not LP capital",
  refused && failPred.size <= cap1.remaining + cap1.locked,
  `the order fits only if the ${usd(cap1.locked)} of locked collateral counted as LP liquidity`,
);
const okLamports = lamportsForSize((cap1.remaining * 80n) / 100n, cap1.solPx, 10n, 20n);
const m2 = await open("C open ETH 10x within the remaining cap", C, ETHM, { isLong: true, collateralLamports: Number(okLamports), leverage: 10 });
const cap2 = await capState();
check(
  "M-1 orders inside the remaining cap still open",
  await exists(m2.position),
  `global OI now ${usd(cap2.oi)} of free LP ${usd(cap2.freeLp)} (${((Number(cap2.oi) / Number(cap2.freeLp)) * 100).toFixed(1)}%)`,
);
await checkTotals("3 markets near the cap");
for (const [label, m, p] of [["SOL", SOLM, m0.position], ["BTC", BTCM, m1.position], ["ETH", ETHM, m2.position]] as const) {
  await waitHold(p);
  await send(`close C ${label} (M-1)`, await closeTx(C, m, p), [C]);
}
await checkTotals("M-1 positions closed");

// =============================================================================================
step("Skew fee, several positions, one guarded slot");
await touchPrices();
const a0 = await open("A open SOL long 5x unguarded", A, SOLM, { isLong: true, collateralLamports: 20_000_000, leverage: 5 });
const a1 = await open("A open SOL short 3x unguarded", A, SOLM, { isLong: false, collateralLamports: 20_000_000, leverage: 3 });
const fee0 = Number(logField(a0.logs, "Fee"));
const fee1 = Number(logField(a1.logs, "Fee"));
check(
  "Skew fee: heavy side pays more, balancing side less",
  fee0 > POOL_PARAMS.baseFeeBps && fee1 < POOL_PARAMS.baseFeeBps && fee1 >= 2,
  `first long into an empty book ${fee0} bps; the smaller short that rebalances it ${fee1} bps (base ${POOL_PARAMS.baseFeeBps})`,
);
check(
  "Open fees reach the pool counter",
  a0.feeDelta === a0.feeLogged && a1.feeDelta === a1.feeLogged && a0.feeDelta > 0n,
  `${usd(a0.feeDelta)} + ${usd(a1.feeDelta)}`,
);
const a2 = await open("A open SOL long 10x guard -25%", A, SOLM, { isLong: true, collateralLamports: 30_000_000, leverage: 10, guardBps: 2500 });
const a3 = await open("A open ETH long 2x unguarded", A, ETHM, { isLong: true, collateralLamports: 20_000_000, leverage: 2 });
check(
  "Several positions open at once",
  (await allExist([a0, a1, a2, a3].map((p) => p.position))) && new Set([a0.id, a1.id, a2.id, a3.id]).size === 4,
  `ids ${[a0.id, a1.id, a2.id, a3.id].join(", ")} open (3 unguarded, 1 guarded)`,
);
check("Guard slot taken", (await userState(A.publicKey)).hasActiveGuard === true, "user_state.has_active_guard = true");
const second = await openPositionTx(ctx, A.publicKey, ETHM, { isLong: true, collateralLamports: 20_000_000, leverage: 10, guardBps: 2500 });
check(
  "2nd guarded position refused",
  await expectError("A 2nd guarded open (refused)", second.tx, [A], "ActiveGuardianPositionExists"),
  "ActiveGuardianPositionExists",
);
await checkTotals("4 positions open");

// =============================================================================================
step("Guardian rescue 10x -> 5x, with the L-2 fee rule (vault has plenty)");
const p2 = await fetchPosition(a2.position);
const dropPrice = (big(p2.entryPrice) * 95n) / 100n;
await touchPrices();
results.txs.solDrop5 = await setPrices(ctx, [{ market: SOLM, price: dropPrice }]);
console.log("SOL -5% ->", usd(dropPrice));
const rescue = await send("guardian_rescue A guarded", await rescueIx(SOLM, a2.position).transaction());
const r2 = await fetchPosition(a2.position);
check(
  "Guardian rescue 10x -> 5x",
  p2.leverage === 10 && r2.leverage === 5 && r2.rescueCount === 1 && r2.guardLossBps === 0 && r2.hadGuardSlot === true,
  `collateral ${usd(p2.collateralUsd)} -> ${usd(r2.collateralUsd)}, size ${usd(p2.sizeUsd)} -> ${usd(r2.sizeUsd)}, entry reset to ${usd(r2.entryPrice)}`,
);
{
  const equity = logField(rescue.logs, "Net Equity USD")!;
  const lamports = logField(rescue.logs, "Keeper Fee")!;
  const feeUsd = logField(rescue.logs, "Keeper Fee USD")!;
  const px = logField(rescue.logs, "SOL Price")!;
  const full = equity / 100n;
  check(
    "L-2 rescue charges exactly the keeper fee paid",
    big(r2.collateralUsd) === equity - feeUsd &&
      lamports === (full * 1_000_000_000n) / px &&
      feeUsd === (lamports * px) / 1_000_000_000n &&
      feeUsd <= full,
    `equity ${usd(equity)}, keeper paid ${sol(lamports)} = ${usd(feeUsd)} (1% = ${usd(full)}), new collateral ${usd(r2.collateralUsd)}`,
  );
}
await checkTotals("after rescue (resized position)");
const third = await openPositionTx(ctx, A.publicKey, ETHM, { isLong: true, collateralLamports: 20_000_000, leverage: 10, guardBps: 2500 });
check(
  "Still refused while the rescued position is open",
  await expectError("A guarded open while rescued one is open (refused)", third.tx, [A], "ActiveGuardianPositionExists"),
  "had_guard_slot survives the rescue",
);
const earlyRescued = await closeTx(A, SOLM, a2.position);
check(
  "H-1 min hold restarts at the rescue",
  await expectError("close rescued position right after rescue (refused)", earlyRescued, [A], "MinHoldTimeNotMet"),
  "the rescue resets opened_at, so the manual close waits 15 s again",
);
await waitHold(a2.position);
const c2 = await send("close A rescued", await closeTx(A, SOLM, a2.position), [A]);
check(
  "Close + borrow fees reach the pool counter",
  c2.feeDelta === c2.feeLogged && (logField(c2.logs, "Close Fee USD") ?? 0n) > 0n,
  `close fee ${usd(logField(c2.logs, "Close Fee USD"))}, borrow fee ${usd(logField(c2.logs, "Borrow Fee USD"))}`,
);
check("Slot freed by closing the rescued position", (await userState(A.publicKey)).hasActiveGuard === false, "has_active_guard = false");
const a4 = await open("A open ETH long 10x guard -50% (slot free again)", A, ETHM, { isLong: true, collateralLamports: 20_000_000, leverage: 10, guardBps: 5000 });
check("Guarded open succeeds after the close", (await exists(a4.position)) && (await userState(A.publicKey)).hasActiveGuard, `id ${a4.id}`);
await waitHold(a4.position);
await send("close A ETH guarded", await closeTx(A, ETHM, a4.position), [A]);

// =============================================================================================
step("L-3: rescue + TP/SL in one transaction is refused");
await touchPrices();
const solL3 = await marketPrice(SOLM);
const b3 = await open("B open SOL long 10x guard -25% SL -4%", B, SOLM, {
  isLong: true, collateralLamports: 30_000_000, leverage: 10, guardBps: 2500, sl: Number((solL3 * 96n) / 100n),
});
results.txs.solDropL3 = await setPrices(ctx, [{ market: SOLM, price: (solL3 * 95n) / 100n }]);
const bundle = new Transaction()
  .add(await rescueIx(SOLM, b3.position).instruction())
  .add(await tpSlIx(SOLM, b3.position, B.publicKey).instruction());
check(
  "L-3 bundled rescue + SL refused",
  (await expectError("guardian_rescue + execute_tp_sl bundled (refused)", bundle, [], "CannotExecuteSameSecondAsRescue")) &&
    (await fetchPosition(b3.position)).rescueCount === 0,
  "CannotExecuteSameSecondAsRescue; the whole transaction reverted, position untouched",
);
await send("guardian_rescue B (alone)", await rescueIx(SOLM, b3.position).transaction());
const rescuedAt = Number((await fetchPosition(b3.position)).openedAt);
await waitForChainTime(ctx, rescuedAt + 2);
await send("execute_tp_sl B in a later second", await tpSlIx(SOLM, b3.position, B.publicKey).transaction());
check(
  "L-3 SL still executes in a later second",
  !(await exists(b3.position)) && (await userState(B.publicKey)).hasActiveGuard === false,
  "the SL closed the rescued position once the rescue's second had passed; guard slot freed",
);
await checkTotals("after L-3");

// =============================================================================================
step("BTC-USD with SOL collateral");
await touchPrices();
const b0 = await open("B open BTC long 5x", B, BTCM, { isLong: true, collateralLamports: 50_000_000, leverage: 5 });
const pb = await fetchPosition(b0.position);
const btcUp = (big(pb.entryPrice) * 102n) / 100n;
results.txs.btcUp2 = await setPrices(ctx, [{ market: BTCM, price: btcUp }]);
console.log("BTC +2% ->", usd(btcUp));
await waitHold(b0.position);
const bBefore = await balance(B.publicKey);
const positionRent = BigInt(await balance(b0.position));
const cb = await send("close B BTC", await closeTx(B, BTCM, b0.position), [B]);
const bAfter = await balance(B.publicKey);
{
  const solPx = logField(cb.logs, "SOL Price")!;
  const borrow = logField(cb.logs, "Borrow Fee USD")!;
  const pnl = (big(pb.sizeUsd) * (btcUp - big(pb.entryPrice))) / big(pb.entryPrice);
  const closeFee = (big(pb.sizeUsd) * BigInt(POOL_PARAMS.baseFeeBps)) / 10_000n;
  const expectedUsd = big(pb.collateralUsd) + pnl - borrow - closeFee;
  const expectedLamports = (expectedUsd * 1_000_000_000n) / solPx;
  check(
    "BTC PnL paid in SOL at pool.sol_oracle_price",
    logField(cb.logs, "Payout USD") === expectedUsd && logField(cb.logs, "Payout") === expectedLamports && BigInt(bAfter - bBefore) === expectedLamports + positionRent,
    `collateral ${usd(pb.collateralUsd)} + PnL ${usd(pnl)} - borrow ${usd(borrow)} - close ${usd(closeFee)} = ${usd(expectedUsd)} = ${sol(expectedLamports)} at SOL ${usd(solPx)}`,
  );
}
results.txs.btcRestore = await setPrices(ctx, [{ market: BTCM, price: live["BTC-USD"]!.price }]);

// =============================================================================================
step("TP executed by the keeper (no min hold on keeper paths)");
await touchPrices();
const solNow = await marketPrice(SOLM);
const b1 = await open("B open SOL long 4x with TP +1%", B, SOLM, { isLong: true, collateralLamports: 20_000_000, leverage: 4, tp: Number((solNow * 101n) / 100n) });
results.txs.solUp2 = await setPrices(ctx, [{ market: SOLM, price: (solNow * 102n) / 100n }]);
const tpsl = await send("execute_tp_sl B TP", await tpSlIx(SOLM, b1.position, B.publicKey).transaction());
{
  const keeperFee = logField(tpsl.logs, "Keeper Fee")!;
  const held = ((await retry(() => connection.getTransaction(tpsl.sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })))?.blockTime ?? 0) - Number((await retry(() => connection.getTransaction(b1.sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })))?.blockTime ?? 0);
  check(
    "TP executed, keeper paid 1%",
    !(await exists(b1.position)) && keeperFee > 0n && keeperFee === (logField(tpsl.logs, "Trader Payout")! + keeperFee) / 100n,
    `trader ${sol(logField(tpsl.logs, "Trader Payout")!)}, keeper ${sol(keeperFee)}, ${held} s after open`,
  );
}

// =============================================================================================
step("Liquidation (immediate, frees the guard slot)");
await touchPrices();
const a5 = await open("A open SOL long 10x guard -75%", A, SOLM, { isLong: true, collateralLamports: 20_000_000, leverage: 10, guardBps: 7500 });
const p0 = await fetchPosition(a0.position);
const crash = (big(p0.entryPrice) * 80n) / 100n;
results.txs.solCrash = await setPrices(ctx, [{ market: SOLM, price: crash }]);
console.log("SOL crash to", usd(crash), "(-20% from A#0 entry)");
await send("liquidate A guarded (seconds after open)", await liquidateIx(SOLM, a5.position, A.publicKey).transaction());
check(
  "Owner cannot dodge liquidation via close_position",
  await expectError("close A 5x while liquidatable (refused)", await closeTx(A, SOLM, a0.position), [A], "AlreadyLiquidatable"),
  "AlreadyLiquidatable",
);
await send("liquidate A 5x", await liquidateIx(SOLM, a0.position, A.publicKey).transaction());
check(
  "Liquidations succeed and free the guard slot",
  !(await exists(a0.position)) && !(await exists(a5.position)) && (await userState(A.publicKey)).hasActiveGuard === false,
  "the guarded 10x was liquidated within seconds of opening; has_active_guard = false",
);
await checkTotals("after liquidations");

// =============================================================================================
step("Wind down the main pool");
const liveEnd = await fetchReferencePrices();
results.txs.pricesLiveEnd = await setPrices(ctx, ctx.markets.map((m) => ({ market: m.market, price: (liveEnd[m.symbol] ?? live[m.symbol])!.price })));
const c1 = await send("close A SOL short", await closeTx(A, SOLM, a1.position), [A]);
await send("close A ETH 2x", await closeTx(A, ETHM, a3.position), [A]);
check("Borrow fee accrues per second", (logField(c1.logs, "Borrow Fee USD") ?? 0n) > 0n, `held for most of the run: ${usd(logField(c1.logs, "Borrow Fee USD"))}`);
const feesEnd = await poolFees();
check(
  "Pool fee counter reconciles with the logged fees",
  feesEnd - feesStart === feesExpected && feesExpected > 0n,
  `total_fees_collected_usd +${usd(feesEnd - feesStart)} this run = open + close + borrow fees from the logs (now ${usd(feesEnd)})`,
);
const mks: any[] = await Promise.all(MAIN_MARKETS.map(marketState));
check(
  "Market open interest back to zero",
  mks.every((m: any) => big(m.totalLongSizeUsd) === 0n && big(m.totalShortSizeUsd) === 0n),
  ctx.markets.map((m, i) => `${m.symbol} L ${usd(mks[i].totalLongSizeUsd)} / S ${usd(mks[i].totalShortSizeUsd)}`).join(", "),
);
await checkTotals("end of main-pool run", MAIN, true);

// =============================================================================================
step("L-2 thin vault + M-1 on an arbitrary market (throwaway pool_v3, its own authority)");
const T = trader("thinpool-authority");
const tc = setup(T.publicKey);
const ARB_FEED = crypto.createHash("sha256").update("GuardPerp V3 test market ARB-USD").digest("hex");
const tSol = tc.marketPda(PAIR_INFO[0].feedId);
const tArb = tc.marketPda(ARB_FEED);
const TS: PoolScope = { c: tc, markets: [tSol, tArb], auth: [T] };
results.thinPool = { authority: T.publicKey.toBase58(), pool: tc.pool.toBase58(), vault: tc.vault.toBase58(), markets: { "SOL-USD": tSol.toBase58(), "ARB-USD": tArb.toBase58() } };
{
  const bal = await balance(T.publicKey);
  if (bal < 0.05 * LAMPORTS_PER_SOL) await transferSol(ctx, T.publicKey, 0.06 * LAMPORTS_PER_SOL - bal);
}
const T_SOL = 100_000_000n; // $100
const T_ARB = 10_000_000n; // $10
if (!(await exists(tc.pool))) {
  await sendTx(ctx, await tc.program.methods
    .initializePool(feedBytes(PAIR_INFO[0].feedId), new BN(T_SOL.toString()), POOL_PARAMS.baseFeeBps, POOL_PARAMS.borrowRateBpsPerHour, POOL_PARAMS.maxSkewFeeBps)
    .accountsStrict({ pool: tc.pool, vault: tc.vault, authority: T.publicKey, systemProgram: SystemProgram.programId })
    .transaction(), [T]);
}
for (const [m, feed, sym, px] of [[tSol, PAIR_INFO[0].feedId, "SOL-USD", T_SOL], [tArb, ARB_FEED, "ARB-USD", T_ARB]] as const) {
  if (await exists(m)) continue;
  await sendTx(ctx, await tc.program.methods
    .initializeMarket(feedBytes(feed), symbolBytes(sym), new BN(px.toString()), MARKET_PARAMS.maxLeverage, MARKET_PARAMS.maintenanceMarginBps)
    .accountsStrict({ pool: tc.pool, market: m, authority: T.publicKey, systemProgram: SystemProgram.programId })
    .transaction(), [T]);
}
await setPrices(tc, [{ market: tSol, price: T_SOL }, { market: tArb, price: T_ARB }], [T]);
// LP capital: top the vault up to 0.15 SOL (= $15 at $100)
{
  const have = BigInt(await balance(tc.vault));
  const want = 150_000_000n + RENT_MIN_0;
  if (have < want) {
    await sendTx(ctx, await tc.program.methods.fundPool(new BN((want - have).toString()))
      .accountsStrict({ pool: tc.pool, vault: tc.vault, funder: wallet.publicKey, systemProgram: SystemProgram.programId }).transaction());
  }
}
const t0 = await open("T open ARB-USD long 10x guard -25% (test pool)", T, tArb, { isLong: true, collateralLamports: 10_000_000, leverage: 10, guardBps: 2500 }, TS);
const tp0 = await retry<any>(() => tc.program.account.position.fetch(t0.position));
const tPool0 = await poolStateOf(tc);
const tVaultValue = ((BigInt(await balance(tc.vault)) - RENT_MIN_0) * T_SOL) / 1_000_000_000n;
const tFree = tVaultValue - big(tPool0.totalLockedCollateralUsd);
const tOver = await openPositionTx(tc, T.publicKey, tSol, { isLong: true, collateralLamports: 10_000_000, leverage: 10 });
check(
  "M-1 a market added later cannot bypass the global cap",
  (await expectError("T open on its SOL-USD market past the pool cap (refused)", tOver.tx, [T], "OpenInterestCapExceeded", TS)) &&
    big(tPool0.totalOpenInterestUsd) + predictOpen(10_000_000n, T_SOL, 10n, 20n).size > tFree,
  `ARB-USD already uses ${usd(tPool0.totalOpenInterestUsd)} of ${usd(tFree)} free LP; a ${usd(predictOpen(10_000_000n, T_SOL, 10n, 20n).size)} order on another market is refused`,
);
// Thin vault: SOL at $0.01 makes 1% of equity worth far more lamports than the vault holds.
const T_SOL_CRASH = 10_000n; // $0.01
await setPrices(tc, [{ market: tSol, price: T_SOL_CRASH }, { market: tArb, price: (T_ARB * 95n) / 100n }], [T]);
const availBefore = BigInt(await balance(tc.vault)) - RENT_MIN_0;
const tr = await send("guardian_rescue T (thin vault)", await rescueIx(tArb, t0.position, tc).transaction(), [], TS);
{
  const equity = logField(tr.logs, "Net Equity USD")!;
  const lamports = logField(tr.logs, "Keeper Fee")!;
  const feeUsd = logField(tr.logs, "Keeper Fee USD")!;
  const full = equity / 100n;
  const owed = (full * 1_000_000_000n) / T_SOL_CRASH;
  const tp1 = await retry<any>(() => tc.program.account.position.fetch(t0.position));
  check(
    "L-2 thin vault: trader charged only what the keeper got",
    owed > availBefore && lamports === availBefore && feeUsd === (lamports * T_SOL_CRASH) / 1_000_000_000n && feeUsd < full &&
      big(tp1.collateralUsd) === equity - feeUsd,
    `1% fee ${usd(full)} = ${sol(owed)} owed, vault could pay ${sol(lamports)} = ${usd(feeUsd)}; collateral ${usd(tp0.collateralUsd)} -> ${usd(tp1.collateralUsd)} = equity ${usd(equity)} - ${usd(feeUsd)} (V2 would have taken ${usd(full)})`,
  );
}
await checkTotals("test pool after thin rescue", TS);
// Clean up the test pool: restore SOL, top up the vault for the payout, close after the hold.
await setPrices(tc, [{ market: tSol, price: T_SOL }], [T]);
await sendTx(ctx, await tc.program.methods.fundPool(new BN(10_000_000))
  .accountsStrict({ pool: tc.pool, vault: tc.vault, funder: wallet.publicKey, systemProgram: SystemProgram.programId }).transaction());
await waitHold(t0.position);
await send("close T position (test pool)", await closeTx(T, tArb, t0.position, tc), [T], TS);
await checkTotals("test pool end", TS, true);

// =============================================================================================
step("Sweep trader wallets");
for (const kp of [A, B, C, T]) {
  const bal = await balance(kp.publicKey);
  if (bal > 0) {
    const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: wallet.publicKey, lamports: bal }));
    await sendTx(ctx, tx, [kp]);
  }
}
results.vaultEnd = await balance(vault);
results.poolFeesEnd = feesEnd;
console.log("vault_v3", sol(results.vaultEnd), "| authority", sol(await balance(wallet.publicKey)));
console.log("\nresults saved to", saveResults("setup-and-verify-v3", results));
const failed = results.checks.filter((c: any) => !c.ok).length;
console.log(failed === 0 ? `\nAll ${results.checks.length} checks passed.` : `\n${failed} check(s) FAILED.`);
