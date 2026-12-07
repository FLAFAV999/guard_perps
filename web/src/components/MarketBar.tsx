"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useProtocol } from "@/lib/protocol";
import { MAX_ORACLE_AGE_S, ORACLE_WARN_AGE_S, PAIRS, PAIR_IDS, USD_DECIMALS, type PairId } from "@/lib/constants";
import { SOURCE_LABEL, type PriceFeed } from "@/lib/feeds";
import { longSharePct } from "@/lib/perpMath";
import { sol, usd } from "@/lib/format";

function Stat({ label, children, title }: { label: string; children: ReactNode; title?: string }) {
  return (
    <div className="min-w-0" title={title}>
      <dt className="text-xs whitespace-nowrap text-ink-muted">{label}</dt>
      <dd className="num mt-0.5 text-sm font-medium whitespace-nowrap text-ink">{children}</dd>
    </div>
  );
}

function feedText(feed: PriceFeed | undefined, failed: boolean) {
  if (feed) return usd(feed.effective);
  return failed ? "unavailable" : "…";
}

/** Pair dropdown: disclosure button plus a list of choices. Escape or an outside click closes it. */
function PairSelect({ pair, onPair }: { pair: PairId; onPair: (p: PairId) => void }) {
  const [open, setOpen] = useState(false);
  const ids = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const { feeds, feedsError, markets } = useProtocol();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={wrapRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={open}
        aria-controls={`${ids}-list`}
        onClick={() => setOpen((v) => !v)}
        className="tap flex items-center gap-2 rounded px-1.5 text-lg font-semibold tracking-tight hover:bg-raise"
      >
        {PAIRS[pair].label}
        <svg aria-hidden="true" viewBox="0 0 12 12" className={`size-3 text-ink-muted transition-transform ${open ? "rotate-180" : ""}`}>
          <path d="M2 4.5 6 8l4-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
        <span className="sr-only">, choose market</span>
      </button>
      {open && (
        <ul
          id={`${ids}-list`}
          aria-label="Markets"
          className="absolute top-full left-0 z-30 mt-1 w-72 rounded-md border border-line-strong bg-raise p-1 shadow-lg shadow-black/40"
        >
          {PAIR_IDS.map((id) => (
            <li key={id}>
              <button
                type="button"
                aria-current={id === pair ? "true" : undefined}
                onClick={() => {
                  onPair(id);
                  setOpen(false);
                  buttonRef.current?.focus();
                }}
                className={`tap flex w-full items-center justify-between gap-3 rounded px-2.5 text-left text-sm hover:bg-card ${
                  id === pair ? "bg-card font-medium text-ink" : "text-ink"
                }`}
              >
                <span className="flex items-center gap-2">
                  {PAIRS[id].label}
                  <span className="text-xs text-ink-muted">{markets[id]?.maxLeverage ?? 10}x</span>
                </span>
                <span className="num text-ink-muted">{feedText(feeds[id], Boolean(feedsError))}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function MarketBar({ pair, onPair }: { pair: PairId; onPair: (p: PairId) => void }) {
  const { feeds, feedsError, markets, pool, chainError, vaultAvailable, capacity, now } = useProtocol();
  const meta = PAIRS[pair];
  const feed = feeds[pair];
  const market = markets[pair];
  const oracleAge = market ? Math.max(0, now - market.lastUpdated) : null;
  // Amber is the warning colour; rose stays reserved for short side and PnL
  const oracleTone = oracleAge === null ? "" : oracleAge >= ORACLE_WARN_AGE_S ? "text-warn" : "text-ink-muted";
  const vaultUsd = vaultAvailable !== null && pool ? (vaultAvailable / 1e9) * (Number(pool.solOraclePrice) / USD_DECIMALS) : null;
  const longPct = market ? longSharePct(market) : null;
  const oi = market ? market.totalLongSizeUsd + market.totalShortSizeUsd : null;

  return (
    <section aria-label="Market" className="panel area-market min-w-0">
      {/* Watchlist strip: every pair's live price, one click to switch */}
      <div className="flex items-center gap-1 overflow-x-auto border-b border-line px-2 py-1" role="group" aria-label="Watchlist">
        {PAIR_IDS.map((id) => (
          <button key={id} type="button" aria-pressed={id === pair} onClick={() => onPair(id)} className="seg flex items-center gap-2 whitespace-nowrap">
            <span className="text-ink">{PAIRS[id].label}</span>
            <span className="num">{feedText(feeds[id], Boolean(feedsError))}</span>
          </button>
        ))}
        <span className="ml-auto pl-2 text-xs whitespace-nowrap text-ink-muted">All markets live on Devnet</span>
      </div>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 px-2 py-2">
        <div className="flex items-center gap-2">
          <PairSelect pair={pair} onPair={onPair} />
          <span className="num rounded border border-line-strong px-1.5 py-0.5 text-xs font-medium text-ink" title="Maximum leverage on this market">
            {market?.maxLeverage ?? 10}x
          </span>
        </div>

        <dl className="flex flex-wrap items-start gap-x-6 gap-y-2">
          <Stat
            label="Live price"
            title={`Freshest of Pyth mainnet, Pyth devnet (account ${meta.pythAccount.toBase58()}) and Hyperliquid`}
          >
            {feed ? (
              <>
                {usd(feed.effective)}
                <span className="ml-1.5 text-xs font-normal text-ink-muted">
                  {SOURCE_LABEL[feed.source]}
                  {feed.ageS !== null ? ` ${feed.ageS}s` : ""}
                </span>
              </>
            ) : feedsError ? (
              <span className="text-warn">unavailable</span>
            ) : (
              "…"
            )}
          </Stat>
          <Stat label="On-chain oracle" title="The price stored on the GuardPerp market account; every order fills here">
            {market ? usd(market.oraclePrice) : chainError ? <span className="text-warn">unavailable</span> : "…"}
          </Stat>
          <Stat label="Oracle age">
            {oracleAge !== null ? (
              <span className={oracleTone}>{oracleAge > MAX_ORACLE_AGE_S ? `stale ${oracleAge}s` : `${oracleAge}s / ${MAX_ORACLE_AGE_S}s`}</span>
            ) : (
              "…"
            )}
          </Stat>
          <Stat label="Skew L / S" title="Share of this market's open interest on each side; the open fee rises for trades that add to the heavier side">
            {longPct === null ? (
              <span className="font-normal text-ink-muted">no open interest</span>
            ) : (
              <>
                <span className="text-long-text">{longPct.toFixed(0)}%</span>
                <span className="text-ink-muted"> / </span>
                <span className="text-short-text">{(100 - longPct).toFixed(0)}%</span>
              </>
            )}
          </Stat>
          <Stat label="Open interest">{oi !== null ? usd(oi) : "…"}</Stat>
          <Stat
            label="Global OI / Free LP"
            title="Open interest across all markets against LP capital (vault minus collateral locked in open positions). New orders must fit in what is left."
          >
            {capacity ? (
              <>
                {usd(capacity.globalOiUsd)}
                <span className="text-ink-muted"> / </span>
                {usd(capacity.freeLpUsd)}
                <span className="ml-1.5 text-xs font-normal text-ink-muted">{usd(capacity.remainingOiUsd)} left</span>
              </>
            ) : (
              "…"
            )}
          </Stat>
          <Stat label="Pool liquidity" title="Shared vault balance minus its rent-exempt minimum: what the program can pay out across all markets">
            {vaultAvailable !== null ? (
              <>
                {sol(vaultAvailable, 3)}
                {vaultUsd !== null && <span className="ml-1.5 text-xs font-normal text-ink-muted">${vaultUsd.toFixed(2)}</span>}
              </>
            ) : (
              "…"
            )}
          </Stat>
        </dl>
      </div>
    </section>
  );
}
