// Headless check: a talk press pauses the reply being spoken; a press that says nothing gives it
// back (talkpause.js; Casey, 2026-11-18: [the owner's words, omitted]
// ). The real app.js in mock mode, the iPhone shell faked, speech frames scripted:
//  1. an empty hold (nothing said, transcribed empty): the reply resumes from the cut sentence
//  2. a cancelled hold (swipe up): resumes
//  3. a real utterance, sent: stays stopped (unheard, replayable)
//  4. words moved to the text field (swipe down): stays stopped (his 2026-11-11 rule)
//  5. an explicit stop while the hold has it paused, then an empty release: stays stopped
//  6. muted while paused, then an empty release: never resumes, nothing said
//  7. a held play button's run (playing on into later replies), an empty hold: the run carries on
//  8. a Bluetooth button's hold (the run paused it at the down, talkOver at the hold), empty: resumes
//  9. a reply he had paused himself, then a button hold that says nothing: stays paused where it
//     was (2026-11-19, as the away path); a hold whose words are sent: it stops for good
// 10. a talk the app started (Push to Talk or the Action button took the floor): dropped resumes,
//     sent stays stopped, the Action button's Stop slot stops, no talk event stops
// 11. a Bluetooth button's single tap paused the reply, and away the same down opened the
//     always-on mic ("ownmic" took the floor, 2026-11-19 locked): the tap's dropped capture
//     keeps it paused where it was, the next tap goes on from that sentence (never another
//     reply); a message sent over the paused reply stops it
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/emptypress.check.mjs        (needs Chrome and node 22)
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

const PROFILE = checkTemp("emptyp");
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
const [A] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 1).map((s) => s.session_id)");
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
  await ev(`(() => { for (let i = 0; i < 6; i++) __fv.speak("Sentence " + i + " of reply ${turnN}, long enough to keep it going for a while yet.", ${JSON.stringify(sid)}, { turn_id: ${JSON.stringify(turn)}, index: i, live: true }); return true; })()`); // live, as a streamed reply (no bubble here: clipbind.js says a live one)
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

// 1. An empty hold over a speaking reply: paused while held, resumed from the cut sentence.
await sttSays("");
let turn = await reply();
let idx0 = await ev(`__fv.queue.playing?.meta?.index ?? __fv.queue.snapshot()[0]?.meta?.index`);
let r0 = await clogN("barge-resume");
let c0 = await counts();
await press();
await waitFor("__fv.state.hold?.confirmed", 3000);
await sleep(700);
check("1: the hold paused the reply", !(await ev("__fv.queue.isActive")) && (await ev("!!__fv.state.interrupted")));
await lift();
await idle();
await resumedFrom("1 empty hold", turn, r0, idx0);
check("1: nothing was sent", (await counts()).sends === c0.sends);
check("1: telemetry says why", ((await lastClog("barge-resume"))?.why || "") === "nothing sent", JSON.stringify(await lastClog("barge-resume")));
await quiet();

// 2. A cancelled hold (swipe up): resumed.
await sttSays("this must never be sent");
turn = await reply();
r0 = await clogN("barge-resume");
c0 = await counts();
await hold({ talkMs: 900, quietMs: 400, dy: -120 });
await idle();
await resumedFrom("2 cancelled hold", turn, r0, null);
check("2: nothing was sent", (await counts()).sends === c0.sends && (await said("this must never be sent")).length === 0);
await quiet();

// 3. A real utterance: sent, the reply stays stopped.
await sttSays("a real message over the reply");
turn = await reply();
r0 = await clogN("barge-resume");
let s0 = await clogN("barge-stop");
await hold({ talkMs: 900, quietMs: 700 });
await idle();
await stayedStopped("3 real utterance", turn, r0);
check("3: settled as stopped (unheard, replayable)", (await clogN("barge-stop")) > s0);
check("3: the message went", (await said("a real message over the reply")).length === 1);
await quiet();

// 4. Swipe down to text: words in the field, the reply stays stopped.
await sttSays("words for the text field");
turn = await reply();
r0 = await clogN("barge-resume");
await hold({ talkMs: 900, quietMs: 400, dy: 120 });
await idle();
await stayedStopped("4 swipe down to text", turn, r0);
await ev(`(document.getElementById("typeInput").value = "", true)`);
await quiet();

// 5. An explicit stop while the hold has it paused: never resumed by the empty release.
await sttSays("");
turn = await reply();
r0 = await clogN("barge-resume");
await press();
await waitFor("__fv.state.hold?.confirmed", 3000);
await sleep(700);
await ev(`(__fv.stopPlayback(), true)`);
await sleep(300);
await lift();
await idle();
await stayedStopped("5 stop during the pause", turn, r0);
await quiet();

