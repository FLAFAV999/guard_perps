// Live reference prices for SOL/BTC/ETH (Pyth mainnet, Pyth devnet or Hyperliquid, freshest first),
// with the demo multiplier the keeper applies. Cached for 1s so many open tabs cost one upstream read.
import { NextResponse } from "next/server";
import { PAIR_IDS } from "@/lib/constants";
import type { PricesResponse } from "@/lib/feeds";
import { fetchReferencePrices, multiplierOf, readDemoOffset } from "@/lib/server/prices";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CACHE_MS = 1_000;
let cached: { at: number; body: PricesResponse } | null = null;
let inflight: Promise<PricesResponse> | null = null;

async function load(): Promise<PricesResponse> {
  const [quotes, offset] = [await fetchReferencePrices(), readDemoOffset()];
  const feeds: PricesResponse["feeds"] = {};
  for (const id of PAIR_IDS) {
    const q = quotes[id];
    if (!q) continue;
    const multiplier = multiplierOf(offset, id);
    feeds[id] = { ...q, multiplier, effective: Math.round(q.price * multiplier) };
  }
  return { at: Date.now(), jitter: offset.jitter, feeds };
}

export async function GET() {
  if (cached && Date.now() - cached.at < CACHE_MS) return NextResponse.json(cached.body);
  inflight ??= load().finally(() => {
    inflight = null;
  });
  try {
    const body = await inflight;
    cached = { at: Date.now(), body };
    return NextResponse.json(body);
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
