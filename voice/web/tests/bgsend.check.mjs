// Headless check: a send he left behind finishes in the background (Casey, Dec 6, 2:05 AM:
// [the owner's words, omitted]
// ). The real
// app.js against the mock bridge in delivery mode (dev/mock_server.py POST /mock/delivery):
//  1. late delivery after a move: a send held by the terminal, then he is on another agent that is
//     talking; released, it is delivered with no sound (no sending ticks, no needs-you bell, no
//     delivered tick) and the other agent's reply is not paused, flushed or ended
//  2. retries go on after the move: dropped twice, it is posted again under the same id until it
//     goes, silently (no stumble cue), each try logged as send-bg retry
//  3. late words (transcribed after the move) go to their own session and never end the reply of
//     the agent he is with now (no message-ends-reply, no barge)
//  4. a final failure while the other agent talks: no bwomp, no spoken line, nothing paused; the
//     failed bubble with Put back / Discard is in its session, and in Lightning round that session
//     comes first in the queue
//  5. on the session itself (not left behind) the cues are as before: the delivered tick
// Cues and spoken lines are recorded, never played (headless, muted). Closes what it starts.
//   node web/tests/bgsend.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("bgs")}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const sends = async () => (await fetch(`${BASE}/mock/sends`)).json();
// Log entries from a mark (an index into the page's log, which has no times of its own).
const mark = () => ev("(window.__clogData || []).length");
const clogs = (name, from = 0) => ev(`(window.__clogData || []).slice(${from}).filter((e) => e.ev === ${JSON.stringify(name)})`);

// Record cues and speech instead of playing them, and every flush or pause of the speech queue
// (what "interrupted" means here). The other agent's reply is held "playing" (the queue's state
// is faked so a muted headless page cannot finish it early).
const SPY = `(() => {
  const c = window.__fv.cues;
  window.__chimes = [];
  c.chime = (name) => (window.__chimes.push([name, Date.now()]), Promise.resolve());
  c.startAmbient = () => (window.__chimes.push(["pad", Date.now()]), Promise.resolve());
  window.__spoken = [];
  window.__cuts = [];
  const q = window.__fv.queue;
  const enq = q.enqueue.bind(q);
  window.__enq = enq; // the other agent's own reply goes in unrecorded
  q.enqueue = (t, o, m) => (window.__spoken.push([String(t), Date.now()]), enq(t, o, m));
  const fl = q.flush.bind(q);
  q.flush = (...a) => (window.__cuts.push(["flush", Date.now()]), fl(...a));
  if (q.pause) { const pa = q.pause.bind(q); q.pause = (...a) => (window.__cuts.push(["pause", Date.now()]), pa(...a)); }
  return true;
})()`;
const chimes = (since) => ev(`window.__chimes.filter((x) => x[1] >= ${since} && x[0] !== "pad").map((x) => x[0])`);
const cuts = (since) => ev(`window.__cuts.filter((x) => x[1] >= ${since}).map((x) => x[0])`);
const spoken = (since) => ev(`window.__spoken.filter((x) => x[1] >= ${since}).map((x) => x[0])`);
// The other agent talking: its reply (several sentences of one turn) in the queue, and the queue
// saying it is audible (a muted headless page could finish it early).
let turnN = 0;
const talk = () => ev(`(() => {
  const q = __fv.queue;
  window.__fakeTalk = true;
  const turn = "b-turn-${++turnN}";
  for (let i = 0; i < 8; i++) window.__enq("This is the other agent's reply, sentence " + (i + 1) + ", long enough to still be playing when the late send lands.", {}, { turn_id: turn, index: i, sid: __fv.state.activeId });
  if (!window.__talkPatched) {
    window.__talkPatched = true;
    for (const k of ["audible", "isActive"]) {
      const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(q), k);
      if (d?.get) Object.defineProperty(q, k, { configurable: true, get() { return window.__fakeTalk || d.get.call(this); } });
    }
  }
  return true;
})()`);
const quiet = () => ev(`(window.__fakeTalk = false, true)`);
const typeSend = (text) => ev(`(() => { document.getElementById("typeInput").value = ${JSON.stringify(text)}; document.getElementById("typeForm").requestSubmit(); return Date.now(); })()`);
const now = () => ev("Date.now()");
const bubble = (text) => ev(`(() => { const el = [...document.querySelectorAll("#transcript .msg.user")].reverse().find((b) => b.textContent.includes(${JSON.stringify(text)})); return el ? { state: el.dataset.delivery || null, dlv: el.querySelector(".dlv")?.textContent || "", put: Boolean(el.querySelector(".dlv-put")), discard: Boolean(el.querySelector(".dlv-discard")) } : null; })()`);

