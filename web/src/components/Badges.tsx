import type { PositionState } from "@/lib/perpMath";
import { bpsToPct } from "@/lib/format";
import { ShieldMark } from "./ShieldMark";

export function GuardianBadge({ p }: { p: PositionState }) {
  if (p.guardLossBps > 0) {
    return (
      <span className="inline-flex items-center gap-1 rounded border border-guard/50 px-1.5 py-0.5 text-xs whitespace-nowrap text-guard">
        <ShieldMark className="size-3.5" />
        Guardian -{bpsToPct(p.guardLossBps)}
      </span>
    );
  }
  if (p.rescueCount > 0) {
    return (
      <span className="inline-flex items-center gap-1 rounded bg-guard px-1.5 py-0.5 text-xs font-medium whitespace-nowrap text-on-accent">
        <ShieldMark className="size-3.5" filled />
        Rescued, airbag deployed
      </span>
    );
  }
  return <span className="rounded border border-line-strong px-1.5 py-0.5 text-xs whitespace-nowrap text-ink-muted">Unprotected</span>;
}

export function SideBadge({ p }: { p: PositionState }) {
  return (
    <span
      className={`rounded px-1.5 py-0.5 text-xs font-semibold whitespace-nowrap text-on-accent ${p.isLong ? "bg-long" : "bg-short"}`}
    >
      {p.isLong ? "LONG" : "SHORT"} {p.leverage}x
    </span>
  );
}
