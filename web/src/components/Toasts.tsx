"use client";

import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { explorerTx } from "@/lib/constants";

type Toast = { id: number; kind: "success" | "error"; title: string; body?: string; signature?: string };
type ToastApi = { push: (t: Omit<Toast, "id">) => void };

const ToastContext = createContext<ToastApi | null>(null);
let nextId = 1;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);

  const dismiss = useCallback((id: number) => setToasts((all) => all.filter((t) => t.id !== id)), []);

  const push = useCallback(
    (t: Omit<Toast, "id">) => {
      const id = nextId++;
      setToasts((all) => [...all.slice(-3), { ...t, id }]);
      // Successes clear themselves; errors stay until read and dismissed
      if (t.kind === "success") setTimeout(() => dismiss(id), 12_000);
    },
    [dismiss],
  );

  return (
    <ToastContext.Provider value={{ push }}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed inset-x-3 bottom-3 z-50 flex flex-col items-stretch gap-2 sm:inset-x-auto sm:right-4 sm:bottom-4 sm:w-96"
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            role={t.kind === "error" ? "alert" : "status"}
            className={`pointer-events-auto rounded-md border bg-raise p-3 text-sm shadow-lg shadow-black/40 ${
              t.kind === "error" ? "border-short/60" : "border-long/50"
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <p className={`font-medium ${t.kind === "error" ? "text-short-text" : "text-long-text"}`}>{t.title}</p>
              <button
                type="button"
                onClick={() => dismiss(t.id)}
                className="-m-1 grid size-8 shrink-0 place-items-center rounded text-ink-muted hover:bg-card hover:text-ink"
                aria-label="Dismiss notification"
              >
                <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3">
                  <path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.5" />
                </svg>
              </button>
            </div>
            {t.body && <p className="mt-1 text-ink-muted">{t.body}</p>}
            {t.signature && (
              <a
                href={explorerTx(t.signature)}
                target="_blank"
                rel="noreferrer"
                className="mt-2 inline-block text-ink underline decoration-ink-muted underline-offset-2 hover:decoration-ink"
              >
                View on Solana Explorer
              </a>
            )}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToasts(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToasts must be used inside <ToastProvider>");
  return ctx;
}
