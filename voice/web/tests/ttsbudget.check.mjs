// Headless check: "Getting audio" never sticks (it once stayed stuck with nothing
// playing while the Mac was overloaded and each clip took 7 to 60 s). The mock bridge holds /api/tts:
//   1. 10 s for every clip (a slow Mac): every sentence is still spoken, in order.
//   2. forever for one sentence: it is given up at the budget, stays unheard (its reply keeps the
//      outline), "Speech is slow on the Mac right now" shows, the next sentence plays.
//   3. forever for every clip (the Mac stopped making audio): two waits at most, then the queue
//      is idle, the reply outlined unheard, the line shown.
// Invariant, sampled every 50 ms: the pill never says "Getting audio" longer than the retry point
// (audio.js CLIP_BUDGET.retryMs; from there it says "Speech is slow"), and never waits on one
// clip ("Getting audio" or "Speech is slow") longer than CLIP_BUDGET.skipMs, plus slack.
//   node voice/web/tests/ttsbudget.check.mjs
// Needs Chrome and node 22. Silent: headless, --mute-audio, no microphone.
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { CLIP_BUDGET } from "../audio.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const MAX_GETTING_MS = CLIP_BUDGET.retryMs + 1000;
const MAX_WAIT_MS = CLIP_BUDGET.skipMs + 1500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "tb-"))}`,
  "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) pending.get(d.id)(d);
};
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};
const delay = (ms, match = null) => fetch(`http://127.0.0.1:${PORT}/mock/tts-delay`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ms, match }) });

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1` });
await sleep(2500);
const VOICE = "11111111-aaaa-4bbb-8ccc-000000000001";
await ev(`(__fv.selectSession(${JSON.stringify(VOICE)}), true)`);
await sleep(1200);

// Sampler: the longest unbroken "Getting audio" run, and the sentences that started sounding.
await ev(`(() => {
  const S = (window.__tb = { waitSince: 0, longest: 0, slowSince: 0, longestSlow: 0, labels: new Set(), played: [], seen: new Set() });
  __fv.state.quiet = false;
  let head = null;
  setInterval(() => {
    const st = document.getElementById("status").dataset.state, now = performance.now();
    if (st === "audio-wait") { S.waitSince ||= now; S.longest = Math.max(S.longest, now - S.waitSince); }
    else S.waitSince = 0;
    // one clip's whole wait, either word ("Getting audio" then "Speech is slow")
    const h = __fv.queue.playing;
    if ((st === "audio-wait" || st === "audio-slow") && h === head) { S.slowSince ||= now; S.longestSlow = Math.max(S.longestSlow, now - S.slowSince); }
    else S.slowSince = (st === "audio-wait" || st === "audio-slow") ? now : 0;
    head = h;
    if (st === "audio-wait" || st === "audio-slow") S.labels.add(document.getElementById("statusText").textContent);
    const p = __fv.queue.started;
    if (p && !S.seen.has(p)) { S.seen.add(p); S.played.push(p.text); }
  }, 50);
  return true; })()`);
const start = () => ev(`(Object.assign(__tb, { waitSince: 0, longest: 0, slowSince: 0, longestSlow: 0, labels: new Set(), played: [], seen: new Set() }), document.querySelector('#transcript .line[data-key="tts-slow"]')?.remove(), __fv.state.slowLineAt = 0, true)`);
const result = () => ev(`({ longest: Math.round(__tb.longest), longestClip: Math.round(__tb.longestSlow), played: __tb.played, labels: [...__tb.labels] })`);
const bounded = (name, r) => {
  check(`${name}: "Getting audio" never longer than ${MAX_GETTING_MS} ms`, r.longest < MAX_GETTING_MS, JSON.stringify({ longest: r.longest }));
  check(`${name}: no one clip waited longer than ${MAX_WAIT_MS} ms`, r.longestClip < MAX_WAIT_MS, JSON.stringify({ longestClip: r.longestClip }));
};
const idle = async (ms) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (!(await ev(`__fv.queue.isActive`))) return true;
    await sleep(100);
  }
  return false;
};
let turn = 1;
/** A reply bubble on screen and its sentences queued, as a real reply is. */
const reply = async (sentences) => {
  const tid = `tb-${turn++}`;
  await ev(`(() => { const el = __fv.addMessage("assistant", ${JSON.stringify(sentences.join(" "))}, Date.now()); el.dataset.turnId = ${JSON.stringify(tid)}; el.id = ${JSON.stringify(tid)}; return true; })()`);
  for (let i = 0; i < sentences.length; i++) await ev(`(__fv.speak(${JSON.stringify(sentences[i])}, ${JSON.stringify(VOICE)}, ${JSON.stringify({ turn_id: tid, index: i })}), true)`);
  return tid;
};
const bubble = (tid) => ev(`(() => { const el = document.getElementById(${JSON.stringify(tid)}); return el ? { unheard: el.classList.contains("unheard"), missed: el.dataset.missed === "1" } : null; })()`);
const slowLine = () => ev(`document.querySelector('#transcript .line[data-key="tts-slow"]')?.textContent || ""`);

// 1. A slow Mac: every clip takes 10 s. Every sentence is still spoken, in order.
await start();
await delay(10000);
const s1 = ["The build is done on the Mac now.", "Every check passed this time around."];
await reply(s1);
check("slow 10 s: idle afterwards", await idle(60000));
let r = await result();
check("slow 10 s: both sentences spoken, in order", JSON.stringify(r.played) === JSON.stringify(s1), JSON.stringify(r.played));
bounded("slow 10 s", r);
check("slow 10 s: the pill said Getting audio, then Speech is slow", r.labels.includes("Getting audio") && r.labels.includes("Speech is slow"), JSON.stringify(r.labels));

// 2. One sentence never comes: given up at the budget, the next one plays.
await start();
await delay(-1, "never arrives");
const s2 = ["This first sentence never arrives from the Mac.", "But this second one does and is spoken."];
const t2 = await reply(s2);
check("one stuck: idle afterwards", await idle(CLIP_BUDGET.skipMs + 15000));
r = await result();
check("one stuck: the next sentence is spoken", JSON.stringify(r.played) === JSON.stringify([s2[1]]), JSON.stringify(r.played));
bounded("one stuck", r);
let b = await bubble(t2);
check("one stuck: the reply stays outlined unheard (to replay)", b?.unheard === true && b?.missed === true, JSON.stringify(b));
check("one stuck: the plain line says why", (await slowLine()) === "Speech is slow on the Mac right now", await slowLine());

// 3. The Mac stopped making audio: two waits at most, then idle.
await start();
await delay(-1);
const s3 = ["One.", "Two sentences.", "Three sentences here.", "Four sentences in all."];
const t0 = Date.now();
const t3 = await reply(s3);
check("all stuck: idle within two budgets", await idle(2 * CLIP_BUDGET.skipMs + 10000), `${Date.now() - t0} ms`);
r = await result();
check("all stuck: nothing played", r.played.length === 0, JSON.stringify(r.played));
bounded("all stuck", r);
b = await bubble(t3);
check("all stuck: the reply stays outlined unheard", b?.unheard === true && b?.missed === true, JSON.stringify(b));
check("all stuck: the plain line is shown", (await slowLine()) === "Speech is slow on the Mac right now");
const st = await ev(`document.getElementById("status").dataset.state`);
check("all stuck: the pill is not on Getting audio", st !== "audio-wait" && st !== "audio-slow", st);

// 4. The Mac is back: the next reply speaks at once.
await delay(0);
await start();
const s4 = ["The Mac is fast again."];
await reply(s4);
check("back: idle afterwards", await idle(15000));
r = await result();
check("back: spoken", JSON.stringify(r.played) === JSON.stringify(s4), JSON.stringify(r.played));

console.log(fails ? `SOME FAILED (${fails})` : "ALL PASS");
cleanup();
process.exit(fails ? 1 : 0);