// 6. Muted while paused: never resumed, nothing said.
await sttSays("");
turn = await reply();
r0 = await clogN("barge-resume");
await press();
await waitFor("__fv.state.hold?.confirmed", 3000);
await sleep(700);
await ev(`(document.getElementById("muteBtn").click(), true)`);
check("6: muted", await ev("__fv.state.talkMuted === true"));
await sleep(300);
await lift();
await idle();
await stayedStopped("6 muted during the pause", turn, r0);
// The backstop: a pause left over while muted (any path) is settled as stopped, never said.
await ev(`(() => { __fv.state.interrupted = { items: [{ text: "Never said while muted.", meta: { turn_id: "ep-m", index: 0, sid: ${JSON.stringify(A)} } }], replay: null, turn: "ep-m", running: false, at: Date.now() }; __fv.settleBargeIn(false, { interrupt: false }); return true; })()`);
check("6: the backstop: muted, a resume settles as stopped", !(await ev("__fv.queue.isActive")) && (await clogN("barge-resume-muted")) >= 1);
await ev(`(document.getElementById("muteBtn").click(), true)`);
check("6: unmuted again", await ev("__fv.state.talkMuted === false"));
await quiet();

// 7. A held play button's run (plays on into later replies): an empty hold, the run carries on.
await ev(`(() => {
  __fv.addMessage("assistant", "Run one says the first thing.", Date.now() - 30000).id = "runA";
  __fv.addMessage("assistant", "Run two says the second thing.", Date.now() - 29000).id = "runB";
  __fv.addMessage("assistant", "Run three says the third thing.", Date.now() - 28000).id = "runC";
  return true; })()`);
