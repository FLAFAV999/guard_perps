// Client-side mirror of the V3 program's math (lib.rs). USD values use 6 decimals, SOL uses lamports.
// BigInt truncates toward zero exactly like the program's i128 division.
import { MIN_OPEN_FEE_BPS, type PairId } from "./constants";

export type PoolState = {
  authority: string;
  solOraclePrice: bigint;
  solLastUpdated: number;
  baseFeeBps: number;
  borrowRateBpsPerHour: number;
  maxSkewFeeBps: number;
  totalFeesCollectedUsd: bigint;
  /** Sum of size_usd over every open position in every market */
  totalOpenInterestUsd: bigint;
  /** Sum of collateral_usd over every open position (trader money, not LP capital) */
  totalLockedCollateralUsd: bigint;
};

export type GlobalCapacity = {
  /** Vault (minus its rent reserve) valued at the pool's SOL price */
  vaultUsd: bigint;
  /** vaultUsd minus locked trader collateral: the LP's own capital */
  freeLpUsd: bigint;
  /** Open interest across all markets */
  globalOiUsd: bigint;
  /** freeLpUsd - globalOiUsd, never below 0: the largest size open_position accepts now */
  remainingOiUsd: bigint;
};

/**
 * Mirrors open_position's global cap (audit M-1). `vaultAvailableLamports` is the vault balance minus
 * its 0-byte rent minimum, the same figure available_vault_lamports() uses before collateral lands.
 */
export function globalCapacity(pool: PoolState, vaultAvailableLamports: bigint): GlobalCapacity {
  const vaultUsd = (vaultAvailableLamports * pool.solOraclePrice) / 1_000_000_000n;
  const freeLpUsd = vaultUsd > pool.totalLockedCollateralUsd ? vaultUsd - pool.totalLockedCollateralUsd : 0n;
  const remainingOiUsd = freeLpUsd > pool.totalOpenInterestUsd ? freeLpUsd - pool.totalOpenInterestUsd : 0n;
  return { vaultUsd, freeLpUsd, globalOiUsd: pool.totalOpenInterestUsd, remainingOiUsd };
}

/** Seconds left before a manual close is allowed (0 when it is), from the position's opened_at. */
export const holdSecondsLeft = (openedAt: number, now: number, minHoldS: number) =>
  Math.max(0, openedAt + minHoldS - now);

export type MarketState = {
  address: string;
  pair: PairId;
  symbol: string;
  oraclePrice: bigint;
  lastUpdated: number;
  maxLeverage: number;
  maintenanceMarginBps: number;
  totalLongSizeUsd: bigint;
  totalShortSizeUsd: bigint;
};

export type PositionState = {
  address: string;
  owner: string;
  market: string;
  pair: PairId | null;
  isLong: boolean;
  collateralLamports: bigint;
  collateralUsd: bigint;
  sizeUsd: bigint;
  entryPrice: bigint;
  takeProfitPrice: bigint;
  stopLossPrice: bigint;
  guardLossBps: number;
  leverage: number;
  rescueCount: number;
  openedAt: number;
  positionId: bigint;
  hadGuardSlot: boolean;
};

export type UserGuardState = { hasActiveGuard: boolean; nextPositionId: bigint };

type PositionCore = Pick<PositionState, "collateralUsd" | "sizeUsd" | "entryPrice" | "isLong">;

export function pnlAt(p: Pick<PositionState, "sizeUsd" | "entryPrice" | "isLong">, price: bigint): bigint {
  const diff = p.isLong ? price - p.entryPrice : p.entryPrice - price;
  return (p.sizeUsd * diff) / p.entryPrice;
}

/** Gross equity (collateral + PnL), before the borrow fee. Used for price-only checks such as SL validation. */
export const equityAt = (p: PositionCore, price: bigint) => p.collateralUsd + pnlAt(p, price);

/** Borrow fee accrued since opened_at: size x hourly rate, charged per second. */
export function borrowFee(sizeUsd: bigint, rateBpsPerHour: number, openedAt: number, now: number): bigint {
  const elapsed = BigInt(Math.max(0, now - openedAt));
  return (sizeUsd * BigInt(rateBpsPerHour) * elapsed) / (10_000n * 3_600n);
}

