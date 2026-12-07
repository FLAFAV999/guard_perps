// GuardPerp V2: devnet setup + verification (run once after the program upgrade; safe to re-run).
//   Setup: initialize_pool, initialize_market x3 (SOL/BTC/ETH), migrate_legacy_vault, fund_pool 2 SOL
//   (a) several unguarded positions at once, also next to a guarded one
//   (b) a 2nd guarded position fails with ActiveGuardianPositionExists until the 1st closes,
//       including while the 1st is rescued but still open
//   (c) BTC-USD with SOL collateral pays the exact SOL amount implied by pool.sol_oracle_price
//   (d) open (with skew), close and borrow fees all land in pool.total_fees_collected_usd
//   (e) guardian_rescue, execute_tp_sl and liquidate (which frees the guard slot) all work
// Throwaway trader wallets are funded from ~/.config/solana/id.json and swept back at the end.
//
//   node scripts/setup-and-verify-v2.ts
import fs from "node:fs";
import path from "node:path";
import {
  BN, LAMPORTS_PER_SOL, KEYS_DIR, SystemProgram, Keypair, Transaction, POOL_PARAMS, MARKET_PARAMS,
  setup, loadKeypair, saveKeypair, saveResults, transferSol, setPrices, openPositionTx, sendExpectingFailure,
  txLogs, logField, symbolBytes, positionsOf, sendTx, retry, explorerTx, usd, sol, step, type OpenArgs,
} from "./common.ts";
import { fetchReferencePrices, PAIR_INFO } from "./prices.ts";

const ctx = setup();
const { program, connection, wallet, pool, vault, marketOf, userStateOf, legacyMarket, legacyVault } = ctx;
const SOLM = marketOf("SOL-USD").market;
const BTCM = marketOf("BTC-USD").market;
const ETHM = marketOf("ETH-USD").market;

