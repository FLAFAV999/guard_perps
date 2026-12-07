// Headless Chrome QA for GuardPerp V3 over the DevTools protocol (no dependencies; Node 24 WebSocket).
// A throwaway Wallet Standard wallet ("QA Wallet") is injected before the app loads and signs with
// WebCrypto Ed25519, so wallet-gated flows (open, the 15 s close countdown, close) run for real on devnet.
//   node qa-v3.mjs <path to 64-byte secret key JSON> <expected pool PDA>
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const [keyFile, expectedPool] = process.argv.slice(2);
const secret = Uint8Array.from(JSON.parse(fs.readFileSync(keyFile, "utf8")));
const APP = "http://localhost:3000";
const PORT = 9333;
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "gp-qa-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}
const address = b58(secret.slice(32));

// ---- Injected wallet (runs in the page before any app script) ----
const walletScript = `(() => {
  const seed = new Uint8Array(${JSON.stringify(Array.from(secret.slice(0, 32)))});
  const publicKey = new Uint8Array(${JSON.stringify(Array.from(secret.slice(32)))});
  const pkcs8 = new Uint8Array([0x30,0x2e,0x02,0x01,0x00,0x30,0x05,0x06,0x03,0x2b,0x65,0x70,0x04,0x22,0x04,0x20, ...seed]);
  const keyP = crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
  const account = { address: ${JSON.stringify(address)}, publicKey, chains: ["solana:devnet"], features: ["solana:signTransaction"], label: "QA" };
  async function signOne({ transaction }) {
    const bytes = new Uint8Array(transaction);
    const n = bytes[0]; // compact-u16, < 128 signatures
    const message = bytes.slice(1 + 64 * n);
    const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", await keyP, message));
    bytes.set(sig, 1); // fee payer (this wallet) signs in slot 0
    window.__qaSigned = (window.__qaSigned || 0) + 1;
    return { signedTransaction: bytes };
  }
  const wallet = {
    version: "1.0.0",
    name: "QA Wallet",
    icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxIiBoZWlnaHQ9IjEiLz4=",
    chains: ["solana:devnet"],
    get accounts() { return [account]; },
    features: {
      "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
      "standard:disconnect": { version: "1.0.0", disconnect: async () => {} },
      "standard:events": { version: "1.0.0", on: () => () => {} },
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signTransaction: (...inputs) => Promise.all(inputs.map(signOne)),
      },
    },
  };
  const callback = ({ register }) => register(wallet);
  try { window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: callback })); } catch {}
  window.addEventListener("wallet-standard:app-ready", (e) => callback(e.detail));
})();`;

// ---- CDP plumbing ----
const chrome = spawn(CHROME, [
  "--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--window-size=1600,1000",
  "--no-first-run", "--no-default-browser-check", "about:blank",
], { stdio: "ignore" });
let target;
for (let i = 0; i < 50 && !target; i++) {
  await sleep(200);
  try {
    target = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === "page");
  } catch {}
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let seq = 0;
const pending = new Map();
const consoleLines = [];
const failedResponses = [];
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(m.error.message)) : resolve(m.result);
  } else if (m.method === "Runtime.consoleAPICalled") {
    consoleLines.push({ type: m.params.type, text: m.params.args.map((a) => a.value ?? a.description ?? "").join(" ") });
  } else if (m.method === "Runtime.exceptionThrown") {
    consoleLines.push({ type: "exception", text: m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text });
  } else if (m.method === "Network.responseReceived" && m.params.response.status >= 400) {
    failedResponses.push(`${m.params.response.status} ${m.params.response.url.replace(/api-key=[^&]+/, "api-key=***")}`);
  }
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
async function evaluate(expr) {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
}
async function waitFor(expr, timeoutMs = 20_000, label = expr) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await evaluate(expr).catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await sleep(250);
  }
}
const text = () => evaluate("document.body.innerText");
const clickText = (selector, re) =>
  evaluate(`(() => { const re = ${re}; const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => re.test(e.innerText.trim()) && !e.disabled); if (!el) return false; el.click(); return true; })()`);
