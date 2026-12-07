// Shared helpers for the GuardPerp V3 devnet scripts.
// Run with Node >= 22.18 / 24 (native TypeScript type stripping), e.g. `node scripts/keeper.ts`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import anchor from "@anchor-lang/core";
import { DEVNET_RPC_URL, rpcHost } from "./env.ts";
import { PAIR_INFO, type PairInfo, type PairSymbol } from "./prices.ts";

export const { AnchorProvider, Program, Wallet, BN, web3 } = anchor;
export const { Keypair, PublicKey, SystemProgram, Transaction, LAMPORTS_PER_SOL } = web3;

export const ROOT = path.resolve(import.meta.dirname, "..");
/** SOLANA_RPC_URL from .env.local / .env (see env.ts), else public devnet */
export const RPC_URL = DEVNET_RPC_URL;
export const RPC_HOST = rpcHost(RPC_URL);
/** How long sendTx waits for a confirmation before giving up (the tx may still land later) */
export const CONFIRM_TIMEOUT_MS = 20_000;
export const KEYS_DIR = path.join(ROOT, "scripts", ".keys");
export const RESULTS_DIR = path.join(ROOT, "scripts", ".results");

// Pool parameters (initialize_pool) and per-market risk parameters (initialize_market)
export const POOL_PARAMS = { baseFeeBps: 10, borrowRateBpsPerHour: 2, maxSkewFeeBps: 10 };
export const MARKET_PARAMS = { maxLeverage: 10, maintenanceMarginBps: 1000 };
export const MAX_ORACLE_AGE_S = 60; // mirrors MAX_ORACLE_AGE_SECONDS in lib.rs (V3)
export const MIN_HOLD_S = 15; // mirrors MIN_HOLD_SECONDS in lib.rs (V3): manual close only
/** 8 + Position::INIT_SPACE; the Position layout is unchanged from V2 */
export const POSITION_ACCOUNT_SIZE = 143;

export function loadKeypair(file: string) {
  const secret = JSON.parse(fs.readFileSync(file, "utf8"));
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}

export function saveKeypair(file: string, kp: any) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
}

const u64le = (n: number | bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};

export function symbolBytes(symbol: string): number[] {
  const out = new Array(16).fill(0);
  Buffer.from(symbol, "ascii").forEach((b, i) => (out[i] = b));
  return out;
}

export type MarketRef = PairInfo & { market: any };

/**
 * Program, wallet (pool authority = ~/.config/solana/id.json) and every V3 PDA. `authorityKey`
 * selects another authority's pool (the verify script uses a throwaway pool for the thin-vault test).
 */
export function setup(authorityKey?: any) {
  const wallet = loadKeypair(path.join(os.homedir(), ".config", "solana", "id.json"));
  const authority = authorityKey ?? wallet.publicKey;
  // web3.js's own 429 retry loops for minutes and logs every attempt; retry() below backs off instead
  const connection = new web3.Connection(RPC_URL, { commitment: "confirmed", disableRetryOnRateLimit: true });
  const provider = new AnchorProvider(connection, new Wallet(wallet), { commitment: "confirmed" });
  const idl = JSON.parse(fs.readFileSync(path.join(ROOT, "target", "idl", "guard_perps.json"), "utf8"));
  // The IDL is loaded at runtime (no generated types), so the program is typed loosely.
  const program: any = new Program(idl, provider);
  const programId = program.programId;
  const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, programId)[0];

  const pool = pda(Buffer.from("pool_v3"), authority.toBuffer());
  const vault = pda(Buffer.from("vault_v3"), pool.toBuffer());
  const marketPda = (feedIdHex: string) => pda(Buffer.from("market_v3"), pool.toBuffer(), Buffer.from(feedIdHex, "hex"));
  const markets: MarketRef[] = PAIR_INFO.map((p) => ({ ...p, market: marketPda(p.feedId) }));
  const marketOf = (symbol: PairSymbol) => markets.find((m) => m.symbol === symbol)!;
  const userStateOf = (owner: any) => pda(Buffer.from("user_guard_v3"), pool.toBuffer(), owner.toBuffer());
  const positionOf = (market: any, owner: any, id: number | bigint) =>
    pda(Buffer.from("position_v3"), market.toBuffer(), owner.toBuffer(), u64le(id));
  // V2 accounts, kept only for migrate_v2_to_v3 (closed by it)
  const poolV2 = pda(Buffer.from("pool_v2"), authority.toBuffer());
  const v2 = {
    pool: poolV2,
    vault: pda(Buffer.from("vault_v2"), poolV2.toBuffer()),
    markets: Object.fromEntries(
      PAIR_INFO.map((p) => [p.symbol, pda(Buffer.from("market_v2"), poolV2.toBuffer(), Buffer.from(p.feedId, "hex"))]),
    ) as Record<PairSymbol, any>,
  };

  return {
    wallet, authority, connection, provider, program, programId,
    pool, vault, markets, marketOf, marketPda, userStateOf, positionOf, v2,
  };
}

