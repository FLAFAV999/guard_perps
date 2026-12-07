// Server-only RPC endpoints. Next.js loads web/.env.local and web/.env, so a private RPC (e.g. Helius)
// replaces the rate-limited public ones without code changes:
//   SOLANA_RPC_URL     devnet RPC for API routes (falls back to NEXT_PUBLIC_RPC_URL, then public devnet)
//   NEXT_PUBLIC_RPC_URL devnet RPC for the browser (inlined into the client bundle at build time)
//   MAINNET_RPC_URL    mainnet RPC, only used to read Pyth price accounts
export const DEVNET_RPC_URL = process.env.SOLANA_RPC_URL || process.env.NEXT_PUBLIC_RPC_URL || "https://api.devnet.solana.com";
export const MAINNET_RPC_URL = process.env.MAINNET_RPC_URL || "https://api.mainnet-beta.solana.com";

export const isRateLimit = (e: unknown) => /429|Too Many Requests|rate limit/i.test(e instanceof Error ? e.message : String(e));

/** Host only, so responses and logs never carry an API key from the query string */
export const rpcHost = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "invalid RPC URL";
  }
};