export const maintenanceThreshold = (collateralUsd: bigint, mmBps: number) =>
  (collateralUsd * BigInt(mmBps)) / 10_000n;

export const guardThreshold = (collateralUsd: bigint, guardBps: number) =>
  (collateralUsd * BigInt(10_000 - guardBps)) / 10_000n;

export const closeFee = (sizeUsd: bigint, baseFeeBps: number) => (sizeUsd * BigInt(baseFeeBps)) / 10_000n;

/** 100% at entry-level equity, 0% at the liquidation threshold. */
export function healthPct(equity: bigint, collateralUsd: bigint, maintenance: bigint): number {
  const span = Number(collateralUsd - maintenance);
  if (span <= 0) return 0;
  return Math.max(0, Math.min(100, (Number(equity - maintenance) / span) * 100));
}

/** Health % at which the Guardian fires, for marking the health bar. */
export function guardHealthPct(guardBps: number, mmBps: number): number {
  const span = 10_000 - mmBps;
  return span <= 0 ? 0 : Math.max(0, Math.min(100, ((10_000 - guardBps - mmBps) / span) * 100));
}

/** Pair price at which the Guardian fires (ignores borrow fee, which moves it slowly toward entry). */
export function guardPrice(entry: number, isLong: boolean, guardBps: number, leverage: number): number {
  const ratio = guardBps / 10_000 / leverage;
  return isLong ? entry * (1 - ratio) : entry * (1 + ratio);
}

export function liquidationPrice(entry: number, isLong: boolean, mmBps: number, leverage: number): number {
  const ratio = (1 - mmBps / 10_000) / leverage;
  return isLong ? entry * (1 - ratio) : entry * (1 + ratio);
}

/** Mirrors open_fee_bps(): base fee adjusted by the skew this trade leaves behind. */
export function openFeeBps(pool: PoolState, market: MarketState, isLong: boolean, sizeUsd: bigint): number {
  const side = isLong ? market.totalLongSizeUsd : market.totalShortSizeUsd;
  const other = isLong ? market.totalShortSizeUsd : market.totalLongSizeUsd;
  const sideAfter = side + sizeUsd;
  const total = sideAfter + other;
  if (total === 0n) return pool.baseFeeBps;
  const imbalance = ((sideAfter - other) * 10_000n) / total;
  const adjusted = BigInt(pool.baseFeeBps) + (BigInt(pool.maxSkewFeeBps) * imbalance) / 10_000n;
  const max = BigInt(pool.baseFeeBps + pool.maxSkewFeeBps);
  const clamped = adjusted < BigInt(MIN_OPEN_FEE_BPS) ? BigInt(MIN_OPEN_FEE_BPS) : adjusted > max ? max : adjusted;
  return Number(clamped);
}

/** Long share of the market's open interest, 0..100; null when the market is empty. */
export function longSharePct(market: MarketState): number | null {
  const total = market.totalLongSizeUsd + market.totalShortSizeUsd;
  if (total === 0n) return null;
  return (Number(market.totalLongSizeUsd) / Number(total)) * 100;
}

export type OpenPreview = {
  grossCollateralUsd: bigint;
  feeBps: number;
  openFeeUsd: bigint;
  collateralUsd: bigint;
  sizeUsd: bigint;
  closeFeeUsd: bigint;
  borrowPerHourUsd: bigint;
};

/** Same integer math as open_position: collateral valued at the pool's SOL price, fee taken from it. */
export function previewOpen(
  pool: PoolState,
  market: MarketState,
  isLong: boolean,
  collateralLamports: bigint,
  leverage: number,
): OpenPreview {
  const grossCollateralUsd = (collateralLamports * pool.solOraclePrice) / 1_000_000_000n;
  const preliminarySize = grossCollateralUsd * BigInt(leverage);
  const feeBps = openFeeBps(pool, market, isLong, preliminarySize);
  const openFeeUsd = (preliminarySize * BigInt(feeBps)) / 10_000n;
  const collateralUsd = grossCollateralUsd > openFeeUsd ? grossCollateralUsd - openFeeUsd : 0n;
  const sizeUsd = collateralUsd * BigInt(leverage);
  return {
    grossCollateralUsd,
    feeBps,
    openFeeUsd,
    collateralUsd,
    sizeUsd,
    closeFeeUsd: closeFee(sizeUsd, pool.baseFeeBps),
    borrowPerHourUsd: (sizeUsd * BigInt(pool.borrowRateBpsPerHour)) / 10_000n,
  };
}

