// Local development only. Backs the Demo tab: changes the per-pair demo multiplier in
// <repo root>/.demo-offset.json (the keeper reads the same file every 5s) and pushes update_price
// right away, signed with the pool authority key on this machine (~/.config/solana/id.json), so the
// chart and the Guardian react without waiting for the keeper's next tick.
// Refuses outside `next dev` and outside localhost, and only accepts fixed steps, never a raw price.
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextResponse } from "next/server";
import { AnchorProvider, BN, Program } from "@anchor-lang/core";
import { Connection, Keypair, type Transaction, type VersionedTransaction } from "@solana/web3.js";
import { idl } from "@/lib/anchorClient";
import { PAIRS, PAIR_IDS, POOL_PDA, type PairId } from "@/lib/constants";
import type { DemoState } from "@/lib/feeds";
import { DEVNET_RPC_URL, isRateLimit, rpcHost } from "@/lib/server/rpc";
import {
  MAX_MULTIPLIER,
  MIN_MULTIPLIER,
  fetchReferencePrices,
  multiplierOf,
  readDemoOffset,
  writeDemoOffset,
  type DemoOffset,
} from "@/lib/server/prices";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STEPS = new Set([-10, -5, 10]);
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const fail = (status: number, error: string) => NextResponse.json({ error }, { status });

const stateOf = (offset: DemoOffset): DemoState => ({
  multipliers: { SOL: offset["SOL-USD"], BTC: offset["BTC-USD"], ETH: offset["ETH-USD"] },
  jitter: offset.jitter,
});

function guard(req: Request): NextResponse | null {
  if (process.env.NODE_ENV !== "development") return fail(404, "Not found");
  const host = (req.headers.get("host") ?? "").replace(/:\d+$/, "");
  if (!LOCAL_HOSTS.has(host)) return fail(403, "The demo controls only answer requests to localhost.");
  return null;
}

const CONFIRM_TIMEOUT_MS = 20_000;

/** status: 503 when the RPC is rate-limiting, 504 when the tx was sent but not confirmed in time */
class PushError extends Error {
  constructor(
    message: string,
    readonly status: 502 | 503 | 504,
    readonly signature?: string,
  ) {
    super(message);
  }
}

const rateLimited = () =>
  new PushError(
    `The devnet RPC (${rpcHost(DEVNET_RPC_URL)}) is rate-limiting (429). The offset is saved and the keeper applies it on its next tick. Set SOLANA_RPC_URL / NEXT_PUBLIC_RPC_URL in web/.env.local to a private RPC to avoid this.`,
    503,
  );

// The pool authority never changes, so it is checked once per server process
let authorityChecked = false;

