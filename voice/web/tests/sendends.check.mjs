// Headless check: a message he sends ends the reply it interrupted (Casey, 2026-11-22: [the owner's words, omitted]
// ). By every
// route (a screen hold, a Bluetooth button's hold, hands-free, typed, a talk the app recorded) and
// to every target (this session, "Hey Command, tell <this session> ...", "... tell <another
// agent> ...", and a "tell ..." that asks which agent), over a reply that was playing and one he had paused: the
// reply never resumes, and nothing of its queue plays after. The answer to the message plays.
// A press that says nothing is emptypress.check.mjs (it still resumes there).
// 2026-11-22 4:29 PM, his phone: "Okay. Let agent operator know with the updates." over a playing
// reply asked "Operator or OperatorLab?" and the reply resumed (barge-resume, "nothing sent").
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/sendends.check.mjs        (needs Chrome and node 22)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { rmSync } from "node:fs";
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

const PROFILE = checkTemp("sendends");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${PROFILE}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); try { rmSync(PROFILE, { recursive: true, force: true }); } catch {} };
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
const waitFor = async (expr, ms = 20000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) if (await ev(expr)) return true;
  return false;
};

// The fake shell, visibility and network, installed before app.js runs (and on a reload).
const FAKE = `(() => {
  // A phone that has used the mic before (2026-11-11: a first launch starts in Mic off and asks
  // for no mic until a touch; these checks are about the warm mic of a phone in use).
  try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}
  let vis = "visible";
  Object.defineProperty(Document.prototype, "visibilityState", { get: () => vis, configurable: true });
  Object.defineProperty(Document.prototype, "hidden", { get: () => vis !== "visible", configurable: true });
  window.__setVis = (v) => {
    vis = v;
    document.dispatchEvent(new Event("visibilitychange"));
    if (v === "visible") window.dispatchEvent(new CustomEvent("fvnative", { detail: { type: "appActive" } }));
  };
  const L = {}, calls = [];
  const F = (window.__fake = { calls, frames: false, wanted: false, amp: 2000,
    count: (m) => calls.filter((c) => c === m).length,
    fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  let seq = 0;
  const pcm = () => { const b = new Uint8Array(1024); for (let i = 0; i < 512; i++) { const v = Math.round((Math.random() - 0.5) * F.amp); b[2*i] = v & 255; b[2*i+1] = (v >> 8) & 255; } let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  setInterval(() => { if (F.frames) for (let k = 0; k < 3; k++) F.fire("frames", { pcm: pcm(), seq: ++seq, t: Date.now() }); }, 96);
  const ok = (v = {}) => Promise.resolve(v);
  window.Capacitor = { Plugins: { AgentAudio: {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    captureStart: () => (calls.push("captureStart"), new Promise((r) => setTimeout(() => { F.frames = F.wanted = true; r({ sampleRate: 16000, input: "MicrophoneBuiltIn" }); }, 50))),
    captureStop: () => (calls.push("captureStop"), F.frames = F.wanted = false, ok()),
    restart: () => (calls.push("restart"), F.frames = true, ok({ running: true })),
    resume: () => (calls.push("resume"), ok({ rebuilt: [] })),
    status: () => (calls.push("status"), ok({ running: F.frames })),
    // As AgentAudio.setOwner: WebKit takes the audio in the background, the engine is torn
    // down (captureStopped "background"); back in front, a wanted capture starts again.
    setOwner: ({ native }) => {
      calls.push("setOwner");
      if (!native && F.frames) { F.frames = false; setTimeout(() => F.fire("state", { type: "captureStopped", why: "background" }), 30); }
      if (native && F.wanted && !F.frames) { F.frames = true; F.fire("state", { type: "captureStarted", why: "foreground" }); }
      return ok();
    },
    load: () => ok({ duration: 1 }), play: () => ok({ duration: 1 }), pause: () => ok({ time: 0 }), stop: () => ok(),
    seek: () => ok(), setRate: () => ok(), setVolume: () => ok(), position: () => ok({ time: 0 }),
  } } };
  window.fvNative = { capture: { native: true } };
  // The network as the phone sees it: hold the transcription, fail some uploads or sends.
  const N = (window.__net = { sttHold: false, sttFail: 0, sendFail: 0, sttStatus: 0, block: false, waiters: [], stt: 0, sends: [] });
  N.release = () => { N.sttHold = false; N.waiters.splice(0).forEach((f) => f()); };
  const of = window.fetch.bind(window);
  window.fetch = async (url, init) => {
    const u = String(url);
    const stt = /api\\/stt/.test(u) && /name="meta"/.test(init?.body instanceof FormData ? [...init.body.keys()].map((k) => 'name="' + k + '"').join() : "");
    const send = /api\\/sessions\\/[^/]+\\/send/.test(u);
    if ((stt || send) && N.block) throw new TypeError("Load failed");
    if (stt) {
      N.stt++;
      if (N.sttFail > 0) { N.sttFail--; throw new TypeError("Load failed"); }
      if (N.sttStatus) return new Response(JSON.stringify({ detail: "bad audio" }), { status: N.sttStatus, headers: { "content-type": "application/json" } });
      if (N.sttHold) await new Promise((r) => N.waiters.push(r));
    }
    if (send) {
      if (N.sendFail > 0) { N.sendFail--; throw new TypeError("Load failed"); }
      N.sends.push(u);
    }
    return of(url, init);
  };
})();`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads with the fake shell", await waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000));
check("the warm mic captures", await waitFor("__fake.frames && __fv.vad.running", 20000));
// The open session is one he can name ("tell <it> ..."); another he can name is the relay target.
const TG = await ev("__fv.currentWakeTargets().map((t) => ({ id: t.id, name: t.names[0] }))");
const T = TG[0];
const H = TG.find((t) => t.id !== T?.id);
check("two agents he can name", Boolean(T?.id && H?.id), JSON.stringify(TG));
const A = T.id;
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
// The real detector hears silence; the check's own frames are the speech: every 32 ms one frame,
// speech while __talk is true. Chimes and the listening loop are recorded.
await ev(`(() => {
  __fake.amp = 0;
  window.__fvNoVad = true;
  window.__talk = false;
  setInterval(() => __fv.segFrames(32, window.__talk ? 0.95 : 0.02), 32);
  window.__chimes = [];
  const c = __fv.cues.chime.bind(__fv.cues);
  __fv.cues.chime = (n, o) => (__chimes.push({ n, t: performance.now() }), c(n, o));
  window.__loops = [];
  setInterval(() => { const l = __fv.stateSound?.current ?? null; if (__loops[__loops.length - 1] !== l) __loops.push(l); }, 20);
  return true;
})()`);
await sleep(500);