await sleep(300);
await ev(`(__fv.playRunFrom(document.getElementById("runA")), true)`);
check("7: the run plays", await waitFor("__fv.queue.isActive && __fv.state.replay?.run === true", 3000));
await sttSays("");
r0 = await clogN("barge-resume");
await emptyHold(1000);
check("7: the hold paused the run", !(await ev("__fv.state.replay")) || !(await ev("__fv.queue.isActive")));
await idle();
check("7: the run resumed", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "barge-resume").length > ${r0}`, 6000));
check("7: still a run, the later replies still to come", (await ev("__fv.state.replay?.run === true")) && (await ev(`__fv.queue.snapshot().some((x) => /Run three/.test(x.text))`)), JSON.stringify(await ev(`({ replay: !!__fv.state.replay, run: __fv.state.replay?.run, q: __fv.queue.snapshot().map((x) => x.text.slice(0, 12)) })`)));
await quiet();

// 8. A Bluetooth button's hold: the run paused it at the down, talkOver at the hold; empty: resumed.
await sttSays("");
turn = await reply();
idx0 = await ev(`__fv.queue.playing?.meta?.index ?? __fv.queue.snapshot()[0]?.meta?.index`);
r0 = await clogN("barge-resume");
let st0 = await ev(`(window.__clogData || []).filter((e) => e.ev === "action" && e.name === "stop").length`);
await ev(`(__fv.buttonPauseSpeech(), true)`); // buttonmap.js runStart: the first down pauses
await ev(`(__fv.buttonTalkBegin(), true)`);
await sleep(650);
check("8: the quick part of the press kept it paused, not cut", await ev("__fv.queue.isActive && __fv.queue.paused && !__fv.state.interrupted"));
await ev(`(__fv.buttonTalkOver("playing"), true)`); // runHeld at 600 ms
check("8: the hold took the reply for the talk", await ev("!__fv.queue.isActive && !!__fv.state.interrupted"));
await sleep(800);
await ev(`(__fv.buttonTalkEnd("send"), true)`);
await idle();
await resumedFrom("8 Bluetooth button, empty", turn, r0, idx0);
check("8: no Stop ran", (await ev(`(window.__clogData || []).filter((e) => e.ev === "action" && e.name === "stop").length`)) === st0);
await quiet();

// 9. A reply he had paused himself (a single tap), then a button hold that says nothing: it keeps
// its place, still paused (2026-11-19: "pick up where the voice was last stopped"; before, it
// was stopped for good at 0.6 s).
await sttSays("");
turn = await reply();
r0 = await clogN("barge-resume");
await ev(`(__fv.buttonPauseSpeech(), true)`); // his single tap earlier: kept paused
await sleep(300);
const held9 = await ev(`({ text: __fv.queue.playing?.text, at: Number(__fv.queue.audio?.currentTime) || 0 })`);
await ev(`(__fv.buttonTalkBegin(), true)`);
await sleep(650);
await ev(`(__fv.buttonTalkOver("paused"), true)`);
await sleep(600);
await ev(`(__fv.buttonTalkEnd("send"), true)`);
await idle();
await sleep(1500);
check("9 paused before the press, empty hold: still paused at the same sentence and spot", await ev(`__fv.queue.isActive && __fv.queue.paused && __fv.queue.playing?.text === ${JSON.stringify(held9.text)} && Math.abs((Number(__fv.queue.audio?.currentTime) || 0) - ${held9.at}) < 0.05 && !__fv.state.interrupted`),
  JSON.stringify([held9, await ev(`({ active: __fv.queue.isActive, paused: __fv.queue.paused, text: __fv.queue.playing?.text })`)]));
check("9: logged as kept", await ev(`(window.__clogData || []).some((e) => e.ev === "barge-held-kept")`));
// 9b. The same, but his words are sent: the paused reply stops for good.
await sttSays("Words over the paused reply");
await ev("(__fake.amp = 2000, true)");
await ev(`(__fv.buttonTalkBegin(), true)`);
await sleep(650);
await ev(`(__fv.buttonTalkOver("paused"), true)`);
await sleep(900);
await ev("(__fake.amp = 0, true)");
await ev(`(__fv.buttonTalkEnd("send"), true)`);
await idle();
await stayedStopped("9b paused, then a message sent", turn, r0);
await quiet();

// 9c. The same, but his words name this very session ("Tell operator ..."): a relay to itself is
// a message sent here, so the paused reply stops and the answer can play (2026-11-21 4:09 PM:
// it was settled as "nothing sent", the paused reply stayed and the answer queued behind it).
// A session he can name: the first wake target, opened for this case.
const [T9] = await ev("__fv.currentWakeTargets().slice(0, 1).map((t) => ({ id: t.id, name: t.names[0] }))");
check("9c: a wake target to name", Boolean(T9?.id && T9?.name), JSON.stringify(await ev("__fv.currentWakeTargets()")));
await ev(`__fv.selectSession(${JSON.stringify(T9.id)}).then(() => true)`);
await sleep(500);
const nameA = T9.name;
turn = await reply(T9.id);
r0 = await clogN("barge-resume");
const self0 = await clogN("relay-self");
await ev(`(__fv.buttonPauseSpeech(), true)`);
await sleep(300);
await fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text: `Hey Command, tell ${nameA} words for itself over the paused reply`, relay: true }) });
await ev("(__fake.amp = 2000, true)");
await ev(`(__fv.buttonTalkBegin(), true)`);
await sleep(650);
await ev(`(__fv.buttonTalkOver("paused"), true)`);
await sleep(900);
await ev("(__fake.amp = 0, true)");
await ev(`(__fv.buttonTalkEnd("send"), true)`);
await idle();
check("9c: it went as a relay to the open session", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "relay-self").length > ${self0}`, 5000));
await stayedStopped("9c paused, then a relay to this session", turn, r0);
check("9c: not kept as if nothing was sent", await ev(`(() => { const d = window.__clogData || []; const at = (n) => d.map((e) => e.ev).lastIndexOf(n); return at("barge-held-kept") < at("relay-self"); })()`));
check("9c: nothing left paused in the queue", !(await ev("__fv.queue.isActive && __fv.queue.paused")));
await sttSays("");
await quiet();
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(500);

// 10. A talk the app started took the floor (Push to Talk, the Action button).
await sttSays("");
turn = await reply();
idx0 = await ev(`__fv.queue.playing?.meta?.index ?? __fv.queue.snapshot()[0]?.meta?.index`);
r0 = await clogN("barge-resume");
await ev(`(__fv.nativeTalkPause("ptt-ble"), true)`);
await ev(`(__fv.nativeTalkEvent({ type: "begin", uid: "u1", source: "ble" }), true)`);
await sleep(1600); // the 1 s safety net (releaseHeld) must leave it waiting
check("10a: paused while the app records", (await ev("!!__fv.state.interrupted?.native")) && !(await ev("__fv.queue.isActive")));
await ev(`(__fv.nativeTalkEvent({ type: "end", uid: "u9", kept: false }), true)`); // another recording
check("10a: another recording's end changes nothing", await ev("!!__fv.state.interrupted?.native"));
await ev(`(__fv.nativeTalkEvent({ type: "end", uid: "u1", ms: 400, kept: false }), true)`);
await resumedFrom("10a app talk dropped", turn, r0, idx0);
await quiet();

