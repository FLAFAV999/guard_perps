"use client";

import { useCallback, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import type { PublicKey, Transaction } from "@solana/web3.js";
import { sendWithWallet, TxFailure } from "./anchorClient";
import { useProtocol } from "./protocol";
import { useToasts } from "@/components/Toasts";

/**
 * Runs one wallet transaction at a time per key: builds it, simulates, sends, confirms,
 * reports the result as a toast and refreshes on-chain state.
 */
export function useTx() {
  const { connection } = useConnection();
  const wallet = useWallet();
  const { refresh } = useProtocol();
  const { push } = useToasts();
  const [pendingKey, setPendingKey] = useState<string | null>(null);

  const run = useCallback(
    async (key: string, label: string, build: (signer: PublicKey) => Promise<Transaction>): Promise<boolean> => {
      if (!wallet.publicKey) {
        push({ kind: "error", title: `${label} failed`, body: "Connect a wallet first." });
        return false;
      }
      setPendingKey(key);
      try {
        const tx = await build(wallet.publicKey);
        const signature = await sendWithWallet(
          connection,
          { publicKey: wallet.publicKey, sendTransaction: wallet.sendTransaction },
          tx,
        );
        push({ kind: "success", title: `${label} confirmed`, signature });
        return true;
      } catch (e) {
        const body = e instanceof TxFailure ? e.message : e instanceof Error ? e.message : String(e);
        push({ kind: "error", title: `${label} failed`, body });
        return false;
      } finally {
        setPendingKey(null);
        refresh();
      }
    },
    [connection, wallet.publicKey, wallet.sendTransaction, push, refresh],
  );

  return { run, pendingKey, publicKey: wallet.publicKey, connected: Boolean(wallet.publicKey) };
}
