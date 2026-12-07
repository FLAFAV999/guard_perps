// Post-upgrade devnet verification for the docs/archive/problem.md patches.
//   A. Guardian auto-rescue: 10x long, -5% move, rescue -> 5x, then clean close
//   B. Liquidate the position that was stuck in the pre-patch PoC (Patch 1 + 2)
//   C. Fresh SystemProgram.assign PoC: close is refused (Patch 3), liquidate succeeds (Patch 1 + 2)
//   D. Stop-loss beyond the liquidation price is rejected at open (Patch 3)
//   E. Restore the oracle to the live Pyth SOL/USD price
import fs from "node:fs";
import path from "node:path";
import {
  BN, LAMPORTS_PER_SOL, KEYS_DIR, RESULTS_DIR, MEMO_PROGRAM_ID, SystemProgram, Keypair, PublicKey,
  setup, fetchPythPrice, ensureMarket, ensurePool, setPrice, transferSol, assignAway,
  sendExpectingFailure, saveKeypair, saveResults, explorerTx, usd, sol, step,
} from "./common.ts";

const ctx = setup();
const { program, connection, wallet, market, vault, positionOf } = ctx;
const results: any = { program: ctx.programId.toBase58(), market: market.toBase58(), vault: vault.toBase58(), checks: [], txs: {} };

function check(name: string, ok: boolean, detail: string) {
  results.checks.push({ name, ok, detail });
  console.log(`${ok ? "✅" : "❌"} ${name}: ${detail}`);
  if (!ok) process.exitCode = 1;
}

async function expectProgramError(label: string, tx: any, signers: any[], errorName: string) {
  const r = await sendExpectingFailure(ctx, tx, signers);
  results.txs[label] = r.sig;
  const hit = r.logs.some((l: string) => l.includes(`Error Code: ${errorName}`));
  console.log("   tx:", explorerTx(r.sig));
  return { ...r, hit };
}

const exists = async (addr: any) => (await connection.getAccountInfo(addr)) !== null;
const pct = (price: number, permille: number) => Math.floor((price * permille) / 1000);

// ---------------------------------------------------------------------------------------------
step("Setup: live Pyth price, market, pool");
const live = await fetchPythPrice();
results.livePriceStart = live;
const m = await ensureMarket(ctx, live);
results.txs.updatePriceLive = m.sig;
const fundSig = await ensurePool(ctx, 0.5 * LAMPORTS_PER_SOL);
if (fundSig) results.txs.fundPool = fundSig;
console.log("live price", usd(live), "| vault", sol(await connection.getBalance(vault)));

// ---------------------------------------------------------------------------------------------
step("A. Guardian auto-rescue (0.02 SOL, 10x long, guard -25%)");
const myPosition = positionOf(wallet.publicKey);
if (await exists(myPosition)) throw new Error("main wallet already has an open position; close it first");
results.txs.guardOpen = await program.methods
  .openPosition(true, new BN(20_000_000), 10, new BN(0), new BN(0), 2500)
  .accountsStrict({ market, vault, position: myPosition, owner: wallet.publicKey, systemProgram: SystemProgram.programId })
  .rpc();
const opened = await program.account.position.fetch(myPosition);
console.log("opened: entry", usd(opened.entryPrice), "size", usd(opened.sizeUsd), "lev", opened.leverage);

const guardPrice = pct(Number(opened.entryPrice.toString()), 950); // -5%
results.txs.guardPriceDrop = await setPrice(ctx, guardPrice);
console.log("price -5% ->", usd(guardPrice));

results.txs.guardRescue = await program.methods
  .guardianRescue()
  .accountsStrict({ market, vault, position: myPosition, keeper: wallet.publicKey, systemProgram: SystemProgram.programId })
  .rpc();
const rescued = await program.account.position.fetch(myPosition);
check(
  "Guardian rescue 10x -> 5x",
  opened.leverage === 10 && rescued.leverage === 5 && rescued.rescueCount === 1 && rescued.guardLossBps === 0,
  `leverage ${opened.leverage}x -> ${rescued.leverage}x, collateral ${usd(opened.collateralUsd)} -> ${usd(rescued.collateralUsd)}, ` +
    `size ${usd(opened.sizeUsd)} -> ${usd(rescued.sizeUsd)}, entry reset to ${usd(rescued.entryPrice)}`,
);
check("Position stays open after rescue", await exists(myPosition), myPosition.toBase58());

const balBeforeClose = await connection.getBalance(wallet.publicKey);
results.txs.guardClose = await program.methods
  .closePosition()
  .accountsStrict({ market, vault, position: myPosition, owner: wallet.publicKey, systemProgram: SystemProgram.programId })
  .rpc();
const balAfterClose = await connection.getBalance(wallet.publicKey);
check(
  "Rescued position closes cleanly",
  !(await exists(myPosition)) && balAfterClose > balBeforeClose,
  `owner received ${sol(balAfterClose - balBeforeClose)} (payout + rent - fee)`,
);

