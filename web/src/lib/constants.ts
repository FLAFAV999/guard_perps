import { PublicKey } from "@solana/web3.js";

export const RPC_URL = process.env.NEXT_PUBLIC_RPC_URL ?? "https://api.devnet.solana.com";
export const CLUSTER = "devnet";

export const PROGRAM_ID = new PublicKey("Ae5bviJU9wabFhoaqwZjEUVjLUT1nykRDJfLahw3zibk");
export const POOL_AUTHORITY = new PublicKey("DCQeaVZMLGaNGDaAY3LaKy3g3KChM1PPtnYFpnXwsTyu");

// Seeds are built from plain Uint8Array bytes, not Buffer: in the browser the global Buffer is
// Next's older polyfill, which lacks writeBigUInt64LE and the other BigInt methods.
const pda = (...seeds: Uint8Array[]) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
const utf8 = (text: string) => new TextEncoder().encode(text);

function hexBytes(hex: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) throw new Error(`Invalid hex string: ${hex}`);
  return Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16));
}

/** u64 little-endian, matching `id.to_le_bytes()` in lib.rs */
function u64LeBytes(value: bigint | number): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value), true);
  return bytes;
}

// V3 PDAs (lib.rs): one shared pool and SOL vault, one market per pair
export const POOL_PDA = pda(utf8("pool_v3"), POOL_AUTHORITY.toBytes());
export const VAULT_PDA = pda(utf8("vault_v3"), POOL_PDA.toBytes());

export type PairId = "SOL" | "BTC" | "ETH";

export type Pair = {
  id: PairId;
  label: string;
  /** Hyperliquid coin name (live mids and candles) */
  coin: string;
  /** TradingView symbol on the Pyth exchange, for the external chart tab */
  tvSymbol: string;
  feedId: string;
  /** Pyth sponsored PriceUpdateV2 account (push oracle, shard 0), same address on every cluster */
  pythAccount: PublicKey;
  /** The GuardPerp market PDA for this pair */
  market: PublicKey;
};

function pair(id: PairId, coin: string, feedId: string, pythAccount: string): Pair {
  return {
    id,
    label: `${id}-USD`,
    coin,
    tvSymbol: `PYTH:${id}USD`,
    feedId,
    pythAccount: new PublicKey(pythAccount),
    market: pda(utf8("market_v3"), POOL_PDA.toBytes(), hexBytes(feedId)),
  };
}

export const PAIRS: Record<PairId, Pair> = {
  SOL: pair("SOL", "SOL", "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE"),
  BTC: pair("BTC", "BTC", "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo"),
  ETH: pair("ETH", "ETH", "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace", "42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC"),
};

export const PAIR_IDS: PairId[] = ["SOL", "BTC", "ETH"];

export const pairOfMarket = (market: string): PairId | null =>
  PAIR_IDS.find((id) => PAIRS[id].market.toBase58() === market) ?? null;

export const PYTH_RECEIVER_PROGRAM = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

// Mirrors lib.rs (V3)
export const MAX_ORACLE_AGE_S = 60;
/** Amber "aging" warning from here; the keeper refreshes every market at 25 s */
export const ORACLE_WARN_AGE_S = 40;
/** A manual close needs this long since open (or since a Guardian rescue): MinHoldTimeNotMet */
export const MIN_HOLD_S = 15;
export const MIN_COLLATERAL_LAMPORTS = 10_000_000; // 0.01 SOL
export const MIN_OPEN_FEE_BPS = 2;
export const LAMPORTS_PER_SOL = 1_000_000_000;
export const USD_DECIMALS = 1_000_000;

// Position account: 8 discriminator + 135 data. owner at byte 8, market at byte 40.
export const POSITION_ACCOUNT_SIZE = 143;
export const POSITION_OWNER_OFFSET = 8;

// Left in the wallet by the collateral slider: position + user-state rent plus fees
export const GAS_BUFFER_LAMPORTS = 6_000_000;

export function userStatePda(owner: PublicKey): PublicKey {
  return pda(utf8("user_guard_v3"), POOL_PDA.toBytes(), owner.toBytes());
}

export function positionPda(market: PublicKey, owner: PublicKey, id: bigint | number): PublicKey {
  return pda(utf8("position_v3"), market.toBytes(), owner.toBytes(), u64LeBytes(id));
}

export const explorerTx = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=${CLUSTER}`;
export const explorerAddress = (addr: string) => `https://explorer.solana.com/address/${addr}?cluster=${CLUSTER}`;