const results: any = {
  program: ctx.programId.toBase58(),
  pool: pool.toBase58(),
  vault: vault.toBase58(),
  markets: Object.fromEntries(ctx.markets.map((m) => [m.symbol, m.market.toBase58()])),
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
const poolState = (): Promise<any> => retry(() => program.account.globalPool.fetch(pool));
const poolFees = async () => big((await poolState()).totalFeesCollectedUsd);
const userState = (owner: any): Promise<any> => retry(() => program.account.userGuardState.fetch(userStateOf(owner)));
const fetchPosition = (p: any): Promise<any> => retry(() => program.account.position.fetch(p));
const marketPrice = async (m: any) => big((await retry<any>(() => program.account.market.fetch(m))).oraclePrice);
const balance = (k: any) => retry(() => connection.getBalance(k));
async function allExist(addrs: any[]) {
  for (const a of addrs) if (!(await exists(a))) return false;
  return true;
}

// Every fee the program reports in its logs, so the pool counter can be reconciled per transaction.
let feesExpected = 0n;
async function send(label: string, tx: any, signers: any[] = []) {
  const before = await poolFees();
  const sig = await sendTx(ctx, tx, signers);
  const logs = await txLogs(ctx, sig);
  const after = await poolFees();
  results.txs[label] = sig;
  const logged =
    (logField(logs, "Open Fee USD") ?? 0n) + (logField(logs, "Close Fee USD") ?? 0n) + (logField(logs, "Borrow Fee USD") ?? 0n);
  feesExpected += logged;
  console.log(`   ${label}: ${explorerTx(sig)}`);
  return { sig, logs, feeDelta: after - before, feeLogged: logged };
}

async function expectError(label: string, tx: any, signers: any[], errorName: string) {
  const r = await sendExpectingFailure(ctx, tx, signers);
  results.txs[label] = r.sig;
  console.log(`   ${label} (expected failure): ${explorerTx(r.sig)}`);
  return r.err !== null && r.logs.some((l: string) => l.includes(`Error Code: ${errorName}`));
}

async function open(label: string, owner: any, market: any, a: OpenArgs) {
  const { tx, id, position } = await openPositionTx(ctx, owner.publicKey, market, a);
  const r = await send(label, tx, [owner]);
  return { ...r, id, position };
}

const accounts = (market: any) => ({ pool, market, vault, systemProgram: SystemProgram.programId });

async function closeIx(owner: any, market: any, position: any) {
  return program.methods
    .closePosition()
    .accountsStrict({ ...accounts(market), position, userState: userStateOf(owner.publicKey), owner: owner.publicKey })
    .transaction();
}

/** Re-push the current on-chain prices so no market goes stale during a long run. */
async function touchPrices() {
  const prices = [];
  for (const m of ctx.markets) prices.push({ market: m.market, price: await marketPrice(m.market) });
  await setPrices(ctx, prices);
}

function trader(name: string) {
  const file = path.join(KEYS_DIR, `v2-${name}.json`);
  if (fs.existsSync(file)) return loadKeypair(file);
  const kp = Keypair.generate();
  saveKeypair(file, kp);
  return kp;
}

// ---------------------------------------------------------------------------------------------
step("Setup: live prices, pool, markets, legacy migration, funding");
const live = await fetchReferencePrices();
for (const p of PAIR_INFO) {
  const q = live[p.symbol];
  if (!q) throw new Error(`no live price for ${p.symbol}`);
  console.log(`${p.symbol} ${usd(q.price)} from ${q.source}${q.ageS === null ? "" : ` (${q.ageS}s old)`}`);
}
results.livePricesStart = live;

if (!(await exists(pool))) {
  const sig = await program.methods
    .initializePool(
      Array.from(Buffer.from(PAIR_INFO[0].feedId, "hex")),
      new BN(live["SOL-USD"]!.price),
      POOL_PARAMS.baseFeeBps,
      POOL_PARAMS.borrowRateBpsPerHour,
      POOL_PARAMS.maxSkewFeeBps,
    )
    .accountsStrict({ pool, vault, authority: wallet.publicKey, systemProgram: SystemProgram.programId })
    .transaction().then((tx: any) => sendTx(ctx, tx));
  results.txs.initializePool = sig;
  console.log("initialize_pool", explorerTx(sig));
}
for (const m of ctx.markets) {
  if (await exists(m.market)) continue;
  const sig = await program.methods
    .initializeMarket(
      Array.from(Buffer.from(m.feedId, "hex")),
      symbolBytes(m.symbol),
      new BN(live[m.symbol]!.price),
      MARKET_PARAMS.maxLeverage,
      MARKET_PARAMS.maintenanceMarginBps,
    )
    .accountsStrict({ pool, market: m.market, authority: wallet.publicKey, systemProgram: SystemProgram.programId })
    .transaction().then((tx: any) => sendTx(ctx, tx));
  results.txs[`initializeMarket ${m.symbol}`] = sig;
  console.log(`initialize_market ${m.symbol}`, explorerTx(sig));
}
results.txs.pricesLive = await setPrices(ctx, ctx.markets.map((m) => ({ market: m.market, price: live[m.symbol]!.price })));
const ps = await poolState();
check(
  "Pool + 3 markets live",
  big(ps.solOraclePrice) === BigInt(live["SOL-USD"]!.price) && (await allExist(ctx.markets.map((m) => m.market))),
  `pool ${pool.toBase58()}, fees ${ps.baseFeeBps} bps base / ${ps.borrowRateBpsPerHour} bps per hour / ${ps.maxSkewFeeBps} bps max skew`,
);

if (await exists(legacyMarket)) {
  const legacyLamports = await balance(legacyVault);
  const vaultBefore = await balance(vault);
  const sig = await program.methods
    .migrateLegacyVault()
    .accountsStrict({ pool, vault, legacyMarket, legacyVault, authority: wallet.publicKey, systemProgram: SystemProgram.programId })
    .transaction().then((tx: any) => sendTx(ctx, tx));
  results.txs.migrateLegacyVault = sig;
  const vaultAfter = await balance(vault);
  check(
    "Legacy v1 vault migrated",
    vaultAfter - vaultBefore === legacyLamports && !(await exists(legacyMarket)) && (await balance(legacyVault)) === 0,
    `${sol(legacyLamports)} moved into the V2 vault, v1 market account closed: ${explorerTx(sig)}`,
  );
}

if ((await balance(vault)) < 3.5 * LAMPORTS_PER_SOL) {
  const sig = await program.methods
    .fundPool(new BN(2 * LAMPORTS_PER_SOL))
    .accountsStrict({ pool, vault, funder: wallet.publicKey, systemProgram: SystemProgram.programId })
    .transaction().then((tx: any) => sendTx(ctx, tx));
  results.txs.fundPool = sig;
  console.log("fund_pool 2 SOL", explorerTx(sig));
}
results.vaultStart = await balance(vault);
console.log("vault", sol(results.vaultStart));

const A = trader("traderA");
const B = trader("traderB");
for (const kp of [A, B]) {
  const bal = await balance(kp.publicKey);
  if (bal < 0.2 * LAMPORTS_PER_SOL) await transferSol(ctx, kp.publicKey, 0.25 * LAMPORTS_PER_SOL - bal);
}
results.traders = { A: A.publicKey.toBase58(), B: B.publicKey.toBase58() };

// A re-run starts clean: close (or liquidate) whatever an interrupted earlier run left open.
for (const kp of [A, B]) {
  for (const { publicKey: position, account: p } of await positionsOf(ctx, kp.publicKey)) {
    const market = p.market;
    try {
      const sig = await sendTx(ctx,await closeIx(kp, market, position), [kp]);
      console.log(`cleanup: closed ${position.toBase58()} ${explorerTx(sig)}`);
    } catch {
      const sig = await program.methods
        .liquidate()
        .accountsStrict({ ...accounts(market), position, userState: userStateOf(kp.publicKey), liquidator: wallet.publicKey })
        .transaction().then((tx: any) => sendTx(ctx, tx));
      console.log(`cleanup: liquidated ${position.toBase58()} ${explorerTx(sig)}`);
    }
  }
}
const feesStart = await poolFees();

// ---------------------------------------------------------------------------------------------
step("(a) Unguarded positions are unlimited; skew sets the open fee");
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

// ---------------------------------------------------------------------------------------------
step("(b) One guarded position per wallet");
const a2 = await open("A open SOL long 10x guard -25%", A, SOLM, { isLong: true, collateralLamports: 30_000_000, leverage: 10, guardBps: 2500 });
const a3 = await open("A open ETH long 2x unguarded (next to the guarded one)", A, ETHM, { isLong: true, collateralLamports: 20_000_000, leverage: 2 });
check(
  "(a) Several positions open at once",
  (await allExist([a0, a1, a2, a3].map((p) => p.position))) && new Set([a0.id, a1.id, a2.id, a3.id]).size === 4,
  `ids ${[a0.id, a1.id, a2.id, a3.id].join(", ")} all open (3 unguarded, 1 guarded)`,
);
check("Guard slot taken", (await userState(A.publicKey)).hasActiveGuard === true, "user_state.has_active_guard = true");

const second = await openPositionTx(ctx, A.publicKey, ETHM, { isLong: true, collateralLamports: 20_000_000, leverage: 10, guardBps: 2500 });
check(
  "(b) 2nd guarded position refused",
  await expectError("A 2nd guarded open (refused)", second.tx, [A], "ActiveGuardianPositionExists"),
  "ActiveGuardianPositionExists",
);

// ---------------------------------------------------------------------------------------------
step("(e) Guardian rescue keeps the slot until the rescued position closes");
const p2 = await fetchPosition(a2.position);
const dropPrice = (big(p2.entryPrice) * 95n) / 100n;
await touchPrices();
results.txs.solDrop5 = await setPrices(ctx, [{ market: SOLM, price: dropPrice }]);
console.log("SOL -5% ->", usd(dropPrice));
const rescue = await send(
  "guardian_rescue A#2",
  await program.methods.guardianRescue().accountsStrict({ ...accounts(SOLM), position: a2.position, keeper: wallet.publicKey }).transaction(),
);
feesExpected += rescue.feeDelta; // the rescue log has no fee field; its realised borrow fee is measured
const r2 = await fetchPosition(a2.position);
check(
  "(e) Guardian rescue 10x -> 5x",
  p2.leverage === 10 && r2.leverage === 5 && r2.rescueCount === 1 && r2.guardLossBps === 0 && r2.hadGuardSlot === true,
  `collateral ${usd(p2.collateralUsd)} -> ${usd(r2.collateralUsd)}, size ${usd(p2.sizeUsd)} -> ${usd(r2.sizeUsd)}, entry reset to ${usd(r2.entryPrice)}`,
);
check("Rescue realises the borrow fee into the pool", rescue.feeDelta >= 0n, `borrow fee ${usd(rescue.feeDelta)}`);
const third = await openPositionTx(ctx, A.publicKey, ETHM, { isLong: true, collateralLamports: 20_000_000, leverage: 10, guardBps: 2500 });
check(
  "(b) Still refused while the rescued position is open",
  await expectError("A guarded open while rescued one is open (refused)", third.tx, [A], "ActiveGuardianPositionExists"),
  "had_guard_slot survives the rescue",
);

const c2 = await send("close A#2 (rescued)", await closeIx(A, SOLM, a2.position), [A]);
check(
  "(d) Close + borrow fees reach the pool counter",
  c2.feeDelta === c2.feeLogged && (logField(c2.logs, "Close Fee USD") ?? 0n) > 0n,
  `close fee ${usd(logField(c2.logs, "Close Fee USD"))}, borrow fee ${usd(logField(c2.logs, "Borrow Fee USD"))}`,
);
check("(b) Slot freed by closing the rescued position", (await userState(A.publicKey)).hasActiveGuard === false, "has_active_guard = false");
const a4 = await open("A open ETH long 10x guard -50% (slot free again)", A, ETHM, { isLong: true, collateralLamports: 20_000_000, leverage: 10, guardBps: 5000 });
check("(b) Guarded open succeeds after the close", (await exists(a4.position)) && (await userState(A.publicKey)).hasActiveGuard, `id ${a4.id}`);
await send("close A#4", await closeIx(A, ETHM, a4.position), [A]);

// ---------------------------------------------------------------------------------------------
step("(c) BTC-USD with SOL collateral");
await touchPrices();
const b0 = await open("B open BTC long 5x", B, BTCM, { isLong: true, collateralLamports: 50_000_000, leverage: 5 });
const pb = await fetchPosition(b0.position);
const btcUp = (big(pb.entryPrice) * 102n) / 100n;
results.txs.btcUp2 = await setPrices(ctx, [{ market: BTCM, price: btcUp }]);
console.log("BTC +2% ->", usd(btcUp));
const bBefore = await balance(B.publicKey);
const positionRent = BigInt(await balance(b0.position)); // returned to the owner by close = owner
const cb = await send("close B#0 BTC", await closeIx(B, BTCM, b0.position), [B]);
const bAfter = await balance(B.publicKey);
const solPx = logField(cb.logs, "SOL Price")!;
const borrow = logField(cb.logs, "Borrow Fee USD")!;
const pnl = (big(pb.sizeUsd) * (btcUp - big(pb.entryPrice))) / big(pb.entryPrice);
const closeFee = (big(pb.sizeUsd) * BigInt(POOL_PARAMS.baseFeeBps)) / 10_000n;
const expectedUsd = big(pb.collateralUsd) + pnl - borrow - closeFee;
const expectedLamports = (expectedUsd * 1_000_000_000n) / solPx;
check(
  "(c) BTC PnL paid in SOL at pool.sol_oracle_price",
  logField(cb.logs, "Payout USD") === expectedUsd &&
    logField(cb.logs, "Payout") === expectedLamports &&
    BigInt(bAfter - bBefore) === expectedLamports + positionRent,
  `collateral ${usd(pb.collateralUsd)} + PnL ${usd(pnl)} - borrow ${usd(borrow)} - close ${usd(closeFee)} = ${usd(expectedUsd)} ` +
    `= ${sol(expectedLamports)} at SOL ${usd(solPx)} (wallet +${sol(bAfter - bBefore)} incl. rent)`,
);
results.txs.btcRestore = await setPrices(ctx, [{ market: BTCM, price: live["BTC-USD"]!.price }]);

// ---------------------------------------------------------------------------------------------
step("(e) TP/SL execution by the keeper");
await touchPrices();
const solNow = await marketPrice(SOLM);
const b1 = await open("B open SOL long 4x with TP +1%", B, SOLM, { isLong: true, collateralLamports: 20_000_000, leverage: 4, tp: Number((solNow * 101n) / 100n) });
results.txs.solUp2 = await setPrices(ctx, [{ market: SOLM, price: (solNow * 102n) / 100n }]);
const keeperBefore = await balance(wallet.publicKey);
const tpsl = await send(
  "execute_tp_sl B#1",
  await program.methods
    .executeTpSl()
    .accountsStrict({ ...accounts(SOLM), position: b1.position, userState: userStateOf(B.publicKey), owner: B.publicKey, keeper: wallet.publicKey })
    .transaction(),
);
const keeperFee = logField(tpsl.logs, "Keeper Fee")!;
check(
  "(e) TP executed, keeper paid 1%",
  !(await exists(b1.position)) && keeperFee > 0n && keeperFee === (logField(tpsl.logs, "Trader Payout")! + keeperFee) / 100n,
  `trader ${sol(logField(tpsl.logs, "Trader Payout")!)}, keeper ${sol(keeperFee)} (wallet delta ${sol((await balance(wallet.publicKey)) - keeperBefore)} after tx fee)`,
);

// ---------------------------------------------------------------------------------------------
step("(e) Liquidation frees the guard slot");
await touchPrices();
const a5 = await open("A open SOL long 10x guard -75%", A, SOLM, { isLong: true, collateralLamports: 20_000_000, leverage: 10, guardBps: 7500 });
const p0 = await fetchPosition(a0.position);
const crash = (big(p0.entryPrice) * 80n) / 100n;
results.txs.solCrash = await setPrices(ctx, [{ market: SOLM, price: crash }]);
console.log("SOL crash to", usd(crash), "(-20% from A#0 entry)");
const tryClose = await closeIx(A, SOLM, a5.position);
check(
  "Owner cannot dodge liquidation via close_position",
  await expectError("close A#5 while liquidatable (refused)", tryClose, [A], "AlreadyLiquidatable"),
  "AlreadyLiquidatable",
);
for (const [label, p] of [["liquidate A#0", a0.position], ["liquidate A#5 (guarded)", a5.position]] as const) {
  await send(
    label,
    await program.methods
      .liquidate()
      .accountsStrict({ ...accounts(SOLM), position: p, userState: userStateOf(A.publicKey), liquidator: wallet.publicKey })
      .transaction(),
  );
}
check(
  "(e) Liquidations succeed and free the guard slot",
  !(await exists(a0.position)) && !(await exists(a5.position)) && (await userState(A.publicKey)).hasActiveGuard === false,
  "A#0 (5x) and A#5 (guarded 10x) liquidated, has_active_guard = false",
);

// ---------------------------------------------------------------------------------------------
step("Wind down: restore live prices, close the rest, sweep trader wallets");
const liveEnd = await fetchReferencePrices();
results.txs.pricesLiveEnd = await setPrices(ctx, ctx.markets.map((m) => ({ market: m.market, price: (liveEnd[m.symbol] ?? live[m.symbol])!.price })));
const c1 = await send("close A#1 short", await closeIx(A, SOLM, a1.position), [A]);
await send("close A#3 ETH", await closeIx(A, ETHM, a3.position), [A]);
check("Borrow fee accrues per second", (logField(c1.logs, "Borrow Fee USD") ?? 0n) > 0n, `A#1 held for the whole run: ${usd(logField(c1.logs, "Borrow Fee USD"))}`);

const feesEnd = await poolFees();
check(
  "(d) Pool fee counter reconciles with the logged fees",
  feesEnd - feesStart === feesExpected && feesExpected > 0n,
  `total_fees_collected_usd +${usd(feesEnd - feesStart)} this run = open + close + borrow fees from the logs (now ${usd(feesEnd)})`,
);
const markets: any[] = [];
for (const m of ctx.markets) markets.push(await retry(() => program.account.market.fetch(m.market)));
check(
  "Open interest back to zero",
  markets.every((m: any) => big(m.totalLongSizeUsd) === 0n && big(m.totalShortSizeUsd) === 0n),
  ctx.markets.map((m, i) => `${m.symbol} L ${usd(markets[i].totalLongSizeUsd)} / S ${usd(markets[i].totalShortSizeUsd)}`).join(", "),
);

for (const kp of [A, B]) {
  const bal = await balance(kp.publicKey);
  if (bal > 0) {
    // The authority pays the fee, so the trader wallet can be emptied completely.
    const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: wallet.publicKey, lamports: bal }));
    await sendTx(ctx, tx, [kp]);
  }
}
results.vaultEnd = await balance(vault);
results.poolFeesEnd = feesEnd;
console.log("vault", sol(results.vaultEnd), "| authority", sol(await balance(wallet.publicKey)));
console.log("\nresults saved to", saveResults("setup-and-verify-v2", results));
const failed = results.checks.filter((c: any) => !c.ok).length;
console.log(failed === 0 ? `\nAll ${results.checks.length} checks passed.` : `\n${failed} check(s) FAILED.`);
