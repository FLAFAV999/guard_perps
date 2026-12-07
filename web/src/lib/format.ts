import { LAMPORTS_PER_SOL, USD_DECIMALS } from "./constants";

const usdFmt = (digits: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits });

const usd2 = usdFmt(2);
const usd4 = usdFmt(4);

/** 6-decimal USD integer to "$66.38". Small amounts get 4 decimals so cents-level PnL stays visible. */
export function usd(v: bigint | number, opts: { signed?: boolean } = {}): string {
  const n = Number(v) / USD_DECIMALS;
  const text = Math.abs(n) < 10 && n !== 0 ? usd4.format(Math.abs(n)) : usd2.format(Math.abs(n));
  const sign = n < 0 ? "-" : opts.signed && n > 0 ? "+" : "";
  return `${sign}${text}`;
}

export function sol(lamports: bigint | number, digits = 4): string {
  return `${(Number(lamports) / LAMPORTS_PER_SOL).toFixed(digits)} SOL`;
}

/** "$12.34 (0.0812 SOL)": the house format for every size and payout cell */
export function usdSol(usd6: bigint | number, lamports: bigint | number): string {
  const n = Number(usd6) / USD_DECIMALS;
  return `${n < 0 ? "-" : ""}${usd2.format(Math.abs(n))} (${sol(lamports)})`;
}

/** Lamports worth `usd6` at a 6-decimal SOL price; 0 when the price is unknown */
export function usdToLamports(usd6: bigint, solPrice6: bigint): bigint {
  return solPrice6 > 0n ? (usd6 * 1_000_000_000n) / solPrice6 : 0n;
}
export const pct = (v: number, digits = 2, signed = false) => `${signed && v > 0 ? "+" : ""}${v.toFixed(digits)}%`;

export const shortKey = (k: string, n = 4) => `${k.slice(0, n)}…${k.slice(-n)}`;

export const bpsToPct = (bps: number) => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 1)}%`;
