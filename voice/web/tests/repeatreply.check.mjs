// Headless check: a reply is never played twice from its start by itself (Casey, Dec 6, 2026,
// 6:24 PM: [the owner's words, omitted]
// ).
// His log (session 88397b1e, reply 0da7f5325f5b), replayed on the real app.js against the mock bridge:
//   a round arrival queues the reply twice: once by releaseHeld (kept-offered, held-replies-play),
//   once by autoplay-start (rapid-held). A 1-second press is open, so the second copy goes to
//   holdSpeech (speak-held-for-hold x5); barge-pause cuts the 6 queued (name + 5) and their queued
//   keys go; at the release releaseHeld flushed the held copy first (no longer a duplicate: keys
//   gone) and settleBargeIn put all 6 back unchecked, so after the reply was heard to its end the
//   name and the reply played again from sentence 0.
//  1. after the release each sentence is queued once (the second copy logged speak-dup-skipped)
//  2. the reply plays once, in order, and is heard to its end
//  3. heard to its end, nothing of it starts again (the 1 s safety net included)
//   node web/tests/repeatreply.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("rr")}`,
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
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
  return false;
};
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
const A = "11111111-aaaa-4bbb-8ccc-000000000001";
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await waitFor("!!__fv.state.stream", 5000);
await sleep(800);
// He is here (not away): a touch.
const tb = await ev(`(() => { const b = document.getElementById("transcript").getBoundingClientRect(); return { x: b.left + 20, y: b.top + 20 }; })()`);
await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: tb.x, y: tb.y, button: "left", clickCount: 1 });
await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: tb.x, y: tb.y, button: "left", clickCount: 1 });
await sleep(300);
await waitFor("!__fv.queue.isActive", 8000);

// Every clip queued, started and ended from here on, by turn:index (the name clip as "name").
await ev(`(() => {
  const q = __fv.queue, k = (m) => (m?.turn_id != null ? m.turn_id + ":" + m.index : m?.system ? "name" : "other");
  window.__rr = { enq: [], play: [], done: [] };
  const enq = q.enqueue.bind(q), play = q.onPlay, done = q.onDone;
  q.enqueue = (t, o, m) => (window.__rr.enq.push(k(m)), enq(t, o, m));
  q.onPlay = (it) => (window.__rr.play.push(k(it?.meta)), play(it));
  q.onDone = (it, heard) => (window.__rr.done.push(k(it?.meta) + (heard ? "" : "-cut")), done(it, heard));
  return true;
})()`);

const T = "rr0da7f5325f";
const SENT = ["Pushed the matte finish to the board order.", "The stencil is on it too.", "Shipping says Tuesday.", "Nothing else is open on it.", "Tell me if you want gloss."];
const copy = (tag) => `(() => { ${JSON.stringify(SENT)}.forEach((t, i) => __fv.speak(t, ${JSON.stringify(A)}, { turn_id: ${JSON.stringify(T)}, index: i, at: Date.now(), whileTalking: true, heldNeverHeard: true, fromStart: true, tag: ${JSON.stringify(tag)} })); return true; })()`;

// The arrival: its name, then the first copy (releaseHeld's kept-offered, held-replies-play).
await ev(`(__fv.speakSystem("ZestFX.", { system: true }, ${JSON.stringify(A)}), true)`);
await ev(copy("kept-offered"));
check("the name and the reply are queued", await waitFor("__fv.queue.isActive", 5000));
// The press opens (1 s): the second copy (autoplay-start rapid-held) waits in holdSpeech.
await ev(`(__fv.nativeTalks.event({ type: "begin", uid: "rr-press" }), true)`);
check("the press is open", await ev("__fv.talkOpen()"));
await ev(copy("rapid-held"));
check("the second copy is held for the press (speak-held-for-hold x5)", (await clogs("speak-held-for-hold")).length >= 5 && (await ev("(__fv.state.holdSpeech || []).length")) === 5, JSON.stringify(await ev("(__fv.state.holdSpeech || []).length")));
// barge-pause: the queued clips cut, their queued keys gone.
await ev(`(__fv.bargeIn(), true)`);
const cut = await ev("__fv.state.interrupted?.items?.length || 0");
check("barge-pause cut the queued clips", cut >= 5, String(cut));
// The release: nothing sent (a silent 1-second hold).
await ev(`(__fv.nativeTalks.event({ type: "end", uid: "rr-press" }), true)`);
await ev(`(window.__rr.enq = [], __fv.releaseHeld(), true)`);

// 1.
const enq = await ev("window.__rr.enq");
const per = (list, i) => list.filter((x) => x === `${T}:${i}`).length;
check("1: after the release each sentence is queued once", SENT.every((_, i) => per(enq, i) === 1), JSON.stringify(enq));
const dups = (await clogs("speak-dup-skipped")).filter((e) => String(e.key || "").startsWith(T));
check("1: the second copy is logged speak-dup-skipped (hold-flush)", dups.length === 5 && dups.every((e) => e.path === "hold-flush"), JSON.stringify(dups));
check("1: the cut reply resumed (barge-resume)", (await clogs("barge-resume")).length >= 1);

// 2.
check("2: heard to its end", await waitFor(`window.__rr.done.includes(${JSON.stringify(`${T}:4`)})`, 30000), JSON.stringify(await ev("window.__rr")));
const p1 = (await ev("window.__rr.play")).filter((x) => x.startsWith(T));
check("2: each sentence played once, in order", JSON.stringify(p1) === JSON.stringify(SENT.map((_, i) => `${T}:${i}`)), JSON.stringify(p1));

// 3. The 1 s safety net (releaseHeld) runs meanwhile; nothing of the reply comes back.
await sleep(3000);
const rr = await ev("window.__rr");
check("3: nothing of it starts again", rr.play.filter((x) => x.startsWith(T)).length === SENT.length && !(await ev(`__fv.queue.items.some((x) => x.meta?.turn_id === ${JSON.stringify(T)})`)), JSON.stringify(rr));
check("3: the name is said once after the release (its resume), not twice", rr.play.filter((x) => x === "name").length <= 2, JSON.stringify(rr.play));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(fails ? `${fails} FAILED` : "repeatreply ok");
process.exit(fails ? 1 : 0);
