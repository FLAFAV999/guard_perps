import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  turbopack: {
    // web/ has its own lockfile next to the repo root's; build from this folder.
    root: path.join(__dirname),
    // @anchor-lang/core's browser bundle mentions `fs` only inside NodeWallet.local(),
    // which this app never calls. Resolve it to an empty module in the browser.
    resolveAlias: {
      fs: { browser: "./src/lib/empty.ts" },
    },
  },
};

export default nextConfig;
