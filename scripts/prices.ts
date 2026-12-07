// Reference prices for the keeper and scripts, freshest source first:
//   1. Pyth PriceUpdateV2 (sponsored, shard 0) read from Solana mainnet RPC
//   2. the same Pyth account read from devnet RPC
//   3. Hyperliquid allMids (one POST for every pair)
// A Pyth reading is used only while it is at most FRESH_S old. On this network only SOL is fresh on
// mainnet shard 0 (BTC/ETH there lag by hours), so BTC and ETH usually come from devnet Pyth or
// Hyperliquid. Exchange APIs (Coinbase, Binance, Kraken) are blocked by the local ISP.
import fs from "node:fs";
import path from "node:path";
import { DEVNET_RPC_URL, MAINNET_RPC_URL } from "./env.ts";

export type PairSymbol = "SOL-USD" | "BTC-USD" | "ETH-USD";
export type Source = "pyth-mainnet" | "pyth-devnet" | "hyperliquid";
export type Quote = {
  symbol: PairSymbol;
  /** 6-decimal USD integer, the program's price scale */
  price: number;
  source: Source;
  /** Seconds since Pyth published it; null for Hyperliquid (a live mid) */
  ageS: number | null;
};

export type PairInfo = {
  symbol: PairSymbol;
  coin: string; // Hyperliquid coin name
  feedId: string;
  pythAccount: string; // sponsored PriceUpdateV2, shard 0 (same address on every cluster)
};

export const PAIR_INFO: PairInfo[] = [
  { symbol: "SOL-USD", coin: "SOL", feedId: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", pythAccount: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE" },
  { symbol: "BTC-USD", coin: "BTC", feedId: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", pythAccount: "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo" },
  { symbol: "ETH-USD", coin: "ETH", feedId: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace", pythAccount: "42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC" },
];

export const MAINNET_RPC = MAINNET_RPC_URL;
export const DEVNET_RPC = DEVNET_RPC_URL;
const HYPERLIQUID_INFO = "https://api.hyperliquid.xyz/info";
const PYTH_RECEIVER = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
export const FRESH_S = 60;
const TIMEOUT_MS = 4_000;

type PythReading = { price: number; publishTime: number };

/** Decodes a base64 PriceUpdateV2 account after checking its owner and feed id. */
function decodePyth(owner: string, base64: string, feedId: string): PythReading {
  if (owner !== PYTH_RECEIVER) throw new Error("unexpected Pyth account owner");
  const d = Buffer.from(base64, "base64");
  let o = 8 + 32; // discriminator + write_authority
  o += d[o] === 0 ? 2 : 1; // VerificationLevel: Partial { num_signatures } | Full
  if (d.subarray(o, o + 32).toString("hex") !== feedId) throw new Error("unexpected Pyth feed id");
  o += 32;
  const price = d.readBigInt64LE(o);
  const expo = d.readInt32LE(o + 16);
  const publishTime = Number(d.readBigInt64LE(o + 20));
  const shift = expo + 6;
  const scaled = shift >= 0 ? price * 10n ** BigInt(shift) : price / 10n ** BigInt(-shift);
  return { price: Number(scaled), publishTime };
}

async function readPyth(rpc: string): Promise<(PythReading | null)[]> {
  const res = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getMultipleAccounts",
      params: [PAIR_INFO.map((p) => p.pythAccount), { encoding: "base64", commitment: "confirmed" }],
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.json();
  if (!body.result) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
  return body.result.value.map((v: any, i: number) => {
    if (!v) return null;
    try {
      return decodePyth(v.owner, v.data[0], PAIR_INFO[i].feedId);
    } catch {
      return null;
    }
  });
}

async function readHyperliquid(): Promise<Record<string, number>> {
  const res = await fetch(HYPERLIQUID_INFO, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "allMids" }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status}`);
  const mids = await res.json();
  const out: Record<string, number> = {};
  for (const p of PAIR_INFO) {
    const v = Number(mids[p.coin]);
    if (Number.isFinite(v) && v > 0) out[p.symbol] = Math.round(v * 1e6);
  }
  return out;
}

/** Live reference price for every pair it can price. Missing pairs mean every source failed. */
export async function fetchReferencePrices(): Promise<Partial<Record<PairSymbol, Quote>>> {
  const [mainnet, devnet, hl] = await Promise.allSettled([readPyth(MAINNET_RPC), readPyth(DEVNET_RPC), readHyperliquid()]);
  const now = Math.floor(Date.now() / 1000);
  const out: Partial<Record<PairSymbol, Quote>> = {};
  PAIR_INFO.forEach((p, i) => {
    const pyth: [Source, PythReading | null | undefined][] = [
      ["pyth-mainnet", mainnet.status === "fulfilled" ? mainnet.value[i] : null],
      ["pyth-devnet", devnet.status === "fulfilled" ? devnet.value[i] : null],
    ];
    for (const [source, r] of pyth) {
      if (r && now - r.publishTime <= FRESH_S) {
        out[p.symbol] = { symbol: p.symbol, price: r.price, source, ageS: Math.max(0, now - r.publishTime) };
        return;
      }
    }
    if (hl.status === "fulfilled" && hl.value[p.symbol]) {
      out[p.symbol] = { symbol: p.symbol, price: hl.value[p.symbol], source: "hyperliquid", ageS: null };
    }
  });
  return out;
}

// ---- Shared demo offset (.demo-offset.json at the repo root, written by the web Demo tab) ----

export type DemoOffset = Record<PairSymbol, number> & { jitter: boolean };
export const DEMO_OFFSET_FILE = path.resolve(import.meta.dirname, "..", ".demo-offset.json");
export const NEUTRAL_OFFSET: DemoOffset = { "SOL-USD": 1, "BTC-USD": 1, "ETH-USD": 1, jitter: false };

/** Multipliers outside 0.5..1.5 are ignored, so a corrupt file can never push a wild price. */
export function readDemoOffset(): DemoOffset {
  try {
    const raw = JSON.parse(fs.readFileSync(DEMO_OFFSET_FILE, "utf8"));
    const out: DemoOffset = { ...NEUTRAL_OFFSET, jitter: raw.jitter === true };
    for (const p of PAIR_INFO) {
      const m = Number(raw[p.symbol]);
      if (Number.isFinite(m) && m >= 0.5 && m <= 1.5) out[p.symbol] = m;
    }
    return out;
  } catch {
    return { ...NEUTRAL_OFFSET };
  }
}

export function writeDemoOffset(offset: DemoOffset) {
  fs.writeFileSync(DEMO_OFFSET_FILE, JSON.stringify(offset, null, 2) + "\n");
}
