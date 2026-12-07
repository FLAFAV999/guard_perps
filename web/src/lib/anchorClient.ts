import { AnchorProvider, Program, type Idl } from "@anchor-lang/core";
import {
  PublicKey,
  type Connection,
  type Transaction,
  type TransactionError,
  type SendOptions,
} from "@solana/web3.js";
import idlJson from "@/idl/guard_perps.json";
import { pairOfMarket } from "./constants";
import type { MarketState, PoolState, PositionState, UserGuardState } from "./perpMath";

export const idl = idlJson as Idl;

type Signer = { publicKey: PublicKey };

/** A wallet stand-in for read-only use: building and decoding never needs a signature. */
const readOnlyWallet = {
  publicKey: PublicKey.default,
  signTransaction: async <T,>(tx: T) => tx,
  signAllTransactions: async <T,>(txs: T[]) => txs,
};

// The IDL is loaded as JSON, so the Program is untyped. Field access is checked in the decoders below.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type GuardProgram = Program<any>;

export function createProgram(connection: Connection): GuardProgram {
  const provider = new AnchorProvider(connection, readOnlyWallet, { commitment: "confirmed" });
  return new Program(idl, provider);
}

/**
 * Wraps raw bytes for Anchor's coder, whose API takes a Buffer. The coder only slices and compares
 * it, and borsh reads u64/i64 through BN, so this works with the older Buffer polyfill Next ships to
 * browsers. Never call Buffer's BigInt methods (readBigUInt64LE, writeBigUInt64LE...) in client code:
 * that polyfill lacks them. Use DataView instead (see pyth.ts and positionPda in constants.ts).
 */
export const anchorBuffer = (data: Uint8Array) => Buffer.from(data.buffer, data.byteOffset, data.byteLength);

type BnLike = { toString(): string };
const big = (v: BnLike) => BigInt(v.toString());
const num = (v: BnLike | number) => Number(v.toString());

// The Program camelCases the IDL, so account names are globalPool / market / position / userGuardState.
export function decodePool(program: GuardProgram, data: Uint8Array): PoolState {
  const p = program.coder.accounts.decode("globalPool", anchorBuffer(data));
  return {
    authority: (p.authority as PublicKey).toBase58(),
    solOraclePrice: big(p.solOraclePrice),
    solLastUpdated: num(p.solLastUpdated),
    baseFeeBps: num(p.baseFeeBps),
    borrowRateBpsPerHour: num(p.borrowRateBpsPerHour),
    maxSkewFeeBps: num(p.maxSkewFeeBps),
    totalFeesCollectedUsd: big(p.totalFeesCollectedUsd),
    totalOpenInterestUsd: big(p.totalOpenInterestUsd),
    totalLockedCollateralUsd: big(p.totalLockedCollateralUsd),
  };
}

const symbolText = (bytes: number[] | Uint8Array) => new TextDecoder().decode(Uint8Array.from(bytes)).replace(/\0+$/, "");

export function decodeMarket(program: GuardProgram, address: PublicKey, data: Uint8Array): MarketState {
  const m = program.coder.accounts.decode("market", anchorBuffer(data));
  const key = address.toBase58();
  const symbol = symbolText(m.symbol as number[]);
  return {
    address: key,
    pair: pairOfMarket(key) ?? (symbol.split("-")[0] as MarketState["pair"]),
    symbol,
    oraclePrice: big(m.oraclePrice),
    lastUpdated: num(m.lastUpdated),
    maxLeverage: num(m.maxLeverage),
    maintenanceMarginBps: num(m.maintenanceMarginBps),
    totalLongSizeUsd: big(m.totalLongSizeUsd),
    totalShortSizeUsd: big(m.totalShortSizeUsd),
  };
}

export function decodeUserState(program: GuardProgram, data: Uint8Array): UserGuardState {
  const u = program.coder.accounts.decode("userGuardState", anchorBuffer(data));
  return { hasActiveGuard: Boolean(u.hasActiveGuard), nextPositionId: big(u.nextPositionId) };
}

