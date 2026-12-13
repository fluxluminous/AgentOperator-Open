// Headless check: a hold released while he is still talking (releasetail.js, cut-off-message
// 2026-11-11), and what every hold outcome does to a reply that is speaking. The real app.js in
// mock mode, the iPhone shell faked, the detector's speech frames scripted (segFrames):
//  1. released quiet (the normal case): sent at once, the end sound at the lift, no tail
//  1b. released right at the last word, no speech after the lift (most releases): a short
//     silent tail, sent within about 450 ms of the lift, no re-press window
//  2. a slip, speech for 300 ms after the lift: "Still listening...", the listening sound, then
//     one message holding the tail frames, sent after the re-press window
//  3. slip, re-press within 1.5 s: one clip, one bubble, one send after the second release
//  4. a press 3 s after the lift: two messages
//  5. released mid-word, re-press, swipe up: cancelled, nothing sent
//  6. a double tap is still hands-free (no tail)
//  7. a reply speaking: a hold stops it, and it stays stopped (unheard, not resumed) after a
//     swipe down to text, a plain send, a sideways send and a tail with a re-press; a swipe up
//     (cancelled, nothing sent) resumes it (2026-11-18, emptypress.check.mjs has the rest);
//     a tap leaves it playing
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/releasetail.check.mjs        (needs Chrome and node 22)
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

const PROFILE = checkTemp("rtail");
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

// 1. Released quiet: sent at once, as before.
await sttSays("first quiet words");
let c0 = await counts();
let ch0 = await ev("__chimes.length");
let up = await hold({ talkMs: 1000, quietMs: 900 });
check("1: the end sound at the lift", await waitFor(`__chimes.slice(${ch0}).some((c) => c.n === "listen_stop" && c.t - ${up} < 150)`, 1000), JSON.stringify(await ev(`__chimes.slice(${ch0})`)));
check("1: uploaded within 1 s (no tail)", await waitFor(`__net.stt > ${c0.stt}`, 1000));
let r1 = await lastRelease();
check("1: telemetry: no tail, msSinceSpeech about 900", r1 && r1.tail === false && r1.msSinceSpeech >= 800 && r1.msSinceSpeech < 1300 && r1.end === "sent", JSON.stringify(r1));
await idle();
check("1: one message", (await said("first quiet words")).length === 1);
await sleep(1500);

// 1b. Released right at the last word: a short silent tail, then sent with no window.
await sttSays("words ending at the lift");
c0 = await counts();
ch0 = await ev("__chimes.length");
up = await hold({ talkMs: 1200 });
await talk(false);
await sleep(120);
const lab1b = await label();
check("1b: the end sound at the lift", await waitFor(`__chimes.slice(${ch0}).some((c) => c.n === "listen_stop" && c.t - ${up} < 150)`, 1000));
check("1b: no Still listening (nothing said after the lift)", lab1b !== "Still listening...", lab1b);
check("1b: uploaded", await waitFor(`__net.stt > ${c0.stt}`, 2000));
const r1b = await lastRelease();
console.log(`1b: lift to send ${r1b?.holdBackMs} ms (msSinceSpeech ${r1b?.msSinceSpeech})`);
check("1b: telemetry: a tail, no speech after the lift, sent within 450 ms", r1b && r1b.tail === true && r1b.speechAfterLift === false && r1b.holdBackMs <= 450 && r1b.end === "sent", JSON.stringify(r1b));
await idle();
check("1b: one message", (await said("words ending at the lift")).length === 1);
await sleep(1500);

