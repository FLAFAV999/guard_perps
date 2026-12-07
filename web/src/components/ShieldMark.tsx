/**
 * The Guardian mark. Used only where the Guardian airbag applies (toggle, badges, rescue
 * action), so the shield always means the same thing. The horizontal bar is the guard line,
 * the same cyan tick drawn on health bars and the chart.
 */
export function ShieldMark({ className = "size-4", filled = false }: { className?: string; filled?: boolean }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={className}>
      <path
        d="M8 1.5 2.5 3.5v4.2c0 3.2 2.3 5.6 5.5 6.8 3.2-1.2 5.5-3.6 5.5-6.8V3.5L8 1.5Z"
        fill={filled ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M5 8.2h6" stroke={filled ? "var(--color-card)" : "currentColor"} strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}
