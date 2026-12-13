// Headless check: an agent's name is spoken only when he got there blind (blindname.js;
// Casey, 2026-11-11). The real app.js in mock mode, every spoken line recorded at the speech
// queue (and at the mock's TTS log):
//  by sight, zero name speech: 1. a tap on an "X has something" notice  2. a Sessions list row
//     3. an edge swipe  4. opening the app onto its last session
//  blind, the name once in that agent's own voice: 5. a spoken switch command  8. a bare "Hey X"
//  blind but silent: 6. a spoken switch whose waiting reply speaks on arrival  7. "Hey X" with
//     a message  9. a bare "Quietly X"
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/blindname.check.mjs        (needs Chrome and node 22)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { nameLine } from "../blindname.js";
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

const PROFILE = checkTemp("blindname");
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
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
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
  const N = (window.__net = { sttHold: false, sttFail: 0, sendFail: 0, block: false, waiters: [], stt: 0, sends: [] });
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
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });

check("page loads with the fake shell", await waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000));
check("the warm mic captures", await waitFor("__fake.frames && __fv.vad.running", 20000));
const [A] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 1).map((s) => s.session_id)");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
const hook = () => ev(`(() => {
  window.__said = [];
  const q = __fv.queue, f = q.enqueue.bind(q);
  q.enqueue = (text, v, meta) => {
    __said.push({ text, voice: v?.voice, turn: meta?.turn_id ?? null, name: !!meta?.agentName, sid: meta?.sid });
    return f(text, v, meta);
  };
  __fv.state.talkMuted = false;
  __fv.wakeCfg.sendPauseSec = 1.5;
  window.__fake.amp = 0;
  window.__fvNoVad = true; // silence from the fake mic: the check is the only speech
  return true;
})()`);
await hook();
const sidOf = (name) => ev(`__fv.state.sessions.find((s) => s.name === ${JSON.stringify(name)})?.session_id`);
const HB = await sidOf("FitBot"), V2P = await sidOf("Sketch2CNC"), OP = await sidOf("Agent Operator");
const VOICE = "af_bella"; // FitBot's own voice in the mock roster (the system voice is af_heart)
const active = () => ev("__fv.state.activeId");
const clear = () => ev("(__said.length = 0, true)");
// Name speech: the announcement itself (its agentName flag), or a greeting. The mock's TTS log
// has text only: there a name line is exactly one of the roster's name lines (blindname.js).
const NAME_LINES = new Set((await ev("__fv.state.sessions.map((s) => s.name || s.summary || '')")).filter(Boolean).map(nameLine));
const names = async () => (await ev("__said.slice()")).filter((x) => x.name || /^Hey, /.test(x.text));
const ttsNames = async (since) => (await (await fetch(`${BASE}/mock/tts-log`)).json()).slice(since).filter((x) => NAME_LINES.has(x.text) || /^Hey, /.test(x.text));
const ttsLen = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).length;
const arrive = (sid) => waitFor(`__fv.state.activeId === ${JSON.stringify(sid)} && !!__fv.state.stream`, 8000);
const sttSays = (text) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) });
const reply = (sid, turn, text) => ev(`(__fv.otherSessionReply({ sid: ${JSON.stringify(sid)}, turn_id: ${JSON.stringify(turn)}, index: 0, text: ${JSON.stringify(text)}, priority: 1 }), true)`);
const touch = (type, pts) => cdp("Input.dispatchTouchEvent", { type, touchPoints: pts.map(([x, y]) => ({ x, y, id: 1, radiusX: 2, radiusY: 2, force: 1 })) });
/** A real finger tap on the middle of an element. */
async function tap(sel) {
  const p = await ev(`(() => { const b = ${sel}; if (!b) return null; b.scrollIntoView({ block: "center" }); const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  if (!p) return false;
  await touch("touchStart", [[p.x, p.y]]);
  await sleep(80);
  await touch("touchEnd", []);
  return true;
}
async function standby() {
  await ev("__fv.enterStandby('test').then?.(() => true) ?? true");
  await waitFor("__fv.state.micOn && __fv.state.standby && !__fv.state.dict", 8000);
  await sleep(600);
}
async function wakeWith(text) {
  await sttSays(text);
  await ev("(__fv.inject(1.2, {}), true)");
}

// ---- by sight: silence ----
// With the touch trial off (setting touchSwitchName, Dec 12, 2026; on by default it says the name).
await ev("(__fv.touchName(false), true)");
// 1. The "X has something" notice.
await reply(HB, "bn1", "A reply that waited for him. It has news in it. And a third sentence, so it is not an acknowledgement.");
check("1: the notice shows", await waitFor(`!!document.querySelector('.held-chip[data-sid="${HB}"]')`, 5000));
await clear();
// Let it finish sliding in: a tap on a notice that moved under the finger within 300 ms is ignored
// (notice-tap-guarded; V-139, 114425fb, Dec 6).
await sleep(1200);
const t1 = await ttsLen();
await tap(`document.querySelector('.held-chip[data-sid="${HB}"]')`);
check("1: the notice tap opens the session", await arrive(HB));
await sleep(2500);
check("1: notice tap: zero name speech", (await names()).length === 0 && (await ttsNames(t1)).length === 0, JSON.stringify(await ev("__said")));
const s1 = await ev("__said.slice()");
check("1: its waiting reply is still read out (the reply, not a name)", s1.some((x) => x.turn === "bn1"), JSON.stringify(s1));

// 2. A row in the Sessions list.
await clear();
await ev("(document.body.classList.contains('roster-open') || document.getElementById('rosterToggle').click(), true)");
await sleep(400);
await tap(`[...document.querySelectorAll('#sessionList button.session')].find((x) => x.dataset.sid === ${JSON.stringify(V2P)})`);
check("2: the row tap opens the session", await arrive(V2P));
await sleep(1500);
check("2: row tap: zero name speech", (await names()).length === 0, JSON.stringify(await ev("__said")));

// 3. An edge swipe (a finger from the right edge, moving left).
await clear();
const before = await active();
await ev(`(async () => {
  const P = (type, x) => document.body.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: "touch", isPrimary: true, clientX: x, clientY: 400, bubbles: true, cancelable: true }));
  P("pointerdown", innerWidth - 4);
  for (let x = innerWidth - 20; x > 120; x -= 30) { P("pointermove", x); await new Promise((r) => setTimeout(r, 16)); }
  P("pointerup", 120);
  return true;
})()`);
check("3: the edge swipe switches session", await waitFor(`__fv.state.activeId !== ${JSON.stringify(before)} && !!__fv.state.stream`, 8000), `${before} -> ${await active()}`);
await sleep(1500);
check("3: edge swipe: zero name speech", (await names()).length === 0, JSON.stringify(await ev("__said")));

// 4. Opening the app onto its last session.
const t4 = await ttsLen();
await cdp("Page.reload");
check("4: reload opens the last session", await waitFor("!!window.__fv && !!__fv.state.activeId && !!__fv.state.stream && __fake.frames && __fv.vad.running", 20000));
await sleep(2000);
check("4: opening the app: zero name speech", (await ttsNames(t4)).length === 0, JSON.stringify(await ttsNames(t4)));
await hook();

// ---- blind: the name, once, in that agent's voice ----
// 5. A spoken switch command.
await ev(`__fv.selectSession(${JSON.stringify(OP)}).then(() => true)`);
await arrive(OP);
await sleep(800);
await clear();
await ev(`(__fv.handleText("Hey Command, switch to FitBot"), true)`);
check("5: the spoken command switches", await arrive(HB));
await sleep(2000);
const n5 = await names();
check("5: spoken switch: the name once", n5.length === 1 && n5[0].text === nameLine("FitBot"), JSON.stringify(await ev("__said")));
check("5: in FitBot's own voice", n5[0]?.voice === VOICE && n5[0]?.sid === HB, JSON.stringify(n5[0]));

// 6. A spoken switch to a session whose waiting reply speaks on arrival: the reply, no name.
await ev("(__fv.queue.flush(), true)");
await reply(OP, "bn6", "The operator's waiting reply.");
await sleep(300);
await clear();
await ev(`(__fv.handleText("Hey Command, switch to operator"), true)`);
check("6: the spoken command switches", await arrive(OP));
await waitFor(`__said.some((x) => x.turn === "bn6")`, 5000);
await sleep(800);
const s6 = await ev("__said.slice()");
check("6: its reply speaks, so no name", s6.some((x) => x.turn === "bn6") && (await names()).length === 0, JSON.stringify(s6));

// 7. "Hey X" with a message: he is talking, the reply answers. No name.
await ev("(__fv.queue.flush(), true)");
await standby();
await clear();
await wakeWith("Hey FitBot, log two eggs");
check("7: the wake opens a message to FitBot", await waitFor(`__fv.state.activeId === ${JSON.stringify(HB)}`, 8000));
check("7: sent", await waitFor(`(window.__clogData || []).some((e) => e.ev === "send")`, 10000));
await sleep(1500);
check("7: a wake with words: zero name speech", (await names()).length === 0, JSON.stringify(await ev("__said")));
await sleep(4000); // the mock's reply streams in
await waitFor("!__fv.state.followUp && !__fv.state.dict", 12000);

// 8. A bare "Hey X" from another session: the name once, in X's voice.
await ev(`__fv.selectSession(${JSON.stringify(OP)}).then(() => true)`);
await arrive(OP);
await ev("(__fv.queue.flush(), true)");
await standby();
await clear();
await wakeWith("Hey FitBot");
check("8: the bare wake switches", await waitFor(`__fv.state.activeId === ${JSON.stringify(HB)}`, 8000));
await waitFor("__said.some((x) => x.name)", 5000);
await sleep(2500);
const n8 = await names();
check("8: bare wake: the name once", n8.length === 1 && n8[0].text === nameLine("FitBot"), JSON.stringify(await ev("__said")));
check("8: in FitBot's own voice", n8[0]?.voice === VOICE && n8[0]?.sid === HB, JSON.stringify(n8[0]));

// 9. A bare "Quietly X": no name.
await waitFor("!__fv.state.dict", 20000);
await ev(`__fv.selectSession(${JSON.stringify(OP)}).then(() => true)`);
await arrive(OP);
await standby();
await clear();
await wakeWith("Quietly FitBot");
check("9: a quiet message is open", await waitFor("!!__fv.state.dict && __fv.state.dict.quietWake", 8000));
await sleep(1500);
check("9: Quietly: zero name speech", (await names()).length === 0, JSON.stringify(await ev("__said")));

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