const sttSays = (text) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) });
const said = async (needle) => (await (await fetch(`${BASE}/api/sessions/${A}/transcript`)).json()).filter((m) => m.role === "user" && String(m.text).includes(needle)).map((m) => m.text);
const bubbles = (needle) => ev(`[...document.querySelectorAll("#transcript .msg.user")].filter((b) => b.textContent.includes(${JSON.stringify(needle)})).length`);
const micPoint = () => ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
let P = null;
const press = async () => { P = await micPoint(); await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: P.x, y: P.y }] }); };
const move = async (dx, dy) => { for (let k = 1; k <= 6; k++) { await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: P.x + (dx * k) / 6, y: P.y + (dy * k) / 6 }] }); await sleep(16); } };
const lift = async () => { await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); return ev("performance.now()"); };
const talk = (on) => ev(`(window.__talk = ${on}, true)`);
const releases = () => ev(`(window.__clogData || []).filter((e) => e.ev === "hold-release")`);
const lastRelease = async () => (await releases()).slice(-1)[0] || null;
const counts = () => ev("({ stt: __net.stt, sends: __net.sends.length })");
const label = () => ev(`document.getElementById("micLabel").textContent`);
const idle = () => waitFor("!__fv.state.hold && !__fv.state.transcribing && !(__fv.state.utterancePipeline > 0)", 15000);
// A hold: press, talk for talkMs, then (optionally) quiet for quietMs, release.
async function hold({ talkMs = 1200, quietMs = 0, dx = 0, dy = 0 } = {}) {
  await press();
  await waitFor("__fv.state.hold?.confirmed", 3000);
  await talk(true);
  await sleep(talkMs);
  if (quietMs) { await talk(false); await sleep(quietMs); }
  if (dx || dy) await move(dx, dy);
  return lift();
}
const clogN = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)}).length`);
const lastClog = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)}).slice(-1)[0] || null`);
let turnN = 0;
/** A reply of six sentences starts speaking; returns its turn. */
async function reply(sid = A) {
  const turn = `ep-${++turnN}`;
  await ev(`(() => { for (let i = 0; i < 6; i++) __fv.speak("Sentence " + i + " of reply ${turnN}, long enough to keep it going for a while yet.", ${JSON.stringify(sid)}, { turn_id: ${JSON.stringify(turn)}, index: i, live: true }); return true; })()`); // live, as a streamed reply (clipbind.js)
  await waitFor("__fv.queue.isActive && __fv.queue.playing?.meta?.index != null", 5000);
  await sleep(400);
  return turn;
}
const cutQueued = (turn) => ev(`__fv.queue.snapshot().some((x) => x.meta?.turn_id === ${JSON.stringify(turn)})`);
const firstIndex = (turn) => ev(`__fv.queue.snapshot().find((x) => x.meta?.turn_id === ${JSON.stringify(turn)})?.meta.index ?? null`);
const quiet = async () => {
  await ev(`(__fv.stopPlayback(), __fv.state.interrupted = null, true)`);
  await sleep(800);
};
/** A hold with nothing said: press, wait, lift. */
async function emptyHold(ms = 1200, { dx = 0, dy = 0 } = {}) {
  await press();
  await waitFor("__fv.state.hold?.confirmed", 3000);
  await sleep(ms);
  if (dx || dy) await move(dx, dy);
  return lift();
}
async function resumedFrom(name, turn, r0, idx0) {
  const ok = await waitFor(`(window.__clogData || []).filter((e) => e.ev === "barge-resume").length > ${r0}`, 6000);
  check(`${name}: the reply resumed`, ok && (await cutQueued(turn)), JSON.stringify(await lastClog("barge-stop")));
  if (idx0 != null) check(`${name}: from the sentence that was cut`, (await firstIndex(turn)) === idx0, `${await firstIndex(turn)} vs ${idx0}`);
}
async function stayedStopped(name, turn, r0) {
  await sleep(2500);
  const st = await ev(`({ cut: __fv.queue.snapshot().some((x) => x.meta?.turn_id === ${JSON.stringify(turn)}), interrupted: !!__fv.state.interrupted })`);
  check(`${name}: the reply stayed stopped`, !st.cut && !st.interrupted && (await clogN("barge-resume")) === r0, JSON.stringify(st));
}

