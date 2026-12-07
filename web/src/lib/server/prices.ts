// Server-only. The same price-source logic as scripts/prices.ts (Turbopack cannot import files outside
// web/), freshest first:
//   1. Pyth PriceUpdateV2 (sponsored, shard 0) read from Solana mainnet RPC
//   2. the same Pyth account read from devnet RPC
//   3. Hyperliquid allMids (one POST for every pair)
// A Pyth reading counts only while it is at most FRESH_S old. Exchange APIs (Coinbase, Binance,
// Kraken) are blocked by the local ISP, and Hermes needs a key, so they are not in the list.
import fs from "node:fs";
import path from "node:path";
import { PAIRS, PAIR_IDS, type PairId } from "@/lib/constants";
import { decodePriceUpdateV2, type PythReading } from "@/lib/pyth";
import type { Quote, Source } from "@/lib/feeds";
import { DEVNET_RPC_URL, MAINNET_RPC_URL } from "./rpc";

const MAINNET_RPC = MAINNET_RPC_URL;
const DEVNET_RPC = DEVNET_RPC_URL;
export const HYPERLIQUID_INFO = "https://api.hyperliquid.xyz/info";
const FRESH_S = 60;
const TIMEOUT_MS = 4_000;

async function readPyth(rpc: string): Promise<(PythReading | null)[]> {
  const res = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getMultipleAccounts",
      params: [PAIR_IDS.map((id) => PAIRS[id].pythAccount.toBase58()), { encoding: "base64", commitment: "confirmed" }],
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: "no-store",
  });
  const body = await res.json();
  if (!body.result) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
  return body.result.value.map((v: { owner: string; data: [string, string] } | null, i: number) => {
    if (!v) return null;
    try {
      return decodePriceUpdateV2(v.owner, Buffer.from(v.data[0], "base64"), PAIRS[PAIR_IDS[i]].feedId);
    } catch {
      return null;
    }
  });
}

async function readHyperliquid(): Promise<Partial<Record<PairId, number>>> {
  const res = await fetch(HYPERLIQUID_INFO, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "allMids" }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status}`);
  const mids = (await res.json()) as Record<string, string>;
  const out: Partial<Record<PairId, number>> = {};
  for (const id of PAIR_IDS) {
    const v = Number(mids[PAIRS[id].coin]);
    if (Number.isFinite(v) && v > 0) out[id] = Math.round(v * 1e6);
  }
  return out;
}

export async function fetchReferencePrices(): Promise<Partial<Record<PairId, Quote>>> {
  const [mainnet, devnet, hl] = await Promise.allSettled([readPyth(MAINNET_RPC), readPyth(DEVNET_RPC), readHyperliquid()]);
  const now = Math.floor(Date.now() / 1000);
  const out: Partial<Record<PairId, Quote>> = {};
  PAIR_IDS.forEach((id, i) => {
    const pyth: [Source, PythReading | null | undefined][] = [
      ["pyth-mainnet", mainnet.status === "fulfilled" ? mainnet.value[i] : null],
      ["pyth-devnet", devnet.status === "fulfilled" ? devnet.value[i] : null],
    ];
    for (const [source, r] of pyth) {
      if (r && now - r.publishTime <= FRESH_S) {
        out[id] = { price: r.price, source, ageS: Math.max(0, now - r.publishTime) };
        return;
      }
    }
    const mid = hl.status === "fulfilled" ? hl.value[id] : undefined;
    if (mid) out[id] = { price: mid, source: "hyperliquid", ageS: null };
  });
  return out;
}

// ---- Shared demo offset: <repo root>/.demo-offset.json, also read by scripts/keeper.ts ----

export type DemoOffset = Record<"SOL-USD" | "BTC-USD" | "ETH-USD", number> & { jitter: boolean };
export const NEUTRAL_OFFSET: DemoOffset = { "SOL-USD": 1, "BTC-USD": 1, "ETH-USD": 1, jitter: false };
export const MIN_MULTIPLIER = 0.5;
export const MAX_MULTIPLIER = 1.5;

// `next dev` runs with web/ as the working directory; the keeper reads the file from the repo root.
export const DEMO_OFFSET_FILE = path.resolve(process.cwd(), "..", ".demo-offset.json");

/** Multipliers outside 0.5..1.5 are ignored, so a corrupt file can never push a wild price. */
export function readDemoOffset(): DemoOffset {
  try {
    const raw = JSON.parse(fs.readFileSync(DEMO_OFFSET_FILE, "utf8"));
    const out: DemoOffset = { ...NEUTRAL_OFFSET, jitter: raw.jitter === true };
    for (const id of PAIR_IDS) {
      const label = `${id}-USD` as const;
      const m = Number(raw[label]);
      if (Number.isFinite(m) && m >= MIN_MULTIPLIER && m <= MAX_MULTIPLIER) out[label] = m;
    }
    return out;
  } catch {
    return { ...NEUTRAL_OFFSET };
  }
}

export function writeDemoOffset(offset: DemoOffset) {
  fs.writeFileSync(DEMO_OFFSET_FILE, JSON.stringify(offset, null, 2) + "\n");
}

export const multiplierOf = (offset: DemoOffset, id: PairId) => offset[`${id}-USD`];
