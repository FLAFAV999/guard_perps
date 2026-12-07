"use client";

import { useEffect, useId, useState } from "react";
import { useProtocol } from "@/lib/protocol";
import { MAX_ORACLE_AGE_S, PAIRS, PAIR_IDS, USD_DECIMALS, type PairId } from "@/lib/constants";
import { SOURCE_LABEL, type DemoState } from "@/lib/feeds";
import { fetchDemoState, sendDemo, type DemoRequest } from "@/lib/demo";
import { guardPrice, liquidationPrice } from "@/lib/perpMath";
import { shortKey, usd } from "@/lib/format";
import { useToasts } from "./Toasts";
import { ShieldMark } from "./ShieldMark";

const STEPS = [
  { pct: -5, label: "-5%" },
  { pct: -10, label: "-10%" },
  { pct: 10, label: "+10%" },
] as const;

function Figure({ label, children, note }: { label: string; children: React.ReactNode; note?: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className="num mt-0.5 text-lg font-semibold text-ink">{children}</dd>
      {note && <dd className="mt-0.5 text-xs text-ink-muted">{note}</dd>}
    </div>
  );
}

const distance = (from: number, to: number) => `${(((to - from) / from) * 100).toFixed(2)}%`;

/**
 * Local development only (the page renders it under `next dev`). Moves a pair's oracle by a fixed
 * step through /api/demo: the multiplier is saved to .demo-offset.json, which the keeper also reads,
 * and update_price is pushed at once so the Guardian and liquidations can be shown live.
 */