export type Ctx = ReturnType<typeof setup>;

export const explorerTx = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
export const explorerAddr = (addr: any) => `https://explorer.solana.com/address/${addr.toBase58?.() ?? addr}?cluster=devnet`;
export const usd = (v: any) => `$${(Number(v.toString()) / 1e6).toFixed(4)}`;
export const sol = (lamports: number | bigint) => `${(Number(lamports) / LAMPORTS_PER_SOL).toFixed(6)} SOL`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const isRateLimit = (e: any) => /429|Too Many Requests|rate limit/i.test(String(e?.message ?? e));

/** Connection-level failures (timeouts, resets) that a retry can fix; the request never got an answer. */
export const isTransient = (e: any) =>
  /fetch failed|Connect Timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up|EAI_AGAIN/i.test(
    `${e?.message ?? e} ${e?.cause?.message ?? ""} ${e?.cause?.code ?? ""}`,
  );

/**
 * Retries a call when the RPC answers 429 or the connection fails, backing off 0.5s, 1s, 2s, 4s.
 * Safe for sendRawTransaction too: resending the same signed bytes cannot execute twice.
 */
export async function retry<T>(fn: () => Promise<T>, tries = 5): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e: any) {
      if (i >= tries - 1 || !(isRateLimit(e) || isTransient(e))) throw e;
      await sleep(500 * 2 ** i);
    }
  }
}

/**
 * Polls getSignatureStatuses over HTTP until confirmed, for at most CONFIRM_TIMEOUT_MS. A 429 on
 * one poll just skips that poll; the deadline is what bounds the wait, never a retry chain.
 */
async function waitForSignature(ctx: Ctx, sig: string, lastValidBlockHeight: number) {
  const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
  let rateLimited = 0;
  for (let i = 0; Date.now() < deadline; i++) {
    await sleep(i === 0 ? 500 : 1_000);
    try {
      const { value } = await ctx.connection.getSignatureStatuses([sig]);
      const s = value[0];
      if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return s.err ?? null;
      if (i % 5 === 4 && (await ctx.connection.getBlockHeight("confirmed")) > lastValidBlockHeight) {
        throw new Error(`transaction ${sig} expired before confirmation`);
      }
    } catch (e) {
      if (isTransient(e)) continue; // a failed poll; the deadline still bounds the wait
      if (!isRateLimit(e)) throw e;
      rateLimited++;
    }
  }
  const why = rateLimited > 0 ? ` (${RPC_HOST} answered 429 to ${rateLimited} status polls; set SOLANA_RPC_URL to a private RPC)` : "";
  throw new Error(`transaction ${sig} not confirmed within ${CONFIRM_TIMEOUT_MS / 1000}s${why}`);
}

/**
 * Signs (authority wallet as fee payer, plus `signers`), sends with preflight and confirms by
 * polling over HTTP. Avoids websocket subscriptions, which the public devnet RPC rate-limits.
 */
export async function sendTx(ctx: Ctx, tx: any, signers: any[] = []): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await retry(() => ctx.connection.getLatestBlockhash("confirmed"));
  tx.feePayer = ctx.wallet.publicKey;
  tx.recentBlockhash = blockhash;
  tx.sign(ctx.wallet, ...signers);
  const sig = await retry(() => ctx.connection.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" }));
  const err = await waitForSignature(ctx, sig, lastValidBlockHeight);
  if (err) throw new Error(`transaction ${sig} failed: ${JSON.stringify(err)}`);
  return sig;
}

/** update_price instruction for one market; on the SOL pair it also moves the pool's SOL price. */
export function updatePriceIx(ctx: Ctx, market: any, price: number | bigint) {
  return ctx.program.methods
    .updatePrice(new BN(price.toString()))
    .accountsStrict({ pool: ctx.pool, market, authority: ctx.authority })
    .instruction();
}

/** Pushes several prices in one transaction (`signers`: the pool authority, if not the wallet). */
export async function setPrices(ctx: Ctx, prices: { market: any; price: number | bigint }[], signers: any[] = []) {
  const tx = new Transaction();
  for (const p of prices) tx.add(await updatePriceIx(ctx, p.market, p.price));
  return sendTx(ctx, tx, signers);
}