// ---------------------------------------------------------------------------------------------
step("B. Liquidate the position left stuck by the pre-patch PoC");
const prepatchFile = path.join(RESULTS_DIR, "poc-prepatch.json");
if (fs.existsSync(prepatchFile)) {
  const pre = JSON.parse(fs.readFileSync(prepatchFile, "utf8"));
  const stuck = new PublicKey(pre.position);
  results.prepatchPosition = pre.position;
  if (await exists(stuck)) {
    const sp = await program.account.position.fetch(stuck);
    const ownerInfo = await connection.getAccountInfo(new PublicKey(pre.throwaway));
    console.log("stuck position", pre.position, "| owner wallet owned by", ownerInfo?.owner.toBase58());
    const price = pct(Number(sp.entryPrice.toString()), 905);
    results.txs.prepatchCrash = await setPrice(ctx, price);
    const before = await connection.getBalance(wallet.publicKey);
    results.txs.prepatchLiquidate = await program.methods
      .liquidate()
      .accountsStrict({ market, vault, position: stuck, liquidator: wallet.publicKey, systemProgram: SystemProgram.programId })
      .rpc();
    const after = await connection.getBalance(wallet.publicKey);
    check(
      "Pre-patch stuck position is now liquidatable",
      !(await exists(stuck)) && after > before,
      `liquidated at ${usd(price)}; liquidator net +${sol(after - before)} (position rent + 20% reward - fee)`,
    );
  } else {
    console.log("stuck position no longer exists, skipping");
  }
} else {
  console.log("no pre-patch results found, skipping");
}

// ---------------------------------------------------------------------------------------------
step("C. Fresh assign PoC against the patched program");
const live2 = await fetchPythPrice();
results.txs.pocPriceLive = await setPrice(ctx, live2);
const throwaway = Keypair.generate();
saveKeypair(path.join(KEYS_DIR, "poc-postpatch.json"), throwaway);
results.throwaway = throwaway.publicKey.toBase58();
results.txs.pocFundThrowaway = await transferSol(ctx, throwaway.publicKey, 15_000_000);
const pocPosition = positionOf(throwaway.publicKey);
results.pocPosition = pocPosition.toBase58();
results.txs.pocOpen = await program.methods
  .openPosition(true, new BN(10_000_000), 10, new BN(0), new BN(0), 0)
  .accountsStrict({ market, vault, position: pocPosition, owner: throwaway.publicKey, systemProgram: SystemProgram.programId })
  .signers([throwaway])
  .rpc();
const pp = await program.account.position.fetch(pocPosition);
console.log("throwaway", results.throwaway, "opened 10x long at", usd(pp.entryPrice));

results.txs.pocAssign = await assignAway(ctx, throwaway);
const tInfo = await connection.getAccountInfo(throwaway.publicKey);
check("Throwaway wallet reassigned away from System Program", tInfo!.owner.equals(MEMO_PROGRAM_ID), `owner = ${tInfo!.owner.toBase58()}`);

const crash = pct(Number(pp.entryPrice.toString()), 905); // -9.5%: equity 5% < 10% maintenance
results.txs.pocCrash = await setPrice(ctx, crash);
console.log("price -9.5% ->", usd(crash));

console.log("owner tries close_position on the liquidatable position (expected: AlreadyLiquidatable)");
const closeTx = await program.methods
  .closePosition()
  .accountsStrict({ market, vault, position: pocPosition, owner: throwaway.publicKey, systemProgram: SystemProgram.programId })
  .transaction();
const closeTry = await expectProgramError("pocCloseRefused", closeTx, [throwaway], "AlreadyLiquidatable");
check("Owner cannot dodge liquidation via close_position", closeTry.err !== null && closeTry.hit, JSON.stringify(closeTry.err));

const liqBefore = await connection.getBalance(wallet.publicKey);
results.txs.pocLiquidate = await program.methods
  .liquidate()
  .accountsStrict({ market, vault, position: pocPosition, liquidator: wallet.publicKey, systemProgram: SystemProgram.programId })
  .rpc();
const liqAfter = await connection.getBalance(wallet.publicKey);
check(
  "Liquidation succeeds despite reassigned owner wallet",
  !(await exists(pocPosition)) && liqAfter > liqBefore,
  `liquidator net +${sol(liqAfter - liqBefore)} (position rent + 20% reward - fee)`,
);

// ---------------------------------------------------------------------------------------------
step("D. Stop-loss beyond the liquidation price is rejected");
const live3 = await fetchPythPrice();
results.txs.slPriceLive = await setPrice(ctx, live3);
const badSl = pct(live3, 850); // 10x long liquidates around -9%; an SL at -15% is past that
const slTx = await program.methods
  .openPosition(true, new BN(10_000_000), 10, new BN(0), new BN(badSl), 0)
  .accountsStrict({ market, vault, position: myPosition, owner: wallet.publicKey, systemProgram: SystemProgram.programId })
  .transaction();
const slTry = await expectProgramError("slRejected", slTx, [], "InvalidTpSl");
check("Deep stop-loss rejected at open", slTry.err !== null && slTry.hit, `SL ${usd(badSl)} vs entry ${usd(live3)}: ${JSON.stringify(slTry.err)}`);

// ---------------------------------------------------------------------------------------------
step("E. Restore oracle to live Pyth SOL/USD");
const liveEnd = await fetchPythPrice();
results.txs.restorePrice = await setPrice(ctx, liveEnd);
results.livePriceEnd = liveEnd;
const finalMarket = await program.account.market.fetch(market);
check("Oracle restored to live price", Number(finalMarket.oraclePrice.toString()) === liveEnd, usd(liveEnd));
results.vaultEnd = await connection.getBalance(vault);
console.log("vault balance:", sol(results.vaultEnd));

console.log("\nresults saved to", saveResults("verify-devnet", results));
const failed = results.checks.filter((c: any) => !c.ok).length;
console.log(failed === 0 ? `\nAll ${results.checks.length} checks passed.` : `\n${failed} check(s) FAILED.`);