// 2. A slip: still talking 300 ms after the lift, then quiet: one message with the tail.
await sttSays("words finished after the lift");
c0 = await counts();
ch0 = await ev("__chimes.length");
up = await hold({ talkMs: 1200 });
await sleep(250);
const lab2 = await label();
const loop2 = await ev("__fv.stateSound?.inputs?.listening === true");
await sleep(50);
await talk(false);
check("2: the button says Still listening... during the tail", lab2 === "Still listening...", lab2);
check("2: the listening sound goes on through the tail", loop2 === true, String(loop2));
await sleep(400);
check("2: nothing sent while the tail and re-press window run", (await counts()).stt === c0.stt);
check("2: sent after the window", await waitFor(`__net.stt > ${c0.stt}`, 3000));
const sentAt2 = await ev("performance.now()");
check("2: the end sound at the lift, once", await ev(`__chimes.slice(${ch0}).filter((c) => c.n === "listen_stop").length === 1 && __chimes.slice(${ch0}).some((c) => c.n === "listen_stop" && c.t - ${up} < 150)`), JSON.stringify(await ev(`__chimes.slice(${ch0})`)));
console.log(`2: lift to upload about ${Math.round(sentAt2 - up)} ms`);
const r2 = await lastRelease();
check("2: telemetry: a slip, ended on quiet, held to the window, clip holds the tail", r2 && r2.tail === true && r2.speechAfterLift === true && r2.graceEnd === "quiet" && r2.msSinceSpeech < 100 && r2.holdBackMs >= 1400 && r2.clipSec >= 1.6, JSON.stringify(r2));
await idle();
check("2: one message, one bubble", (await said("words finished after the lift")).length === 1 && (await bubbles("words finished after the lift")) === 1);
await sleep(1500);

// 3. Slip and re-press within 1.5 s: one message.
await sttSays("one message across a slip");
c0 = await counts();
const n3 = await ev(`document.querySelectorAll("#transcript .msg.user").length`);
await hold({ talkMs: 1000 });
await sleep(500); // still talking after the lift, then the finger is back
await press();
check("3: the re-press continues the same message", await waitFor("__fv.state.hold?.joined === 1 && !__fv.state.hold.released", 1000));
check("3: Holding again at once", (await label()) === "Holding", await label());
await sleep(1000);
await talk(false);
await sleep(800);
await lift();
check("3: sent once", await waitFor(`__net.stt > ${c0.stt}`, 3000));
await idle();
await sleep(800);
const c3 = await counts();
check("3: one upload, one send", c3.stt === c0.stt + 1 && c3.sends === c0.sends + 1, JSON.stringify([c0, c3]));
check("3: one message, one bubble", (await said("one message across a slip")).length === 1 && (await bubbles("one message across a slip")) === 1 && (await ev(`document.querySelectorAll("#transcript .msg.user").length`)) === n3 + 1);
const rel3 = (await releases()).slice(-2);
check("3: telemetry: the first release joined, the second sent the joined clip", rel3[0]?.end === "joined" && rel3[1]?.joined === 1 && rel3[1]?.end === "sent" && rel3[1]?.clipSec >= 3, JSON.stringify(rel3));
await sleep(1500);

// 4. A press 3 s after the lift: a new message.
await sttSays("the first of two");
c0 = await counts();
await hold({ talkMs: 1000 });
await sleep(300);
await talk(false);
await sleep(2700);
check("4: the first went on its own", (await counts()).stt === c0.stt + 1);
await sttSays("the second of two");
await hold({ talkMs: 1000, quietMs: 800 });
await idle();
await sleep(800);
check("4: two messages", (await said("the first of two")).length === 1 && (await said("the second of two")).length === 1 && (await counts()).stt === c0.stt + 2);
await sleep(1500);

// 5. Released mid-word, re-press, swipe up: nothing sent.
await sttSays("never to be sent");
c0 = await counts();
await hold({ talkMs: 1000 });
await sleep(300);
await talk(false);
await press();
await waitFor("__fv.state.hold?.joined === 1", 1000);
await sleep(300);
await move(0, -120);
check("5: armed to cancel", (await label()) === "Release to cancel", await label());
await lift();
await sleep(2500);
const c5 = await counts();
check("5: cancelled, nothing uploaded or sent", c5.stt === c0.stt && c5.sends === c0.sends && (await said("never to be sent")).length === 0, JSON.stringify([c0, c5]));
check("5: no hold left", await ev("!__fv.state.hold"));
await sleep(1000);

// 6. A two-finger tap turns hands-free on (2026-11-19; the double tap is a press count now), with no tail.
const mode0 = await ev("__fv.micMode()");
const rn = (await releases()).length;
P = await micPoint();
await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: P.x - 8, y: P.y, id: 1 }] });
await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: P.x - 8, y: P.y, id: 1 }, { x: P.x + 8, y: P.y, id: 2 }] });
await sleep(80);
await lift();
check("6: two-finger tap: hands-free", await waitFor(`__fv.micMode() === "handsfree"`, 3000), `${mode0} -> ${await ev("__fv.micMode()")}`);
check("6: no hold release logged for it", (await releases()).length === rn);
await ev("__fv.enterStandby('test').then?.(() => true) ?? true");
await waitFor("__fv.state.micOn && __fv.state.standby", 5000);
await sleep(1000);

