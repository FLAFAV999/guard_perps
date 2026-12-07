// Shapes returned by the app's own API routes (/api/prices, /api/candles, /api/demo).
import type { PairId } from "./constants";

export type Source = "pyth-mainnet" | "pyth-devnet" | "hyperliquid";

export type Quote = {
  /** 6-decimal USD integer, the program's price scale */
  price: number;
  source: Source;
  /** Seconds since Pyth published it; null for a Hyperliquid live mid */
  ageS: number | null;
};

export type PriceFeed = Quote & {
  /** Reference price times the demo multiplier: what the keeper pushes on-chain */
  effective: number;
  multiplier: number;
};

export type PricesResponse = { at: number; jitter: boolean; feeds: Partial<Record<PairId, PriceFeed>> };

export const TIMEFRAMES = ["1m", "5m", "15m", "1h", "4h"] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];
export const TIMEFRAME_SECONDS: Record<Timeframe, number> = { "1m": 60, "5m": 300, "15m": 900, "1h": 3_600, "4h": 14_400 };

/** One OHLC bar in plain USD (not 6-decimal), time in unix seconds at the bar's open */
export type Candle = { time: number; open: number; high: number; low: number; close: number };
export type CandlesResponse = { pair: PairId; tf: Timeframe; source: "hyperliquid" | "pyth-benchmarks"; candles: Candle[] };

export const SOURCE_LABEL: Record<Source, string> = {
  "pyth-mainnet": "Pyth mainnet",
  "pyth-devnet": "Pyth devnet",
  hyperliquid: "Hyperliquid",
};

export type DemoState = { multipliers: Record<PairId, number>; jitter: boolean };