export function decodePosition(program: GuardProgram, address: PublicKey, data: Uint8Array): PositionState {
  const p = program.coder.accounts.decode("position", anchorBuffer(data));
  const market = (p.market as PublicKey).toBase58();
  return {
    address: address.toBase58(),
    owner: (p.owner as PublicKey).toBase58(),
    market,
    pair: pairOfMarket(market),
    positionId: big(p.positionId),
    hadGuardSlot: Boolean(p.hadGuardSlot),
    isLong: Boolean(p.isLong),
    collateralLamports: big(p.collateralLamports),
    collateralUsd: big(p.collateralUsd),
    sizeUsd: big(p.sizeUsd),
    entryPrice: big(p.entryPrice),
    takeProfitPrice: big(p.takeProfitPrice),
    stopLossPrice: big(p.stopLossPrice),
    guardLossBps: num(p.guardLossBps),
    leverage: num(p.leverage),
    rescueCount: num(p.rescueCount),
    openedAt: num(p.openedAt),
  };
}

// Anchor framework errors the UI can run into, beyond the program's own PerpError list
const FRAMEWORK_ERRORS: Record<number, string> = {
  2001: "This wallet does not own that position.",
  2006: "Account seeds do not match. Refresh and try again.",
  3007: "That account belongs to another program.",
  3011: "The given account is not owned by the system program.",
  3012: "That position no longer exists. It was probably closed or liquidated a moment ago.",
};

function customCode(err: TransactionError | null): number | null {
  if (err && typeof err === "object" && "InstructionError" in err) {
    const [, inner] = (err as { InstructionError: [number, unknown] }).InstructionError;
    if (inner && typeof inner === "object" && "Custom" in inner) return (inner as { Custom: number }).Custom;
  }
  return null;
}

/** Turns simulation/transaction failures into the program's own error message. */
export function explainFailure(logs: string[] | null | undefined, err: TransactionError | null): string {
  const lines = logs ?? [];
  const anchorLine = lines.find((l) => l.includes("Error Message:"));
  // Anchor logs "Error Message: <msg>." and every PerpError message already ends with a period
  if (anchorLine) return anchorLine.slice(anchorLine.indexOf("Error Message:") + 15).trim().replace(/\.\.$/, ".");
  if (lines.some((l) => l.includes("insufficient lamports"))) return "Not enough SOL in this wallet for the transaction.";
  const code = customCode(err);
  if (code !== null) {
    const programError = (idl.errors ?? []).find((e) => e.code === code);
    if (programError?.msg) return programError.msg;
    if (FRAMEWORK_ERRORS[code]) return FRAMEWORK_ERRORS[code];
    return `Program error ${code}.`;
  }
  return err ? `Transaction failed: ${JSON.stringify(err)}` : "Transaction failed.";
}

export function explainWalletError(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (/reject|denied|cancel/i.test(message)) return "Cancelled in the wallet.";
  return message.split("\n")[0] || "The wallet could not send the transaction.";
}

export class TxFailure extends Error {}

/**
 * Simulates first (so contract errors come back with their PerpError message instead of a
 * generic wallet error), then hands the transaction to the connected wallet and confirms it.
 */
export async function sendWithWallet(
  connection: Connection,
  wallet: Signer & {
    sendTransaction: (tx: Transaction, connection: Connection, options?: SendOptions) => Promise<string>;
  },
  tx: Transaction,
): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  tx.feePayer = wallet.publicKey;
  tx.recentBlockhash = blockhash;

  const sim = await connection.simulateTransaction(tx);
  if (sim.value.err) throw new TxFailure(explainFailure(sim.value.logs, sim.value.err));

  let signature: string;
  try {
    signature = await wallet.sendTransaction(tx, connection, { preflightCommitment: "confirmed" });
  } catch (e) {
    throw new TxFailure(explainWalletError(e));
  }

  const result = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (result.value.err) {
    const info = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    throw new TxFailure(explainFailure(info?.meta?.logMessages, result.value.err));
  }
  return signature;
}
