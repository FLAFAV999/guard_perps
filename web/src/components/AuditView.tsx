import { PAIRS, PAIR_IDS, POOL_PDA, PROGRAM_ID, VAULT_PDA, explorerAddress, explorerTx } from "@/lib/constants";
import { ShieldMark } from "./ShieldMark";

// Coverage of the six Solana vulnerability patterns (Trail of Bits building-secure-contracts list),
// re-run on programs/guard_perps/src/lib.rs for the V3 upgrade on 2026-12-07. Details in docs/v5.md.
const COVERAGE = [
  { n: 1, pattern: "Arbitrary CPI", verdict: "clear", evidence: "Only CPIs are system transfers through Program<'info, System>" },
  { n: 2, pattern: "PDA validation", verdict: "clear", evidence: "V3 seeds + stored canonical bumps; migration's V2 accounts use canonical seeds" },
  { n: 3, pattern: "Ownership checks", verdict: "clear", evidence: "Account<T> everywhere; V2 accounts in the migration need owner = program, discriminator and exact size" },
  { n: 4, pattern: "Signer checks", verdict: "clear", evidence: "Admin paths, including migrate_v2_to_v3: has_one = authority + Signer" },
  { n: 5, pattern: "Sysvar spoofing", verdict: "clear", evidence: "Clock::get() and Rent::get() syscalls only (Solana 3.x crates)" },
  { n: 6, pattern: "Instruction introspection", verdict: "n/a", evidence: "The program never reads the instructions sysvar" },
] as const;

// docs/audit_v2.md findings and what V3 did about them
const FINDINGS = [
  {
    sev: "High",
    id: "H-1",
    title: "Stale-price latency arbitrage",
    status: "Fixed",
    note: "Prices older than 60s are refused (was 300s), and a manual close needs 15s since open. Rescue, TP/SL and liquidation are not delayed.",
  },
  {
    sev: "High",
    id: "H-2",
    title: "USD-fixed collateral leaves the vault with SOL exposure",
    status: "Mitigated",
    note: "The 60s price limit and 15s hold shrink the stale-SOL-price window. The full fix, USDC collateral through SPL tokens, is planned for the mainnet version.",
  },
  {
    sev: "Medium",
    id: "M-1",
    title: "Open-interest cap per market, against a vault that includes trader collateral",
    status: "Fixed",
    note: "One cap across all markets: total open interest must fit in the vault minus locked trader collateral (error 6021).",
  },
  {
    sev: "Low",
    id: "L-1",
    title: "Two SOL prices could diverge",
    status: "Fixed",
    note: "update_sol_price is removed. Only the SOL-USD market's update_price moves the collateral price.",
  },
  {
    sev: "Low",
    id: "L-2",
    title: "Rescue charged the full keeper fee in a thin vault",
    status: "Fixed",
    note: "The trader is charged the USD value of the lamports the keeper actually received.",
  },
  {
    sev: "Low",
    id: "L-3",
    title: "Rescue and SL bundled for two keeper fees",
    status: "Fixed",
    note: "TP/SL cannot run in the same second as a rescue (error 6023). The keeper runs a crossed SL instead of rescuing.",
  },
  {
    sev: "Medium",
    id: "M-2 to M-4, L-4 to L-6",
    title: "Thin-vault payouts, borrow during outages, liquidation accounting, no LP withdrawal",
    status: "Open",
    note: "Unchanged in V3 and accepted for devnet. See docs/audit_v2.md.",
  },
] as const;