// Messages start with "Meanwhile": the mock agent takes them in without an answer of its own, so
// each case starts quiet (the one answer that must play is checked on its own, at the end).
const reachable = await ev(`[...__fv.currentWakeTargets().map((t) => t.id)]`);
check("both agents reachable for a relay", reachable.includes(T.id) && reachable.includes(H.id), JSON.stringify(reachable));
const TARGETS = {
  plain: { stt: { text: "Meanwhile a plain message over the reply" }, ev: "send" },
  self: { stt: { text: `Hey Command, tell ${T.name} meanwhile a note for itself`, relay: true }, ev: "relay-self" },
  other: { stt: { text: `Hey Command, tell ${H.name} meanwhile a note for it`, relay: true }, ev: "relay-send" },
  ask: { stt: { text: `Hey Command, let ${T.name} know meanwhile with the updates`, relayAs: { id: null, name: null, note: "meanwhile with the updates", opener: "let", score: 1, need_note: false,
    ambiguous: [{ id: T.id, name: T.name, score: 1 }, { id: H.id, name: H.name, score: 0.95 }] } }, ev: "wake-ask" },
};
const APP = { stt: { text: "" }, ev: null }; // a talk the app recorded and sent itself (the page sends nothing)
const setStt = (o) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify(o) });
const clearAsk = () => ev(`(document.querySelectorAll(".wake-miss").forEach((e) => e.remove()), __fv.state.pendingSwitch = null, true)`);
const pauseIt = () => ev(`(__fv.buttonPauseSpeech(), true)`);
const pausedOn = (turn) => ev(`__fv.queue.isActive && __fv.queue.paused && __fv.queue.playing?.meta?.turn_id === ${JSON.stringify(turn)}`);

