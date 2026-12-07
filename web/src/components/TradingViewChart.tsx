"use client";

import { useEffect, useId, useRef, useState } from "react";

type TvWidgetCtor = new (options: Record<string, unknown>) => unknown;

declare global {
  interface Window {
    TradingView?: { widget: TvWidgetCtor };
  }
}

const TV_SRC = "https://s3.tradingview.com/tv.js";
const LOAD_TIMEOUT_MS = 20_000;
let tvScript: Promise<void> | null = null;

/** Loads tv.js once, on demand, after the page has rendered: never a render-blocking script */
function loadTradingView(): Promise<void> {
  if (window.TradingView) return Promise.resolve();
  if (!tvScript) {
    tvScript = new Promise<void>((resolve, reject) => {
      const s = document.createElement("script");
      s.src = TV_SRC;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        tvScript = null;
        s.remove();
        reject(new Error("tv.js could not load"));
      };
      document.head.appendChild(s);
    });
  }
  return tvScript;
}

export type TvInterval = "1" | "5" | "15" | "60" | "240";
/** TradingView bar styles: 1 candles, 2 line, 3 area */
export type TvStyle = "1" | "2" | "3";

export function TradingViewChart({
  symbol,
  interval,
  style,
  onFallback,
}: {
  symbol: string;
  interval: TvInterval;
  style: TvStyle;
  onFallback: () => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const containerId = `tv-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    let observer: MutationObserver | null = null;
    setStatus("loading");
    const timeout = setTimeout(() => !cancelled && setStatus((s) => (s === "loading" ? "error" : s)), LOAD_TIMEOUT_MS);

    loadTradingView()
      .then(() => {
        if (cancelled || !window.TradingView) return;
        host.replaceChildren();
        const target = document.createElement("div");
        target.id = containerId;
        target.style.height = "100%";
        target.style.width = "100%";
        host.appendChild(target);

        // The widget inserts an iframe; the chart is ready once that iframe has loaded
        const watch = (iframe: HTMLIFrameElement) => iframe.addEventListener("load", () => !cancelled && setStatus("ready"), { once: true });
        observer = new MutationObserver(() => {
          const iframe = target.querySelector("iframe");
          if (iframe) {
            observer?.disconnect();
            watch(iframe);
          }
        });
        observer.observe(target, { childList: true, subtree: true });

        new window.TradingView.widget({
          container_id: containerId,
          autosize: true,
          symbol,
          interval,
          style,
          timezone: "Etc/UTC",
          theme: "dark",
          locale: "en",
          // Mirrors the globals.css tokens: canvas on the card surface, like the Guard Chart
          toolbar_bg: "#0C141B",
          backgroundColor: "#0C141B",
          gridColor: "#16242F",
          enable_publishing: false,
          allow_symbol_change: false,
          hide_top_toolbar: false,
          hide_side_toolbar: false,
          withdateranges: true,
          save_image: false,
          details: false,
          hotlist: false,
          calendar: false,
          overrides: {
            "paneProperties.background": "#0C141B",
            "paneProperties.backgroundType": "solid",
            "paneProperties.vertGridProperties.color": "#16242F",
            "paneProperties.horzGridProperties.color": "#16242F",
            "scalesProperties.lineColor": "#1B2C3A",
            "scalesProperties.textColor": "#94ADC0",
            "mainSeriesProperties.candleStyle.upColor": "#10D48E",
            "mainSeriesProperties.candleStyle.downColor": "#F43F5E",
            "mainSeriesProperties.candleStyle.borderUpColor": "#10D48E",
            "mainSeriesProperties.candleStyle.borderDownColor": "#F43F5E",
            "mainSeriesProperties.candleStyle.wickUpColor": "#10D48E",
            "mainSeriesProperties.candleStyle.wickDownColor": "#F43F5E",
          },
          loading_screen: { backgroundColor: "#0C141B", foregroundColor: "#94ADC0" },
        });
      })
      .catch(() => !cancelled && setStatus("error"));

    return () => {
      cancelled = true;
      clearTimeout(timeout);
      observer?.disconnect();
      host.replaceChildren();
    };
  }, [symbol, interval, style, containerId, attempt]);

  return (
    <div className="relative h-full w-full bg-card">
      <div ref={hostRef} className="absolute inset-0" />
      {status === "loading" && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center text-sm text-ink-muted" role="status">
          Loading the TradingView chart for {symbol}…
        </div>
      )}
      {status === "error" && (
        <div className="absolute inset-0 grid place-items-center bg-card px-6 text-center" role="alert">
          <div className="max-w-sm text-sm">
            <p className="text-ink">The TradingView chart did not load.</p>
            <p className="mt-1 text-ink-muted">
              tv.js may be blocked by an ad blocker or the network. The Guard Chart loads its own candles and does not need it.
            </p>
            <div className="mt-3 flex flex-wrap justify-center gap-2">
              <button type="button" onClick={() => setAttempt((n) => n + 1)} className="tap rounded border border-line-strong px-3 text-sm hover:bg-raise">
                Retry TradingView
              </button>
              <button type="button" onClick={onFallback} className="tap rounded bg-ink px-3 text-sm font-medium text-on-accent hover:bg-ink/90">
                Open the Guard Chart
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
