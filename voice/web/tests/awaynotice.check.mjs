// Headless check: a reply for him in a session he left shows in its notice even when no watch is
// open (2026-12-05, Casey: [the owner's words, omitted]
// ). CoinBot answered "on it, back in a few minutes", his turn ended, he moved
// on; the real answer came minutes later in a turn a background task started (origin "result"),
// and the page never heard of it. Now the roster round asks the receipts of the sessions he wrote
// to lately (app.js sweepAway, catchup.js awayReplies):
//  1. the answer that came after he left: its notice shows, with its words, never spoken here
//  2. a reply from before he left, a quiet one, and one still being written: no notice
//  3. the next rounds and a reload: put in the notice once (no second find)
//   node web/tests/awaynotice.check.mjs        (needs Chrome and node 22)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("an")}`,
  "--mute-audio", "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => { mock.kill(); chrome.kill(); });

async function connect() {
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DBG}/json`)).json();
      const pg = list.find((t) => t.type === "page");
      if (pg) return pg.webSocketDebuggerUrl;
    } catch {}
    await sleep(200);
  }
  throw new Error("no chrome");
}
const ws = new WebSocket(await connect());
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
const errors = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) pending.get(d.id)(d);
  if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails?.exception?.description || d.params.exceptionDetails?.text);
};
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
  return r.result?.result?.value;
};
const waitFor = async (expr, ms = 20000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(150)) if (await ev(expr)) return true;
  return false;
};

// Receipts per session, faked in the page (as the bridge's GET api/sessions/{sid}/receipts).
// Kept in sessionStorage so they outlive the reload in step 3.
const FAKE = `(() => {
  // The page only: injected scripts run in every frame, and the usage sheet's sandboxed frame
  // (index.html tokenPageFrame since Dec 9, no allow-same-origin) throws on sessionStorage.
  if (window !== window.top) return;
  const N = (window.__net = { get rec() { try { return JSON.parse(sessionStorage.getItem("__rec") || "{}"); } catch { return {}; } } });
  window.__setRec = (r) => sessionStorage.setItem("__rec", JSON.stringify(r));
  const of = window.fetch.bind(window);
  window.fetch = async (url, init) => {
    // The one batched read every roster round (rapidScan; sweepAway reuses it): the same rows.
    if (/(?:^|\\/)api\\/receipts\\/latest$/.test(String(url))) return new Response(JSON.stringify({ version: "fake", sessions: N.rec }), { headers: { "content-type": "application/json" } });
    const m =/(?:^|\\/)api\\/sessions\\/([^/]+)\\/receipts$/.exec(String(url));
    if (m) {
      if (init?.method && init.method !== "GET") return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify(N.rec[decodeURIComponent(m[1])] || []), { headers: { "content-type": "application/json" } });
    }
    return of(url, init);
  };
})();`;

const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const ttsLog = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
const finds = () => ev(`(window.__clogData || []).filter((e) => e.ev === "away-reply-found").length`);
const chipFor = (sid) => `[...document.querySelectorAll(".held-chip")].find((b) => b.dataset.sid === ${JSON.stringify(sid)})`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0 });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
const A = "11111111-aaaa-4bbb-8ccc-000000000001";
const P = "55555555-aaaa-4bbb-8ccc-000000000005"; // plays CoinBot here

// He talks to P (his message there 2 minutes ago, its reply already in), then moves to A.
await ev(`__fv.selectSession(${JSON.stringify(P)}).then(() => true)`);
await sleep(800);
await ev(`(__fv.noteSent(${JSON.stringify(P)}, Date.now() - 120000), true)`);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
const leftS = (await ev("Date.now()")) / 1000;
const n0 = (await ttsLog()).length;
await ev(`(__setRec({ [${JSON.stringify(P)}]: [
  { turn_id: "mine1", texts: ["Two helpers are on it now."], unheard_index: [0], heard: 0, ended: true, seen: null, t0: ${leftS} - 60, ts: ${leftS} - 59 },
  { turn_id: "ext-result1", texts: ["With your review done, 2026 shows a loss.", "Details are on screen.", "The biggest item is the October refund."], unheard_index: [0, 1, 2], heard: 0, ended: true, seen: null, t0: ${leftS} + 5, ts: ${leftS} + 6, origin: "result", voice: false },
  { turn_id: "ext-quiet1", texts: ["Heartbeat checked."], unheard_index: [0], heard: 0, ended: true, t0: ${leftS} + 7, ts: ${leftS} + 7, origin: "routine", quiet: true },
  { turn_id: "ext-open1", texts: ["Still writing."], unheard_index: [0], heard: 0, ended: false, t0: ${leftS} + 8, ts: ${leftS} + 8 },
] }), true)`);

// 1. The next roster round puts the answer in P's notice.
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
check("1: P's notice shows", await waitFor(`!!${chipFor(P)}`, 8000), JSON.stringify(await ev(`__fv.state.sessionHeld[${JSON.stringify(P)}] || null`)));
check("1: with the answer's words", await ev(`(${chipFor(P)}?.textContent || "").includes("With your review done")`), await ev(`${chipFor(P)}?.textContent || ""`));
const held = await ev(`(__fv.state.sessionHeld[${JSON.stringify(P)}] || []).map((x) => x.meta.turn_id + ":" + x.meta.index)`);
// 2. Only the answer: not the reply from before he left, not the quiet one, not the open one.
check("2: only the answer is held", JSON.stringify(held) === JSON.stringify(["ext-result1:0", "ext-result1:1", "ext-result1:2"]), JSON.stringify(held));
await sleep(1500);
check("1: never spoken here", !(await ttsLog()).slice(n0).some((t) => /review done|Details are|Heartbeat|Still writing|helpers/.test(t)), JSON.stringify((await ttsLog()).slice(n0)));
check("1: found once", (await finds()) === 1, String(await finds()));

// 3. More rounds, then a reload: still once.
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
await sleep(500);
check("3: further rounds find nothing new", (await finds()) === 1, String(await finds()));
await cdp("Page.reload");
check("3: page reloads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 20000), JSON.stringify(errors.slice(0, 3)));
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
await sleep(800);
check("3: the notice is still there after the reload", await waitFor(`!!${chipFor(P)}`, 5000));
check("3: not found again after the reload", (await finds()) === 0, String(await finds()));

console.log(fails ? `${fails} FAILED` : "awaynotice ok");
process.exit(fails ? 1 : 0);
