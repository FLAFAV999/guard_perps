"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { createProgram, decodeMarket, decodePool, decodePosition, decodeUserState, type GuardProgram } from "./anchorClient";
import {
  PAIRS,
  PAIR_IDS,
  POOL_PDA,
  POSITION_ACCOUNT_SIZE,
  PROGRAM_ID,
  VAULT_PDA,
  userStatePda,
  type PairId,
} from "./constants";
import type { PriceFeed, PricesResponse } from "./feeds";
import { globalCapacity, type GlobalCapacity, type MarketState, type PoolState, type PositionState, type UserGuardState } from "./perpMath";

const ACCOUNTS_POLL_MS = 2_000; // pool + 3 markets + vault + user state in one RPC call
const POSITIONS_POLL_MS = 6_000; // program-wide scan, heavier on the public RPC
const PRICES_POLL_MS = 2_000; // /api/prices, cached server-side for 1s
const CLOCK_SAMPLE_MS = 30_000; // cluster clock offset, two light RPC calls

type ProtocolState = {
  program: GuardProgram;
  pool: PoolState | null;
  markets: Record<PairId, MarketState | null>;
  /** Set when the account poll failed or the pool is missing */
  chainError: string | null;
  vaultLamports: number | null;
  /** Vault balance minus its rent-exempt minimum: what the program can actually pay out */
  vaultAvailable: number | null;
  /** The V3 global open-interest cap: free LP capital and what is left of it, across all markets */
  capacity: GlobalCapacity | null;
  /** Live reference prices (Pyth mainnet, Pyth devnet or Hyperliquid) with the demo multiplier */
  feeds: Partial<Record<PairId, PriceFeed>>;
  feedsError: string | null;
  jitter: boolean;
  /** Every open position on the program, all markets */
  positions: PositionState[];
  positionsStatus: "loading" | "ready" | "error";
  positionsError: string | null;
  /** The connected wallet's guard slot and position counter; null before its first trade */
  userState: UserGuardState | null;
  /**
   * Estimated cluster unix time (the program's Clock), ticking once per second, for oracle ages, borrow
   * fees and the 15 s close hold. Devnet's clock runs a few seconds behind wall time, so wall time
   * would enable Close before the program accepts it.
   */
  now: number;
  /** Bumped by refresh(); history views reload when it changes */
  refreshKey: number;
  refresh: () => void;
};

const EMPTY_MARKETS: Record<PairId, MarketState | null> = { SOL: null, BTC: null, ETH: null };

