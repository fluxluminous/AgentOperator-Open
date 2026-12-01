// Headless check: a send in progress is never spoken (spoken sending updates are too
// intrusive). The real app.js against the mock bridge in delivery mode,
// with the send sound's clock faked in the page (130 s pass in a moment):
//  1  a send held by a menu in the terminal for 130 s: the sending chime, exactly one needs-you
//     bell, zero speech (no "Still sending", no reason, no 2 min line), and the ticks stop at
//     2 min (logged as delivery-cap)
//  2  a final failure (the bridge refuses it): the error cue and one spoken sentence that
//     keeps the user's words
// Cues and speech are recorded, never played (headless, muted). Closes what it starts.
//   node web/tests/sendvoice.check.mjs        (needs Chrome and node 22)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "sv-"))}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
  "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 600));
  return r.result?.result?.value;
};

const BASE = `http://127.0.0.1:${PORT}`;
const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
  return false;
};
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const typeSend = (text) => ev(`(() => { document.getElementById("typeInput").value = ${JSON.stringify(text)}; document.getElementById("typeForm").requestSubmit(); return true; })()`);
const bubble = (text) => `[...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes(${JSON.stringify(text)}))`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0 });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
const A = "44444444-aaaa-4bbb-8ccc-000000000004"; // a relay session in the mock
await ev(`__fv.state.activeId === ${JSON.stringify(A)} ? true : __fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
check("a session is open", await waitFor("!!__fv.state.activeId && !!__fv.state.stream", 8000));
await sleep(1500);
// Record cues and speech (never played), and give the send sound a fake clock.
await ev(`(() => {
  const L = (window.__sv = { chimes: [], spoken: [], tts: 0 });
  __fv.cues.chime = (n) => (L.chimes.push(n), Promise.resolve());
  __fv.cues.startAmbient = () => Promise.resolve();
  const q = __fv.queue;
  const enq = q.enqueue.bind(q);
  q.enqueue = (t, o, m) => (L.spoken.push(String(t)), enq(t, o, m));
  const f = window.fetch.bind(window);
  window.fetch = (u, o) => { if (String(u).includes("api/tts")) L.tts++; return f(u, o); };
  const F = (window.__fake = { t: Date.now(), timers: [], seq: 0 });
  const s = __fv.sendSound;
  s.stopAll();
  s.now = () => F.t;
  s.setTimer = (fn, ms) => { const id = ++F.seq; F.timers.push({ id, at: F.t + ms, fn }); return id; };
  s.clearTimer = (id) => { F.timers = F.timers.filter((x) => x.id !== id); };
  F.advance = (ms) => {
    const end = F.t + ms;
    for (;;) {
      F.timers.sort((a, b) => a.at - b.at);
      const n = F.timers[0];
      if (!n || n.at > end) break;
      F.timers.shift();
      F.t = n.at;
      n.fn();
    }
    F.t = end;
  };
  return true; })()`);
const reset = () => ev(`(Object.assign(__sv, { chimes: [], spoken: [], tts: 0 }), true)`);
const got = () => ev(`({ chimes: __sv.chimes, spoken: __sv.spoken, tts: __sv.tts })`);
const count = (list, name) => list.filter((n) => n === name).length;

// 1) held by a menu for 130 s
await mockPost("/mock/delivery", { hold: "menu", deliver_ms: 0 });
await reset();
await typeSend("hold me for a while");
check("1: pending, the reason on the bubble", await waitFor(`(() => { const b = ${bubble("hold me for a while")}; return b && b.classList.contains("pending") && /menu or a question/.test(b.querySelector(".dlv")?.textContent || ""); })()`, 5000));
check("1: the send sound runs", await ev("__fv.sendSound.active"));
for (let i = 0; i < 130; i++) await ev("(__fake.advance(1000), true)");
await sleep(500);
let r = await got();
check("1: 130 s held: the sending ting-ting at a calm pace (2, then one every 8 s)", count(r.chimes, "sending") >= 14 && count(r.chimes, "sending") <= 18, JSON.stringify(count(r.chimes, "sending")));
check("1: exactly one needs-you bell", count(r.chimes, "needs") === 1, JSON.stringify(r.chimes.filter((n) => n !== "sending")));
check("1: zero speech", r.spoken.length === 0 && r.tts === 0, JSON.stringify(r));
check("1: the ticks stopped at 2 min (logged)", (await clogs("delivery-cap")).length === 1 && !(await ev("__fake.timers.length")), JSON.stringify(await clogs("delivery-cap")));
const nTicks = count(r.chimes, "sending");
for (let i = 0; i < 30; i++) await ev("(__fake.advance(1000), true)");
r = await got();
check("1: silence after the cap", count(r.chimes, "sending") === nTicks && count(r.chimes, "needs") === 1 && r.spoken.length === 0, JSON.stringify(r.chimes.length));
await mockPost("/mock/delivery/release");
check("1: delivered once released", await waitFor(`${bubble("hold me for a while")}?.dataset.delivery === "delivered"`, 6000));
r = await got();
check("1: still no status line spoken", !r.spoken.some((t) => /sending|waiting|menu|Sent to/i.test(t)), JSON.stringify(r.spoken));
await sleep(4000); // the mock reply (an agent's reply is spoken: that is fine)
await ev("(__fv.queue.flush(), true)");

// 2) a final failure still speaks one sentence
await mockPost("/mock/delivery", { hold: null, fail: "404", fail_count: 1 });
await reset();
await typeSend("nobody home");
check("2: failed", await waitFor(`${bubble("nobody home")}?.classList.contains("failed")`, 5000));
await waitFor("__sv.spoken.length > 0", 3000);
await sleep(500);
r = await got();
check("2: the failed-for-good cue", count(r.chimes, "send_failed") === 1, JSON.stringify(r.chimes));
check("2: one spoken sentence that keeps his words", r.spoken.length === 1 && /^Not sent.*Your words are kept\.$/.test(r.spoken[0]), JSON.stringify(r.spoken));
await ev("(__fv.queue.flush(), true)");

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `SOME FAILED (${fails})` : "ALL PASS");
cleanup();
process.exit(fails ? 1 : 0);