const setInput = (id, value) =>
  evaluate(`(() => { const el = document.getElementById(${JSON.stringify(id)}); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
}
async function guard(name, fn) {
  try {
    await fn();
  } catch (e) {
    check(name, false, String(e.message ?? e).split("\n")[0]);
  }
}

await send("Page.enable");
await send("Runtime.enable");
await send("Network.enable");
await send("Page.addScriptToEvaluateOnNewDocument", { source: walletScript });
await send("Page.navigate", { url: APP });
await waitFor(`document.body.innerText.includes("Global OI / Free LP")`, 60_000, "app loaded with the V3 market bar");

// ---- Market bar and order panel (no wallet) ----
await guard("Navigation tabs", async () => {
  const t = await text();
  const tabs = ["Trade", "Keeper & Risk Radar", "Demo", "Audit & Architecture"];
  check("Navigation tabs", tabs.every((x) => t.includes(x)), tabs.join(" | "));
});
await guard("Watchlist shows 3 live prices", async () => {
  const ok = await waitFor(`(() => { const g = document.querySelector('[aria-label="Watchlist"]'); return g && (g.innerText.match(/\\$[\\d,]+\\.\\d+/g) || []).length >= 3 ? g.innerText.replace(/\\s+/g, " ") : null; })()`, 20_000);
  check("Watchlist shows 3 live prices", Boolean(ok), ok);
});
await guard("Market bar: Global OI / Free LP", async () => {
  const v = await waitFor(`(() => { const dt = [...document.querySelectorAll("dt")].find(d => d.innerText.trim() === "Global OI / Free LP"); const dd = dt && dt.nextElementSibling; return dd && /\\$[\\d,.]+ \\/ \\$[\\d,.]+/.test(dd.innerText) && /left/.test(dd.innerText) ? dd.innerText.replace(/\\s+/g, " ") : null; })()`, 20_000);
  check("Market bar: Global OI / Free LP", Boolean(v), v);
});
await guard("Oracle age against the 60 s limit", async () => {
  const v = await waitFor(`(() => { const dt = [...document.querySelectorAll("dt")].find(d => d.innerText.trim() === "Oracle age"); const s = dt && dt.nextElementSibling.innerText; return s && /\\d+s \\/ 60s/.test(s) ? s : null; })()`, 20_000);
  check("Oracle age against the 60 s limit", Boolean(v), v);
});
await guard("Risk preview: global cap and min hold", async () => {
  const v = await evaluate(`(() => { const dl = document.querySelector('[aria-label="Risk preview"]'); return dl ? dl.innerText.replace(/\\s+/g, " ") : ""; })()`);
  check(
    "Risk preview: global cap and min hold",
    /Global OI \/ Free LP \$[\d,.]+ \/ \$[\d,.]+ \$[\d,.]+ left for new orders, all markets/.test(v) && v.includes("Manual close opens 15s after the order fills"),
    v.match(/Global OI.*all markets/)?.[0],
  );
});

// ---- Wallet ----
await guard("QA wallet connects", async () => {
  await waitFor(`[...document.querySelectorAll("button")].some(b => /Select Wallet|Connect/i.test(b.innerText))`, 20_000, "wallet button");
  await clickText("button", "/Select Wallet|Connect Wallet|^Connect$/i");
  await waitFor(`[...document.querySelectorAll("button")].some(b => /QA Wallet/.test(b.innerText))`, 10_000, "QA Wallet in the modal");
  await clickText("button", "/QA Wallet/");
  const short = `${address.slice(0, 4)}..${address.slice(-4)}`;
  const shown = await waitFor(`document.body.innerText.includes(${JSON.stringify(address.slice(0, 4))}) && document.body.innerText.includes("Available to trade") && !/Wallet not connected/.test(document.body.innerText)`, 20_000, "connected");
  check("QA wallet connects", Boolean(shown), `${short} (Wallet Standard, Ed25519 signer)`);
});

await guard("Over-cap order blocked client-side", async () => {
  await setInput(await evaluate(`document.querySelector('input[inputmode="decimal"][class*="pr-12"]').id`), "5");
  const msg = await waitFor(`[...document.querySelectorAll("li")].map(l => l.innerText).find(t => t.startsWith("Global open-interest cap")) || null`, 10_000, "cap message");
  const disabled = await evaluate(`[...document.querySelectorAll("button")].find(b => /^(Buy \\/ Long|Sell \\/ Short) SOL/.test(b.innerText)).disabled`);
  check("Over-cap order blocked client-side", Boolean(msg) && disabled, msg);
});

let openedRow = false;
await guard("Open SOL-USD long from the browser", async () => {
  const amountId = await evaluate(`document.querySelector('input[inputmode="decimal"][class*="pr-12"]').id`);
  await setInput(amountId, "0.02");
  await waitFor(`!document.body.innerText.includes("Global open-interest cap")`, 10_000);
  await waitFor(`(() => { const b = [...document.querySelectorAll("button")].find(b => /^Buy \\/ Long SOL/.test(b.innerText)); return b && !b.disabled; })()`, 30_000, "order button enabled (oracle fresh)");
  await clickText("button", "/^Buy \\/ Long SOL/");
  const toast = await waitFor(`(() => { const t = document.body.innerText; return /Open SOL-USD long confirmed/.test(t) ? "confirmed" : /Open SOL-USD long failed[\\s\\S]{0,200}/.exec(t)?.[0] ?? null; })()`, 60_000, "open result toast");
  openedRow = toast === "confirmed";
  check("Open SOL-USD long from the browser", openedRow, `${toast}; ${await evaluate("window.__qaSigned || 0")} wallet signature(s)`);
});

if (openedRow) {
  await guard("Close countdown matches MinHoldTimeNotMet", async () => {
    const first = await waitFor(`(() => { const b = [...document.querySelectorAll("button")].find(b => /^Wait \\d+s$/.test(b.innerText.trim())); return b ? { text: b.innerText.trim(), disabled: b.disabled } : null; })()`, 20_000, "Wait Ns button");
    await sleep(2_500);
    const second = await evaluate(`(() => { const b = [...document.querySelectorAll("button")].find(b => /^Wait \\d+s$/.test(b.innerText.trim())); return b ? b.innerText.trim() : null; })()`);
    const note = await evaluate(`[...document.querySelectorAll("p")].map(p => p.innerText).find(t => t.startsWith("Positions can be closed 15s after")) || ""`);
    const n1 = Number(first.text.match(/\d+/)[0]);
    const n2 = second ? Number(second.match(/\d+/)[0]) : 0;
    check("Close countdown matches MinHoldTimeNotMet", first.disabled && n1 <= 17 && n2 < n1 && note.length > 0, `${first.text} then ${second ?? "Close"} 2.5s later (disabled); note: "${note}"`);
  });
  await guard("Close after the hold", async () => {
    await waitFor(`[...document.querySelectorAll("button")].some(b => b.innerText.trim() === "Close" && !b.disabled)`, 30_000, "Close enabled");
    await clickText("button", "/^Close$/");
    const toast = await waitFor(`(() => { const t = document.body.innerText; return /Close SOL-USD #\\d+ confirmed/.test(t) ? "confirmed" : /Close SOL-USD #\\d+ failed[\\s\\S]{0,200}/.exec(t)?.[0] ?? null; })()`, 60_000, "close toast");
    check("Close after the hold", toast === "confirmed", toast);
  });
}

