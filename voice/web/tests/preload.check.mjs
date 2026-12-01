// Headless check: new messages of a session not in view are already on the phone when the
// user switches to it (histwarm.js: new messages from every session are kept on the device,
// not only those of the session in view). The real
// app.js against the mock bridge:
//  1. a reply written to A while B is on screen is brought into A's kept history in the
//     background (after a roster load), asking only for what is new
//  2. the switch to A shows that reply at once, while the bridge is slow to answer (4 s)
//  3. once the bridge answers: the reply once, in time order, nothing spoken
//   node web/tests/preload.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "preload-"))}`,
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
const now = Date.now();
const filler = [];
for (let i = 0; i < 56; i++) filler.push({ role: i % 2 ? "assistant" : "user", text: `earlier ${i}`, ts: iso(now - 200000 + i * 1000) });
await mockPost("/mock/transcript-add", { sid: A, items: [...filler, { role: "user", text: "kept question", ts: iso(now - 60000) }, { role: "assistant", text: "kept answer", ts: iso(now - 59000) }] });

await select(A);
check("setup: A opens", await waitFor(has("kept answer"), 10000));
await select(B);
await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 5000);
await waitFor(has("status of AtlasBot?"), 10000);
await ev(`(Object.assign(__fv.histWarm, { minTickMs: 0, gapMs: 0 }), true)`); // a round on every roster load here

// 1. A reply to A while B is on screen.
const REPLY = "reply that came in the background";
await mockPost("/mock/transcript-add", { sid: A, items: [{ role: "user", text: "asked from the desk", ts: iso(now - 20000) }, { role: "assistant", text: REPLY, ts: iso(now - 19000) }] });
const logBefore = (await historyLog()).length;
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
const kept = `__fv.histCache.get(${JSON.stringify(A)}).then((x) => (x || []).some((m) => m.text === ${JSON.stringify(REPLY)}))`;
check("1: the reply is in A's kept history before he goes there", await waitFor(kept, 8000));
const asks = (await historyLog()).slice(logBefore).filter((x) => x.sid === A);
check("1: one ask, only for what is new (since=)", asks.length === 1 && /since=/.test(asks[0].query), JSON.stringify(asks));
check("1: B stays on screen", (await ev(`__fv.state.activeId`)) === B && !(await ev(has(REPLY))));
const again = (await historyLog()).length;
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
await sleep(500);
check("1: nothing new written: no ask on the next roster load", (await historyLog()).slice(again).filter((x) => x.sid === A).length === 0);

// 2. The switch: the reply is on screen at once though the bridge takes 4 s.
await mockPost("/mock/history", { delay_ms: 4000 });
const t0 = Date.now();
await select(A);
check("2: the reply is on screen at once on the switch", await waitFor(has(REPLY), 800));
const ms = Date.now() - t0;
check("2: never blank", (await count()) > 0);
console.log(`     time to the background reply on screen after the switch: ${ms} ms (bridge delay 4000 ms)`);

// 3. The bridge answers: nothing twice, in order, nothing spoken.
await sleep(4800);
await mockPost("/mock/history", { delay_ms: 0 });
check("3: the reply once", (await ev(`[...document.querySelectorAll("#transcript .msg")].filter((b) => b.textContent.includes(${JSON.stringify(REPLY)})).length`)) === 1);
check("3: in time order", await ev(`(() => { const a = [...document.querySelectorAll("#transcript > *")].map((e) => Number(e.dataset.at)); return a.every((x, i) => i === 0 || a[i - 1] <= x); })()`));
const tts = await (await fetch(`${BASE}/mock/tts-log`)).json();
check("3: nothing of it spoken", !JSON.stringify(tts).includes("came in the background"));

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
