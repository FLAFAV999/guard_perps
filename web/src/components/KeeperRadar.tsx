"use client";

import { useMemo } from "react";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { useProtocol } from "@/lib/protocol";
import { useTx } from "@/lib/useTx";
import { MAX_ORACLE_AGE_S, PAIRS, POOL_PDA, VAULT_PDA, explorerAddress, userStatePda } from "@/lib/constants";
import { assessPosition, guardHealthPct, type MarketState, type PositionRisk, type PositionState } from "@/lib/perpMath";
import { pct, shortKey, sol, usd, usdSol, usdToLamports } from "@/lib/format";
import { HealthBar } from "./HealthBar";
import { GuardianBadge, SideBadge } from "./Badges";
import { ShieldMark } from "./ShieldMark";

type Row = { p: PositionState; market: MarketState; risk: PositionRisk; stale: boolean };
type Action = "rescue" | "tpsl" | "liquidate";

function SummaryItem({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="px-4 py-3">
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className={`num mt-0.5 text-lg font-semibold ${tone ?? ""}`}>{value}</dd>
    </div>
  );
}

function ActionButtons({
  row,
  disabledReason,
  pendingKey,
  onAct,
}: {
  row: Row;
  disabledReason: string | null;
  pendingKey: string | null;
  onAct: (action: Action, row: Row) => void;
}) {
  const { risk } = row;
  const busy = pendingKey?.endsWith(row.p.address) ?? false;
  const reason = disabledReason ?? (row.stale ? `The ${row.market.symbol} or SOL collateral oracle is stale; every keeper action would fail` : null);
  const actions: { id: Action; label: string; ready: boolean; tone: string; guard?: boolean }[] = [
    { id: "rescue", label: "Rescue · 1% fee", ready: risk.rescuable, tone: "border-guard bg-guard text-on-accent", guard: true },
    { id: "tpsl", label: "Execute TP/SL · 1% fee", ready: risk.tpSlReady, tone: "border-long bg-long text-on-accent" },
    { id: "liquidate", label: "Liquidate · rent + 20%", ready: risk.liquidatable, tone: "border-short bg-short text-on-accent" },
  ];
  return (
    <div className="flex flex-wrap gap-1.5">
      {actions.map((a) => {
        const pending = pendingKey === `${a.id}:${row.p.address}`;
        return (
          <button
            key={a.id}
            type="button"
            disabled={!a.ready || reason !== null || busy}
            onClick={() => onAct(a.id, row)}
            title={!a.ready ? "Conditions for this action are not met right now" : (reason ?? undefined)}
            className={`inline-flex min-h-11 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium disabled:opacity-35 ${
              a.ready ? a.tone : "border-line text-ink-muted"
            } ${a.ready && !reason ? "hover:opacity-90" : ""}`}
          >
            {a.guard && <ShieldMark className="size-3.5" />}
            {pending ? "Confirming…" : a.label}
          </button>
        );
      })}
    </div>
  );
}

function TpSlText({ p }: { p: PositionState }) {
  if (p.takeProfitPrice === 0n && p.stopLossPrice === 0n) return <span className="text-ink-muted">No TP/SL</span>;
  return (
    <span className="num text-ink-muted">
      {p.takeProfitPrice > 0n && <>TP {usd(p.takeProfitPrice)} </>}
      {p.stopLossPrice > 0n && <>SL {usd(p.stopLossPrice)}</>}
    </span>
  );
}