// ---- Audit tab ----
await guard("Audit tab reflects V3", async () => {
  await clickText('[role="tab"], button', "/^Audit & Architecture$/");
  const t = await waitFor(`document.body.innerText.includes("V3 security fixes") ? document.body.innerText : null`, 10_000, "audit view");
  const ids = ["H-1", "H-2", "M-1", "L-1", "L-2", "L-3"];
  const ix = await evaluate(`[...document.querySelectorAll('#ix-title ~ ul code')].map(c => c.innerText.trim())`);
  const statuses = await evaluate(
    `Object.fromEntries([...document.querySelectorAll('#audit-title ~ ol > li')].map(li => [li.querySelector('p span')?.innerText.trim(), li.lastElementChild.innerText.trim()]))`,
  );
  const want = { "H-1": "Fixed", "H-2": "Mitigated", "M-1": "Fixed", "L-1": "Fixed", "L-2": "Fixed", "L-3": "Fixed" };
  check(
    "Audit tab reflects V3",
    Object.entries(want).every(([k, v]) => statuses[k] === v) && ix.includes("migrate_v2_to_v3") && !ix.includes("update_sol_price") && !ix.includes("migrate_legacy_vault"),
    `${Object.keys(want).map((k) => `${k} ${statuses[k]}`).join(", ")}; instructions: ${ix.join(", ")}`,
  );
  check("Audit tab shows the V3 pool PDA", t.includes(expectedPool), expectedPool);
  const ev = await evaluate(`[...document.querySelectorAll('#evidence-title ~ ul a')].length`);
  check("Audit evidence links", ev >= 6, `${ev} Explorer links`);
});
await guard("Demo tab present in dev", async () => {
  await clickText('[role="tab"], button', "/^Demo$/");
  const ok = await waitFor(`/-5%/.test(document.body.innerText) && /Reset/.test(document.body.innerText)`, 10_000);
  check("Demo tab present in dev", Boolean(ok), "-5% / Reset controls");
  await clickText('[role="tab"], button', "/^Trade$/");
});

// ---- Copy and layout ----
await guard("No em dashes or emoji", async () => {
  const t = await text();
  const bad = t.match(/\u2014|[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu);
  check("No em dashes or emoji", !bad, bad ? bad.join(" ") : "none");
});
for (const width of [1600, 390]) {
  await guard(`No horizontal overflow at ${width}px`, async () => {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 1000, deviceScaleFactor: 1, mobile: width < 600 });
    await sleep(800);
    const r = await evaluate(`({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })`);
    check(`No horizontal overflow at ${width}px`, r.sw <= r.cw, `${r.sw} <= ${r.cw}`);
  });
}

const appErrors = consoleLines.filter((l) => (l.type === "error" || l.type === "exception") && !/MetaMask|favicon|Download the React DevTools/i.test(l.text));
const rateLimits = consoleLines.filter((l) => /429|Too Many Requests/i.test(l.text));
check("Browser console: no app errors", appErrors.length === 0, appErrors.slice(0, 3).map((l) => l.text.slice(0, 160)).join(" | ") || "0 errors");
check("No RPC 429s and no HTTP >= 400", rateLimits.length === 0 && failedResponses.length === 0, [...rateLimits.map((l) => l.text), ...failedResponses].slice(0, 3).join(" | ") || "none");

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} pass`);
fs.writeFileSync(path.join(path.dirname(new URL(import.meta.url).pathname.slice(1)), "qa-v3-results.json"), JSON.stringify({ address, results, consoleLines, failedResponses }, null, 2));
ws.close();
chrome.kill();
process.exit(failed ? 1 : 0);
