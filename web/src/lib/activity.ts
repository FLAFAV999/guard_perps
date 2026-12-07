"use client";

import { useEffect, useRef, useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import type { BorshCoder } from "@anchor-lang/core";
import { PublicKey, type ConfirmedSignatureInfo, type VersionedTransactionResponse } from "@solana/web3.js";
import { anchorBuffer, explainFailure, type GuardProgram } from "./anchorClient";
import { PROGRAM_ID, pairOfMarket, type PairId } from "./constants";
import { useProtocol } from "./protocol";

// Parsed from the program's msg! lines in lib.rs (V3; V2 lines still parse). Prices and *Usd fields are 6-decimal USD,
// *Lamports fields are lamports. `market` is the symbol the program logs, e.g. "SOL-USD".
type Tagged = { market: string; id: bigint; /** pool SOL price the program used, 6-decimal USD */ solPrice: bigint };
export type ActivityEvent =
  | (Tagged & {
      kind: "open";
      isLong: boolean;
      price: bigint;
      sizeUsd: bigint;
      collateralUsd: bigint;
      collateralLamports: bigint;
      leverage: number;
      guardBps: number;
      openFeeUsd: bigint;
      feeBps: number;
    })
  | (Tagged & { kind: "close"; price: bigint; payoutUsd: bigint; payoutLamports: bigint; closeFeeUsd: bigint; borrowFeeUsd: bigint })
  | (Tagged & { kind: "rescue"; price: bigint; fromLeverage: number; toLeverage: number; sizeUsd: bigint; collateralUsd: bigint; keeperFeeLamports: bigint })
  | (Tagged & {
      kind: "tpsl";
      price: bigint;
      payoutUsd: bigint;
      payoutLamports: bigint;
      keeperFeeLamports: bigint;
      closeFeeUsd: bigint;
      borrowFeeUsd: bigint;
    })
  | (Tagged & { kind: "liquidate"; price: bigint; rewardUsd: bigint; rewardLamports: bigint })
  | { kind: "fund"; lamports: bigint };

/** The decoded arguments of an open_position instruction, filled or not */
export type OpenOrder = {
  pair: PairId | null;
  isLong: boolean;
  collateralLamports: bigint;
  leverage: number;
  tp: bigint;
  sl: bigint;
  guardBps: number;
};

export type ActivityTx = {
  signature: string;
  blockTime: number | null;
  failed: boolean;
  error: string | null;
  events: ActivityEvent[];
  order: OpenOrder | null;
};

const LOG = "Program log: ";
const N = "(\\d+)";
const head = (title: string) => `^${title} \\| Market: ([A-Z0-9-]+) \\| Id: ${N}`;
const B = (s: string) => BigInt(s);
/** Every V2 trade log ends with "| SOL Price: n" */
const tag = (m: RegExpMatchArray) => {
  const s = m.input?.match(/\| SOL Price: (\d+)/);
  return { market: m[1], id: B(m[2]), solPrice: s ? B(s[1]) : 0n };
};
const PATTERNS: [RegExp, (m: RegExpMatchArray) => ActivityEvent][] = [
  [
    new RegExp(
      `${head("Position opened")} \\| Side: (LONG|SHORT) \\| Entry: ${N} \\| Size USD: ${N} \\| Collateral USD: ${N} \\| Collateral Lamports: ${N} \\| Leverage: ${N}x \\| Guard: ${N} bps \\| Open Fee USD: ${N} \\| Fee: ${N} bps`,
    ),
    (m) => ({
      kind: "open",
      ...tag(m),
      isLong: m[3] === "LONG",
      price: B(m[4]),
      sizeUsd: B(m[5]),
      collateralUsd: B(m[6]),
      collateralLamports: B(m[7]),
      leverage: Number(m[8]),
      guardBps: Number(m[9]),
      openFeeUsd: B(m[10]),
      feeBps: Number(m[11]),
    }),
  ],
  [
    new RegExp(`${head("Position closed manually")} \\| Exit Price: ${N} \\| Payout USD: ${N} \\| Payout: ${N} lamports \\| Close Fee USD: ${N} \\| Borrow Fee USD: ${N}`),
    (m) => ({
      kind: "close",
      ...tag(m),
      price: B(m[3]),
      payoutUsd: B(m[4]),
      payoutLamports: B(m[5]),
      closeFeeUsd: B(m[6]),
      borrowFeeUsd: B(m[7]),
    }),
  ],
  [
    // V3 inserts "| Net Equity USD: n" before the keeper fee; V2 history lines lack it
    new RegExp(
      `${head("Guardian Auto-Rescued position")} \\| Price: ${N} \\| Leverage: ${N}x -> ${N}x \\| New Size USD: ${N} \\| New Collateral USD: ${N}(?: \\| Net Equity USD: \\d+)? \\| Keeper Fee: ${N} lamports`,
    ),
    (m) => ({
      kind: "rescue",
      ...tag(m),
      price: B(m[3]),
      fromLeverage: Number(m[4]),
      toLeverage: Number(m[5]),
      sizeUsd: B(m[6]),
      collateralUsd: B(m[7]),
      keeperFeeLamports: B(m[8]),
    }),
  ],
  [
    new RegExp(
      `${head("TP/SL executed by Keeper")} \\| Price: ${N} \\| Payout USD: ${N} \\| Trader Payout: ${N} lamports \\| Keeper Fee: ${N} lamports \\| Close Fee USD: ${N} \\| Borrow Fee USD: ${N}`,
    ),
    (m) => ({
      kind: "tpsl",
      ...tag(m),
      price: B(m[3]),
      payoutUsd: B(m[4]),
      payoutLamports: B(m[5]),
      keeperFeeLamports: B(m[6]),
      closeFeeUsd: B(m[7]),
      borrowFeeUsd: B(m[8]),
    }),
  ],
  [
    new RegExp(`${head("Position liquidated")} \\| Price: ${N} \\| Reward USD: ${N} \\| Liquidator Reward: ${N} lamports`),
    (m) => ({ kind: "liquidate", ...tag(m), price: B(m[3]), rewardUsd: B(m[4]), rewardLamports: B(m[5]) }),
  ],
  [/^Pool funded with (\d+) lamports/, (m) => ({ kind: "fund", lamports: B(m[1]) })],
];

export function parseLogs(logs: readonly string[]): ActivityEvent[] {
  const events: ActivityEvent[] = [];
  for (const line of logs) {
    if (!line.startsWith(LOG)) continue;
    const text = line.slice(LOG.length);
    for (const [re, build] of PATTERNS) {
      const m = text.match(re);
      if (m) {
        events.push(build(m));
        break;
      }
    }
  }
  return events;
}

/** "SOL-USD" to "SOL" for display and filtering */
export const pairOfSymbol = (symbol: string): PairId | null => {
  const id = symbol.split("-")[0];
  return id === "SOL" || id === "BTC" || id === "ETH" ? id : null;
};

type BnLike = { toString(): string };
const field = (data: Record<string, unknown>, camel: string, snake: string) => (data[camel] ?? data[snake]) as BnLike | boolean | number;

function decodeOrder(program: GuardProgram, tx: VersionedTransactionResponse): OpenOrder | null {
  const message = tx.transaction.message;
  const keys = message.staticAccountKeys;
  for (const ix of message.compiledInstructions) {
    if (!keys[ix.programIdIndex]?.equals(PROGRAM_ID)) continue;
    // Program built from an IDL always carries a BorshCoder, whose instruction coder can decode
    const decoded = (program.coder as BorshCoder).instruction.decode(anchorBuffer(ix.data));
    if (!decoded || (decoded.name !== "openPosition" && decoded.name !== "open_position")) continue;
    const d = decoded.data as Record<string, unknown>;
    // open_position accounts: pool, market, vault, user_state, position, owner, system_program
    const market = keys[ix.accountKeyIndexes[1]]?.toBase58();
    return {
      pair: market ? pairOfMarket(market) : null,
      isLong: Boolean(field(d, "isLong", "is_long")),
      collateralLamports: BigInt(field(d, "collateralLamports", "collateral_lamports").toString()),
      leverage: Number(field(d, "leverage", "leverage").toString()),
      tp: BigInt(field(d, "takeProfitPrice", "take_profit_price").toString()),
      sl: BigInt(field(d, "stopLossPrice", "stop_loss_price").toString()),
      guardBps: Number(field(d, "guardLossBps", "guard_loss_bps").toString()),
    };
  }
  return null;
}

function toActivity(program: GuardProgram, sig: ConfirmedSignatureInfo, tx: VersionedTransactionResponse | null): ActivityTx {
  const logs = tx?.meta?.logMessages ?? [];
  const failed = Boolean(sig.err ?? tx?.meta?.err);
  let order: OpenOrder | null = null;
  if (tx) {
    try {
      order = decodeOrder(program, tx);
    } catch {
      order = null;
    }
  }
  return {
    signature: sig.signature,
    blockTime: sig.blockTime ?? tx?.blockTime ?? null,
    failed,
    error: failed ? explainFailure(logs, (sig.err ?? tx?.meta?.err ?? null) as Parameters<typeof explainFailure>[1]) : null,
    events: failed ? [] : parseLogs(logs),
    order,
  };
}

// The public devnet RPC rate-limits getTransaction hard (a 40-signature batch returns 429), so every
// history request in the app goes through one serial queue with a short gap, and results are cached
// for the session. A confirmed transaction never changes, so the cache never needs to expire.
const cache = new Map<string, ActivityTx>();
const QUEUE_GAP_MS = 400;
let queue: Promise<unknown> = Promise.resolve();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const result = queue.then(job, job);
  queue = result.then(
    () => sleep(QUEUE_GAP_MS),
    () => sleep(QUEUE_GAP_MS),
  );
  return result;
}