export function tpSlCrossed(p: PositionState, price: bigint): boolean {
  const { takeProfitPrice: tp, stopLossPrice: sl } = p;
  if (p.isLong) return (tp > 0n && price >= tp) || (sl > 0n && price <= sl);
  return (tp > 0n && price <= tp) || (sl > 0n && price >= sl);
}

export type PositionRisk = {
  /** Net equity: collateral + PnL - borrow fee */
  equity: bigint;
  pnl: bigint;
  borrowFee: bigint;
  /** What a manual close pays now (net equity minus close fee), 0 if liquidatable */
  closeValue: bigint;
  roiPct: number;
  maintenance: bigint;
  guard: bigint | null;
  health: number;
  liquidatable: boolean;
  rescuable: boolean;
  tpSlReady: boolean;
  inGuardZone: boolean;
};

/**
 * Mirrors the keeper's priority: liquidate, then guardian_rescue, then execute_tp_sl. A crossed TP/SL
 * wins over the rescue, so the owner's own exit runs and only one keeper fee is charged (audit L-3).
 */
export function assessPosition(p: PositionState, market: MarketState, pool: PoolState, now: number): PositionRisk {
  const price = market.oraclePrice;
  const pnl = pnlAt(p, price);
  const fee = borrowFee(p.sizeUsd, pool.borrowRateBpsPerHour, p.openedAt, now);
  const equity = p.collateralUsd + pnl - fee;
  const maintenance = maintenanceThreshold(p.collateralUsd, market.maintenanceMarginBps);
  const guardOn = p.guardLossBps > 0 && p.rescueCount === 0;
  const guard = guardOn ? guardThreshold(p.collateralUsd, p.guardLossBps) : null;
  const liquidatable = equity <= maintenance;
  const inGuardZone = guard !== null && !liquidatable && equity <= guard;
  const cf = closeFee(p.sizeUsd, pool.baseFeeBps);
  const closeValue = liquidatable ? 0n : equity > cf ? equity - cf : 0n;
  const net = equity - p.collateralUsd;
  return {
    equity,
    pnl: net,
    borrowFee: fee,
    closeValue,
    roiPct: p.collateralUsd > 0n ? (Number(net) / Number(p.collateralUsd)) * 100 : 0,
    maintenance,
    guard,
    health: healthPct(equity, p.collateralUsd, maintenance),
    liquidatable,
    rescuable: inGuardZone && p.leverage >= 2 && !tpSlCrossed(p, price),
    tpSlReady: !liquidatable && tpSlCrossed(p, price),
    inGuardZone,
  };
}

/**
 * Validates TP/SL the way open_position does: TP/SL on the right side of entry,
 * and the stop-loss must trigger before the position becomes liquidatable.
 */
export function validateTpSl(args: {
  isLong: boolean;
  entry: bigint;
  collateralUsd: bigint;
  sizeUsd: bigint;
  mmBps: number;
  tp: bigint;
  sl: bigint;
}): string | null {
  const { isLong, entry, tp, sl } = args;
  if (tp > 0n && (isLong ? tp <= entry : tp >= entry)) {
    return `Take-profit must be ${isLong ? "above" : "below"} the entry price.`;
  }
  if (sl > 0n) {
    if (isLong ? sl >= entry : sl <= entry) return `Stop-loss must be ${isLong ? "below" : "above"} the entry price.`;
    const slEquity = equityAt({ ...args, entryPrice: entry }, sl);
    if (slEquity <= maintenanceThreshold(args.collateralUsd, args.mmBps)) {
      return "Stop-loss sits at or past the liquidation price. Move it closer to entry.";
    }
  }
  return null;
}
