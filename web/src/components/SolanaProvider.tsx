"use client";

import { useEffect, useState, type ReactNode } from "react";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import { createSolanaClient } from "@metamask/connect-solana";
import { RPC_URL } from "@/lib/constants";

// One registration per page load, even under React StrictMode's double effects
let metaMaskRegistration: Promise<unknown> | null = null;

function registerMetaMask(): Promise<unknown> {
  metaMaskRegistration ??= createSolanaClient({
    dapp: { name: "GuardPerp", url: window.location.origin },
    api: { supportedNetworks: { devnet: RPC_URL } },
    analytics: { enabled: false },
  }).catch((e: unknown) => {
    console.warn("MetaMask Solana registration failed; other Wallet Standard wallets still work.", e);
  });
  return metaMaskRegistration;
}

const REGISTRATION_TIMEOUT_MS = 4_000;

export function SolanaProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const timeout = new Promise((resolve) => setTimeout(resolve, REGISTRATION_TIMEOUT_MS));
    Promise.race([registerMetaMask(), timeout]).finally(() => {
      if (!cancelled) setReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <ConnectionProvider endpoint={RPC_URL} config={{ commitment: "confirmed" }}>
      {ready ? (
        // Phantom, Solflare and MetaMask all arrive through the Wallet Standard registry
        <WalletProvider wallets={[]} autoConnect>
          <WalletModalProvider>{children}</WalletModalProvider>
        </WalletProvider>
      ) : (
        <div className="grid min-h-dvh place-items-center bg-page text-sm text-ink-muted" role="status">
          Loading wallets…
        </div>
      )}
    </ConnectionProvider>
  );
}
