// Headless check: talk-back muted means silent on every path (talkback.js; an agent once
// spoke aloud while mute was on). With Muted on (the
// real button): a reply's play button, a held press on it (the run), a tap on its text ("play
// here"), a forced line, a system line and a clip put straight on the queue all stay silent; a
// Settings voice preview still speaks. Unmuted, the play button reads the reply again.
// Muted Chrome, mock server. Needs Chrome and node 22.
//   node web/tests/mute.check.mjs
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync } from "node:fs";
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

const profile = mkdtempSync(join(tmpdir(), "mute-"));
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, "--mute-audio",
  "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {}
};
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

const BASE = `http://127.0.0.1:${PORT}`;
const SID = "22222222-aaaa-4bbb-8ccc-000000000002";
const LONG = "The flour supplier moved the order up. The rye starter is fed. Loaves bake Friday.";
const tts = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
const played = () => ev(`__fv.queue.history.length`);
const quietFor = async (ms) => {
  await sleep(ms);
  return ev(`!__fv.queue.isActive`);
};

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
for (let i = 0; i < 60 && !(await ev(`typeof __fv !== 'undefined' && Boolean(__fv.state)`)); i++) await sleep(250);
await ev(`(__fv.selectSession(${JSON.stringify(SID)}), true)`);
await sleep(2000);
await ev(`(() => { localStorage.setItem('fleetvoice.lastTouchAt', String(Date.now()));
  __fv.state.quiet = false; __fv.state.voiceOff = false; __fv.state.talkMuted = false;
  __fv.addMessage('assistant', ${JSON.stringify(LONG)}, null); return true; })()`);
await sleep(500);
const bubble = `[...document.querySelectorAll('#transcript .msg.assistant')].pop()`;
check("a reply with a play button is on screen", await ev(`Boolean(${bubble}?.querySelector('.replay-btn'))`));

// Mute with the real button.
if (await ev(`__fv.state.talkMuted`)) await ev(`(document.getElementById('muteBtn').click(), true)`);
await ev(`(document.getElementById('muteBtn').click(), true)`);
check("the Muted button mutes", (await ev(`__fv.state.talkMuted`)) === true && (await ev(`localStorage.getItem('fleetvoice.talkMuted')`)) === "true");

let t0 = (await tts()).length;
let h0 = await played();
await ev(`(${bubble}.querySelector('.replay-btn').click(), true)`);
check("muted: the play button says nothing", (await quietFor(1500)) && (await tts()).length === t0 && (await played()) === h0, JSON.stringify((await tts()).slice(t0)));

await ev(`(__fv.playRunFrom(${bubble}), true)`);
check("muted: a held press on the play button (the run) says nothing", (await quietFor(1500)) && (await tts()).length === t0 && (await played()) === h0);

