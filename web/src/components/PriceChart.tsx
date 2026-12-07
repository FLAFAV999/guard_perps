"use client";

import { useEffect, useRef, useState } from "react";
import {
  CandlestickSeries,
  ColorType,
  LineSeries,
  LineStyle,
  createChart,
  type AutoscaleInfo,
  type CandlestickData,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type UTCTimestamp,
} from "lightweight-charts";
import { useProtocol } from "@/lib/protocol";
import { PAIRS, USD_DECIMALS, type PairId } from "@/lib/constants";
import { SOURCE_LABEL, TIMEFRAME_SECONDS, type Candle, type CandlesResponse, type Timeframe } from "@/lib/feeds";

/** Reference prices in plain USD (not 6-decimal integers) */
export type ChartLines = {
  source: "position" | "preview";
  pair: PairId;
  entry: number;
  guard: number | null;
  liq: number;
  tp: number | null;
  sl: number | null;
};

export type ChartStyle = "candles" | "line";

// Mirrors the globals.css tokens; the canvas sits on the card surface so the chart reads as part of its panel
const COLORS = {
  ink: "#f0f7fa",
  muted: "#94adc0",
  grid: "#16242f",
  axis: "#1b2c3a",
  card: "#0c141b",
  crosshairLabel: "#273e52",
  guard: "#1ac8ed",
  short: "#f43f5e",
  long: "#10d48e",
  // EMA stays neutral: amber is reserved for warnings, cyan for the Guardian
  ema: "#94adc0",
};
const EMA_PERIOD = 20;
const CANDLE_REFRESH_MS = 60_000;

function LegendItem({ color, dashed, dotted, label }: { color: string; dashed?: boolean; dotted?: boolean; label: string }) {
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap">
      <span
        aria-hidden="true"
        className="w-4 border-t-2"
        style={{ borderColor: color, borderStyle: dotted ? "dotted" : dashed ? "dashed" : "solid" }}
      />
      {label}
    </span>
  );
}

function ema(candles: Candle[], period: number) {
  const k = 2 / (period + 1);
  const out: { time: UTCTimestamp; value: number }[] = [];
  let prev: number | null = null;
  candles.forEach((c, i) => {
    prev = prev === null ? c.close : c.close * k + prev * (1 - k);
    if (i >= period - 1) out.push({ time: c.time as UTCTimestamp, value: prev });
  });
  return out;
}

const toBar = (c: Candle): CandlestickData<UTCTimestamp> => ({ ...c, time: c.time as UTCTimestamp });

/**
 * The Guard Chart: 200 candles from /api/candles (Hyperliquid, Pyth Benchmarks fallback), the active
 * candle streamed from the live price feed, and the position's Entry / Guardian / Liquidation / TP / SL
 * levels drawn against the price.
 */
