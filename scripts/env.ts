// RPC endpoints for the scripts, from env files so a private RPC (e.g. Helius) can replace the
// rate-limited public ones. Files are read in this order and the first value set wins:
//   <repo>/.env.local, <repo>/.env, <repo>/web/.env.local, <repo>/web/.env
// Variables:
//   SOLANA_RPC_URL   devnet RPC for the program (falls back to NEXT_PUBLIC_RPC_URL, then public devnet)
//   MAINNET_RPC_URL  mainnet RPC, only used to read Pyth price accounts (falls back to public mainnet)
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
for (const file of [".env.local", ".env", "web/.env.local", "web/.env"]) {
  const full = path.join(ROOT, file);
  // loadEnvFile never overrides a variable that is already set, so earlier files take priority
  if (fs.existsSync(full)) process.loadEnvFile(full);
}

export const DEVNET_RPC_URL = process.env.SOLANA_RPC_URL || process.env.NEXT_PUBLIC_RPC_URL || "https://api.devnet.solana.com";
export const MAINNET_RPC_URL = process.env.MAINNET_RPC_URL || "https://api.mainnet-beta.solana.com";

/** Host only, so logs never print an API key carried in the query string */
export const rpcHost = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "invalid RPC URL";
  }
};