// Every signature below is from scripts/.results/setup-and-verify-v3.json (46 of 46 checks passed)
// and scripts/.results/migrate-v2-to-v3.json
const EVIDENCE = [
  { label: "V2 vault migrated into vault_v3 (3.7088 SOL), V2 pool and 3 markets closed", sig: "4LXfow1Xk6hxFDzZtSCQVJGPxbakrkBBiPtMUVHXoWyKQgbATJ2QysdAte6CNSca3nFXFzpjT5MTrbniE4yvSFaP" },
  { label: "H-1: order refused with the pair price over 60s old (StalePrice)", sig: "3ziD8WwVr92nsCayLZbJuk9RyJBoXAbFw216D2zzFWzjaBgQg9fxGrwQRHpbnn8nStwaWHcSUF1axbf3YTrYSfrY" },
  { label: "H-1: close within 15s of open refused (MinHoldTimeNotMet)", sig: "31CvGAXpcahLWRvrrTBeuZHojtKSLhxzsJyQGTm3ZuQAa7HQu88YtMozrgaxgz2xFmVFodSSiHRp5e32GUBt13K1" },
  { label: "M-1: ETH order refused by the global cap while ETH had no open interest", sig: "4UxfkBVioXHSKTxD3rdq6XDhyBQzeHePCGy3BUuSZ75wkPDnPvdZEu29L1LGEMNKrNzsFAjq8irQULsXVX7Yg46z" },
  { label: "L-1: the removed update_sol_price instruction is rejected", sig: "4ncQbp79okH1rbJJ7swiU7WrNX7w5MsxZFXvg3FSDJ6oTUKuScw5oTJGdDmZJJK9ZimXZYCrH6qvfXMtQWftsmQb" },
  { label: "L-2: thin-vault rescue charged the trader only the fee the keeper received", sig: "5mwvaPqRkzTd3vDksmk8WtnRMLPGpnFYkMXmW6bTaD1cHb6g6egT48HFeijsTpsX1dPHba4wEY7yDXxS5BBJQMDL" },
  { label: "L-3: rescue and stop-loss bundled in one transaction refused", sig: "4nAHoU76vQEk9dTjjGYoCWcRAQfESjHnSvJfr8uYgDCjDBaE2E9eorW7XAknbDLNEW1eBHfqStQ3bEzmzMr8y3Le" },
  { label: "Guardian rescue: SOL 10x to 5x, position kept open", sig: "AxiUi8CFVLRJqJDxA7NDpdcp6C2U3sSWB7KQ2zbXZTcArxZvDr1y9ZC5DgjaN1xXZZJfEZ59jhW2ifc4xKiEETx" },
  { label: "Take-profit executed by a keeper 5s after open, 1% keeper fee", sig: "26BzRDX6zobHbGNdYWo41GG5saem79RTQ45DLU8NCHk8m26DfgG14ByzPnTMK2UZGR3bBkHURWx9LVy1kjEx88Bd" },
  { label: "Guarded position liquidated seconds after open, Guardian slot freed", sig: "mBWXtDaCC1k8apPtvAFNvj4z19vjJ4tbN8nffoCYiJeXgktAS81FV4S4NEk7mqXbC9rVpftnuay8tptafvkFLdm" },
];

const INSTRUCTIONS = [
  { name: "initialize_pool", who: "Admin", what: "Creates the shared pool, its SOL vault and the fee schedule" },
  { name: "initialize_market", who: "Admin", what: "Adds a pair (feed id, symbol, max leverage, maintenance margin)" },
  { name: "fund_pool", who: "Anyone", what: "Adds SOL liquidity to the shared vault" },
  { name: "update_price", who: "Admin (MVP oracle)", what: "Pushes a pair's price; the SOL pair is the only source of the collateral price" },
  { name: "open_position", who: "Trader", what: "SOL collateral, open fee with skew, global OI cap; one guarded position per wallet" },
  { name: "close_position", who: "Owner", what: "After a 15s hold: equity minus borrow and close fees; refused once liquidatable" },
  { name: "guardian_rescue", who: "Any keeper", what: "At the chosen drawdown: realizes the loss, halves leverage, pays up to a 1% fee" },
  { name: "execute_tp_sl", who: "Any keeper", what: "Closes at a crossed TP/SL, 99% to the owner and 1% to the keeper" },
  { name: "liquidate", who: "Any keeper", what: "At or below maintenance: 20% of equity plus the position rent" },
  { name: "migrate_v2_to_v3", who: "Admin, once", what: "Moved the V2 vault into V3 and closed the V2 pool and markets" },
];

// Amber marks severity; rose stays reserved for short side and PnL
const sevTone = (sev: string) => (sev === "High" || sev === "Medium" ? "text-warn" : "text-ink-muted");

function AddressLink({ label, address }: { label: string; address: string }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2">
      <dt className="text-sm text-ink-muted">{label}</dt>
      <dd>
        <a
          href={explorerAddress(address)}
          target="_blank"
          rel="noreferrer"
          className="break-all font-mono text-xs text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink"
        >
          {address}
        </a>
      </dd>
    </div>
  );
}