export function KeeperRadar() {
  const { program, pool, markets, positions, positionsStatus, positionsError, vaultAvailable, now } = useProtocol();
  const { run, pendingKey, publicKey, connected } = useTx();

  // Recomputed every second (now), so borrow fees and health move between scans
  const rows = useMemo<Row[]>(() => {
    if (!pool) return [];
    const out: Row[] = [];
    for (const p of positions) {
      const market = p.pair ? markets[p.pair] : null;
      if (!market) continue;
      const stale = now - market.lastUpdated > MAX_ORACLE_AGE_S || now - pool.solLastUpdated > MAX_ORACLE_AGE_S;
      out.push({ p, market, risk: assessPosition(p, market, pool, now), stale });
    }
    return out.sort((a, b) => a.risk.health - b.risk.health);
  }, [positions, markets, pool, now]);

  const inGuardZone = rows.filter((r) => r.risk.inGuardZone).length;
  const liquidatable = rows.filter((r) => r.risk.liquidatable).length;
  const disabledReason = !connected ? "Connect a wallet to act as a keeper" : null;

  function onAct(action: Action, { p }: Row) {
    const position = new PublicKey(p.address);
    const base = {
      pool: POOL_PDA,
      market: new PublicKey(p.market),
      vault: VAULT_PDA,
      position,
      systemProgram: SystemProgram.programId,
    };
    const owner = new PublicKey(p.owner);
    const key = `${action}:${p.address}`;
    if (action === "rescue") {
      run(key, "Guardian rescue", (keeper) => program.methods.guardianRescue().accountsStrict({ ...base, keeper }).transaction());
    } else if (action === "tpsl") {
      run(key, "Execute TP/SL", (keeper) =>
        program.methods
          .executeTpSl()
          .accountsStrict({ ...base, userState: userStatePda(owner), owner, keeper })
          .transaction(),
      );
    } else {
      run(key, "Liquidation", (liquidator) =>
        program.methods.liquidate().accountsStrict({ ...base, userState: userStatePda(owner), liquidator }).transaction(),
      );
    }
  }

  const guardTick = ({ p, market, risk }: Row) => (risk.guard !== null ? guardHealthPct(p.guardLossBps, market.maintenanceMarginBps) : null);
  const sizeText = (p: PositionState) => (pool ? usdSol(p.sizeUsd, usdToLamports(p.sizeUsd, pool.solOraclePrice)) : usd(p.sizeUsd));

  const me = publicKey?.toBase58();

  return (
    <section aria-labelledby="radar-title" className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 id="radar-title" className="text-base font-semibold">
            Open positions, most at risk first
          </h2>
          <p className="mt-1 max-w-2xl text-sm text-ink-muted">
            Every keeper action is permissionless: any connected wallet, MetaMask included, can rescue, execute or liquidate
            and collects the fee shown on the button.
          </p>
        </div>
        {disabledReason && <p className="text-xs text-warn">{disabledReason}.</p>}
      </div>

      <dl className="panel grid grid-cols-2 divide-line sm:grid-cols-4 sm:divide-x">
        <SummaryItem label="Open positions" value={positionsStatus === "ready" ? String(rows.length) : "…"} />
        <SummaryItem
          label="In Guardian zone"
          value={positionsStatus === "ready" ? String(inGuardZone) : "…"}
          tone={inGuardZone > 0 ? "text-guard" : undefined}
        />
        <SummaryItem
          label="Liquidatable"
          value={positionsStatus === "ready" ? String(liquidatable) : "…"}
          tone={liquidatable > 0 ? "text-short-text" : undefined}
        />
        <SummaryItem label="Vault available" value={vaultAvailable !== null ? sol(vaultAvailable, 3) : "…"} />
      </dl>

      {positionsStatus === "loading" ? (
        <p className="panel p-4 text-sm text-ink-muted" role="status">
          Scanning the program for open positions on devnet…
        </p>
      ) : positionsStatus === "error" ? (
        <p className="panel p-4 text-sm text-warn" role="alert">
          Could not scan positions: {positionsError}. Retrying every 6s.
        </p>
      ) : rows.length === 0 ? (
        <p className="panel p-4 text-sm text-ink-muted">
          No open positions on any market right now. Open one from the Trade tab and it appears here within a few seconds.
        </p>
      ) : (
        <>
          {/* Desktop: table */}
          <div className="panel hidden overflow-hidden md:block">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-line text-xs text-ink-muted">
                <tr>
                  <th scope="col" className="px-4 py-2.5 font-normal">Owner</th>
                  <th scope="col" className="px-4 py-2.5 font-normal">Market / side</th>
                  <th scope="col" className="px-4 py-2.5 text-right font-normal">Size</th>
                  <th scope="col" className="px-4 py-2.5 text-right font-normal">Entry</th>
                  <th scope="col" className="w-48 px-4 py-2.5 font-normal">Equity & health</th>
                  <th scope="col" className="px-4 py-2.5 font-normal">Guardian / TP / SL</th>
                  <th scope="col" className="px-4 py-2.5 font-normal">Keeper action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((row) => (
                  <tr key={row.p.address} className="align-top">
                    <td className="px-4 py-3">
                      <a
                        href={explorerAddress(row.p.address)}
                        target="_blank"
                        rel="noreferrer"
                        className="font-mono text-xs text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink"
                        aria-label={`Position of ${row.p.owner} on Solana Explorer`}
                      >
                        {shortKey(row.p.owner)}
                      </a>
                      {row.p.owner === me && <span className="ml-1.5 text-xs text-ink-muted">(you)</span>}
                    </td>
                    <td className="px-4 py-3">
                      <span className="flex items-center gap-1.5 whitespace-nowrap">
                        <span className="text-xs font-medium text-ink">{PAIRS[row.market.pair].label}</span>
                        <SideBadge p={row.p} />
                      </span>
                      <span className="num mt-1 block text-xs text-ink-muted">#{row.p.positionId.toString()}</span>
                    </td>
                    <td className="num px-4 py-3 text-right">{sizeText(row.p)}</td>
                    <td className="num px-4 py-3 text-right">{usd(row.p.entryPrice)}</td>
                    <td className="px-4 py-3">
                      <div className="num flex justify-between text-xs">
                        <span>{usd(row.risk.equity)}</span>
                        <span className="text-ink-muted">{pct(row.risk.health, 0)}</span>
                      </div>
                      <div className="mt-1.5">
                        <HealthBar
                          compact
                          health={row.risk.health}
                          guardAt={guardTick(row)}
                          liquidatable={row.risk.liquidatable}
                          inGuardZone={row.risk.inGuardZone}
                          label={`Health of position ${shortKey(row.p.address)}`}
                        />
                      </div>
                    </td>
                    <td className="space-y-1 px-4 py-3 text-xs">
                      <GuardianBadge p={row.p} />
                      <div>
                        <TpSlText p={row.p} />
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <ActionButtons row={row} disabledReason={disabledReason} pendingKey={pendingKey} onAct={onAct} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile: one card per position, same data */}
          <ul className="space-y-3 md:hidden">
            {rows.map((row) => (
              <li key={row.p.address} className="panel p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <a
                    href={explorerAddress(row.p.address)}
                    target="_blank"
                    rel="noreferrer"
                    className="font-mono text-xs underline decoration-line-strong underline-offset-2"
                  >
                    {shortKey(row.p.owner)}
                    {row.p.owner === me && " (you)"}
                  </a>
                  <span className="flex items-center gap-1.5">
                    <span className="text-xs font-medium text-ink">{PAIRS[row.market.pair].label}</span>
                    <SideBadge p={row.p} />
                  </span>
                </div>
                <dl className="num mt-3 grid grid-cols-3 gap-2 text-xs">
                  <div>
                    <dt className="text-ink-muted">Size</dt>
                    <dd>{sizeText(row.p)}</dd>
                  </div>
                  <div>
                    <dt className="text-ink-muted">Entry</dt>
                    <dd>{usd(row.p.entryPrice)}</dd>
                  </div>
                  <div>
                    <dt className="text-ink-muted">Equity</dt>
                    <dd>
                      {usd(row.risk.equity)} · {pct(row.risk.health, 0)}
                    </dd>
                  </div>
                </dl>
                <div className="mt-2">
                  <HealthBar
                    compact
                    health={row.risk.health}
                    guardAt={guardTick(row)}
                    liquidatable={row.risk.liquidatable}
                    inGuardZone={row.risk.inGuardZone}
                    label={`Health of position ${shortKey(row.p.address)}`}
                  />
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                  <GuardianBadge p={row.p} />
                  <TpSlText p={row.p} />
                </div>
                <div className="mt-3">
                  <ActionButtons row={row} disabledReason={disabledReason} pendingKey={pendingKey} onAct={onAct} />
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