await sttSays("");
turn = await reply();
r0 = await clogN("barge-resume");
await ev(`(__fv.nativeTalkPause("action-button"), true)`);
await ev(`(__fv.nativeTalkEvent({ type: "begin", uid: "u2", source: "action" }), true)`);
await ev(`(__fv.nativeTalkEvent({ type: "recording", uid: "u2", ms: 2400 }), true)`);
await sleep(1200);
check("10b: kept, still waiting for the send", await ev("!!__fv.state.interrupted?.native"));
await ev(`(__fv.nativeTalkEvent({ type: "sent", uid: "u2" }), true)`);
await stayedStopped("10b app talk sent", turn, r0);
await quiet();

turn = await reply();
r0 = await clogN("barge-resume");
await ev(`(__fv.nativeTalkPause("ptt-lock"), true)`);
await sleep(2000);
check("10c: still waiting at 2 s", await ev("!!__fv.state.interrupted?.native"));
await stayedStopped("10c no talk event within 4 s", turn, r0); // 2.5 s more
check("10c: settled as stopped", !(await ev("!!__fv.state.interrupted")) && ((await lastClog("barge-stop"))?.why || "").includes("no talk"), JSON.stringify(await lastClog("barge-stop")));
await quiet();

// 11. 2026-11-19 (locked, client.log 13:53:23): a Bluetooth button's single tap paused the reply
// at its down; away, the same down opened the always-on mic, whose barge ("ownmic") took the
// floor; the tap's capture was dropped. Before: stopped for good, and the next tap's Play spoke
// the newest unheard reply from its start. Now: paused where it was, resumed from there.
await sttSays("");
turn = await reply();
await ev(`(__fv.buttonPauseSpeech(), true)`); // the run's first down: the single tap's pause
const at11 = await ev(`__fv.queue.playing?.meta?.index ?? null`);
s0 = await clogN("barge-stop");
const rp0 = await clogN("replay");
await ev(`(__fv.nativeTalkPause("ownmic"), true)`); // the always-on mic took the floor
await ev(`(__fv.nativeTalkEvent({ type: "begin", uid: "u11", source: "ble" }), true)`);
const held11 = `__fv.queue.isActive && __fv.queue.paused && !__fv.state.interrupted && __fv.queue.playing?.meta?.turn_id === ${JSON.stringify(turn)} && __fv.queue.playing?.meta?.index === ${at11}`;
check("11: the mic's barge kept the paused reply where it was", at11 != null && (await ev(held11)), JSON.stringify(await ev(`({ a: __fv.queue.isActive, p: __fv.queue.paused, i: !!__fv.state.interrupted, idx: __fv.queue.playing?.meta?.index })`)));
await ev(`(__fv.nativeTalkEvent({ type: "end", uid: "u11", ms: 380, kept: false }), true)`); // the tap's capture, dropped
await sleep(4500); // past the 4 s "no talk" net of a playing reply's pause
check("11: the dropped tap left it paused (not stopped, not resumed)", (await ev(held11)) && (await clogN("barge-stop")) === s0);
await ev(`(__fv.buttonResumeSpeech(), true)`); // the second tap: Play
check("11: the second tap goes on with the same reply from the paused sentence",
  await waitFor(`!__fv.queue.paused && __fv.queue.playing?.meta?.turn_id === ${JSON.stringify(turn)} && __fv.queue.playing?.meta?.index === ${at11}`, 3000),
  JSON.stringify(await ev(`({ p: __fv.queue.paused, t: __fv.queue.playing?.meta?.turn_id, idx: __fv.queue.playing?.meta?.index })`)));
check("11: no other reply was played", (await clogN("replay")) === rp0);
await quiet();

// 11b. A message sent over the paused reply (a hold on the always-on mic): it stops, as before.
turn = await reply();
await ev(`(__fv.buttonPauseSpeech(), true)`);
r0 = await clogN("barge-resume");
await ev(`(__fv.nativeTalkPause("ownmic"), true)`);
await ev(`(__fv.nativeTalkEvent({ type: "begin", uid: "u12", source: "ble" }), true)`);
await ev(`(__fv.nativeTalkEvent({ type: "recording", uid: "u12", ms: 2400 }), true)`);
check("11b: still paused while the words are on their way", await ev("__fv.queue.isActive && __fv.queue.paused"));
await ev(`(__fv.nativeTalkEvent({ type: "sent", uid: "u12" }), true)`);
await stayedStopped("11b sent over the paused reply", turn, r0);
check("11b: settled as stopped (unheard, replayable)", ((await lastClog("barge-stop"))?.why || "").includes("paused reply"), JSON.stringify(await lastClog("barge-stop")));
await quiet();

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
