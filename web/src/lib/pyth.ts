import { PYTH_RECEIVER_PROGRAM } from "./constants";

export type PythReading = {
  /** Price in the program's 6-decimal USD scale */
  price: number;
  publishTime: number;
};

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function scale(value: bigint, expo: number): number {
  const shift = expo + 6;
  return Number(shift >= 0 ? value * 10n ** BigInt(shift) : value / 10n ** BigInt(-shift));
}

/**
 * Decodes Pyth's PriceUpdateV2 account after checking its owner and feed id. Freshness is the
 * caller's call: the price route compares publishTime against its own limit.
 * Layout: discriminator (8) | write_authority (32) | verification_level (1 or 2) | feed_id (32)
 *         | price i64 | conf u64 | exponent i32 | publish_time i64 | ...
 */
export function decodePriceUpdateV2(owner: string, data: Uint8Array, feedId: string): PythReading {
  if (owner !== PYTH_RECEIVER_PROGRAM.toBase58()) throw new Error("Pyth price account has an unexpected owner");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let o = 8 + 32;
  o += data[o] === 0 ? 2 : 1; // Partial { num_signatures } | Full
  if (toHex(data.subarray(o, o + 32)) !== feedId) throw new Error("Pyth account does not hold the expected feed");
  o += 32;
  const price = view.getBigInt64(o, true);
  const expo = view.getInt32(o + 16, true);
  const publishTime = Number(view.getBigInt64(o + 20, true));
  return { price: scale(price, expo), publishTime };
}
