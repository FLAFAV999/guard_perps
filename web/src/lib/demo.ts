import type { PairId } from "./constants";
import type { DemoState } from "./feeds";

export const IS_DEV = process.env.NODE_ENV === "development";

export type DemoRequest =
  | { action: "step"; pair: PairId; pct: -10 | -5 | 10 }
  | { action: "reset"; pair: PairId }
  | { action: "sync"; pair: PairId }
  | { action: "jitter"; on: boolean };

/** error is set (with the saved state) when the offset was written but the immediate push failed */
export type DemoResult = { state: DemoState; signature?: string; price?: number; error?: string; rateLimited?: boolean };

/**
 * Local development only: /api/demo writes the shared .demo-offset.json and signs update_price with
 * the local pool authority key. The route refuses outside `next dev` and outside localhost.
 */
export async function sendDemo(req: DemoRequest): Promise<DemoResult> {
  const res = await fetch("/api/demo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(req),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<DemoResult>;
  if (!res.ok && !body.state) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body as DemoResult;
}

export async function fetchDemoState(): Promise<DemoState> {
  const res = await fetch("/api/demo", { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
