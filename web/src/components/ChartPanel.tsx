"use client";

import { useEffect, useRef, useState } from "react";
import { PAIRS, type PairId } from "@/lib/constants";
import { TIMEFRAMES, type Timeframe } from "@/lib/feeds";
import { TabList, tabPanelProps } from "./Tabs";
import { PriceChart, type ChartLines, type ChartStyle } from "./PriceChart";
import { TradingViewChart, type TvInterval } from "./TradingViewChart";

type Mode = "guard" | "tv";

const MODES = [
  { id: "guard", label: "Guard Chart" },
  { id: "tv", label: "TV External" },
] as const;

const TF_NAMES: Record<Timeframe, string> = { "1m": "1 minute", "5m": "5 minutes", "15m": "15 minutes", "1h": "1 hour", "4h": "4 hours" };
const TV_INTERVAL: Record<Timeframe, TvInterval> = { "1m": "1", "5m": "5", "15m": "15", "1h": "60", "4h": "240" };

export function ChartPanel({ pair, lines }: { pair: PairId; lines: ChartLines | null }) {
  const [mode, setMode] = useState<Mode>("guard");
  const [tf, setTf] = useState<Timeframe>("15m");
  const [style, setStyle] = useState<ChartStyle>("candles");
  const [showEma, setShowEma] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const stageRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === stageRef.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
    else stageRef.current?.requestFullscreen().catch(() => undefined);
  }

  return (
    <section ref={stageRef} aria-label={`${PAIRS[pair].label} price chart`} className="panel area-chart flex min-w-0 flex-col overflow-hidden">
      <div className="flex flex-wrap items-center gap-x-3 border-b border-line">
        <TabList items={MODES} value={mode} onChange={setMode} idPrefix="chart" label="Chart source" />
        <div className="ml-auto flex flex-wrap items-center gap-x-2 gap-y-1 px-1.5 py-1">
          <div role="group" aria-label="Timeframe" className="flex gap-0.5">
            {TIMEFRAMES.map((t) => (
              <button key={t} type="button" aria-pressed={tf === t} aria-label={TF_NAMES[t]} onClick={() => setTf(t)} className="seg num">
                {t}
              </button>
            ))}
          </div>
          <span aria-hidden="true" className="h-5 border-l border-line" />
          <div role="group" aria-label="Chart type" className="flex gap-0.5">
            <button type="button" aria-pressed={style === "candles"} onClick={() => setStyle("candles")} className="seg">
              Candles
            </button>
            <button type="button" aria-pressed={style === "line"} onClick={() => setStyle("line")} className="seg">
              Line
            </button>
          </div>
          {mode === "guard" && (
            <button type="button" aria-pressed={showEma} onClick={() => setShowEma((v) => !v)} className="seg" title="20-period exponential moving average">
              EMA 20
            </button>
          )}
          <span aria-hidden="true" className="h-5 border-l border-line" />
          <button type="button" onClick={toggleFullscreen} aria-pressed={fullscreen} className="seg flex items-center gap-1.5" title="Escape also exits fullscreen">
            <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3">
              <path d="M1 4V1h3M8 1h3v3M11 8v3H8M4 11H1V8" fill="none" stroke="currentColor" strokeWidth="1.3" />
            </svg>
            {fullscreen ? "Exit fullscreen" : "Fullscreen"}
          </button>
        </div>
      </div>

      <div className="relative min-h-0 flex-1 bg-card">
        <div {...tabPanelProps("chart", "guard", mode === "guard")} className="absolute inset-0">
          <PriceChart pair={pair} tf={tf} style={style} showEma={showEma} lines={lines} />
        </div>
        <div {...tabPanelProps("chart", "tv", mode === "tv")} className="absolute inset-0">
          {/* Mounted only while selected: tv.js is a third-party script, loaded on demand */}
          {mode === "tv" && (
            <TradingViewChart
              symbol={PAIRS[pair].tvSymbol}
              interval={TV_INTERVAL[tf]}
              style={style === "candles" ? "1" : "2"}
              onFallback={() => setMode("guard")}
            />
          )}
        </div>
      </div>
    </section>
  );
}
