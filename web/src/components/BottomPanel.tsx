"use client";

import { useEffect, useMemo, useState } from "react";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { useProtocol } from "@/lib/protocol";
import { useTx } from "@/lib/useTx";
import { useActivity, type ActivityState } from "@/lib/activity";
import { MAX_ORACLE_AGE_S, MIN_HOLD_S, PAIRS, POOL_PDA, USD_DECIMALS, VAULT_PDA, userStatePda, type PairId } from "@/lib/constants";
import { assessPosition, guardHealthPct, guardPrice, holdSecondsLeft, liquidationPrice, type PositionState } from "@/lib/perpMath";
import { bpsToPct, pct, sol, usd, usdSol, usdToLamports } from "@/lib/format";
import type { ChartLines } from "./PriceChart";
import { TabList, tabPanelProps } from "./Tabs";
import { GuardianBadge, SideBadge } from "./Badges";
import { HealthBar } from "./HealthBar";
import { ShieldMark } from "./ShieldMark";
import { TxLink, describeEvent, isTrade, sizeMeaning, timeText } from "./activityFormat";

type Tab = "positions" | "trades" | "orders";

const TH = "px-2 py-1.5 text-left font-normal whitespace-nowrap";
const TD = "px-2 py-2 whitespace-nowrap";

function Note({ children, tone = "text-ink-muted", role }: { children: React.ReactNode; tone?: string; role?: "status" | "alert" }) {
  return (
    <p className={`px-3 py-3 text-sm ${tone}`} role={role}>
      {children}
    </p>
  );
}

function linesOf(p: PositionState, mmBps: number): ChartLines | null {
  if (!p.pair) return null;
  const entry = Number(p.entryPrice) / USD_DECIMALS;
  return {
    source: "position",
    pair: p.pair,
    entry,
    guard: p.guardLossBps > 0 ? guardPrice(entry, p.isLong, p.guardLossBps, p.leverage) : null,
    liq: liquidationPrice(entry, p.isLong, mmBps, p.leverage),
    tp: p.takeProfitPrice > 0n ? Number(p.takeProfitPrice) / USD_DECIMALS : null,
    sl: p.stopLossPrice > 0n ? Number(p.stopLossPrice) / USD_DECIMALS : null,
  };
}

