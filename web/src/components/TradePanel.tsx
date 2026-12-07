"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { BN } from "@anchor-lang/core";
import { SystemProgram } from "@solana/web3.js";
import { useConnection } from "@solana/wallet-adapter-react";
import { useProtocol } from "@/lib/protocol";
import { useTx } from "@/lib/useTx";
import {
  GAS_BUFFER_LAMPORTS,
  LAMPORTS_PER_SOL,
  MAX_ORACLE_AGE_S,
  MIN_COLLATERAL_LAMPORTS,
  MIN_OPEN_FEE_BPS,
  PAIRS,
  POOL_PDA,
  USD_DECIMALS,
  VAULT_PDA,
  positionPda,
  userStatePda,
  type PairId,
} from "@/lib/constants";
import { guardPrice, liquidationPrice, longSharePct, previewOpen, validateTpSl } from "@/lib/perpMath";
import { usd, sol, bpsToPct } from "@/lib/format";
import { normalizeDecimal, parseDecimal } from "@/lib/decimal";
import { IS_DEV, sendDemo } from "@/lib/demo";
import type { ChartLines } from "./PriceChart";
import { ShieldMark } from "./ShieldMark";
import { TabList, tabPanelProps } from "./Tabs";
import { useToasts } from "./Toasts";

const PRESETS = [2500, 5000, 7500] as const;
const MIN_GUARD_BPS = 500;

const toLamports = (text: string) => {
  const v = parseDecimal(text);
  return v > 0 ? BigInt(Math.round(v * LAMPORTS_PER_SOL)) : 0n;
};
const toUsd6 = (text: string) => {
  const v = parseDecimal(text);
  return v > 0 ? BigInt(Math.round(v * USD_DECIMALS)) : 0n;
};

type OrderType = "market" | "limit";

function Row({ label, children }: { label: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1">
      <dt className="text-ink-muted">{label}</dt>
      <dd className="num text-right">{children}</dd>
    </div>
  );
}

