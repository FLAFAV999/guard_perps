"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { useProtocol } from "@/lib/protocol";
import { useActivity } from "@/lib/activity";
import { PAIRS, USD_DECIMALS, VAULT_PDA, type PairId } from "@/lib/constants";
import { guardPrice, liquidationPrice, type MarketState, type PositionState } from "@/lib/perpMath";
import { sol } from "@/lib/format";
import { TabList, tabPanelProps } from "./Tabs";
import { ShieldMark } from "./ShieldMark";
import { TxLink, describeEvent, isTrade, sizeMeaning, timeText } from "./activityFormat";

type Tag = "guard" | "liq" | "tp" | "sl";
type Level = { cents: number; side: "ask" | "bid"; tags: Set<Tag>; size: number; positions: number; total: number };

// Grouping steps per pair, in cents: a BTC book grouped by one cent would be one row per position
const TICKS: Record<PairId, { cents: number; label: string }[]> = {
  SOL: [
    { cents: 1, label: "0.01" },
    { cents: 10, label: "0.10" },
    { cents: 100, label: "1" },
  ],
  BTC: [
    { cents: 100, label: "1" },
    { cents: 1_000, label: "10" },
    { cents: 10_000, label: "100" },
  ],
  ETH: [
    { cents: 10, label: "0.10" },
    { cents: 100, label: "1" },
    { cents: 1_000, label: "10" },
  ],
};
const MAX_ROWS = 12;

const TAG_TEXT: Record<Tag, string> = { guard: "Guard", liq: "Liq", tp: "TP", sl: "SL" };

/**
 * Real trigger levels from open Position PDAs, grouped by tick. Size is the notional (USD, at entry)
 * of the positions that trigger at that level; Total is cumulative outward from the oracle.
 */
function buildBook(positions: PositionState[], market: MarketState, tickCents: number) {
  const oracleCents = Number(market.oraclePrice) / 10_000;
  const buckets = new Map<string, Level>();
  const push = (price: number | null, tag: Tag, size: number) => {
    if (price === null || !Number.isFinite(price) || price <= 0) return;
    const cents = price * 100;
    const side = cents > oracleCents ? "ask" : "bid";
    const bucket = (side === "ask" ? Math.ceil(cents / tickCents) : Math.floor(cents / tickCents)) * tickCents;
    const key = `${side}:${bucket}`;
    const level = buckets.get(key) ?? { cents: bucket, side, tags: new Set<Tag>(), size: 0, positions: 0, total: 0 };
    level.tags.add(tag);
    level.size += size;
    level.positions += 1;
    buckets.set(key, level);
  };

  for (const p of positions) {
    const entry = Number(p.entryPrice) / USD_DECIMALS;
    const size = Number(p.sizeUsd) / USD_DECIMALS;
    if (p.guardLossBps > 0 && p.rescueCount === 0) push(guardPrice(entry, p.isLong, p.guardLossBps, p.leverage), "guard", size);
    push(liquidationPrice(entry, p.isLong, market.maintenanceMarginBps, p.leverage), "liq", size);
    if (p.takeProfitPrice > 0n) push(Number(p.takeProfitPrice) / USD_DECIMALS, "tp", size);
    if (p.stopLossPrice > 0n) push(Number(p.stopLossPrice) / USD_DECIMALS, "sl", size);
  }

  const all = [...buckets.values()];
  const asks = all.filter((l) => l.side === "ask").sort((a, b) => a.cents - b.cents).slice(0, MAX_ROWS);
  const bids = all.filter((l) => l.side === "bid").sort((a, b) => b.cents - a.cents).slice(0, MAX_ROWS);
  let run = 0;
  for (const l of asks) l.total = run += l.size;
  run = 0;
  for (const l of bids) l.total = run += l.size;
  const max = Math.max(asks.at(-1)?.total ?? 0, bids.at(-1)?.total ?? 0);
  return { asks: asks.reverse(), bids, max };
}

function LevelRow({ level, max }: { level: Level; max: number }) {
  const ask = level.side === "ask";
  const width = max > 0 ? `${Math.max(2, (level.total / max) * 100)}%` : "0%";
  // Depth bar across the whole row: cumulative size relative to the deepest side (15% tint of the side colour)
  const tint = ask ? "rgba(244, 63, 94, 0.15)" : "rgba(16, 212, 142, 0.15)";
  const tags = [...level.tags];
  return (
    <tr style={{ background: `linear-gradient(90deg, ${tint} ${width}, transparent ${width})` }}>
      <td className="py-1 pl-2">
        <span className={`num font-medium ${ask ? "text-short-text" : "text-long-text"}`}>{(level.cents / 100).toFixed(2)}</span>
        <span className="ml-1.5 inline-flex items-center gap-1 align-middle">
          {tags.map((t) =>
            t === "guard" ? (
              <span key={t} className="inline-flex items-center gap-0.5 text-xs text-guard">
                <ShieldMark className="size-3" />
                {TAG_TEXT[t]}
              </span>
            ) : (
              <span key={t} className="text-xs text-ink-muted">
                {TAG_TEXT[t]}
              </span>
            ),
          )}
        </span>
      </td>
      <td className="num py-1 text-right">{level.size.toFixed(2)}</td>
      <td className="num py-1 pr-2 text-right">{level.total.toFixed(2)}</td>
    </tr>
  );
}