const A = "44444444-aaaa-4bbb-8ccc-000000000004"; // Agent Operator
const B = "55555555-aaaa-4bbb-8ccc-000000000005"; // FitBot
await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0 });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
check("on the first agent", await waitFor(`__fv.state.activeId === ${JSON.stringify(A)} && !!__fv.state.stream`, 8000));
await ev(SPY);
await sleep(1500);

// 1. Held by the terminal, he moves on to B, B talks; released: silent, B goes on.
await mockPost("/mock/delivery", { hold: "unsent_text", deliver_ms: 0, fail: null, fail_count: 0 });
await typeSend("leave me behind");
check("1: waiting on the terminal", await waitFor(`__fv.deliveries.pending(${JSON.stringify(A)}).length === 1`, 4000));
const m1 = await mark();
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
let t1 = await now();
await talk();
check("1: marked a background send at the move", (await clogs("send-bg", m1)).some((e) => e.outcome === "moved" && e.sid === A), JSON.stringify(await clogs("send-bg", m1)));
await sleep(7000); // past the 5 s needs-you bell and two tick slots
await mockPost("/mock/delivery/release");
check("1: delivered while he is elsewhere", await waitFor(`__fv.deliveries.pending(${JSON.stringify(A)}).length === 0`, 6000));
await sleep(800);
check("1: no sound at all for it (no ticks, no bell, no delivered tick)", (await chimes(t1)).length === 0, JSON.stringify(await chimes(t1)));
check("1: B's reply not paused or flushed", (await cuts(t1)).length === 0, JSON.stringify(await cuts(t1)));
check("1: nothing spoken over B", (await spoken(t1)).length === 0, JSON.stringify(await spoken(t1)));
check("1: send-bg delivered logged with sid, attempts and ms", (await clogs("send-bg", m1)).some((e) => e.outcome === "delivered" && e.sid === A && e.attempts >= 1 && e.ms >= 6000), JSON.stringify(await clogs("send-bg", m1)));
check("1: cue-skipped received logged", (await clogs("cue-skipped", m1)).some((e) => e.name === "received" && e.why === "background"), JSON.stringify(await clogs("cue-skipped", m1)));
await quiet();

// 2. Dropped twice: retried after the move, same id, silently.
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(1500);
await mockPost("/mock/delivery", { hold: null, deliver_ms: 0, fail: "down", fail_count: 2 });
const m2 = await mark();
await typeSend("keep trying for me");
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
const t2 = await now();
await talk();
check("2: delivered after the move", await waitFor(`!__fv.deliveries.pending().length`, 15000));
const s2 = (await sends()).filter((x) => x.text === "keep trying for me");
check("2: posted again under the same id, typed once", s2.length === 3 && new Set(s2.map((x) => x.id)).size === 1, JSON.stringify(s2));
check("2: each retry logged as send-bg retry", (await clogs("send-bg", m2)).filter((e) => e.outcome === "retry").length >= 1, JSON.stringify(await clogs("send-bg", m2)));
check("2: no stumble, no tick, no delivered tick", (await chimes(t2)).length === 0, JSON.stringify(await chimes(t2)));
check("2: B's reply not paused or flushed", (await cuts(t2)).length === 0, JSON.stringify(await cuts(t2)));