export function PriceChart({
  pair,
  tf,
  style,
  showEma,
  lines,
}: {
  pair: PairId;
  tf: Timeframe;
  style: ChartStyle;
  showEma: boolean;
  lines: ChartLines | null;
}) {
  const { feeds, markets } = useProtocol();
  const feed = feeds[pair];
  const market = markets[pair];
  const overlay = lines && lines.pair === pair ? lines : null;
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const lineRef = useRef<ISeriesApi<"Line"> | null>(null);
  const emaRef = useRef<ISeriesApi<"Line"> | null>(null);
  const priceLinesRef = useRef<{ series: ISeriesApi<"Candlestick"> | ISeriesApi<"Line">; line: IPriceLine }[]>([]);
  /** Prices of the drawn reference lines, so autoscale keeps Guard and Liq on screen */
  const linePricesRef = useRef<number[]>([]);
  const barsRef = useRef<Candle[]>([]);
  const [status, setStatus] = useState<{ state: "loading" | "ready" | "error"; text?: string; source?: string }>({ state: "loading" });

  // One chart instance for the component's life; series are swapped by visibility
  useEffect(() => {
    if (!containerRef.current) return;
    const chart = createChart(containerRef.current, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: COLORS.card },
        textColor: COLORS.muted,
        fontFamily: getComputedStyle(document.body).fontFamily,
        fontSize: 12,
      },
      grid: { vertLines: { color: COLORS.grid }, horzLines: { color: COLORS.grid } },
      rightPriceScale: { borderColor: COLORS.axis },
      timeScale: { borderColor: COLORS.axis, timeVisible: true, secondsVisible: false },
      crosshair: {
        horzLine: { labelBackgroundColor: COLORS.crosshairLabel },
        vertLine: { labelBackgroundColor: COLORS.crosshairLabel },
      },
    });
    // The point of this chart is the distance from price to the Guardian and liquidation levels,
    // so the visible range always stretches to include every drawn reference line
    const autoscaleInfoProvider = (original: () => AutoscaleInfo | null): AutoscaleInfo | null => {
      const base = original();
      const lines = linePricesRef.current;
      if (lines.length === 0 || !base?.priceRange) return base;
      const lo = Math.min(...lines, base.priceRange.minValue);
      const hi = Math.max(...lines, base.priceRange.maxValue);
      const pad = (hi - lo) * 0.04;
      return { ...base, priceRange: { minValue: lo - pad, maxValue: hi + pad } };
    };
    const priceFormat = { type: "price" as const, precision: 2, minMove: 0.01 };
    candleRef.current = chart.addSeries(CandlestickSeries, {
      upColor: COLORS.long,
      downColor: COLORS.short,
      borderUpColor: COLORS.long,
      borderDownColor: COLORS.short,
      wickUpColor: COLORS.long,
      wickDownColor: COLORS.short,
      priceFormat,
      priceLineVisible: false,
      autoscaleInfoProvider,
    });
    lineRef.current = chart.addSeries(LineSeries, {
      color: COLORS.ink,
      lineWidth: 2,
      priceFormat,
      priceLineVisible: false,
      visible: false,
      autoscaleInfoProvider,
    });
    emaRef.current = chart.addSeries(LineSeries, {
      color: COLORS.ema,
      lineWidth: 1,
      priceFormat,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      visible: false,
    });
    chartRef.current = chart;
    return () => {
      chart.remove();
      chartRef.current = null;
      candleRef.current = null;
      lineRef.current = null;
      emaRef.current = null;
      priceLinesRef.current = [];
    };
  }, []);

  // Candles/Line and EMA visibility
  useEffect(() => {
    candleRef.current?.applyOptions({ visible: style === "candles" });
    lineRef.current?.applyOptions({ visible: style === "line" });
    emaRef.current?.applyOptions({ visible: showEma });
  }, [style, showEma]);

  const draw = (fit: boolean) => {
    const bars = barsRef.current;
    candleRef.current?.setData(bars.map(toBar));
    lineRef.current?.setData(bars.map((c) => ({ time: c.time as UTCTimestamp, value: c.close })));
    emaRef.current?.setData(ema(bars, EMA_PERIOD));
    if (fit) chartRef.current?.timeScale().fitContent();
  };

  // History: reload on pair/timeframe change and once a minute so gaps from a sleeping tab close
  useEffect(() => {
    let cancelled = false;
    barsRef.current = [];
    draw(false);
    setStatus({ state: "loading" });
    async function load(first: boolean) {
      try {
        const res = await fetch(`/api/candles?pair=${pair}-USD&tf=${tf}`, { cache: "no-store" });
        const body = (await res.json()) as CandlesResponse & { error?: string };
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        if (cancelled) return;
        // Keep the live candle built from ticks if it is newer than the history's last bar
        const live = barsRef.current.at(-1);
        const bars = body.candles.slice();
        if (live && bars.length && live.time >= bars[bars.length - 1].time) {
          if (live.time === bars[bars.length - 1].time) bars[bars.length - 1] = live;
          else bars.push(live);
        }
        barsRef.current = bars;
        draw(first);
        setStatus({ state: "ready", source: body.source === "hyperliquid" ? "Hyperliquid" : "Pyth Benchmarks" });
      } catch (e) {
        if (!cancelled && first) setStatus({ state: "error", text: e instanceof Error ? e.message : String(e) });
      }
    }
    load(true);
    const id = setInterval(() => load(false), CANDLE_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
    // draw only touches refs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pair, tf]);

  // Live ticks: the effective feed price (reference x demo multiplier) moves the active candle
  const tick = feed?.effective;
  useEffect(() => {
    if (tick === undefined || status.state !== "ready") return;
    const bars = barsRef.current;
    const last = bars.at(-1);
    if (!last) return;
    const value = tick / USD_DECIMALS;
    const step = TIMEFRAME_SECONDS[tf];
    const bucket = Math.floor(Date.now() / 1000 / step) * step;
    let bar: Candle;
    if (bucket > last.time) {
      bar = { time: bucket, open: last.close, high: Math.max(last.close, value), low: Math.min(last.close, value), close: value };
      bars.push(bar);
      if (bars.length > 400) bars.shift();
    } else {
      bar = { ...last, high: Math.max(last.high, value), low: Math.min(last.low, value), close: value };
      bars[bars.length - 1] = bar;
    }
    candleRef.current?.update(toBar(bar));
    lineRef.current?.update({ time: bar.time as UTCTimestamp, value: bar.close });
    const e = ema(bars.slice(-EMA_PERIOD * 4), EMA_PERIOD).at(-1);
    if (e) emaRef.current?.update(e);
  }, [tick, tf, status.state]);

  // Horizontal reference lines: on-chain oracle plus the position or order preview levels
  useEffect(() => {
    const targets = [candleRef.current, lineRef.current].filter((s): s is NonNullable<typeof s> => s !== null);
    priceLinesRef.current.forEach(({ series, line }) => series.removePriceLine(line));
    priceLinesRef.current = [];
    linePricesRef.current = [];
    const add = (price: number | null, color: string, title: string, lineStyle: LineStyle) => {
      if (price === null || !Number.isFinite(price) || price <= 0) return;
      linePricesRef.current.push(price);
      for (const series of targets) {
        priceLinesRef.current.push({
          series,
          line: series.createPriceLine({ price, color, title, lineStyle, lineWidth: 1, axisLabelVisible: true }),
        });
      }
    };
    if (market) add(Number(market.oraclePrice) / USD_DECIMALS, COLORS.muted, "Oracle", LineStyle.Dotted);
    if (overlay) {
      add(overlay.entry, COLORS.ink, "Entry", LineStyle.Dashed);
      add(overlay.guard, COLORS.guard, "Guardian", LineStyle.Dashed);
      add(overlay.liq, COLORS.short, "Liq", LineStyle.Dashed);
      add(overlay.tp, COLORS.long, "TP", LineStyle.Dashed);
      add(overlay.sl, COLORS.short, "SL", LineStyle.Dotted);
    }
    chartRef.current?.priceScale("right").applyOptions({ autoScale: true });
  }, [overlay, market]);

  const multiplier = feed?.multiplier ?? 1;

  return (
    <div className="flex h-full flex-col">
      <div className="relative min-h-0 flex-1">
        <div ref={containerRef} className="absolute inset-0" />
        {status.state !== "ready" && (
          <div className="absolute inset-0 grid place-items-center bg-card/90 px-6 text-center text-sm text-ink-muted" role="status">
            {status.state === "error"
              ? `${PAIRS[pair].label} candles unavailable: ${status.text}. Retrying every minute.`
              : `Loading ${PAIRS[pair].label} ${tf} candles…`}
          </div>
        )}
      </div>

      <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-line px-3 py-1.5 text-xs text-ink-muted">
        <span>
          Candles: <span className="text-ink">{status.source ?? "…"}</span>. Live:{" "}
          <span className="text-ink">{feed ? SOURCE_LABEL[feed.source] : "…"}</span>
          {multiplier !== 1 && <span className="text-warn"> x{multiplier.toFixed(4)} demo offset</span>}
        </span>
        <LegendItem color={COLORS.muted} dotted label="On-chain oracle" />
        {showEma && <LegendItem color={COLORS.ema} label={`EMA ${EMA_PERIOD}`} />}
        {overlay ? (
          <>
            <span className="text-ink">{overlay.source === "position" ? "Your position:" : "Order preview:"}</span>
            <LegendItem color={COLORS.ink} dashed label="Entry" />
            {overlay.guard !== null && <LegendItem color={COLORS.guard} dashed label="Guardian rescue" />}
            <LegendItem color={COLORS.short} dashed label="Liquidation" />
            {overlay.tp !== null && <LegendItem color={COLORS.long} dashed label="Take-profit" />}
            {overlay.sl !== null && <LegendItem color={COLORS.short} dotted label="Stop-loss" />}
          </>
        ) : (
          <span>Entry, Guardian and liquidation lines appear while you set up an order or select a position.</span>
        )}
      </div>
    </div>
  );
}
