import type { ActivityEvent } from "@/lib/activity";
import { explorerTx } from "@/lib/constants";
import { usd, usdSol, usdToLamports } from "@/lib/format";
import { ShieldMark } from "./ShieldMark";

export type TradeEvent = Exclude<ActivityEvent, { kind: "fund" }>;
export type EventView = { action: React.ReactNode; tone: string; price: string; size: string };

/**
 * One line per on-chain event. Size and payout cells always read "$12.34 (0.0812 SOL)", valued at
 * the SOL price the program logged with the event. Emerald/rose mark long/short side only; cyan
 * marks Guardian only.
 */
export function describeEvent(e: TradeEvent): EventView {
  switch (e.kind) {
    case "open":
      return {
        action: (
          <span className="inline-flex items-center gap-1">
            Open {e.isLong ? "Long" : "Short"} {e.leverage}x
            {e.guardBps > 0 && <ShieldMark className="size-3 text-guard" />}
          </span>
        ),
        tone: e.isLong ? "text-long-text" : "text-short-text",
        price: usd(e.price),
        size: usdSol(e.sizeUsd, usdToLamports(e.sizeUsd, e.solPrice)),
      };
    case "close":
      return { action: "Close", tone: "text-ink", price: usd(e.price), size: usdSol(e.payoutUsd, e.payoutLamports) };
    case "rescue":
      return {
        action: (
          <span className="inline-flex items-center gap-1">
            <ShieldMark className="size-3" filled />
            Guardian rescue {e.fromLeverage}x to {e.toLeverage}x
          </span>
        ),
        tone: "text-guard",
        price: usd(e.price),
        size: usdSol(e.sizeUsd, usdToLamports(e.sizeUsd, e.solPrice)),
      };
    case "tpsl":
      return {
        action: "TP/SL executed",
        tone: "text-ink",
        price: usd(e.price),
        size: usdSol((e.payoutUsd * 99n) / 100n, e.payoutLamports),
      };
    case "liquidate":
      return { action: "Liquidated", tone: "text-short-text", price: usd(e.price), size: usdSol(e.rewardUsd, e.rewardLamports) };
  }
}

/** What the Size/Payout column means for this event kind, for the cell's title */
export const sizeMeaning: Record<TradeEvent["kind"], string> = {
  open: "Position size (notional)",
  close: "Paid to the trader",
  rescue: "New position size after the rescue",
  tpsl: "Paid to the trader (99%; 1% goes to the keeper)",
  liquidate: "Reward paid to the liquidator",
};

export const isTrade = (e: ActivityEvent): e is TradeEvent => e.kind !== "fund";

export function timeText(blockTime: number | null, withDate = false) {
  if (blockTime === null) return "pending";
  const d = new Date(blockTime * 1000);
  const time = d.toLocaleTimeString("en-GB", { hour12: false });
  return withDate ? `${d.toLocaleDateString("en-GB", { day: "2-digit", month: "short" })} ${time}` : time;
}

export function TxLink({ signature, children }: { signature: string; children: React.ReactNode }) {
  return (
    <a
      href={explorerTx(signature)}
      target="_blank"
      rel="noreferrer"
      className="underline decoration-line-strong underline-offset-2 hover:text-ink hover:decoration-ink"
    >
      {children}
      <span className="sr-only"> (opens the transaction on Solana Explorer)</span>
    </a>
  );
}