/** Next position id for `owner` (0 before their first open). */
export async function nextPositionId(ctx: Ctx, owner: any): Promise<number> {
  const state: any = await retry<any>(() => ctx.program.account.userGuardState.fetchNullable(ctx.userStateOf(owner)));
  return state ? Number(state.nextPositionId.toString()) : 0;
}

export type OpenArgs = {
  isLong: boolean;
  collateralLamports: number;
  leverage: number;
  tp?: number;
  sl?: number;
  guardBps?: number;
};

/** Builds open_position for `owner` on `market`, deriving the position from user_state's next id. */
export async function openPositionTx(ctx: Ctx, owner: any, market: any, a: OpenArgs) {
  const id = await nextPositionId(ctx, owner);
  const position = ctx.positionOf(market, owner, id);
  const tx = await ctx.program.methods
    .openPosition(a.isLong, new BN(a.collateralLamports), a.leverage, new BN(a.tp ?? 0), new BN(a.sl ?? 0), a.guardBps ?? 0)
    .accountsStrict({
      pool: ctx.pool,
      market,
      vault: ctx.vault,
      userState: ctx.userStateOf(owner),
      position,
      owner,
      systemProgram: SystemProgram.programId,
    })
    .transaction();
  return { tx, id, position };
}

export async function transferSol(ctx: Ctx, to: any, lamports: number) {
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: ctx.wallet.publicKey, toPubkey: to, lamports }));
  return sendTx(ctx, tx);
}

/**
 * Send a transaction with preflight disabled so that an expected failure still lands on-chain
 * (giving an Explorer link), then return its error and logs.
 */
export async function sendExpectingFailure(ctx: Ctx, tx: any, signers: any[] = []) {
  const { blockhash, lastValidBlockHeight } = await retry(() => ctx.connection.getLatestBlockhash("confirmed"));
  tx.feePayer = ctx.wallet.publicKey;
  tx.recentBlockhash = blockhash;
  tx.sign(ctx.wallet, ...signers);
  const sig = await retry(() => ctx.connection.sendRawTransaction(tx.serialize(), { skipPreflight: true }));
  const err = await waitForSignature(ctx, sig, lastValidBlockHeight);
  return { sig, err, logs: await txLogs(ctx, sig) };
}

/** Cluster unix time (the program's Clock), read from the latest confirmed slot. */
export async function chainTime(ctx: Ctx): Promise<number> {
  const slot = await retry(() => ctx.connection.getSlot("confirmed"));
  for (let s = slot; s > slot - 20; s--) {
    try {
      const t = await retry(() => ctx.connection.getBlockTime(s));
      if (t !== null) return t;
    } catch {
      // skipped slot: try the one before
    }
  }
  throw new Error("no block time near the current slot");
}

/** Waits until the cluster clock reaches `t` (unix seconds). */
export async function waitForChainTime(ctx: Ctx, t: number) {
  for (;;) {
    const now = await chainTime(ctx);
    if (now >= t) return now;
    await sleep(Math.min(5_000, Math.max(1_000, (t - now) * 1000)));
  }
}

/** Every open position owned by `owner` (owner sits at byte 8 of the Position account). */
export async function positionsOf(ctx: Ctx, owner: any): Promise<{ publicKey: any; account: any }[]> {
  return retry<any>(() => ctx.program.account.position.all([{ memcmp: { offset: 8, bytes: owner.toBase58() } }]));
}

/** Logs of a confirmed transaction (for parsing the program's msg! lines). */
export async function txLogs(ctx: Ctx, sig: string): Promise<string[]> {
  for (let i = 0; i < 8; i++) {
    const info = await retry(() => ctx.connection.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }));
    if (info) return info.meta?.logMessages ?? [];
    await sleep(800);
  }
  return [];
}

/** Integer field from a structured log line, e.g. logField(logs, "Open Fee USD"). */
export function logField(logs: string[], name: string): bigint | null {
  const re = new RegExp(`\\| ${name.replace(/[/]/g, "\\/")}: (\\d+)`);
  for (const l of logs) {
    const m = l.match(re);
    if (m) return BigInt(m[1]);
  }
  return null;
}

export function saveResults(name: string, data: any) {
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const file = path.join(RESULTS_DIR, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify(data, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  return file;
}

export const step = (msg: string) => console.log(`\n=== ${msg}`);