// A quick tap on the text: the transcript's own tap path (taptoggle.js), real touch input.
const at = await ev(`(() => { const r = ${bubble}.getBoundingClientRect(); return { x: r.left + 30, y: r.top + 12 }; })()`);
for (const type of ["touchStart", "touchEnd"]) {
  await cdp("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: at.x, y: at.y }] });
  await sleep(60);
}
check("muted: a tap on the reply's text says nothing", (await quietFor(1500)) && (await tts()).length === t0 && (await played()) === h0, JSON.stringify((await tts()).slice(t0)));

await ev(`(__fv.speak("A forced line.", ${JSON.stringify(SID)}, { force: true }), __fv.speakSystem("Hands-free on.", { force: true, system: true }), true)`);
check("muted: forced and system lines say nothing", (await quietFor(1500)) && (await played()) === h0 && !(await tts()).slice(t0).length);

await ev(`(__fv.queue.enqueue("Straight onto the queue.", {}, { sid: ${JSON.stringify(SID)}, force: true }), true)`);
check("muted: a clip put straight on the queue is dropped before it sounds", (await quietFor(2500)) && (await played()) === h0);

h0 = await played();
await ev(`(__fv.speak("Hi, this is a preview.", ${JSON.stringify(SID)}, { force: true, preview: true }), true)`);
for (let i = 0; i < 40 && (await played()) === h0; i++) await sleep(150);
check("muted: a Settings voice preview still speaks", (await played()) > h0);
await quietFor(3000);

// Unmute: the play button reads it again.
await ev(`(document.getElementById('muteBtn').click(), true)`);
check("the button unmutes", (await ev(`__fv.state.talkMuted`)) === false);
t0 = (await tts()).length;
h0 = await played();
await ev(`(${bubble}.querySelector('.replay-btn').click(), true)`);
for (let i = 0; i < 60 && (await played()) === h0; i++) await sleep(150);
check("unmuted: the play button reads the reply", (await played()) > h0 && (await tts()).slice(t0).some((x) => /flour supplier moved/.test(x)), JSON.stringify((await tts()).slice(t0)));

// Muting mid-reply holds it where it is (mute, unmute, then play picks up right where it left
// off): paused and silent while muted, a remote Play
// (lock screen, AirPods) says nothing, unmute alone says nothing, and Play goes on with the same
// reply from the same sentence and spot (no new clip asked for, no other reply).
for (let i = 0; i < 60 && !(await ev(`__fv.queue.audible`)); i++) await sleep(100);
await sleep(300);
const cur = () => ev(`({ text: __fv.queue.playing?.text || "", turn: __fv.queue.playing?.meta?.turn_id ?? null, at: Number(__fv.queue.audio?.currentTime) || 0,
  paused: Boolean(__fv.queue.paused), active: __fv.queue.isActive, audible: __fv.queue.audible })`);
await ev(`(document.getElementById('muteBtn').click(), true)`);
const held = await cur();
check("muting mid-reply pauses it where it is (not stopped)", held.active && held.paused && !held.audible && held.text.length > 0, JSON.stringify(held));
h0 = await played();
t0 = (await tts()).length;
await sleep(800);
check("muted: it stays paused and silent", JSON.stringify(await cur()) === JSON.stringify(held) && (await played()) === h0);
await ev(`(__fv.tpFacts && __fv.state.talkMuted && (document.querySelector('.tp-play')?.click(), true))`);
await sleep(1200);
check("muted: the transport's Play (what a remote Play runs) says nothing", (await ev(`__fv.queue.paused && !__fv.queue.audible`)) && (await played()) === h0 && (await cur()).at === held.at);
// Muted, the mic button is not shown: the mute button is the whole row (mutehold.js).
// A tap where the mic was is a tap on the mute button: no mic tap, nothing resumes, still muted,
// the hint says hold.
const micAt = await ev(`(() => { const r = document.getElementById('micBtn').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const mt0 = await ev(`(window.__clogData || []).filter((e) => e.ev === 'mic-tap').length`);
for (const type of ["touchStart", "touchEnd"]) {
  await cdp("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: micAt.x, y: micAt.y }] });
  await sleep(80);
}
await sleep(1200);
const mts = (await ev(`(window.__clogData || []).filter((e) => e.ev === 'mic-tap')`)).slice(mt0);
check("muted: a tap where the mic was is the mute button's: still muted, paused, silent, the mic still off",
  mts.length === 0 && (await ev(`__fv.state.talkMuted && __fv.queue.paused && !__fv.queue.audible && __fv.state.voiceOff && !__fv.state.hold`)) && (await played()) === h0 && (await cur()).at === held.at,
  JSON.stringify(mts));
check("muted: that tap says hold to unmute", (await ev(`(window.__clogData || []).some((e) => e.ev === 'mute-tap-hint')`)) === true);
await ev(`(document.getElementById('muteBtn').click(), true)`);
await sleep(1500);
const after = await cur();
check("unmute alone says nothing: still paused at the same sentence and spot", !(await ev(`__fv.state.talkMuted`)) && after.paused && after.text === held.text && after.at === held.at && (await played()) === h0, JSON.stringify(after));
await ev(`(document.querySelector('.tp-play')?.click(), true)`);
for (let i = 0; i < 40 && !(await ev(`__fv.queue.audible`)); i++) await sleep(50);
const resumed = await cur();
check("Play goes on with the same reply from the same sentence and spot", resumed.audible && resumed.text === held.text && resumed.turn === held.turn && resumed.at >= held.at && (await played()) === h0,
  JSON.stringify({ held, resumed }));
check("no clip asked again for it, no other reply started", !(await tts()).slice(t0).some((x) => x === held.text) && (await ev(`!document.querySelector('#transcript .msg.playing') || document.querySelector('#transcript .msg.playing') === ${bubble}`)));
await ev(`(document.querySelector('.tp-stop')?.click(), true)`);
await quietFor(600);

// The same for a live reply: muted in its second sentence, its third sentence arrives while muted
// and waits with it; unmuted, Play goes on from the second and then reads the third.
const inject = (e) => ev(`(__fv.onStreamEvent(${JSON.stringify(e)}, __fv.state.stream), true)`);
const LIVE = ["Live reply one is a short opener.", "Live reply two is the sentence that gets muted halfway through its words.", "Live reply three came while muted."];
await inject({ type: "sentence", turn_id: "tmute1", index: 0, text: LIVE[0] });
await inject({ type: "sentence", turn_id: "tmute1", index: 1, text: LIVE[1] });
for (let i = 0; i < 100 && !(await ev(`__fv.queue.audible && __fv.queue.playing?.meta?.index === 1`)); i++) await sleep(50);
await sleep(300);
await ev(`(document.getElementById('muteBtn').click(), true)`);
const lh = await cur();
check("live: muting in its second sentence pauses it there", lh.paused && lh.turn === "tmute1" && lh.text === LIVE[1], JSON.stringify(lh));
h0 = await played();
await inject({ type: "sentence", turn_id: "tmute1", index: 2, text: LIVE[2] });
await sleep(500);
check("live: the sentence that came while muted waits with it (not spoken, not dropped)",
  (await ev(`__fv.state.muteHold?.more?.length === 1 && __fv.queue.paused && !__fv.queue.items.some((x) => x.text === ${JSON.stringify(LIVE[2])})`)) && (await played()) === h0);
await ev(`(document.getElementById('muteBtn').click(), true)`);
await sleep(1200);
check("live: unmuted, still paused there; the late sentence is queued behind it",
  (await ev(`__fv.queue.paused && __fv.queue.playing?.text === ${JSON.stringify(LIVE[1])} && __fv.queue.items.some((x) => x.text === ${JSON.stringify(LIVE[2])})`)) && (await played()) === h0);
await ev(`(document.querySelector('.tp-play')?.click(), true)`);
for (let i = 0; i < 40 && !(await ev(`__fv.queue.audible`)); i++) await sleep(50);
const lr = await cur();
check("live: Play goes on from the second sentence's spot", lr.audible && lr.text === LIVE[1] && lr.at >= lh.at && (await played()) === h0, JSON.stringify({ lh, lr }));
for (let i = 0; i < 300 && !(await ev(`__fv.queue.history.some((x) => x.text === ${JSON.stringify(LIVE[2])})`)); i++) await sleep(50);
check("live: then the sentence that came while muted", await ev(`__fv.queue.history.some((x) => x.text === ${JSON.stringify(LIVE[2])})`));
await ev(`(document.querySelector('.tp-stop')?.click(), true)`);
await quietFor(600);

// Mute mutes both (mutemic.js): the mic is closed, nothing listens, a press records
// nothing; unmute brings back the mic state from before (Waiting for Hey here).
await ev(`(__fv.state.talkMuted && document.getElementById('muteBtn').click(), true)`); // unmuted first
for (let i = 0; i < 40 && (await ev(`__fv.state.voiceOff`)); i++) await sleep(100);
await ev(`(__fv.enterStandby('test'), true)`);
for (let i = 0; i < 60 && !(await ev(`__fv.state.voiceOff === false && __fv.state.standby === true`)); i++) await sleep(100);
check("before: Waiting for Hey", (await ev(`__fv.state.voiceOff === false && __fv.state.standby === true`)) === true);
await ev(`(document.getElementById('muteBtn').click(), true)`);
for (let i = 0; i < 40 && !(await ev(`__fv.state.voiceOff`)); i++) await sleep(100);
check("muting closes the mic (Mic off: no wake word, no hands-free)", (await ev(`__fv.state.talkMuted && __fv.state.voiceOff && !__fv.state.micOn`)) === true);
check("what the mic was is remembered", (await ev(`localStorage.getItem('fleetvoice.mutedMicWas')`)) === '"standby"');
check("the button says it covers both", (await ev(`document.getElementById('muteLabel').textContent`)) === "Muted: mic and voice off");
await ev(`(__fv.enterStandby('test while muted'), __fv.enterHandsFree('test while muted'), __fv.voiceOn('test while muted'), true)`);
await sleep(600);
check("muted: no listening mode starts (wake word, hands-free, voice on)", (await ev(`__fv.state.voiceOff && !__fv.state.micOn`)) === true);
await ev(`(__fv.buttonTalkBegin(), true)`);
await sleep(400);
check("muted: a talk press records nothing", (await ev(`!__fv.state.hold`)) === true);
await ev(`(__fv.buttonTalkEnd?.(), true)`);
await ev(`(document.getElementById('muteBtn').click(), true)`);
for (let i = 0; i < 60 && (await ev(`__fv.state.voiceOff`)); i++) await sleep(100);
check("unmute brings back Waiting for Hey", (await ev(`!__fv.state.talkMuted && !__fv.state.voiceOff && __fv.state.standby`)) === true);
check("the remembered state is used once", (await ev(`localStorage.getItem('fleetvoice.mutedMicWas')`)) === "null");
check("the button says so", (await ev(`document.getElementById('muteLabel').textContent`)) === "Mic and voice on");
// Mic off then mute: unmute comes back Waiting for Hey, never Mic off (a tap no longer leaves
// Mic off; unmuting says "Mic and voice on").
await ev(`__fv.voiceOff('test').then(() => true)`);
check("Mic off before muting", (await ev(`__fv.state.voiceOff && !__fv.state.talkMuted`)) === true);
await ev(`(document.getElementById('muteBtn').click(), true)`);
await sleep(400);
check("muted from Mic off: remembered as off", (await ev(`localStorage.getItem('fleetvoice.mutedMicWas')`)) === '"off"');
await ev(`(document.getElementById('muteBtn').click(), true)`);
for (let i = 0; i < 60 && (await ev(`__fv.state.voiceOff`)); i++) await sleep(100);
check("unmute from Mic off: Waiting for Hey, not stranded in Mic off", (await ev(`!__fv.state.talkMuted && !__fv.state.voiceOff && __fv.state.standby`)) === true);

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