// 7. A reply speaking, then each hold outcome.
let turnN = 0;
async function reply() {
  const turn = `rt-${++turnN}`;
  await ev(`(() => { for (let i = 0; i < 6; i++) __fv.speak("This is sentence " + i + " of a long reply that keeps going for a while.", ${JSON.stringify(A)}, { turn_id: ${JSON.stringify(turn)}, index: i }); return true; })()`);
  await waitFor("__fv.queue.isActive", 3000);
  return turn;
}
const clogN = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)}).length`);
async function stoppedFor(name, turn, ms = 3000) {
  const resumed = await clogN("barge-resume");
  await sleep(ms);
  // The reply to his own message may be speaking by now; the cut turn must not be.
  const st = await ev(`({ cutPlaying: __fv.queue.snapshot().some((x) => x.meta?.turn_id === ${JSON.stringify(turn)}), interrupted: !!__fv.state.interrupted })`);
  check(`7 ${name}: the reply stopped and stayed stopped (not resumed)`, !st.cutPlaying && !st.interrupted && (await clogN("barge-resume")) === resumed, JSON.stringify(st));
}
{
  // Cancelled: nothing was sent, the reply comes back (Casey, 2026-11-18).
  await sttSays("reply case swipe up (cancel)");
  const turn = await reply();
  const resumed = await clogN("barge-resume");
  await hold({ talkMs: 900, dy: -120, quietMs: 600 });
  check("7 swipe up (cancel): the hold stopped the reply", !(await ev("__fv.queue.isActive")) || (await clogN("barge-resume")) > resumed);
  await idle();
  check("7 swipe up (cancel): resumed, nothing sent", (await waitFor(`(window.__clogData || []).filter((e) => e.ev === "barge-resume").length > ${resumed}`, 4000)) && (await said("reply case swipe up")).length === 0);
  await ev("(__fv.queue.flush(), true)");
  await sleep(1500);
}
for (const [name, opts] of [["swipe down to text", { dy: 120, quietMs: 600 }], ["release (send)", { quietMs: 800 }], ["sideways (confirm only)", { dx: 120, quietMs: 600 }]]) {
  await sttSays(`reply case ${name}`);
  const turn = await reply();
  const stop0 = await clogN("barge-stop");
  await hold({ talkMs: 900, ...opts });
  check(`7 ${name}: the hold stopped the reply`, !(await ev("__fv.queue.isActive")));
  await idle();
  await stoppedFor(name, turn);
  check(`7 ${name}: settled as stopped (unheard, replayable)`, (await clogN("barge-stop")) > stop0);
  if (opts.dy > 0) {
    check("7 swipe down: the words went to the text field", await waitFor(`/reply case/.test(document.getElementById("typeInput").value)`, 3000), await ev(`document.getElementById("typeInput").value`));
    // The field had the focus (the typing mic): blurred, so the next hold records as before.
    await ev(`(document.getElementById("typeInput").value = "", document.getElementById("typeInput").blur(), true)`);
    await sleep(1500);
  }
  await sleep(1500);
}
{
  await sttSays("reply case tail");
  const turn = await reply();
  await hold({ talkMs: 900 });
  await sleep(400);
  await press();
  await waitFor("__fv.state.hold?.joined === 1", 1000);
  await sleep(700);
  await talk(false);
  await sleep(700);
  await lift();
  await idle();
  await stoppedFor("tail and re-press", turn);
  await sleep(1500);
}
{
  const turn = await reply();
  await press(); await sleep(80); await lift(); // a tap: the single press (2026-11-19), the reply pauses where it is
  await sleep(1200);
  check("7 a tap (not a hold) pauses the reply, never stops it", await ev("__fv.queue.isActive && __fv.queue.paused && !__fv.state.interrupted"), JSON.stringify(await ev(`({ interrupted: !!__fv.state.interrupted, muted: __fv.state.mutedTurns.has(${JSON.stringify(turn)}) })`)));
}

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