function RiskBook({ pair }: { pair: PairId }) {
  const { markets, pool, positions: all, positionsStatus, positionsError, feeds, vaultAvailable } = useProtocol();
  const market = markets[pair];
  const positions = useMemo(() => all.filter((p) => p.pair === pair), [all, pair]);
  const [tick, setTick] = useState<number>(TICKS[pair][0].cents);
  useEffect(() => setTick(TICKS[pair][0].cents), [pair]);
  const ids = useId();
  const book = useMemo(() => (market ? buildBook(positions, market, tick) : null), [positions, market, tick]);
  const oracle = market ? Number(market.oraclePrice) / USD_DECIMALS : null;
  const liveUsd = feeds[pair] ? feeds[pair].effective / USD_DECIMALS : null;
  const drift = oracle && liveUsd ? ((liveUsd - oracle) / oracle) * 100 : null;
  const vaultUsd = vaultAvailable !== null && pool ? (vaultAvailable / 1e9) * (Number(pool.solOraclePrice) / USD_DECIMALS) : null;

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between gap-2 px-2 py-1.5">
        <h3 className="text-xs font-medium text-ink">Pool Depth &amp; Risk Book</h3>
        <div className="flex items-center gap-1.5">
          <label htmlFor={`${ids}-tick`} className="text-xs text-ink-muted">
            Group
          </label>
          <select
            id={`${ids}-tick`}
            value={tick}
            onChange={(e) => setTick(Number(e.target.value))}
            className="num h-8 rounded border border-line bg-raise px-1.5 text-xs text-ink"
          >
            {TICKS[pair].map((t) => (
              <option key={t.cents} value={t.cents}>
                {t.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="relative min-h-0 flex-1">
        <div className="absolute inset-0 overflow-y-auto">
          {!market ? (
            <p className="p-3 text-xs text-ink-muted" role="status">
              Loading the market account from devnet…
            </p>
          ) : positionsStatus === "loading" ? (
            <p className="p-3 text-xs text-ink-muted" role="status">
              Scanning open positions on devnet…
            </p>
          ) : positionsStatus === "error" ? (
            <p className="p-3 text-xs text-warn" role="alert">
              Could not load positions: {positionsError}. Retrying every 6s.
            </p>
          ) : (
            <table className="w-full text-xs">
              <caption className="sr-only">
                Trigger levels from open positions: asks above the oracle price, bids below. Every order fills at the oracle price.
              </caption>
              <thead className="sticky top-0 z-10 bg-card text-ink-muted">
                <tr>
                  <th scope="col" className="py-1 pl-2 text-left font-normal">
                    Price
                  </th>
                  <th scope="col" className="py-1 pl-1.5 text-right font-normal whitespace-nowrap">
                    Size (USD)
                  </th>
                  <th scope="col" className="py-1 pr-2 text-right font-normal">
                    Total (USD)
                  </th>
                </tr>
              </thead>
              <tbody>
                {book && book.asks.length === 0 && (
                  <tr>
                    <td colSpan={3} className="px-2 py-2 text-ink-muted">
                      No trigger levels above the oracle.
                    </td>
                  </tr>
                )}
                {book?.asks.map((l) => <LevelRow key={`a${l.cents}`} level={l} max={book.max} />)}
              </tbody>
              <tbody>
                <tr className="border-y border-line bg-raise">
                  <td colSpan={3} className="px-2 py-1.5">
                    <div className="num flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                      <span>
                        <span className="text-ink-muted">Oracle fill </span>
                        <span className="text-sm font-semibold text-ink">{oracle?.toFixed(2) ?? "…"}</span>
                      </span>
                      <span className="text-ink-muted">Spread 0.00 (pool fills at oracle)</span>
                      {drift !== null && (
                        <span className="text-ink-muted">
                          Live {liveUsd?.toFixed(2)} ({drift >= 0 ? "+" : ""}
                          {drift.toFixed(2)}%)
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
              </tbody>
              <tbody>
                {book?.bids.map((l) => <LevelRow key={`b${l.cents}`} level={l} max={book.max} />)}
                {book && book.bids.length === 0 && (
                  <tr>
                    <td colSpan={3} className="px-2 py-2 text-ink-muted">
                      No trigger levels below the oracle.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
          {market && positionsStatus === "ready" && positions.length === 0 && (
            <p className="px-2 pb-2 text-xs text-ink-muted">
              No open {PAIRS[pair].label} positions yet, so there are no Guardian or liquidation levels. Open one from the order panel
              and its levels appear here.
            </p>
          )}
        </div>
      </div>

      <div className="border-t border-line px-2 py-1.5 text-xs">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-ink-muted">Shared pool liquidity</span>
          <span className="num text-ink">
            {vaultAvailable !== null ? sol(vaultAvailable, 3) : "…"}
            {vaultUsd !== null && <span className="ml-1 text-ink-muted">${vaultUsd.toFixed(2)}</span>}
          </span>
        </div>
        <p className="mt-0.5 text-ink-muted">Peer-to-pool: one vault takes the other side of every order on SOL, BTC and ETH and pays winners.</p>
      </div>
    </div>
  );
}

function TradesFeed({ active }: { active: boolean }) {
  const vault = useMemo(() => [VAULT_PDA.toBase58()], []);
  const activity = useActivity(vault, { enabled: active, limit: 20, includeFailed: false });
  const rows = activity.txs.flatMap((tx) => tx.events.filter(isTrade).map((e, i) => ({ tx, e, key: `${tx.signature}:${i}` })));

  return (
    <div className="relative h-full">
      <div className="absolute inset-0 overflow-y-auto">
        {activity.status === "loading" || activity.status === "idle" ? (
          <p className="p-3 text-xs text-ink-muted" role="status">
            Reading recent program transactions from devnet. The public RPC is rate-limited, so they arrive one by one…
          </p>
        ) : activity.status === "error" ? (
          <p className="p-3 text-xs text-warn" role="alert">
            Could not read transactions: {activity.error}. Retrying every 30s.
          </p>
        ) : rows.length === 0 ? (
          <p className="p-3 text-xs text-ink-muted">
            {activity.pending > 0
              ? `Still reading ${activity.pending} recent transactions…`
              : "No trades in the latest 20 vault transactions. Opens, closes, Guardian rescues, TP/SL and liquidations show up here."}
          </p>
        ) : (
          <table className="w-full text-xs">
            <caption className="sr-only">Recent trades on the GuardPerp program, newest first</caption>
            <thead className="sticky top-0 z-10 bg-card text-ink-muted">
              <tr>
                <th scope="col" className="py-1 pl-2 text-left font-normal">
                  Market / action
                </th>
                <th scope="col" className="py-1 pl-1.5 text-right font-normal whitespace-nowrap">
                  Price
                </th>
                <th scope="col" className="py-1 pl-1.5 text-right font-normal whitespace-nowrap">
                  Size / payout
                </th>
                <th scope="col" className="py-1 pr-2 text-right font-normal">
                  Time
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ tx, e, key }) => {
                const v = describeEvent(e);
                return (
                  <tr key={key} className="border-b border-line/60 last:border-0">
                    <td className="py-1.5 pl-2">
                      <span className="block text-ink-muted">{e.market}</span>
                      <span className={v.tone}>{v.action}</span>
                    </td>
                    <td className="num py-1.5 pl-1.5 text-right whitespace-nowrap">{v.price}</td>
                    <td className="num py-1.5 pl-1.5 text-right whitespace-nowrap" title={sizeMeaning[e.kind]}>
                      {v.size}
                    </td>
                    <td className="num py-1.5 pr-2 pl-2 text-right whitespace-nowrap text-ink-muted">
                      <TxLink signature={tx.signature}>{timeText(tx.blockTime)}</TxLink>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {activity.status === "ready" && activity.pending > 0 && rows.length > 0 && (
          <p className="px-2 py-1.5 text-xs text-ink-muted" role="status">
            Reading {activity.pending} more…
          </p>
        )}
      </div>
    </div>
  );
}

export function MarketActivity({ pair }: { pair: PairId }) {
  const [tab, setTab] = useState<"book" | "trades">("book");
  return (
    <section aria-label="Order book and trades" className="panel area-book flex min-w-0 flex-col overflow-hidden">
      <TabList
        items={[
          { id: "book", label: "Order Book" },
          { id: "trades", label: "Trades" },
        ]}
        value={tab}
        onChange={setTab}
        idPrefix="activity"
        label="Market activity"
        className="border-b border-line"
      />
      <div {...tabPanelProps("activity", "book", tab === "book")} className="min-h-0 flex-1">
        <RiskBook pair={pair} />
      </div>
      <div {...tabPanelProps("activity", "trades", tab === "trades")} className="min-h-0 flex-1">
        <TradesFeed active={tab === "trades"} />
      </div>
    </section>
  );
}
