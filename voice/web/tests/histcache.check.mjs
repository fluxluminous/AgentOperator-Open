// Headless check: each session's history is kept on the phone (histcache.js), on the real app.js
// against the mock bridge with a slow history (POST /mock/history {"delay_ms"}):
//  1. a switch back shows the kept history at once, then asks only for what is new (?since=)
//     and adds it, never blanking the view; the time to first history is measured both ways
//  2. after a reload (IndexedDB) the kept history shows before the bridge answers
//  3. a refresh that fails keeps the kept history on screen, with a plain note; the retry fills in
//  4. a new session id (a /clear, a rebound) never shows the old conversation
//   node web/tests/histcache.check.mjs        (needs Chrome and node 22)
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "histcache-"))}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); };
process.on("exit", cleanup);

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
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) if (await ev(expr)) return true;
  return false;
};
const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const historyLog = async () => (await fetch(`${BASE}/mock/history-log`)).json();
const has = (needle) => `[...document.querySelectorAll("#transcript .msg")].some((b) => b.textContent.includes(${JSON.stringify(needle)}))`;
const count = () => ev(`document.querySelectorAll("#transcript .msg").length`);
const select = (sid) => ev(`(__fv.selectSession(${JSON.stringify(sid)}), true)`);
const A = "44444444-aaaa-4bbb-8ccc-000000000004";
const B = "55555555-aaaa-4bbb-8ccc-000000000005";
const iso = (ms) => new Date(ms).toISOString();

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
// The background refresh of other sessions (histwarm.js, preload.check.mjs) stays out of the
// way here: this check counts the switch's own asks and its one failed ask.
await ev(`(__fv.histWarm.canRun = () => false, true)`);
const now = Date.now();
const filler = [];
for (let i = 0; i < 56; i++) filler.push({ role: i % 2 ? "assistant" : "user", text: `earlier ${i}`, ts: iso(now - 200000 + i * 1000) });
await mockPost("/mock/transcript-add", { sid: A, items: [...filler, { role: "user", text: "kept question", ts: iso(now - 60000) }, { role: "assistant", text: "kept answer", ts: iso(now - 59000) }] });

// 1. First open: from the bridge (slow). Then a switch back: at once, from the phone.
await mockPost("/mock/history", { delay_ms: 3000 });
let t0 = Date.now();
await select(A);
check("1: first open waits for the bridge", await waitFor(has("kept answer"), 10000));
const firstMs = Date.now() - t0;
await select(B);
await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 5000);
await waitFor(has("status of AtlasBot?"), 10000);
await mockPost("/mock/transcript-add", { sid: A, items: [{ role: "user", text: "new while away", ts: iso(now - 30000) }] });
const logBefore = (await historyLog()).length;
t0 = Date.now();
await select(A);
check("1: the kept history shows at once on the switch back", await waitFor(has("kept answer"), 1500), "");
const cacheMs = Date.now() - t0;
check("1: the view is never blank while it refreshes", (await count()) > 0);
check("1: what is new comes in after", await waitFor(has("new while away"), 8000));
const asks = (await historyLog()).slice(logBefore).filter((x) => x.sid === A);
check("1: it asked only for what came after its newest item (since=)", asks.length >= 1 && asks.every((x) => /since=/.test(x.query)), JSON.stringify(asks));
check("1: in time order", await ev(`(() => { const a = [...document.querySelectorAll("#transcript > *")].map((e) => Number(e.dataset.at)); return a.every((x, i) => i === 0 || a[i - 1] <= x); })()`));
console.log(`     time to first history on a switch: ${firstMs} ms from the bridge (mock delay 3000 ms), ${cacheMs} ms from the phone's cache`);

// 2. A reload: the kept history is in IndexedDB.
await sleep(500); // the put lands
await cdp("Page.reload", { ignoreCache: false });
await sleep(300);
check("2: page reloads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
await ev(`(__fv.histWarm.canRun = () => false, true)`);
t0 = Date.now();
await select(A);
check("2: after a reload the kept history shows before the bridge answers", await waitFor(has("new while away"), 2000));
const reloadMs = Date.now() - t0;
console.log(`     after a reload: ${reloadMs} ms to first history (bridge still answering)`);
await sleep(3500);

// 3. A refresh that fails keeps what is kept.
await mockPost("/mock/history", { delay_ms: 0, fail: 1 });
await select(B);
await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 5000);
await sleep(500);
await mockPost("/mock/history", { delay_ms: 0, fail: 1 });
await select(A);
check("3: the kept history stays on screen", await waitFor(has("kept answer"), 2000));
check("3: a plain note that it may be behind", await waitFor(`[...document.querySelectorAll("#transcript .line")].some((l) => /may be behind/.test(l.textContent))`, 4000));
check("3: never 'No history yet.' or a blank view", !(await ev(`[...document.querySelectorAll("#transcript .line")].some((l) => /No history yet/.test(l.textContent))`)) && (await count()) > 0);
check("3: the retry clears the note", await waitFor(`![...document.querySelectorAll("#transcript .line")].some((l) => /may be behind/.test(l.textContent))`, 8000));

// 4. A /clear: a new session id never shows the old conversation.
const NEW = "66666666-aaaa-4bbb-8ccc-000000000006";
await mockPost("/mock/session", { session_id: NEW, name: "Agent Operator", cwd: "/Users/alex/code/AgentOperator", live: true, owner: "terminal" });
await mockPost("/mock/transcript-add", { sid: NEW, items: [{ role: "user", text: "fresh start", ts: iso(Date.now()) }] });
await ev(`(__fv.onRebound({ old_session_id: ${JSON.stringify(A)}, session_id: ${JSON.stringify(NEW)} }, { reload: true }), true)`);
check("4: the new conversation shows", await waitFor(has("fresh start"), 6000));
check("4: none of the old one's history", !(await ev(has("kept answer"))) && !(await ev(has("new while away"))));
check("4: the old id's kept history is still its own", (await ev(`__fv.histCache.get(${JSON.stringify(A)}).then((x) => (x || []).some((m) => m.text === "kept answer"))`)) === true);

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