/** After a send: the reply is over for good (not queued, not paused, not waiting to resume, its
 * turn says nothing more), and nothing resumed it. */
async function ended(name, turn, r0, { evName = null, ev0 = 0 } = {}) {
  if (evName) check(`${name}: went as ${evName}`, await waitFor(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(evName)}).length > ${ev0}`, 8000));
  await sleep(2500);
  const st = await ev(`({ cut: __fv.queue.snapshot().some((x) => x.meta?.turn_id === ${JSON.stringify(turn)}), interrupted: !!__fv.state.interrupted,
    paused: __fv.queue.isActive && __fv.queue.paused, muted: __fv.state.mutedTurns.has(${JSON.stringify(turn)}), resumes: (window.__clogData || []).filter((e) => e.ev === "barge-resume").length })`);
  check(`${name}: the reply ended and never resumed`, !st.cut && !st.interrupted && !st.paused && st.muted && st.resumes === r0, JSON.stringify(st));
}

/** One case: a reply playing (or paused by his tap), then the route sends the target's words. */
async function sendOver(route, state, key, send) {
  const tg = key === "app" ? APP : TARGETS[key];
  const name = `${route}, ${state}, ${key}`;
  await setStt(tg.stt);
  const turn = await reply();
  if (state === "paused") {
    await pauseIt();
    await sleep(300);
    check(`${name}: paused before the send`, await pausedOn(turn));
  }
  const r0 = await clogN("barge-resume");
  const ev0 = tg.ev ? await clogN(tg.ev) : 0;
  await send(state);
  await idle();
  await ended(name, turn, r0, { evName: tg.ev, ev0 });
  if (key === "ask") await clearAsk();
  await setStt({ text: "" });
  await quiet();
}

// The routes.
const screenHold = async () => { await hold({ talkMs: 900, quietMs: 700 }); };
async function buttonHold(state) {
  await ev("(__fake.amp = 2000, true)");
  await ev(`(__fv.buttonTalkBegin(), true)`);
  await sleep(650);
  await ev(`(__fv.buttonTalkOver(${JSON.stringify(state)}), true)`);
  await sleep(900);
  await ev("(__fake.amp = 0, true)");
  await ev(`(__fv.buttonTalkEnd("send"), true)`);
}
async function handsFree(state) {
  if (state === "playing") await ev("(__fv.bargeIn(), true)"); // the detector heard his voice over it
  await ev("(__fv.inject(1.6, {}), true)");
}

for (const [route, send] of [["screen hold", screenHold], ["button hold", buttonHold]]) {
  for (const state of ["playing", "paused"]) {
    for (const key of Object.keys(TARGETS)) {
      // A button hold over a playing reply: its first down paused it, the hold took it (runHeld).
      const go = route === "button hold" && state === "playing" ? async () => { await pauseIt(); await buttonHold("playing"); } : send;
      await sendOver(route, state, key, go);
    }
  }
}

// Typed (the text field's Send): playing and paused.
for (const state of ["playing", "paused"]) {
  await sendOver("typed", state, "plain", async () => {
    await ev(`(document.getElementById("typeInput").value = "Meanwhile typed over the reply", document.getElementById("typeForm").requestSubmit(), true)`);
  });
}

// A talk the app recorded (Push to Talk, the Action button, the always-on mic in the background):
// the app sends the words itself, to whichever session; the page hears only that it was sent.
let uidN = 0;
for (const state of ["playing", "paused"]) {
  await sendOver("app talk", state, "app", async () => {
    const u = `app-${++uidN}`;
    await ev(`(__fv.nativeTalkPause(${JSON.stringify(state === "paused" ? "ownmic" : "ptt-ble")}), true)`);
    await ev(`(__fv.nativeTalkEvent({ type: "begin", uid: ${JSON.stringify(u)}, source: "ble" }), true)`);
    await ev(`(__fv.nativeTalkEvent({ type: "recording", uid: ${JSON.stringify(u)}, ms: 2400 }), true)`);
    await sleep(600);
    await ev(`(__fv.nativeTalkEvent({ type: "sent", uid: ${JSON.stringify(u)} }), true)`);
  });
}

// The rest of its queue: a later reply queued behind the playing one says nothing after a send.
{
  await setStt({ text: "" });
  const turn = await reply();
  const later = "ep-later";
  await ev(`(__fv.speak("A later reply queued behind it.", ${JSON.stringify(A)}, { turn_id: ${JSON.stringify(later)}, index: 0, live: true }), true)`);
  const r0 = await clogN("barge-resume");
  await ev(`(document.getElementById("typeInput").value = "Meanwhile typed over a queue", document.getElementById("typeForm").requestSubmit(), true)`);
  await ended("typed over a queue", turn, r0);
  check("typed over a queue: the later reply is over too", !(await ev(`__fv.queue.snapshot().some((x) => x.meta?.turn_id === ${JSON.stringify(later)})`)) && (await ev(`__fv.state.mutedTurns.has(${JSON.stringify(later)})`)));
  await quiet();
}

// Hands-free: playing (his voice paused it) and paused (his tap), every target.
await ev("__fv.enterHandsFree('test').then(() => true, () => true)");
check("hands-free on", await waitFor("__fv.state.micOn && !__fv.state.standby", 8000));
await waitFor("!__fv.queue.isActive", 6000);
for (const state of ["playing", "paused"]) {
  for (const key of Object.keys(TARGETS)) await sendOver("hands-free", state, key, handsFree);
}
await ev("__fv.leaveHandsFree('test').then(() => true, () => true)");
await sleep(800);

// The answer to the message plays (a hold over a paused reply, to this session).
{
  await setStt({ text: "Two plus two, over the paused reply" });
  const turn = await reply();
  await pauseIt();
  await sleep(300);
  const r0 = await clogN("barge-resume");
  await hold({ talkMs: 900, quietMs: 700 });
  await idle();
  check("the answer plays", await waitFor(`__fv.queue.isActive && !__fv.queue.paused && __fv.queue.playing && __fv.queue.playing.meta?.turn_id !== ${JSON.stringify(turn)} && /four/i.test(__fv.queue.playing.text || "")`, 10000),
    JSON.stringify(await ev(`({ a: __fv.queue.isActive, p: __fv.queue.paused, t: __fv.queue.playing?.meta?.turn_id, x: __fv.queue.playing?.text })`)));
  check("the answer: the cut reply never came back", (await clogN("barge-resume")) === r0 && !(await ev(`__fv.queue.snapshot().some((x) => x.meta?.turn_id === ${JSON.stringify(turn)})`)));
  await setStt({ text: "" });
  await quiet();
}

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
