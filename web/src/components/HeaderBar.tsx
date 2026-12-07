"use client";

import { useRef, type KeyboardEvent } from "react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { useProtocol } from "@/lib/protocol";
import { usd, sol } from "@/lib/format";
import { MAX_ORACLE_AGE_S, ORACLE_WARN_AGE_S } from "@/lib/constants";
import { IS_DEV } from "@/lib/demo";

const ALL_TABS = [
  { id: "trade", label: "Trade" },
  { id: "radar", label: "Keeper & Risk Radar" },
  { id: "demo", label: "Demo" },
  { id: "audit", label: "Audit & Architecture" },
] as const;

export type TabId = (typeof ALL_TABS)[number]["id"];

/** The Demo tab signs oracle moves with the local authority key, so it exists only under `next dev` */
export const TABS = ALL_TABS.filter((t) => t.id !== "demo" || IS_DEV);

function Metric({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className="num mt-0.5 truncate text-sm font-medium text-ink">{children}</dd>
    </div>
  );
}

function OracleAge({ age }: { age: number }) {
  const stale = age > MAX_ORACLE_AGE_S;
  const aging = age >= ORACLE_WARN_AGE_S;
  const tone = stale || aging ? "text-warn" : "text-ink-muted";
  return (
    <span className={`text-xs font-normal ${tone}`}>
      {stale ? `stale ${age}s` : `${age}s / ${MAX_ORACLE_AGE_S}s`}
    </span>
  );
}

export function HeaderBar({ tab, onTab }: { tab: TabId; onTab: (t: TabId) => void }) {
  const { feeds, feedsError, pool, chainError, vaultAvailable, now } = useProtocol();
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // ARIA tabs pattern: arrows move between tabs, Home/End jump to the ends
  function onTabKey(e: KeyboardEvent<HTMLButtonElement>, index: number) {
    const last = TABS.length - 1;
    const next =
      e.key === "ArrowRight" ? (index === last ? 0 : index + 1)
      : e.key === "ArrowLeft" ? (index === 0 ? last : index - 1)
      : e.key === "Home" ? 0
      : e.key === "End" ? last
      : null;
    if (next === null) return;
    e.preventDefault();
    onTab(TABS[next].id);
    tabRefs.current[next]?.focus();
  }

  return (
    <header className="border-b border-line bg-page">
      <div className="flex w-full flex-wrap items-center gap-x-6 gap-y-2 px-3 py-1.5">
        <div className="flex items-center gap-3">
          {/* Brand mark; the small ShieldMark glyph stays reserved for Guardian indicators */}
          <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-ink">
            <img src="/logo.png" width={22} height={28} alt="" aria-hidden="true" className="h-7 w-auto shrink-0" />
            GuardPerp
          </h1>
          <span className="rounded border border-line-strong px-1.5 py-0.5 text-xs text-ink-muted">Devnet</span>
        </div>

        <nav aria-label="Views" className="order-3 w-full lg:order-none lg:w-auto">
          <div role="tablist" aria-label="GuardPerp views" className="flex flex-wrap gap-1">
            {TABS.map((t, i) => {
              const selected = tab === t.id;
              return (
                <button
                  key={t.id}
                  ref={(el) => {
                    tabRefs.current[i] = el;
                  }}
                  role="tab"
                  id={`tab-${t.id}`}
                  aria-selected={selected}
                  aria-controls={`panel-${t.id}`}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => onTab(t.id)}
                  onKeyDown={(e) => onTabKey(e, i)}
                  className={`tap rounded-md px-3 text-sm transition-colors ${
                    selected ? "bg-raise font-medium text-ink" : "text-ink-muted hover:bg-card hover:text-ink"
                  }`}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
        </nav>

        {/* On the Trade view the market bar carries these figures, so the header stays compact there */}
        <dl
          className={`order-4 w-full grid-cols-3 gap-4 lg:order-none lg:ml-auto lg:w-auto lg:gap-6 ${tab === "trade" ? "hidden" : "grid"}`}
        >
          <Metric label="SOL/USD live">
            {feeds.SOL ? usd(feeds.SOL.effective) : feedsError ? <span className="text-warn">unavailable</span> : "…"}
          </Metric>
          <Metric label="SOL collateral price">
            {pool ? (
              <span className="flex flex-wrap items-baseline gap-x-1.5">
                {usd(pool.solOraclePrice)}
                <OracleAge age={Math.max(0, now - pool.solLastUpdated)} />
              </span>
            ) : chainError ? (
              <span className="text-warn">unavailable</span>
            ) : (
              "…"
            )}
          </Metric>
          <Metric label="Vault liquidity">{vaultAvailable !== null ? sol(vaultAvailable, 3) : "…"}</Metric>
        </dl>

        <div className={tab === "trade" ? "ml-auto" : "ml-auto lg:ml-0"}>
          <WalletMultiButton />
        </div>
      </div>
    </header>
  );
}
