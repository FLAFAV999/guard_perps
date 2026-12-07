// 200 OHLC candles for the Guard Chart: Hyperliquid candleSnapshot first, Pyth Benchmarks (TradingView
// UDF shim) as the fallback. GET /api/candles?pair=SOL-USD&tf=15m
import { NextResponse } from "next/server";
import { PAIRS, PAIR_IDS, type PairId } from "@/lib/constants";
import { TIMEFRAMES, TIMEFRAME_SECONDS, type Candle, type CandlesResponse, type Timeframe } from "@/lib/feeds";
import { HYPERLIQUID_INFO } from "@/lib/server/prices";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const COUNT = 200;
const TIMEOUT_MS = 6_000;
const BENCHMARKS = "https://benchmarks.pyth.network/v1/shims/tradingview/history";
const BENCHMARK_RESOLUTION: Record<Timeframe, string> = { "1m": "1", "5m": "5", "15m": "15", "1h": "60", "4h": "240" };

const cache = new Map<string, { at: number; body: CandlesResponse }>();

async function fromHyperliquid(pair: PairId, tf: Timeframe, from: number, to: number): Promise<Candle[]> {
  const res = await fetch(HYPERLIQUID_INFO, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin: PAIRS[pair].coin, interval: tf, startTime: from * 1000, endTime: to * 1000 } }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status}`);
  const rows = (await res.json()) as { t: number; o: string; h: string; l: string; c: string }[];
  if (!Array.isArray(rows) || rows.length === 0) throw new Error("Hyperliquid returned no candles");
  return rows.map((r) => ({ time: Math.floor(r.t / 1000), open: Number(r.o), high: Number(r.h), low: Number(r.l), close: Number(r.c) }));
}

async function fromBenchmarks(pair: PairId, tf: Timeframe, from: number, to: number): Promise<Candle[]> {
  const url = `${BENCHMARKS}?symbol=Crypto.${pair}/USD&resolution=${BENCHMARK_RESOLUTION[tf]}&from=${from}&to=${to}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
  if (!res.ok) throw new Error(`Pyth Benchmarks HTTP ${res.status}`);
  const body = (await res.json()) as { s: string; t: number[]; o: number[]; h: number[]; l: number[]; c: number[] };
  if (body.s !== "ok" || !body.t?.length) throw new Error(`Pyth Benchmarks status ${body.s}`);
  return body.t.map((t, i) => ({ time: t, open: body.o[i], high: body.h[i], low: body.l[i], close: body.c[i] }));
}

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const pair = (params.get("pair") ?? "SOL-USD").replace(/-USD$/, "") as PairId;
  const tf = (params.get("tf") ?? "15m") as Timeframe;
  if (!PAIR_IDS.includes(pair)) return NextResponse.json({ error: "Unknown pair." }, { status: 400 });
  if (!TIMEFRAMES.includes(tf)) return NextResponse.json({ error: "Unknown timeframe." }, { status: 400 });

  const key = `${pair}:${tf}`;
  const step = TIMEFRAME_SECONDS[tf];
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < Math.min(step * 250, 30_000)) return NextResponse.json(hit.body);

  const to = Math.floor(Date.now() / 1000);
  const from = to - step * COUNT;
  const errors: string[] = [];
  for (const [source, load] of [
    ["hyperliquid", fromHyperliquid],
    ["pyth-benchmarks", fromBenchmarks],
  ] as const) {
    try {
      const candles = (await load(pair, tf, from, to))
        .filter((c) => [c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v) && v > 0))
        .sort((a, b) => a.time - b.time)
        .slice(-COUNT);
      const body: CandlesResponse = { pair, tf, source, candles };
      cache.set(key, { at: Date.now(), body });
      return NextResponse.json(body);
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (hit) return NextResponse.json(hit.body);
  return NextResponse.json({ error: `No candle source answered: ${errors.join("; ")}` }, { status: 502 });
}