export function AuditView() {
  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <div className="space-y-6">
        <section aria-labelledby="audit-title" className="panel p-5">
          <h2 id="audit-title" className="text-base font-semibold">
            V3 security fixes and pattern scan
          </h2>
          <p className="mt-1 text-sm text-ink-muted">
            V3 fixes H-1, M-1, L-1, L-2 and L-3 from the V2 economic audit and mitigates H-2. All six Solana vulnerability patterns
            were re-checked against <code className="font-mono text-ink">lib.rs</code> with no findings. The regression checks in{" "}
            <code className="font-mono text-ink">scripts/setup-and-verify-v3.ts</code> ran on devnet on 2026-12-07.
          </p>
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">Coverage of the six vulnerability patterns</caption>
              <thead className="border-b border-line text-xs text-ink-muted">
                <tr>
                  <th scope="col" className="py-2 pr-3 font-normal">#</th>
                  <th scope="col" className="py-2 pr-3 font-normal">Pattern</th>
                  <th scope="col" className="py-2 pr-3 font-normal">Verdict</th>
                  <th scope="col" className="py-2 font-normal">Evidence</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {COVERAGE.map((c) => (
                  <tr key={c.n} className="align-top">
                    <td className="num py-2 pr-3 text-ink-muted">{c.n}</td>
                    <td className="py-2 pr-3 whitespace-nowrap">{c.pattern}</td>
                    <td className="py-2 pr-3">
                      <span className="rounded border border-line-strong px-1.5 py-0.5 font-mono text-xs text-ink">{c.verdict}</span>
                    </td>
                    <td className="py-2 text-xs text-ink-muted">{c.evidence}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ol className="mt-4 divide-y divide-line border-t border-line">
            {FINDINGS.map((f) => (
              <li key={f.id} className="grid gap-1 py-3 sm:grid-cols-[4.5rem_minmax(0,1fr)_5rem] sm:gap-4">
                <span className={`text-xs font-medium ${sevTone(f.sev)}`}>{f.sev}</span>
                <div>
                  <p className="text-sm">
                    <span className="num mr-1.5 text-ink-muted">{f.id}</span>
                    {f.title}
                  </p>
                  <p className="mt-0.5 text-xs text-ink-muted">{f.note}</p>
                </div>
                <span className="text-xs font-medium text-ink sm:text-right">{f.status}</span>
              </li>
            ))}
          </ol>
        </section>

        <section aria-labelledby="evidence-title" className="panel p-5">
          <h2 id="evidence-title" className="text-base font-semibold">
            On-chain evidence
          </h2>
          <ul className="mt-3 divide-y divide-line">
            {EVIDENCE.map((e) => (
              <li key={e.sig} className="flex flex-col gap-1 py-2.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
                <span className="text-sm">{e.label}</span>
                <a
                  href={explorerTx(e.sig)}
                  target="_blank"
                  rel="noreferrer"
                  className="shrink-0 font-mono text-xs text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink"
                >
                  {e.sig.slice(0, 6)}…{e.sig.slice(-6)}
                </a>
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="tradeoff-title" className="rounded-lg border border-warn/40 p-5">
          <h2 id="tradeoff-title" className="text-base font-semibold text-warn">
            Accepted risks for the devnet MVP
          </h2>
          <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm text-ink-muted">
            <li>
              The oracle is pushed by the pool authority (the keeper), so prices are a trust assumption. A mainnet version would
              read Pyth accounts on-chain.
            </li>
            <li>
              Collateral is valued in USD at open, so the pool carries the SOL/USD move on every position&apos;s collateral (H-2).
              The 60s price limit narrows this; USDC collateral in the mainnet version removes it.
            </li>
            <li>
              The global cap measures locked collateral at its USD value at open, while the vault is valued at today&apos;s SOL
              price, so a large SOL move shifts free LP capital.
            </li>
            <li>A payout that the vault cannot cover fails with InsufficientPoolLiquidity and the position stays open (M-2).</li>
            <li>A Guardian rescue restarts the 15s manual-close hold, because it resets the position&apos;s open time.</li>
          </ul>
        </section>
      </div>

      <div className="space-y-6">
        <section aria-labelledby="arch-title" className="panel p-5">
          <h2 id="arch-title" className="text-base font-semibold">
            How the pieces connect
          </h2>
          <ol className="mt-3 space-y-3 text-sm">
            <li>
              <span className="font-medium">Live prices</span>
              <span className="text-ink-muted">
                {" "}
                come from the freshest of Pyth on mainnet, Pyth on devnet (each used only while under 60s old) and Hyperliquid mids.
                Candles come from Hyperliquid, with Pyth Benchmarks as the fallback.
              </span>
            </li>
            <li>
              <span className="font-medium">Keeper bot</span>
              <span className="text-ink-muted">
                {" "}
                (<code className="font-mono text-ink">scripts/keeper.ts</code>) pushes SOL, BTC and ETH in one transaction when a price
                drifts 0.05% or reaches 25s old (the program refuses prices past 60s), and scans every position every 3s for
                rescues, TP/SL and liquidations.
              </span>
            </li>
            <li>
              <span className="font-medium">This app</span>
              <span className="text-ink-muted">
                {" "}
                mirrors the program&apos;s integer math (skew fee, borrow fee, close fee) for previews and simulates every
                transaction before your wallet signs it, so contract errors show their real message.
              </span>
            </li>
          </ol>
          <dl className="mt-4 divide-y divide-line border-t border-line">
            <AddressLink label="Program" address={PROGRAM_ID.toBase58()} />
            <AddressLink label="Pool PDA" address={POOL_PDA.toBase58()} />
            <AddressLink label="Vault PDA" address={VAULT_PDA.toBase58()} />
            {PAIR_IDS.map((id) => (
              <AddressLink key={id} label={`${PAIRS[id].label} market`} address={PAIRS[id].market.toBase58()} />
            ))}
          </dl>
        </section>

        <section aria-labelledby="ix-title" className="panel p-5">
          <h2 id="ix-title" className="flex items-center gap-2 text-base font-semibold">
            Instructions
          </h2>
          <ul className="mt-3 divide-y divide-line">
            {INSTRUCTIONS.map((ix) => (
              <li key={ix.name} className="py-2.5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <code className="flex items-center gap-1.5 font-mono text-xs text-ink">
                    {ix.name === "guardian_rescue" && <ShieldMark className="size-3.5 text-guard" />}
                    {ix.name}
                  </code>
                  <span className="text-xs text-ink-muted">{ix.who}</span>
                </div>
                <p className="mt-0.5 text-sm text-ink-muted">{ix.what}</p>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}