const ProtocolContext = createContext<ProtocolState | null>(null);

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function ProtocolProvider({ children }: { children: ReactNode }) {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const program = useMemo(() => createProgram(connection), [connection]);

  const [pool, setPool] = useState<PoolState | null>(null);
  const [markets, setMarkets] = useState(EMPTY_MARKETS);
  const [chainError, setChainError] = useState<string | null>(null);
  const [vaultLamports, setVaultLamports] = useState<number | null>(null);
  const [rentMin, setRentMin] = useState<number | null>(null);
  const [userState, setUserState] = useState<UserGuardState | null>(null);
  const [feeds, setFeeds] = useState<Partial<Record<PairId, PriceFeed>>>({});
  const [feedsError, setFeedsError] = useState<string | null>(null);
  const [jitter, setJitter] = useState(false);
  const [positions, setPositions] = useState<PositionState[]>([]);
  const [positionsStatus, setPositionsStatus] = useState<ProtocolState["positionsStatus"]>("loading");
  const [positionsError, setPositionsError] = useState<string | null>(null);
  // Wall time minus cluster time, in seconds. Sampled from the latest confirmed block, which is older
  // than the block a new transaction lands in, so the estimate errs late: safe for the close hold.
  const clockOffset = useRef(0);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [refreshKey, setRefreshKey] = useState(0);
  const busy = useRef({ accounts: false, positions: false, prices: false });

  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000 - clockOffset.current)), 1_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const sample = async () => {
      try {
        const slot = await connection.getSlot("confirmed");
        const blockTime = await connection.getBlockTime(slot);
        if (!cancelled && blockTime !== null) clockOffset.current = Math.max(0, Date.now() / 1000 - blockTime);
      } catch {
        // keep the last estimate; it only shifts countdowns by a few seconds
      }
    };
    sample();
    const id = setInterval(sample, CLOCK_SAMPLE_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [connection]);

  useEffect(() => {
    connection.getMinimumBalanceForRentExemption(0).then(setRentMin).catch(() => setRentMin(null));
  }, [connection]);

  const owner = publicKey?.toBase58() ?? null;

  const pollAccounts = useCallback(async () => {
    if (busy.current.accounts) return;
    busy.current.accounts = true;
    try {
      const keys = [POOL_PDA, VAULT_PDA, ...PAIR_IDS.map((id) => PAIRS[id].market)];
      if (publicKey) keys.push(userStatePda(publicKey));
      const [poolInfo, vaultInfo, ...rest] = await connection.getMultipleAccountsInfo(keys, "confirmed");
      if (!poolInfo) {
        setChainError("The V3 pool account does not exist on devnet yet. Run npm run setup:v3.");
      } else {
        setPool(decodePool(program, poolInfo.data));
        setChainError(null);
      }
      setVaultLamports(vaultInfo?.lamports ?? 0);
      const next = { ...EMPTY_MARKETS };
      PAIR_IDS.forEach((id, i) => {
        const info = rest[i];
        next[id] = info ? decodeMarket(program, PAIRS[id].market, info.data) : null;
      });
      setMarkets(next);
      const userInfo = publicKey ? rest[PAIR_IDS.length] : null;
      setUserState(userInfo ? decodeUserState(program, userInfo.data) : null);
    } catch (e) {
      setChainError(message(e));
    } finally {
      busy.current.accounts = false;
    }
    // owner (not the PublicKey object) keys the callback so a re-render does not restart polling
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, program, owner]);

  const pollPositions = useCallback(async () => {
    if (busy.current.positions) return;
    busy.current.positions = true;
    try {
      const accounts = await connection.getProgramAccounts(PROGRAM_ID, {
        commitment: "confirmed",
        filters: [{ dataSize: POSITION_ACCOUNT_SIZE }],
      });
      const decoded: PositionState[] = [];
      for (const { pubkey, account } of accounts) {
        try {
          decoded.push(decodePosition(program, pubkey, account.data));
        } catch {
          // another account type that happens to be 143 bytes: not a position
        }
      }
      decoded.sort((a, b) => b.openedAt - a.openedAt);
      setPositions(decoded);
      setPositionsStatus("ready");
      setPositionsError(null);
    } catch (e) {
      setPositionsError(message(e));
      setPositionsStatus((s) => (s === "ready" ? "ready" : "error"));
    } finally {
      busy.current.positions = false;
    }
  }, [connection, program]);

  const pollPrices = useCallback(async () => {
    if (busy.current.prices) return;
    busy.current.prices = true;
    try {
      const res = await fetch("/api/prices", { cache: "no-store" });
      const body = (await res.json()) as PricesResponse & { error?: string };
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      setFeeds(body.feeds);
      setJitter(body.jitter);
      setFeedsError(null);
    } catch (e) {
      setFeedsError(message(e));
    } finally {
      busy.current.prices = false;
    }
  }, []);

  useEffect(() => {
    pollAccounts();
    const id = setInterval(pollAccounts, ACCOUNTS_POLL_MS);
    return () => clearInterval(id);
  }, [pollAccounts, refreshKey]);

  useEffect(() => {
    pollPositions();
    const id = setInterval(pollPositions, POSITIONS_POLL_MS);
    return () => clearInterval(id);
  }, [pollPositions, refreshKey]);

  useEffect(() => {
    pollPrices();
    const id = setInterval(pollPrices, PRICES_POLL_MS);
    return () => clearInterval(id);
  }, [pollPrices, refreshKey]);

  const refresh = useCallback(() => setRefreshKey((k) => k + 1), []);

  const vaultAvailable = vaultLamports !== null && rentMin !== null ? Math.max(0, vaultLamports - rentMin) : null;
  const capacity = useMemo(
    () => (pool && vaultAvailable !== null ? globalCapacity(pool, BigInt(vaultAvailable)) : null),
    [pool, vaultAvailable],
  );

  const value: ProtocolState = {
    program,
    pool,
    markets,
    chainError,
    vaultLamports,
    vaultAvailable,
    capacity,
    feeds,
    feedsError,
    jitter,
    positions,
    positionsStatus,
    positionsError,
    userState,
    now,
    refreshKey,
    refresh,
  };

  return <ProtocolContext.Provider value={value}>{children}</ProtocolContext.Provider>;
}

export function useProtocol(): ProtocolState {
  const ctx = useContext(ProtocolContext);
  if (!ctx) throw new Error("useProtocol must be used inside <ProtocolProvider>");
  return ctx;
}