export function DemoPanel() {
  const { feeds, markets, positions, now, refresh } = useProtocol();
  const { push } = useToasts();
  const ids = useId();
  const [pair, setPair] = useState<PairId>("SOL");
  const [state, setState] = useState<DemoState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);

  useEffect(() => {
    fetchDemoState()
      .then((s) => {
        setState(s);
        setLoadError(null);
      })
      .catch((e) => setLoadError(e instanceof Error ? e.message : String(e)));
  }, []);

  const feed = feeds[pair];
  const market = markets[pair];
  const multiplier = state?.multipliers[pair] ?? feed?.multiplier ?? 1;
  const oracleAge = market ? Math.max(0, now - market.lastUpdated) : null;
  const pairPositions = positions.filter((p) => p.pair === pair);
  const live = feed ? feed.effective / USD_DECIMALS : null;

  async function act(key: string, req: DemoRequest, label: string) {
    setPending(key);
    try {
      const r = await sendDemo(req);
      setState(r.state);
      if (r.error) {
        push({ kind: "error", title: `${label}: saved, but the push failed`, body: `${r.error} The keeper applies it on its next tick.` });
      } else if (r.signature) {
        push({ kind: "success", title: `${label}: ${PAIRS[pair].label} oracle set to ${usd(BigInt(r.price ?? 0))}`, signature: r.signature });
      } else {
        push({ kind: "success", title: label });
      }
    } catch (e) {
      push({ kind: "error", title: `${label} failed`, body: e instanceof Error ? e.message : String(e) });
    } finally {
      setPending(null);
      refresh();
    }
  }

  return (
    <section aria-labelledby={`${ids}-title`} className="space-y-4">
      <div>
        <h2 id={`${ids}-title`} className="text-base font-semibold">
          Demo price controls
        </h2>
        <p className="mt-1 max-w-3xl text-sm text-ink-muted">
          Moves a market&apos;s on-chain oracle away from the live price so you can watch the keeper run a Guardian rescue,
          TP/SL or liquidation. Each step multiplies the current offset and pushes a real <code className="font-mono text-ink">update_price</code>{" "}
          signed by the local pool authority. The offset is saved to <code className="font-mono text-ink">.demo-offset.json</code>, so the
          keeper keeps applying it until you reset.
        </p>
        <p className="mt-2 text-xs text-warn">Local development only: this tab and its API route do not exist in a production build.</p>
      </div>

      <div className="panel p-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div role="group" aria-label="Market" className="flex gap-1">
            {PAIR_IDS.map((id) => (
              <button key={id} type="button" aria-pressed={pair === id} onClick={() => setPair(id)} className="seg border border-line">
                {PAIRS[id].label}
                {(state?.multipliers[id] ?? 1) !== 1 && (
                  <span className="num ml-1.5 text-warn">x{(state?.multipliers[id] ?? 1).toFixed(2)}</span>
                )}
              </button>
            ))}
          </div>
          {loadError && <p className="text-xs text-warn">Could not read the demo state: {loadError}</p>}
        </div>

        <dl className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
          <Figure label="Live reference" note={feed ? SOURCE_LABEL[feed.source] : "waiting for a price source"}>
            {feed ? usd(feed.price) : "…"}
          </Figure>
          <Figure label="Demo multiplier" note={multiplier === 1 ? "No offset" : "Applied by the keeper every 5s"}>
            <span className={multiplier === 1 ? "" : "text-warn"}>{multiplier.toFixed(4)}x</span>
          </Figure>
          <Figure label="Target price" note="Reference times multiplier">
            {feed ? usd(feed.effective) : "…"}
          </Figure>
          <Figure
            label="On-chain oracle"
            note={
              oracleAge === null ? "…" : oracleAge > MAX_ORACLE_AGE_S ? <span className="text-warn">stale {oracleAge}s</span> : `${oracleAge}s ago`
            }
          >
            {market ? usd(market.oraclePrice) : "…"}
          </Figure>
        </dl>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          {STEPS.map((s) => {
            const key = `step${s.pct}`;
            return (
              <button
                key={s.pct}
                type="button"
                disabled={pending !== null}
                onClick={() => act(key, { action: "step", pair, pct: s.pct }, `${PAIRS[pair].label} ${s.label}`)}
                className="num tap min-w-20 rounded border border-line-strong px-3 text-sm font-medium hover:bg-raise disabled:opacity-40"
              >
                {pending === key ? "Sending…" : s.label}
              </button>
            );
          })}
          <button
            type="button"
            disabled={pending !== null}
            onClick={() => act("reset", { action: "reset", pair }, `${PAIRS[pair].label} reset`)}
            className="tap rounded bg-ink px-3 text-sm font-medium text-on-accent hover:bg-ink/90 disabled:opacity-40"
          >
            {pending === "reset" ? "Sending…" : "Reset 1.00x"}
          </button>

          <span aria-hidden="true" className="mx-1 h-6 border-l border-line" />

          <span id={`${ids}-jitter`} className="text-sm text-ink">
            Micro-jitter
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={state?.jitter ?? false}
            aria-labelledby={`${ids}-jitter`}
            aria-describedby={`${ids}-jitter-note`}
            disabled={pending !== null || !state}
            onClick={() => act("jitter", { action: "jitter", on: !(state?.jitter ?? false) }, `Micro-jitter ${state?.jitter ? "off" : "on"}`)}
            className="tap flex items-center gap-2 text-xs text-ink-muted disabled:opacity-50"
          >
            {state?.jitter ? "On" : "Off"}
            <span className={`relative block h-5 w-9 shrink-0 rounded-full transition-colors ${state?.jitter ? "bg-ink" : "bg-line-strong"}`}>
              <span
                className={`absolute top-0.5 left-0 size-4 rounded-full transition-transform ${
                  state?.jitter ? "translate-x-4.5 bg-page" : "translate-x-0.5 bg-ink"
                }`}
              />
            </span>
          </button>
          <span id={`${ids}-jitter-note`} className="text-xs text-ink-muted">
            The keeper adds up to 0.08% random noise to every pair, so the chart keeps moving on a quiet market.
          </span>
        </div>
      </div>

      <div className="panel overflow-x-auto">
        <table className="w-full text-left text-sm">
          <caption className="px-4 pt-3 text-left text-sm font-medium text-ink">
            Open {PAIRS[pair].label} positions and how far the target price is from each trigger
          </caption>
          <thead className="border-b border-line text-xs text-ink-muted">
            <tr>
              <th scope="col" className="px-4 py-2 font-normal">Position</th>
              <th scope="col" className="px-4 py-2 text-right font-normal">Entry</th>
              <th scope="col" className="px-4 py-2 text-right font-normal">Guardian fires at</th>
              <th scope="col" className="px-4 py-2 text-right font-normal">Liquidation at</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {pairPositions.length === 0 ? (
              <tr>
                <td colSpan={4} className="px-4 py-3 text-ink-muted">
                  No open {PAIRS[pair].label} positions. Open a guarded 10x trade on the Trade tab, then step the price against it.
                </td>
              </tr>
            ) : (
              pairPositions.map((p) => {
                const entry = Number(p.entryPrice) / USD_DECIMALS;
                const guard = p.guardLossBps > 0 ? guardPrice(entry, p.isLong, p.guardLossBps, p.leverage) : null;
                const liq = liquidationPrice(entry, p.isLong, market?.maintenanceMarginBps ?? 1000, p.leverage);
                return (
                  <tr key={p.address}>
                    <td className="px-4 py-2.5">
                      <span className={p.isLong ? "text-long-text" : "text-short-text"}>
                        {p.isLong ? "Long" : "Short"} {p.leverage}x
                      </span>
                      <span className="num ml-2 text-xs text-ink-muted">
                        #{p.positionId.toString()} {shortKey(p.owner)}
                      </span>
                    </td>
                    <td className="num px-4 py-2.5 text-right">{usd(p.entryPrice)}</td>
                    <td className="num px-4 py-2.5 text-right">
                      {guard !== null ? (
                        <span className="inline-flex items-center gap-1.5 text-guard">
                          <ShieldMark className="size-3.5" />${guard.toFixed(2)}
                          {live !== null && <span className="text-ink-muted">{distance(live, guard)}</span>}
                        </span>
                      ) : (
                        <span className="text-ink-muted">{p.rescueCount > 0 ? "Rescued" : "Off"}</span>
                      )}
                    </td>
                    <td className="num px-4 py-2.5 text-right">
                      <span className="text-short-text">${liq.toFixed(2)}</span>
                      {live !== null && <span className="ml-1.5 text-ink-muted">{distance(live, liq)}</span>}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