export type ActivityState = {
  status: "idle" | "loading" | "ready" | "error";
  txs: ActivityTx[];
  /** Transactions still being fetched for the current page */
  pending: number;
  error: string | null;
};

const POLL_MS = 30_000;
const IDLE: ActivityState = { status: "idle", txs: [], pending: 0, error: null };

/**
 * Recent program transactions touching any of `addresses`, newest first, merged and de-duplicated.
 * Fetches only while `enabled` (the tab is visible), then polls for new signatures every 30s and
 * after every wallet transaction.
 */
export function useActivity(addresses: string[] | null, opts: { enabled: boolean; limit: number; includeFailed: boolean }) {
  const { connection } = useConnection();
  const { program, refreshKey } = useProtocol();
  const { enabled, limit, includeFailed } = opts;
  const [state, setState] = useState<ActivityState>(IDLE);
  const loadedFor = useRef<string | null>(null);
  const key = addresses && addresses.length > 0 ? addresses.join(",") : null;

  useEffect(() => {
    if (!key) {
      loadedFor.current = null;
      setState(IDLE);
      return;
    }
    if (!enabled) return;
    if (loadedFor.current !== key) {
      loadedFor.current = key;
      setState({ ...IDLE, status: "loading" });
    }

    let cancelled = false;
    let running = false;
    const keys = key.split(",").map((a) => new PublicKey(a));

    async function load() {
      if (running) return;
      running = true;
      try {
        const lists: ConfirmedSignatureInfo[][] = [];
        for (const k of keys) lists.push(await enqueue(() => connection.getSignaturesForAddress(k, { limit }, "confirmed")));
        if (cancelled) return;
        const seen = new Set<string>();
        const merged = lists
          .flat()
          .filter((s) => (seen.has(s.signature) ? false : (seen.add(s.signature), true)))
          .sort((a, b) => (b.slot ?? 0) - (a.slot ?? 0))
          .slice(0, limit);
        const wanted = includeFailed ? merged : merged.filter((s) => !s.err);
        const publish = () => {
          const txs = wanted.map((s) => cache.get(s.signature)).filter((t): t is ActivityTx => t !== undefined);
          const pending = wanted.length - txs.length;
          setState({ status: pending > 0 && txs.length === 0 ? "loading" : "ready", txs, pending, error: null });
        };
        publish();
        for (const sig of wanted) {
          if (cancelled) return;
          if (cache.has(sig.signature)) continue;
          // One unreadable transaction (e.g. a newer transaction version this client cannot decode)
          // must not stall the rest of the feed: it is cached with no events instead.
          const tx = await enqueue(() =>
            connection.getTransaction(sig.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }),
          ).catch((e: unknown) => {
            if (e instanceof Error && /429|Too Many|rate/i.test(e.message)) throw e;
            return null;
          });
          cache.set(sig.signature, toActivity(program, sig, tx));
          if (!cancelled) publish();
        }
      } catch (e) {
        if (!cancelled) {
          const error = e instanceof Error ? e.message.split("\n")[0] : String(e);
          setState((s) => ({ ...s, status: s.txs.length > 0 ? "ready" : "error", error }));
        }
      } finally {
        running = false;
      }
    }

    load();
    const id = setInterval(load, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [key, enabled, limit, includeFailed, connection, program, refreshKey]);

  return state;
}