async function pushPrice(pair: PairId, multiplier: number) {
  const secret = JSON.parse(await readFile(path.join(os.homedir(), ".config", "solana", "id.json"), "utf8"));
  const authority = Keypair.fromSecretKey(Uint8Array.from(secret));
  // web3.js's built-in 429 retry can run for minutes; retry429 below backs off a bounded amount instead
  const connection = new Connection(DEVNET_RPC_URL, { commitment: "confirmed", disableRetryOnRateLimit: true });
  const wallet = {
    publicKey: authority.publicKey,
    signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => {
      if ("version" in tx) tx.sign([authority]);
      else tx.partialSign(authority);
      return tx;
    },
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]) =>
      Promise.all(txs.map((tx) => wallet.signTransaction(tx))),
  };
  const program = new Program(idl, new AnchorProvider(connection, wallet, { commitment: "confirmed" }));

  if (!authorityChecked) {
    // The IDL is imported as plain JSON, so account namespaces are untyped.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pool = await retry429<{ authority: Keypair["publicKey"] }>(() => (program.account as any).globalPool.fetch(POOL_PDA));
    if (!pool.authority.equals(authority.publicKey)) {
      throw new PushError("The local wallet is not the pool authority, so it cannot call update_price.", 502);
    }
    authorityChecked = true;
  }
  const quote = (await fetchReferencePrices())[pair];
  if (!quote) throw new PushError(`No live ${pair} price source answered. Try again in a moment.`, 502);
  const price = Math.round(quote.price * multiplier);

  const tx = await program.methods
    .updatePrice(new BN(price))
    .accountsStrict({ pool: POOL_PDA, market: PAIRS[pair].market, authority: authority.publicKey })
    .transaction();
  const { blockhash, lastValidBlockHeight } = await retry429(() => connection.getLatestBlockhash("confirmed"));
  tx.feePayer = authority.publicKey;
  tx.recentBlockhash = blockhash;
  tx.sign(authority);
  const raw = tx.serialize();
  const signature = await retry429(() => connection.sendRawTransaction(raw));

  // Confirm by polling getSignatureStatuses over HTTP (the websocket confirm path is what hung for
  // 90s on the public RPC). A 429 on one poll skips that poll; the deadline bounds the whole wait.
  const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
  let limited = 0;
  for (let i = 0; Date.now() < deadline; i++) {
    await sleep(i === 0 ? 500 : 1_000);
    try {
      const status = (await connection.getSignatureStatuses([signature])).value[0];
      if (status?.err) throw new PushError(`update_price failed on-chain: ${JSON.stringify(status.err)}`, 502, signature);
      if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
        return { signature, price, source: quote.source };
      }
      if (i % 5 === 4 && (await connection.getBlockHeight("confirmed")) > lastValidBlockHeight) {
        throw new PushError(`update_price ${signature.slice(0, 8)}… expired before it confirmed. Try again.`, 504, signature);
      }
    } catch (e) {
      if (!isRateLimit(e)) throw e;
      limited++;
    }
  }
  if (limited > 2) throw Object.assign(rateLimited(), { signature });
  throw new PushError(
    `update_price ${signature.slice(0, 8)}… was sent but not confirmed within ${CONFIRM_TIMEOUT_MS / 1000}s. It may still land; the keeper applies the offset either way.`,
    504,
    signature,
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Backs off 0.5s then 1s on a 429 (about 1.5s at most), then reports the rate limit as a 503 */
async function retry429<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!isRateLimit(e)) throw e;
      if (i >= attempts - 1) throw rateLimited();
      await sleep(500 * 2 ** i);
    }
  }
}

export async function GET(req: Request) {
  return guard(req) ?? NextResponse.json(stateOf(readDemoOffset()));
}

export async function POST(req: Request) {
  const refused = guard(req);
  if (refused) return refused;

  const body = await req.json().catch(() => null);
  const action = body?.action as string | undefined;
  const offset = readDemoOffset();

  if (action === "jitter") {
    offset.jitter = body?.on === true;
    writeDemoOffset(offset);
    return NextResponse.json({ state: stateOf(offset) });
  }

  const pair = body?.pair as PairId;
  if (!PAIR_IDS.includes(pair)) return fail(400, "Unknown pair.");
  const label = `${pair}-USD` as const;

  if (action === "step") {
    const pct = Number(body?.pct);
    if (!STEPS.has(pct)) return fail(400, "Unknown step.");
    const next = Math.round(multiplierOf(offset, pair) * (1 + pct / 100) * 10_000) / 10_000;
    if (next < MIN_MULTIPLIER || next > MAX_MULTIPLIER) {
      return fail(400, `The demo multiplier stays between ${MIN_MULTIPLIER.toFixed(2)}x and ${MAX_MULTIPLIER.toFixed(2)}x. Reset first.`);
    }
    offset[label] = next;
  } else if (action === "reset") {
    offset[label] = 1;
  } else if (action !== "sync") {
    return fail(400, "Unknown action.");
  }

  writeDemoOffset(offset);
  try {
    const pushed = await pushPrice(pair, multiplierOf(offset, pair));
    return NextResponse.json({ state: stateOf(offset), ...pushed });
  } catch (e) {
    // The file is written either way; the keeper applies it on its next tick.
    const status = e instanceof PushError ? e.status : isRateLimit(e) ? 503 : 502;
    const error = status === 503 && !(e instanceof PushError) ? rateLimited().message : e instanceof Error ? e.message.split("\n")[0] : String(e);
    return NextResponse.json(
      {
        state: stateOf(offset),
        error,
        rateLimited: status === 503,
        signature: e instanceof PushError ? e.signature : undefined,
      },
      { status },
    );
  }
}