function Positions({ onLines, onPair }: { onLines: (lines: ChartLines | null) => void; onPair: (p: PairId) => void }) {
  const { program, pool, markets, positions, positionsStatus, positionsError, now } = useProtocol();
  const { run, pendingKey, publicKey, connected } = useTx();
  const [selected, setSelected] = useState<string | null>(null);

  const mine = useMemo(() => (publicKey ? positions.filter((p) => p.owner === publicKey.toBase58()) : []), [positions, publicKey]);
  const selectedPosition = mine.find((p) => p.address === selected);
  const selectedMarket = selectedPosition?.pair ? markets[selectedPosition.pair] : null;

  // The chart draws the selected position's lines; with none selected the order preview takes over
  useEffect(() => {
    onLines(selectedPosition && selectedMarket ? linesOf(selectedPosition, selectedMarket.maintenanceMarginBps) : null);
  }, [selectedPosition, selectedMarket, onLines]);

  if (!connected) return <Note>Connect a wallet to see your open positions here.</Note>;
  if (positionsStatus === "loading") return <Note role="status">Loading positions from devnet…</Note>;
  if (positionsStatus === "error") return <Note tone="text-warn" role="alert">Could not load positions: {positionsError}. Retrying every 6s.</Note>;
  if (mine.length === 0) {
    return (
      <Note>
        No open positions. Open as many unguarded positions as you like on SOL, BTC and ETH; one of them at a time can carry the
        Guardian.
      </Note>
    );
  }

  async function close(p: PositionState) {
    await run(`close:${p.address}`, `Close ${p.pair ?? ""}-USD #${p.positionId}`, (owner) =>
      program.methods
        .closePosition()
        .accountsStrict({
          pool: POOL_PDA,
          market: new PublicKey(p.market),
          vault: VAULT_PDA,
          position: new PublicKey(p.address),
          userState: userStatePda(owner),
          owner,
          systemProgram: SystemProgram.programId,
        })
        .transaction(),
    );
    if (selected === p.address) setSelected(null);
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <caption className="sr-only">Your open positions, newest first. Select a row to draw its levels on the chart.</caption>
        <thead className="text-ink-muted">
          <tr className="border-b border-line">
            <th scope="col" className={TH}>Market</th>
            <th scope="col" className={TH}>Size</th>
            <th scope="col" className={TH}>Entry / Mark</th>
            <th scope="col" className={TH}>PnL (ROE %)</th>
            <th scope="col" className={TH}>Borrow fee</th>
            <th scope="col" className={TH}>Liq. price</th>
            <th scope="col" className={TH}>Margin</th>
            <th scope="col" className={TH}>Health</th>
            <th scope="col" className={TH}>Guardian</th>
            <th scope="col" className={TH}><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {mine.map((p) => {
            const market = p.pair ? markets[p.pair] : null;
            if (!market || !pool) {
              return (
                <tr key={p.address} className="border-b border-line/60">
                  <td className={TD} colSpan={10}>
                    <span className="text-ink-muted">Position {p.address.slice(0, 8)} on an unknown market</span>
                  </td>
                </tr>
              );
            }
            const risk = assessPosition(p, market, pool, now);
            const entry = Number(p.entryPrice) / USD_DECIMALS;
            const liq = liquidationPrice(entry, p.isLong, market.maintenanceMarginBps, p.leverage);
            const guardAtPrice = p.guardLossBps > 0 ? guardPrice(entry, p.isLong, p.guardLossBps, p.leverage) : null;
            const stale = now - market.lastUpdated > MAX_ORACLE_AGE_S || now - pool.solLastUpdated > MAX_ORACLE_AGE_S;
            const closing = pendingKey === `close:${p.address}`;
            const blockedId = `close-blocked-${p.address}`;
            // V3 MinHoldTimeNotMet: a manual close needs 15 s since open (or since a Guardian rescue)
            const holdLeft = holdSecondsLeft(p.openedAt, now, MIN_HOLD_S);
            const closeBlocked = risk.liquidatable
              ? "Equity is at or below maintenance, so only a liquidation is accepted now."
              : stale
                ? "An oracle is stale. Wait for the keeper or sync it before closing."
                : holdLeft > 0
                  ? `Positions can be closed ${MIN_HOLD_S}s after they open${p.rescueCount > 0 ? " or are rescued" : ""}. TP/SL, the Guardian and liquidation still act immediately.`
                  : null;
            const pnlTone = risk.pnl > 0n ? "text-long-text" : risk.pnl < 0n ? "text-short-text" : "";
            const guardAt = risk.guard !== null ? guardHealthPct(p.guardLossBps, market.maintenanceMarginBps) : null;
            const isSelected = selected === p.address;
            return (
              <tr key={p.address} className={`border-b border-line/60 align-top last:border-0 ${isSelected ? "bg-raise" : ""}`}>
                <td className={TD}>
                  <span className="flex items-center gap-1.5">
                    <span className="font-medium text-ink">{PAIRS[market.pair].label}</span>
                    <SideBadge p={p} />
                  </span>
                  <span className="num mt-1 block text-ink-muted">#{p.positionId.toString()}</span>
                </td>
                <td className={`${TD} num`}>{usdSol(p.sizeUsd, usdToLamports(p.sizeUsd, pool.solOraclePrice))}</td>
                <td className={`${TD} num`}>
                  {usd(p.entryPrice)}
                  <span className="block text-ink-muted">{usd(market.oraclePrice)}</span>
                </td>
                <td className={`${TD} num ${pnlTone}`}>
                  {usd(risk.pnl, { signed: true })} ({pct(risk.roiPct, 2, true)})
                  <span className="block text-ink-muted" title="What a manual close pays now: net equity minus the close fee">
                    Close pays {usdSol(risk.closeValue, usdToLamports(risk.closeValue, pool.solOraclePrice))}
                  </span>
                </td>
                <td className={`${TD} num`} title={`${(pool.borrowRateBpsPerHour / 100).toFixed(2)}% of size per hour, accrued per second`}>
                  {usd(risk.borrowFee)}
                </td>
                <td className={`${TD} num text-short-text`}>${liq.toFixed(2)}</td>
                <td className={`${TD} num`}>
                  {usd(p.collateralUsd)}
                  <span className="block text-ink-muted">{sol(p.collateralLamports)}</span>
                </td>
                <td className={`${TD} w-32`}>
                  <span className="num">{pct(risk.health, 0)}</span>
                  <div className="mt-1 w-28">
                    <HealthBar
                      health={risk.health}
                      guardAt={guardAt}
                      liquidatable={risk.liquidatable}
                      inGuardZone={risk.inGuardZone}
                      label={`Health of ${market.pair}-USD #${p.positionId}`}
                      compact
                    />
                  </div>
                </td>
                <td className={TD}>
                  <GuardianBadge p={p} />
                  {guardAtPrice !== null && (
                    <span className="num mt-1 flex items-center gap-1 text-guard">
                      <ShieldMark className="size-3" />
                      Fires at ${guardAtPrice.toFixed(2)}
                    </span>
                  )}
                  {(p.takeProfitPrice > 0n || p.stopLossPrice > 0n) && (
                    <span className="num mt-1 block text-ink-muted">
                      {p.takeProfitPrice > 0n && `TP ${usd(p.takeProfitPrice)} `}
                      {p.stopLossPrice > 0n && `SL ${usd(p.stopLossPrice)}`}
                    </span>
                  )}
                </td>
                <td className={`${TD} text-right`}>
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => {
                        setSelected(isSelected ? null : p.address);
                        if (!isSelected) onPair(market.pair);
                      }}
                      className="seg border border-line"
                    >
                      Chart
                    </button>
                    <button
                      type="button"
                      onClick={() => close(p)}
                      disabled={closeBlocked !== null || closing}
                      aria-describedby={closeBlocked ? blockedId : undefined}
                      className="tap inline-flex items-center gap-2 rounded border border-line-strong px-3 text-xs font-medium hover:bg-raise disabled:opacity-40"
                    >
                      {closing && <span aria-hidden="true" className="size-3.5 animate-spin rounded-full border-2 border-ink border-t-transparent" />}
                      {closing ? "Confirm in wallet…" : holdLeft > 0 && !risk.liquidatable && !stale ? `Wait ${holdLeft}s` : "Close"}
                    </button>
                  </div>
                  {closeBlocked && (
                    <p id={blockedId} className="mt-1 ml-auto max-w-56 text-left text-xs whitespace-normal text-warn">
                      {closeBlocked}
                    </p>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function HistoryStatus({ activity, empty }: { activity: ActivityState; empty: string }) {
  if (activity.status === "idle" || activity.status === "loading") {
    return <Note role="status">Reading this wallet&apos;s transactions from devnet, one by one (the public RPC is rate-limited)…</Note>;
  }
  if (activity.status === "error") return <Note tone="text-warn" role="alert">Could not read transactions: {activity.error}. Retrying every 30s.</Note>;
  return <Note>{activity.pending > 0 ? `Still reading ${activity.pending} transactions…` : empty}</Note>;
}

function TradeHistory({ activity }: { activity: ActivityState }) {
  const rows = activity.txs.flatMap((tx) => tx.events.filter(isTrade).map((e, i) => ({ tx, e, key: `${tx.signature}:${i}` })));
  if (activity.status !== "ready" || rows.length === 0) {
    return <HistoryStatus activity={activity} empty="No fills yet for this wallet on Devnet." />;
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <caption className="sr-only">Fills on this wallet&apos;s positions, newest first</caption>
        <thead className="text-ink-muted">
          <tr className="border-b border-line">
            <th scope="col" className={TH}>Time</th>
            <th scope="col" className={TH}>Market</th>
            <th scope="col" className={TH}>Action</th>
            <th scope="col" className={TH}>Price</th>
            <th scope="col" className={TH}>Size / payout</th>
            <th scope="col" className={TH}>Transaction</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ tx, e, key }) => {
            const v = describeEvent(e);
            return (
              <tr key={key} className="border-b border-line/60 last:border-0">
                <td className={`${TD} num text-ink-muted`}>{timeText(tx.blockTime, true)}</td>
                <td className={TD}>
                  {e.market} <span className="num text-ink-muted">#{e.id.toString()}</span>
                </td>
                <td className={`${TD} ${v.tone}`}>{v.action}</td>
                <td className={`${TD} num`}>{v.price}</td>
                <td className={`${TD} num`} title={sizeMeaning[e.kind]}>
                  {v.size}
                </td>
                <td className={`${TD} text-ink-muted`}>
                  <TxLink signature={tx.signature}>View on Explorer</TxLink>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {activity.pending > 0 && <Note role="status">Reading {activity.pending} more…</Note>}
    </div>
  );
}

function OrderHistory({ activity }: { activity: ActivityState }) {
  const { pool } = useProtocol();
  const rows = activity.txs.filter((tx) => tx.order !== null);
  if (activity.status !== "ready" || rows.length === 0) {
    return <HistoryStatus activity={activity} empty="No orders placed from this wallet on Devnet yet." />;
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <caption className="sr-only">Market orders (open_position) sent from this wallet, newest first</caption>
        <thead className="text-ink-muted">
          <tr className="border-b border-line">
            <th scope="col" className={TH}>Time</th>
            <th scope="col" className={TH}>Market</th>
            <th scope="col" className={TH}>Side</th>
            <th scope="col" className={TH}>Collateral</th>
            <th scope="col" className={TH}>Leverage</th>
            <th scope="col" className={TH}>Guardian</th>
            <th scope="col" className={TH}>TP / SL</th>
            <th scope="col" className={TH}>Status</th>
            <th scope="col" className={TH}>Transaction</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((tx) => {
            const o = tx.order!;
            const fill = tx.events.find((e) => e.kind === "open");
            const fillSol = fill && fill.kind === "open" ? fill.solPrice : pool?.solOraclePrice ?? 0n;
            const collateralUsd = (o.collateralLamports * fillSol) / 1_000_000_000n;
            return (
              <tr key={tx.signature} className="border-b border-line/60 last:border-0">
                <td className={`${TD} num text-ink-muted`}>{timeText(tx.blockTime, true)}</td>
                <td className={TD}>{o.pair ? PAIRS[o.pair].label : fill && fill.kind === "open" ? fill.market : "unknown"}</td>
                <td className={`${TD} font-medium ${o.isLong ? "text-long-text" : "text-short-text"}`}>{o.isLong ? "Long" : "Short"}</td>
                <td className={`${TD} num`}>{usdSol(collateralUsd, o.collateralLamports)}</td>
                <td className={`${TD} num`}>{o.leverage}x</td>
                <td className={TD}>
                  {o.guardBps > 0 ? (
                    <span className="inline-flex items-center gap-1 text-guard">
                      <ShieldMark className="size-3" />-{bpsToPct(o.guardBps)}
                    </span>
                  ) : (
                    <span className="text-ink-muted">Off</span>
                  )}
                </td>
                <td className={`${TD} num text-ink-muted`}>
                  {o.tp > 0n ? usd(o.tp) : "none"} / {o.sl > 0n ? usd(o.sl) : "none"}
                </td>
                <td className={`${TD} whitespace-normal`}>
                  {tx.failed ? (
                    <span className="text-warn">Rejected: {tx.error}</span>
                  ) : (
                    <span className="text-ink">
                      Filled{fill && fill.kind === "open" ? ` at ${usd(fill.price)}, fee ${usd(fill.openFeeUsd)} (${fill.feeBps} bps)` : ""}
                    </span>
                  )}
                </td>
                <td className={`${TD} text-ink-muted`}>
                  <TxLink signature={tx.signature}>View on Explorer</TxLink>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {activity.pending > 0 && <Note role="status">Reading {activity.pending} more…</Note>}
    </div>
  );
}

export function BottomPanel({ onLines, onPair }: { onLines: (lines: ChartLines | null) => void; onPair: (p: PairId) => void }) {
  const [tab, setTab] = useState<Tab>("positions");
  const { publicKey } = useTx();
  const { positions } = useProtocol();
  // open, close, TP/SL and liquidation all write the wallet's UserGuardState PDA; a Guardian rescue
  // does not, so the open positions' own PDAs are added to catch rescues of positions still open
  const owner = publicKey?.toBase58() ?? null;
  const openKeys = positions.filter((p) => p.owner === owner).map((p) => p.address).sort().join(",");
  const addresses = useMemo(
    () => (publicKey ? [userStatePda(publicKey).toBase58(), ...(openKeys ? openKeys.split(",") : [])] : null),
    [publicKey, openKeys],
  );
  const activity = useActivity(addresses, { enabled: tab !== "positions", limit: 25, includeFailed: true });
  const count = positions.filter((p) => p.owner === owner).length;

  return (
    <section aria-label="Positions and history" className="panel area-bottom flex min-w-0 flex-col overflow-hidden">
      <TabList
        items={[
          { id: "positions", label: count > 0 ? `Positions (${count})` : "Positions" },
          { id: "trades", label: "Trade History" },
          { id: "orders", label: "Order History" },
        ]}
        value={tab}
        onChange={setTab}
        idPrefix="bottom"
        label="Account"
        className="border-b border-line"
      />
      <div className="relative min-h-0 flex-1">
        <div className="absolute inset-0 overflow-y-auto">
          <div {...tabPanelProps("bottom", "positions", tab === "positions")}>
            <Positions onLines={onLines} onPair={onPair} />
          </div>
          <div {...tabPanelProps("bottom", "trades", tab === "trades")}>
            {publicKey ? <TradeHistory activity={activity} /> : <Note>Connect a wallet to see its trade history.</Note>}
          </div>
          <div {...tabPanelProps("bottom", "orders", tab === "orders")}>
            {publicKey ? <OrderHistory activity={activity} /> : <Note>Connect a wallet to see its order history.</Note>}
          </div>
        </div>
      </div>
    </section>
  );
}

