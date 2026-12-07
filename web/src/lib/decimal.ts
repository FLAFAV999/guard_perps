/**
 * Normalizes a typed decimal so locale commas never produce NaN: "0,02" becomes "0.02".
 * Keeps digits and the first separator only, so the field always holds a parseable number.
 */
export function normalizeDecimal(text: string): string {
  const dotted = text.replace(/,/g, ".").replace(/[^\d.]/g, "");
  const first = dotted.indexOf(".");
  return first === -1 ? dotted : dotted.slice(0, first + 1) + dotted.slice(first + 1).replace(/\./g, "");
}

/** Parses a normalized decimal; returns 0 for empty or invalid input. */
export function parseDecimal(text: string): number {
  const v = Number(normalizeDecimal(text));
  return Number.isFinite(v) ? v : 0;
}