// 3. Late words for A (transcribed after the move), while B talks.
await mockPost("/mock/delivery", { hold: null, fail: null, fail_count: 0 });
await talk(); // a fresh reply of B's, sentences still queued
const t3 = await now();
const m3 = await mark();
check("3: B has sentences queued", (await ev(`__fv.queue.items.filter((x) => x.meta?.turn_id?.startsWith("b-turn")).length`)) > 2);
await ev(`__fv.handleText("late words for the first agent", { uid: "late-uid-1", to: ${JSON.stringify(A)}, talk: "hold", bg: true }).then(() => true)`);
check("3: delivered to its own session", await waitFor(`window.__clogData.slice(${m3}).some((e) => e.ev === "send-bg" && e.outcome === "delivered" && e.sid === ${JSON.stringify(A)})`, 6000), JSON.stringify(await clogs("send-bg", m3)));
check("3: B's reply not ended (no message-ends-reply, no barge)", (await clogs("message-ends-reply", m3)).length === 0 && (await clogs("barge-pause", m3)).length === 0 && (await cuts(t3)).length === 0, JSON.stringify([await clogs("message-ends-reply", m3), await cuts(t3)]));
check("3: no sound for it", (await chimes(t3)).length === 0, JSON.stringify(await chimes(t3)));
check("3: logged as a late background send that kept the speech", (await clogs("send-bg", m3)).some((e) => e.outcome === "late" && e.kept === "speech"), JSON.stringify(await clogs("send-bg", m3)));

// 4. A final failure while B talks, Lightning round on.
await ev(`(__fv.state.rapid.on = true, true)`);
const t4 = await now();
const m4 = await mark();
await ev(`(() => {
  const it = { id: "bg-fail-1", sid: ${JSON.stringify(A)}, state: "failed", code: "not_taken", text: "words that never landed", shown: "words that never landed", created: Date.now() - 30000, sound: true, kind: "voice", attempts: 3, retries: 2 };
  __fv.deliveries.items.set(it.id, it);
  __fv.markBgSend(it.id, it.sid, "switch");
  __fv.onFailed(it, "sending");
  return true;
})()`);
await sleep(500);
check("4: no bwomp and no spoken line over B", (await chimes(t4)).length === 0 && (await spoken(t4)).length === 0, JSON.stringify([await chimes(t4), await spoken(t4)]));
check("4: B's reply not paused or flushed", (await cuts(t4)).length === 0, JSON.stringify(await cuts(t4)));
check("4: cue-skipped send_failed (speech) and send-bg failed logged", (await clogs("cue-skipped", m4)).some((e) => e.name === "send_failed" && e.why === "speech") && (await clogs("send-bg", m4)).some((e) => e.outcome === "failed" && e.sid === A), JSON.stringify([await clogs("cue-skipped", m4), await clogs("send-bg", m4)]));
check("4: in Lightning round its session comes first (the existing failed notice)", (await ev(`(__fv.state.rapid.failed || []).some((x) => x.sid === ${JSON.stringify(A)})`)) === true);
await quiet();
await ev(`(__fv.state.rapid.on = false, __fv.state.rapid.failed = [], true)`);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
check("4: back there, the failed bubble with Put back and Discard", await waitFor(`(() => { const b = [...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("words that never landed")); return b && !!b.querySelector(".dlv-put") && !!b.querySelector(".dlv-discard"); })()`, 6000), JSON.stringify(await bubble("words that never landed")));

// 5. On its own session (nothing left behind): the delivered tick as before.
await sleep(1500);
const t5 = await now();
await typeSend("right here");
check("5: delivered", await waitFor(`!__fv.deliveries.pending().length`, 6000));
await sleep(600);
check("5: the delivered tick plays as before", (await chimes(t5)).includes("received"), JSON.stringify(await chimes(t5)));

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