export function TradePanel({ pair, onPreview }: { pair: PairId; onPreview: (lines: ChartLines | null) => void }) {
  const { connection } = useConnection();
  const { program, pool, markets, positions, userState, capacity, now, feedsError, chainError, refresh } = useProtocol();
  const { run, pendingKey, publicKey, connected } = useTx();
  const { push } = useToasts();
  const ids = useId();
  const market = markets[pair];

  const [orderType, setOrderType] = useState<OrderType>("market");
  const [limitText, setLimitText] = useState("");
  const [isLong, setIsLong] = useState(true);
  const [amount, setAmount] = useState("0.02");
  const [leverage, setLeverage] = useState(10);
  const [guardOn, setGuardOn] = useState(true);
  const [guardChoice, setGuardChoice] = useState<number | "custom">(2500);
  const [customPct, setCustomPct] = useState("40");
  const [showTpSl, setShowTpSl] = useState(false);
  const [tpText, setTpText] = useState("");
  const [slText, setSlText] = useState("");
  const [balance, setBalance] = useState<number | null>(null);
  const [syncing, setSyncing] = useState(false);

  const maxLeverage = market?.maxLeverage ?? 10;
  const mmBps = market?.maintenanceMarginBps ?? 1000;
  const maxGuardPct = Math.floor((10_000 - mmBps - 1) / 100);

  useEffect(() => {
    if (leverage > maxLeverage) setLeverage(maxLeverage);
  }, [leverage, maxLeverage]);

  useEffect(() => {
    if (!publicKey) {
      setBalance(null);
      return;
    }
    let cancelled = false;
    const load = () =>
      connection
        .getBalance(publicKey)
        .then((b) => !cancelled && setBalance(b))
        .catch(() => undefined);
    load();
    const id = setInterval(load, 10_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [connection, publicKey, pendingKey]);

  const mine = useMemo(() => (publicKey ? positions.filter((p) => p.owner === publicKey.toBase58()) : []), [positions, publicKey]);
  const mineHere = mine.filter((p) => p.pair === pair);
  // One guarded position per wallet (lib.rs UserGuardState): the slot stays taken until it closes
  const guardHolder = userState?.hasActiveGuard ? mine.find((p) => p.hadGuardSlot) : undefined;
  const slotTaken = Boolean(userState?.hasActiveGuard);

  const guardAllowed = leverage >= 2 && !slotTaken;
  const guardActive = guardOn && guardAllowed;
  const guardBps = !guardActive ? 0 : guardChoice === "custom" ? Math.round(parseDecimal(customPct) * 100) : guardChoice;

  const lamports = toLamports(amount);
  const tp = showTpSl ? toUsd6(tpText) : 0n;
  const sl = showTpSl ? toUsd6(slText) : 0n;
  const entry = market?.oraclePrice ?? 0n;
  const entryUsd = Number(entry) / USD_DECIMALS;
  const preview = pool && market ? previewOpen(pool, market, isLong, lamports, leverage) : null;
  const collateralUsd = preview?.collateralUsd ?? 0n;
  const sizeUsd = preview?.sizeUsd ?? 0n;
  const oracleAge = market ? Math.max(0, now - market.lastUpdated) : 0;
  const solAge = pool ? Math.max(0, now - pool.solLastUpdated) : 0;
  const oracleStale = (Boolean(market) && oracleAge > MAX_ORACLE_AGE_S) || (Boolean(pool) && solAge > MAX_ORACLE_AGE_S);
  const maxLamports = balance !== null ? Math.max(0, balance - GAS_BUFFER_LAMPORTS) : null;
  const pctOfMax = maxLamports ? Math.min(100, Math.round((Number(lamports) / maxLamports) * 100)) : 0;

  // Skew after this trade, so the trader sees why the fee moved
  const skewAfter = useMemo(() => {
    if (!market || sizeUsd === 0n) return market ? longSharePct(market) : null;
    const next = {
      ...market,
      totalLongSizeUsd: market.totalLongSizeUsd + (isLong ? sizeUsd : 0n),
      totalShortSizeUsd: market.totalShortSizeUsd + (isLong ? 0n : sizeUsd),
    };
    return longSharePct(next);
  }, [market, isLong, sizeUsd]);

  // Same cap as open_position (V3, audit M-1): open interest summed over every market may not exceed
  // free LP capital, which is the vault minus the collateral traders have locked in open positions.
  const remainingOiUsd = capacity?.remainingOiUsd ?? null;

  // Problems listed under the form. Order type and a stale oracle have their own inline note, so
  // they block the button without being repeated here.
  const problems = useMemo(() => {
    const list: string[] = [];
    if (!market || !pool) list.push(chainError ?? "Loading market…");
    if (lamports < BigInt(MIN_COLLATERAL_LAMPORTS)) list.push("Collateral must be at least 0.01 SOL.");
    if (maxLamports !== null && lamports > BigInt(maxLamports)) list.push("Collateral is more than this wallet can spend.");
    if (guardActive && (guardBps < MIN_GUARD_BPS || guardBps > maxGuardPct * 100 || !Number.isInteger(guardBps / 100)))
      list.push(`Guardian drawdown must be a whole number from 5% to ${maxGuardPct}%.`);
    const tpSl = market && entry > 0n ? validateTpSl({ isLong, entry, collateralUsd, sizeUsd, mmBps, tp, sl }) : null;
    if (tpSl) list.push(tpSl);
    if (remainingOiUsd !== null && sizeUsd > remainingOiUsd)
      list.push(
        `Global open-interest cap: this ${usd(sizeUsd)} order is more than the ${usd(remainingOiUsd)} the pool can still take across all markets. Lower the size.`,
      );
    return list;
  }, [market, pool, chainError, lamports, maxLamports, guardActive, guardBps, maxGuardPct, isLong, entry, collateralUsd, sizeUsd, mmBps, tp, sl, remainingOiUsd]);

  const blocked = problems.length > 0 || oracleStale || orderType === "limit";

  const guardUsd = guardActive && entryUsd > 0 ? guardPrice(entryUsd, isLong, guardBps, leverage) : null;
  const liqUsd = entryUsd > 0 ? liquidationPrice(entryUsd, isLong, mmBps, leverage) : null;

  // Feed the chart the order preview; a selected position in the table takes priority over it
  useEffect(() => {
    if (!liqUsd || entryUsd <= 0) {
      onPreview(null);
      return;
    }
    onPreview({
      source: "preview",
      pair,
      entry: entryUsd,
      guard: guardUsd,
      liq: liqUsd,
      tp: tp > 0n ? Number(tp) / USD_DECIMALS : null,
      sl: sl > 0n ? Number(sl) / USD_DECIMALS : null,
    });
  }, [pair, entryUsd, guardUsd, liqUsd, tp, sl, onPreview]);

  const submitting = pendingKey === "open";

  async function submit() {
    if (blocked || !market) return;
    const marketKey = PAIRS[pair].market;
    await run("open", `Open ${PAIRS[pair].label} ${isLong ? "long" : "short"}`, async (owner) => {
      // Read the counter fresh: the position PDA is seeded with the id this open will consume
      const userStateKey = userStatePda(owner);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const state = await (program.account as any).userGuardState.fetchNullable(userStateKey, "confirmed");
      const id = state ? BigInt(state.nextPositionId.toString()) : 0n;
      return program.methods
        .openPosition(isLong, new BN(lamports.toString()), leverage, new BN(tp.toString()), new BN(sl.toString()), guardBps)
        .accountsStrict({
          pool: POOL_PDA,
          market: marketKey,
          vault: VAULT_PDA,
          userState: userStateKey,
          position: positionPda(marketKey, owner, id),
          owner,
          systemProgram: SystemProgram.programId,
        })
        .transaction();
    });
  }

  async function syncOracle() {
    setSyncing(true);
    try {
      const r = await sendDemo({ action: "sync", pair });
      if (r.error) throw new Error(r.error);
      push({ kind: "success", title: `${PAIRS[pair].label} oracle synced to ${usd(BigInt(r.price ?? 0))}`, signature: r.signature });
    } catch (e) {
      push({ kind: "error", title: "Oracle sync failed", body: e instanceof Error ? e.message : String(e) });
    } finally {
      setSyncing(false);
      refresh();
    }
  }

  function setFromPct(p: number) {
    if (!maxLamports) return;
    const l = Math.floor((maxLamports * p) / 100);
    setAmount(p === 0 ? "0" : (Math.floor(l / 1e6) / 1e3).toFixed(3));
  }

  const sideButton = (long: boolean) => {
    const active = isLong === long;
    const activeTone = long ? "bg-long text-on-accent" : "bg-short text-on-accent";
    return (
      <button
        type="button"
        aria-pressed={active}
        onClick={() => setIsLong(long)}
        className={`tap rounded text-sm font-medium transition-colors ${active ? activeTone : "text-ink-muted hover:bg-raise hover:text-ink"}`}
      >
        {long ? "Buy / Long" : "Sell / Short"}
      </button>
    );
  };

  const blockedReason = orderType === "limit" ? "On-chain limit orders are not live yet. Use TP/SL and the Guardian on market orders." : null;

  return (
    <section aria-labelledby={`${ids}-title`} className="panel area-order p-3">
      <h2 id={`${ids}-title`} className="sr-only">
        Place an order on {PAIRS[pair].label}
      </h2>

      {/* Margin mode and leverage. Every position is isolated on-chain; cross margin is a roadmap item. */}
      <div className="flex items-center gap-1.5">
        <div role="group" aria-label="Margin mode" className="flex flex-1 gap-1.5">
          <button type="button" aria-pressed="true" className="seg flex-1 border border-line">
            Isolated
          </button>
          <button
            type="button"
            disabled
            aria-describedby={`${ids}-cross`}
            className="seg flex-1 border border-line disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-ink-muted"
          >
            Cross (soon)
          </button>
        </div>
        <span className="num grid min-h-9 min-w-12 place-items-center rounded border border-line px-2 text-xs font-medium" aria-label={`Leverage ${leverage}x`}>
          {leverage}x
        </span>
      </div>
      <p id={`${ids}-cross`} className="sr-only">
        Cross margin is not available yet. Every position has its own isolated collateral.
      </p>

      {/* Order type */}
      <TabList
        items={[
          { id: "market", label: "Market" },
          { id: "limit", label: "Limit" },
        ]}
        value={orderType}
        onChange={setOrderType}
        idPrefix={`${ids}-otype`}
        label="Order type"
        className="mt-2 border-b border-line"
      />

      <div className="mt-2.5 grid grid-cols-2 gap-1 rounded border border-line p-0.5" role="group" aria-label="Side">
        {sideButton(true)}
        {sideButton(false)}
      </div>

      <dl className="mt-2 text-xs">
        <Row label="Available to trade">
          {connected ? (balance !== null ? sol(balance) : "…") : <span className="text-ink-muted">Wallet not connected</span>}
        </Row>
        <Row label={`Your ${PAIRS[pair].label} positions`}>
          {mineHere.length === 0 ? (
            <span className="text-ink-muted">None</span>
          ) : (
            <span>
              <span className="text-long-text">{mineHere.filter((p) => p.isLong).length} long</span>
              <span className="text-ink-muted"> / </span>
              <span className="text-short-text">{mineHere.filter((p) => !p.isLong).length} short</span>
            </span>
          )}
        </Row>
      </dl>

      <div {...tabPanelProps(`${ids}-otype`, "limit", orderType === "limit")} className="mt-2">
        <label htmlFor={`${ids}-limit`} className="text-xs text-ink-muted">
          Limit price (USD)
        </label>
        <div className="mt-1 flex gap-1.5">
          <input
            id={`${ids}-limit`}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            placeholder={entryUsd > 0 ? entryUsd.toFixed(2) : "Price"}
            value={limitText}
            onChange={(e) => setLimitText(normalizeDecimal(e.target.value))}
            className="field-dense num"
          />
          <button
            type="button"
            disabled={entryUsd <= 0}
            onClick={() => setLimitText(entryUsd.toFixed(2))}
            className="tap rounded border border-line px-2.5 text-xs text-ink-muted hover:border-line-strong hover:text-ink disabled:opacity-40"
          >
            Oracle
          </button>
        </div>
      </div>
      <div {...tabPanelProps(`${ids}-otype`, "market", orderType === "market")} />

      {/* Collateral */}
      <div className="mt-2.5">
        <label htmlFor={`${ids}-amount`} className="text-xs text-ink-muted">
          Collateral (SOL)
        </label>
        <div className="relative mt-1">
          <input
            id={`${ids}-amount`}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={amount}
            onChange={(e) => setAmount(normalizeDecimal(e.target.value))}
            className="field-dense num pr-12"
          />
          <span className="pointer-events-none absolute inset-y-0 right-2.5 grid place-items-center text-xs text-ink-muted">SOL</span>
        </div>
        <div className="mt-2 flex items-center gap-2">
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            value={pctOfMax}
            disabled={!maxLamports}
            onChange={(e) => setFromPct(Number(e.target.value))}
            aria-label="Collateral as a share of the spendable wallet balance"
            aria-valuetext={`${pctOfMax}% of spendable balance`}
            className="h-6 flex-1"
            title="Spendable balance keeps 0.006 SOL for rent and fees"
          />
          <span className="num w-10 text-right text-xs text-ink">{pctOfMax}%</span>
        </div>
        <div className="mt-1 grid grid-cols-5 gap-1" role="group" aria-label="Collateral share">
          {[0, 25, 50, 75, 100].map((p) => (
            <button
              key={p}
              type="button"
              disabled={!maxLamports}
              onClick={() => setFromPct(p)}
              className="num tap rounded border border-line text-xs text-ink-muted hover:border-line-strong hover:text-ink disabled:opacity-40"
            >
              {p}%
            </button>
          ))}
        </div>
      </div>

      {/* Leverage */}
      <div className="mt-2.5">
        <div className="flex items-baseline justify-between">
          <label htmlFor={`${ids}-lev`} className="text-xs text-ink-muted">
            Leverage
          </label>
          <span className="num text-xs font-semibold">{leverage}x</span>
        </div>
        <input
          id={`${ids}-lev`}
          type="range"
          min={1}
          max={maxLeverage}
          step={1}
          value={leverage}
          onChange={(e) => setLeverage(Number(e.target.value))}
          className="mt-1 h-6 w-full"
          aria-valuetext={`${leverage}x`}
        />
      </div>

      {/* Guardian airbag: the product's core feature, so it gets the only accented container */}
      <div className={`mt-2.5 rounded border p-2.5 ${guardActive ? "border-guard-deep bg-guard-tint" : "border-line"}`}>
        <div className="flex items-center justify-between gap-3">
          <span id={`${ids}-guard-label`} className="flex items-center gap-2 text-sm font-medium">
            <ShieldMark className={`size-4 ${guardActive ? "text-guard" : "text-ink-muted"}`} />
            Guardian airbag
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={guardActive}
            aria-labelledby={`${ids}-guard-label`}
            aria-describedby={`${ids}-guard-note`}
            disabled={!guardAllowed}
            onClick={() => setGuardOn((v) => !v)}
            className="tap flex items-center gap-2 text-xs text-ink-muted disabled:opacity-50"
          >
            {guardActive ? "On" : "Off"}
            <span className={`relative block h-5 w-9 shrink-0 rounded-full transition-colors ${guardActive ? "bg-guard" : "bg-line-strong"}`}>
              <span
                className={`absolute top-0.5 left-0 size-4 rounded-full bg-ink transition-transform ${guardActive ? "translate-x-4.5" : "translate-x-0.5"}`}
              />
            </span>
          </button>
        </div>

        <div id={`${ids}-guard-note`}>
          {slotTaken ? (
            <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
              Your Guardian slot is in use
              {guardHolder ? ` by ${guardHolder.pair ?? "a"}-USD #${guardHolder.positionId.toString()}` : ""}. One guarded
              position per wallet; close it to guard a new one. Unguarded positions are unlimited.
            </p>
          ) : leverage < 2 ? (
            <p className="mt-1.5 text-xs text-ink-muted">Guardian needs 2x leverage or more, because a rescue halves the leverage.</p>
          ) : guardActive ? (
            <>
              <div className="mt-2 grid grid-cols-4 gap-1" role="group" aria-label="Guardian drawdown">
                {PRESETS.map((bps) => (
                  <button
                    key={bps}
                    type="button"
                    aria-pressed={guardChoice === bps}
                    disabled={bps > maxGuardPct * 100}
                    onClick={() => setGuardChoice(bps)}
                    className={`num tap rounded border text-xs ${
                      guardChoice === bps ? "border-guard bg-guard font-medium text-on-accent" : "border-line text-ink-muted hover:border-line-strong hover:text-ink"
                    } disabled:opacity-40`}
                  >
                    -{bpsToPct(bps)}
                  </button>
                ))}
                <button
                  type="button"
                  aria-pressed={guardChoice === "custom"}
                  onClick={() => setGuardChoice("custom")}
                  className={`tap rounded border text-xs ${
                    guardChoice === "custom" ? "border-guard bg-guard font-medium text-on-accent" : "border-line text-ink-muted hover:border-line-strong hover:text-ink"
                  }`}
                >
                  Custom
                </button>
              </div>
              {guardChoice === "custom" && (
                <div className="mt-2 flex items-center gap-2">
                  <label htmlFor={`${ids}-custom`} className="text-xs text-ink-muted">
                    Drawdown (5 to {maxGuardPct}%)
                  </label>
                  <div className="relative w-20">
                    <input
                      id={`${ids}-custom`}
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      value={customPct}
                      onChange={(e) => setCustomPct(normalizeDecimal(e.target.value))}
                      className="field-dense num pr-6"
                    />
                    <span className="pointer-events-none absolute inset-y-0 right-2 grid place-items-center text-xs text-ink-muted">%</span>
                  </div>
                </div>
              )}
              <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
                If sudden chop hits this drawdown, keepers automatically halve your leverage instead of letting you get liquidated.
              </p>
            </>
          ) : (
            <p className="mt-1.5 text-xs text-ink-muted">Off: the position runs unprotected until the liquidation price.</p>
          )}
        </div>
      </div>

      {/* Optional TP/SL */}
      <div className="mt-1.5">
        <button
          type="button"
          aria-expanded={showTpSl}
          aria-controls={`${ids}-tpsl`}
          onClick={() => setShowTpSl((v) => !v)}
          className="tap flex w-full items-center justify-between text-xs text-ink-muted hover:text-ink"
        >
          Take-profit / stop-loss (optional)
          <svg aria-hidden="true" viewBox="0 0 12 12" className={`size-3 transition-transform ${showTpSl ? "rotate-180" : ""}`}>
            <path d="M2 4.5 6 8l4-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          </svg>
        </button>
        {showTpSl && (
          <div id={`${ids}-tpsl`} className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor={`${ids}-tp`} className="text-xs text-ink-muted">
                Take-profit ($)
              </label>
              <input
                id={`${ids}-tp`}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                placeholder={isLong ? "Above entry" : "Below entry"}
                value={tpText}
                onChange={(e) => setTpText(normalizeDecimal(e.target.value))}
                className="field-dense num mt-1"
              />
            </div>
            <div>
              <label htmlFor={`${ids}-sl`} className="text-xs text-ink-muted">
                Stop-loss ($)
              </label>
              <input
                id={`${ids}-sl`}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                placeholder={liqUsd ? `Safer than ${liqUsd.toFixed(2)}` : ""}
                value={slText}
                onChange={(e) => setSlText(normalizeDecimal(e.target.value))}
                className="field-dense num mt-1"
              />
            </div>
          </div>
        )}
      </div>

      {/* Live risk preview: the same integer math as open_position */}
      <dl className="mt-2 divide-y divide-line rounded border border-line bg-page/40 px-2.5 text-xs" aria-label="Risk preview">
        <Row label="Order value">{preview ? usd(sizeUsd) : "…"}</Row>
        <Row label="Margin after fee">{preview ? usd(collateralUsd) : "…"}</Row>
        <Row label="Entry (oracle)">{entry > 0n ? usd(entry) : "…"}</Row>
        <Row label="Open fee">
          {preview ? (
            <>
              {usd(preview.openFeeUsd)} <span className="text-ink-muted">({preview.feeBps} bps)</span>
              <span className="block text-ink-muted">
                {pool ? `Base ${pool.baseFeeBps} bps; skew sets ${MIN_OPEN_FEE_BPS} to ${pool.baseFeeBps + pool.maxSkewFeeBps} bps` : ""}
              </span>
            </>
          ) : (
            "…"
          )}
        </Row>
        <Row label="Skew after order">
          {skewAfter === null ? (
            <span className="text-ink-muted">No open interest</span>
          ) : (
            <>
              <span className="text-long-text">L {skewAfter.toFixed(0)}%</span>
              <span className="text-ink-muted"> / </span>
              <span className="text-short-text">S {(100 - skewAfter).toFixed(0)}%</span>
            </>
          )}
        </Row>
        <Row label="Borrow fee">
          {pool ? (
            <>
              {(pool.borrowRateBpsPerHour / 100).toFixed(2)}%/hr
              {preview && <span className="block text-ink-muted">{usd(preview.borrowPerHourUsd)} per hour on this size</span>}
            </>
          ) : (
            "…"
          )}
        </Row>
        <Row label="Close fee">
          {preview && pool ? (
            <>
              {usd(preview.closeFeeUsd)} ({pool.baseFeeBps} bps)
              <span className="block text-ink-muted">Manual close opens 15s after the order fills</span>
            </>
          ) : (
            "…"
          )}
        </Row>
        <Row label="Global OI / Free LP">
          {capacity ? (
            <>
              {usd(capacity.globalOiUsd)} / {usd(capacity.freeLpUsd)}
              <span className="block text-ink-muted">{usd(capacity.remainingOiUsd)} left for new orders, all markets</span>
            </>
          ) : (
            "…"
          )}
        </Row>
        <Row
          label={
            <span className="flex items-center gap-1.5">
              <ShieldMark className="size-3.5 text-guard" />
              Guardian rescue
            </span>
          }
        >
          {guardUsd ? (
            <>
              <span className="font-medium text-guard">${guardUsd.toFixed(2)}</span>
              <span className="block text-ink-muted">
                Cuts leverage {leverage}x to {Math.max(1, Math.floor(leverage / 2))}x
              </span>
            </>
          ) : (
            <span className="text-ink-muted">Off</span>
          )}
        </Row>
        <Row label="Est. liquidation">
          {liqUsd ? (
            <>
              <span className="font-medium text-short-text">${liqUsd.toFixed(2)}</span>
              <span className="block text-ink-muted">{bpsToPct(10_000 - mmBps)} margin loss, before fees</span>
            </>
          ) : (
            "…"
          )}
        </Row>
      </dl>

      {/* Stale oracle: the warning and the fix sit together so the trader never leaves this tab */}
      {oracleStale && (
        <div className="mt-2.5 rounded border border-warn/60 bg-warn/10 p-2.5 text-xs" role="status">
          <p className="text-warn">
            {oracleAge > MAX_ORACLE_AGE_S
              ? `The ${PAIRS[pair].label} oracle is ${oracleAge}s old`
              : `The pool's SOL collateral price is ${solAge}s old`}{" "}
            (limit {MAX_ORACLE_AGE_S}s). Orders fail with a stale-price error until it is refreshed.
          </p>
          {IS_DEV ? (
            <button
              type="button"
              onClick={syncOracle}
              disabled={syncing}
              className="tap mt-2 inline-flex items-center gap-2 rounded border border-warn px-3 font-medium text-warn hover:bg-warn/15 disabled:opacity-50"
            >
              {syncing && <span aria-hidden="true" className="size-3.5 animate-spin rounded-full border-2 border-warn border-t-transparent" />}
              {syncing ? "Syncing oracle…" : "Sync Oracle Now"}
            </button>
          ) : (
            <p className="mt-1 text-ink-muted">Start the keeper (npm run keeper) to bring it back in line with the live price.</p>
          )}
        </div>
      )}

      {blockedReason && (
        <p id={`${ids}-blocked`} className="mt-2.5 rounded border border-line-strong bg-raise p-2 text-xs text-ink" role="status">
          {blockedReason}
        </p>
      )}

      {connected && problems.length > 0 && (
        <ul className="mt-2 space-y-1 text-xs text-warn" aria-live="polite">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {feedsError && <p className="mt-2 text-xs text-ink-muted">Live price feed: {feedsError}</p>}

      <button
        type="button"
        onClick={submit}
        disabled={!connected || blocked || submitting}
        aria-describedby={blockedReason ? `${ids}-blocked` : undefined}
        className={`mt-2.5 flex min-h-11 w-full items-center justify-center gap-2 rounded text-sm font-semibold text-on-accent transition-opacity disabled:opacity-40 ${
          isLong ? "bg-long hover:bg-long/90" : "bg-short hover:bg-short/90"
        }`}
      >
        {submitting && <span aria-hidden="true" className="size-4 animate-spin rounded-full border-2 border-on-accent border-t-transparent" />}
        {!connected
          ? "Connect a wallet to trade"
          : submitting
            ? "Confirm in your wallet…"
            : `${isLong ? "Buy / Long" : "Sell / Short"} ${PAIRS[pair].id} ${leverage}x`}
      </button>
      <p className="mt-1.5 text-center text-xs text-ink-muted">
        {orderType === "market" ? "Market order fills at the on-chain oracle price. " : ""}
        Collateral {lamports > 0n ? sol(lamports, 3) : "0 SOL"} is about {preview ? usd(preview.grossCollateralUsd) : "…"} at the pool SOL price.
      </p>
    </section>
  );
}
