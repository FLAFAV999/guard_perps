import { pct } from "@/lib/format";

/**
 * Health from 100% (entry-level equity) to 0% (liquidation). When a Guardian is armed, a cyan
 * tick marks where the airbag fires, so the distance to the rescue is visible at a glance.
 */
export function HealthBar({
  health,
  guardAt,
  liquidatable,
  inGuardZone,
  label,
  compact = false,
}: {
  health: number;
  guardAt: number | null;
  liquidatable: boolean;
  inGuardZone: boolean;
  label: string;
  compact?: boolean;
}) {
  const tone = liquidatable ? "bg-short" : inGuardZone ? "bg-warn" : "bg-long";
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(health)}
      aria-valuetext={`${pct(health, 0)} health${guardAt !== null ? `, Guardian fires at ${pct(guardAt, 0)}` : ""}`}
      className={`relative w-full overflow-hidden rounded-sm bg-raise ${compact ? "h-1.5" : "h-2.5"}`}
    >
      <div className={`h-full ${tone}`} style={{ width: `${health}%` }} />
      {guardAt !== null && (
        <div className="absolute inset-y-0 w-0.5 bg-guard" style={{ left: `calc(${guardAt}% - 1px)` }} />
      )}
    </div>
  );
}
