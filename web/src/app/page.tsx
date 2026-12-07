"use client";

import { useState } from "react";
import { SolanaProvider } from "@/components/SolanaProvider";
import { ToastProvider } from "@/components/Toasts";
import { ProtocolProvider } from "@/lib/protocol";
import { HeaderBar, type TabId } from "@/components/HeaderBar";
import { MarketBar } from "@/components/MarketBar";
import { ChartPanel } from "@/components/ChartPanel";
import { MarketActivity } from "@/components/MarketActivity";
import { BottomPanel } from "@/components/BottomPanel";
import { TradePanel } from "@/components/TradePanel";
import { KeeperRadar } from "@/components/KeeperRadar";
import { DemoPanel } from "@/components/DemoPanel";
import { AuditView } from "@/components/AuditView";
import type { ChartLines } from "@/components/PriceChart";
import { PROGRAM_ID, explorerAddress, type PairId } from "@/lib/constants";
import { IS_DEV } from "@/lib/demo";

function Terminal() {
  const [tab, setTab] = useState<TabId>("trade");
  const [pair, setPair] = useState<PairId>("SOL");
  const [positionLines, setPositionLines] = useState<ChartLines | null>(null);
  const [previewLines, setPreviewLines] = useState<ChartLines | null>(null);

  return (
    <div className="flex min-h-dvh flex-col">
      <HeaderBar tab={tab} onTab={setTab} />

      <main className="flex flex-1 flex-col">
        <div role="tabpanel" id="panel-trade" aria-labelledby="tab-trade" hidden={tab !== "trade"} className="flex flex-1 flex-col">
          <h2 className="sr-only">Trade</h2>
          <div className="terminal">
            <MarketBar pair={pair} onPair={setPair} />
            <ChartPanel pair={pair} lines={positionLines ?? previewLines} />
            <MarketActivity pair={pair} />
            <TradePanel pair={pair} onPreview={setPreviewLines} />
            <BottomPanel onLines={setPositionLines} onPair={setPair} />
          </div>
        </div>

        <div
          role="tabpanel"
          id="panel-radar"
          aria-labelledby="tab-radar"
          hidden={tab !== "radar"}
          className="mx-auto w-full max-w-[1440px] px-4 py-5 lg:px-6"
        >
          <KeeperRadar />
        </div>

        {IS_DEV && (
          <div
            role="tabpanel"
            id="panel-demo"
            aria-labelledby="tab-demo"
            hidden={tab !== "demo"}
            className="mx-auto w-full max-w-[1440px] px-4 py-5 lg:px-6"
          >
            <DemoPanel />
          </div>
        )}

        <div
          role="tabpanel"
          id="panel-audit"
          aria-labelledby="tab-audit"
          hidden={tab !== "audit"}
          className="mx-auto w-full max-w-[1440px] px-4 py-5 lg:px-6"
        >
          <AuditView />
        </div>
      </main>

      <footer className="border-t border-line">
        <p className="px-3 py-2 text-xs text-ink-muted">
          Devnet only, test SOL, no real funds. Program{" "}
          <a
            href={explorerAddress(PROGRAM_ID.toBase58())}
            target="_blank"
            rel="noreferrer"
            className="font-mono text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink"
          >
            {PROGRAM_ID.toBase58().slice(0, 8)}…
          </a>
        </p>
      </footer>
    </div>
  );
}

export default function Page() {
  return (
    <SolanaProvider>
      <ProtocolProvider>
        <ToastProvider>
          <Terminal />
        </ToastProvider>
      </ProtocolProvider>
    </SolanaProvider>
  );
}
