// Headless check (2026-11-11, background audio): a page leaving the foreground with a turn in
// flight hands it to the shell's background voice (BgVoice, faked here): the thinking sound as
// WAV, voice and speed, native keeps the audio, the page says nothing while away and forwards
// the reply; back in front, what the shell spoke is marked spoken and never said again, the rest
// follows. Muted and the switch off hand nothing over. Real app.js in mock mode, muted.
//   node web/tests/bgvoice.check.mjs        (needs Chrome and node 22)
import { spawn } from "node:child_process";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("bgvoice")}`,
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
const waitFor = async (expr, ms = 20000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
  return false;
};


const FAKE = `(() => {
  // The page only: addScriptToEvaluateOnNewDocument runs in every frame, and the usage sheet's
  // sandboxed frame (index.html tokenPageFrame, no allow-same-origin) throws on sessionStorage.
  if (window !== window.top) return;
  try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}
  let vis = sessionStorage.getItem("__fakeVis") || "visible";
  Object.defineProperty(Document.prototype, "visibilityState", { get: () => vis, configurable: true });
  Object.defineProperty(Document.prototype, "hidden", { get: () => vis !== "visible", configurable: true });
  window.__setVis = (v) => {
    vis = v;
    sessionStorage.setItem("__fakeVis", v);
    document.dispatchEvent(new Event("visibilitychange"));
    if (v === "visible") window.dispatchEvent(new CustomEvent("fvnative", { detail: { type: "appActive" } }));
  };
  const live = () => localStorage.getItem("__fakeLive") === "1";
  const L = {}, calls = [];
  const F = (window.__fake = { calls, frames: false, wanted: false, keep: false, count: (m) => calls.filter((c) => c === m).length, fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  let seq = 0;
  const pcm = () => { const b = new Uint8Array(1024); for (let i = 0; i < 512; i++) { const v = Math.round((Math.random() - 0.5) * 2000); b[2*i] = v & 255; b[2*i+1] = (v >> 8) & 255; } let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  setInterval(() => { if (F.frames && vis === "visible") for (let k = 0; k < 3; k++) F.fire("frames", { pcm: pcm(), seq: ++seq, t: Date.now(), n: 512 }); }, 96);
  const ok = (v = {}) => Promise.resolve(v);
  const status = () => ({ running: F.frames, live: live(), liveMinutes: 10, core: "voicecore" });
  window.Capacitor = { Plugins: { AgentAudio: {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    configure: () => (calls.push("configure"), ok({ core: "voicecore", idle: "pause", headset: "hfp", headsetActive: "hfp", hold: 0, guard: true, live: 10 })),
    conversation: ({ live: l }) => { calls.push("conversation:" + l); localStorage.setItem("__fakeLive", l ? "1" : "0"); return ok(status()); },
    captureStart: () => (calls.push("captureStart"), new Promise((r) => setTimeout(() => { F.frames = F.wanted = true; r({ sampleRate: 16000, input: "MicrophoneBuiltIn" }); }, 50))),
    captureStop: () => (calls.push("captureStop"), F.frames = F.wanted = false, ok()),
    restart: () => (calls.push("restart"), F.frames = true, ok({ running: true })),
    resume: () => (calls.push("resume"), ok({ rebuilt: [] })),
    status: () => (calls.push("status"), ok(status())),
    background: ({ keep }) => (calls.push("background:" + keep), F.keep = keep, ok({ keep })),
    backlog: () => (calls.push("backlog"), ok({ frames: [], more: false, dropped: 0 })),
    setOwner: ({ native }) => {
      calls.push("setOwner:" + native);
      if (!native && F.frames) { F.frames = false; setTimeout(() => F.fire("state", { type: "captureStopped", why: "background" }), 30); }
      if (native && F.wanted && !F.frames) { F.frames = true; F.fire("state", { type: "captureStarted", why: "foreground" }); }
      return ok();
    },
    load: () => ok({ duration: 1 }), play: () => ok({ duration: 1 }), pause: () => ok({ time: 0 }), stop: () => ok(),
    seek: () => ok(), setRate: () => ok(), setVolume: () => ok(), position: () => ok({ time: 0 }),
  } } };
  // The shell's background voice (BgVoice.swift), faked: it records what the page hands over and
  // forwards, and "speaks" the first SPEAK sentences of the turn it waits for.
  const B = (window.__bg = { arms: [], fwd: [], disarms: [], spoken: [], speak: 2, target: null });
  window.Capacitor.Plugins.BgVoice = {
    arm: (p) => { B.arms.push(p); B.target = p.turn || null; B.spoken = []; return ok({ armed: true }); },
    sentence: (e) => {
      B.fwd.push(e);
      if (e.type === "turn_start" && !B.target) B.target = e.turn;
      if (e.type === "sentence" && (!B.target || e.turn === B.target) && B.spoken.length < B.speak) { B.target = e.turn; B.spoken.push(e.turn + ":" + e.index); }
      return ok();
    },
    disarm: (o) => { B.disarms.push(o); return ok({ spoken: B.spoken.slice(), finished: "page back" }); },
    status: () => ok({ armed: false }),
  };
  window.fvNative = { capture: { native: true, version: 3, background: true, core: true } };
})();`;


await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const loaded = () => waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 20000);
const SPY = `(() => { window.__enq = []; const q = __fv.queue; const o = q.enqueue.bind(q); q.enqueue = (t, opts, m) => (window.__enq.push({ t, turn: m?.turn_id ?? null, index: m?.index ?? null, vis: document.visibilityState }), o(t, opts, m)); return true; })()`;

check("page loads with the VoiceCore shell and BgVoice", await loaded());
const [A] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 1).map((s) => s.session_id)");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(1500);
await ev("(__fv.state.quiet = false, true)");
await ev(SPY);

// 1. Thinking, then the app goes away: the turn is handed to the shell; the page stays silent.
await ev(`(__fv.addMessage('user', 'slow reply please', null), __fv.sendText('slow reply please'), true)`);
check("1: thinking started", await waitFor("__fv.thinking.since > 0", 8000));
await ev("(__fake.calls.length = 0, __setVis('hidden'), true)");
await sleep(600);
const arm = (await ev("__bg.arms"))[0] || {};
check("1: handed over with the reply awaited", arm.awaiting === true && arm.sid === A && arm.speak === true, JSON.stringify({ ...arm, thinking: arm.thinking ? arm.thinking.length : null }));
check("1: with the thinking sound (WAV)", typeof arm.thinking === "string" && arm.thinking.startsWith("UklGR") && arm.thinking.length > 1000, String(arm.thinking).slice(0, 20));
check("1: voice and speed passed", typeof arm.voice === "string" && arm.speed > 0 && arm.rate > 0, JSON.stringify({ v: arm.voice, s: arm.speed, r: arm.rate }));
check("1: native keeps the audio (no WebKit hand-off)", (await ev("__fake.count('setOwner:false')")) === 0 && (await ev("__fake.count('background:true')")) >= 1, JSON.stringify(await ev("__fake.calls")));
check("1: the page's thinking sound is off while away", (await ev("__fv.cues.ambientPlaying")) === false);
const enter = (await clogs("bg-enter")).at(-1) || {};
check("1: bg-enter logged", enter.inflight === true && enter.thinking === true, JSON.stringify(enter));
// The reply arrives while away (the mock turn runs on): forwarded to the shell, not spoken here.
check("1: the reply's sentences reach the shell", await waitFor("__bg.fwd.filter((e) => e.type === 'sentence').length >= 3", 30000), JSON.stringify(await ev("__bg.fwd.length")));
check("1: nothing spoken by the page while away", (await ev("__enq.filter((x) => x.vis === 'hidden').length")) === 0, JSON.stringify(await ev("__enq")));
await waitFor("__bg.fwd.some((e) => e.type === 'turn_end')", 30000);
const spoken = await ev("__bg.spoken");
check("1: the shell spoke two sentences", spoken.length === 2, JSON.stringify(spoken));

// 2. Back in front: what the shell spoke is heard, never said again; the rest follows.
await ev("(__setVis('visible'), true)");
await sleep(1500);
check("2: disarmed on return", (await ev("__bg.disarms.length")) === 1);
const ret = (await clogs("bg-return")).at(-1) || {};
check("2: bg-return logged", ret.spoken === 2, JSON.stringify(ret));
const keys = await ev("JSON.parse(localStorage.getItem('fleetvoice.spoken') || '[]')");
check("2: the shell's sentences are marked spoken here", spoken.every((k) => keys.includes(k)), JSON.stringify({ spoken, keys: keys.slice(-6) }));
const enq = await ev("__enq");
const said = enq.filter((x) => x.turn != null).map((x) => `${x.turn}:${x.index}`);
check("2: never said twice", !said.some((k) => spoken.includes(k)), JSON.stringify(said));
check("2: the rest of the reply is said on return", said.length >= 1 && said.every((k) => k.startsWith(spoken[0].split(":")[0])), JSON.stringify(said));
check("2: the page's sounds are back", (await ev("__fv.state.bgArmed")) === false);

// 3. Talk-back muted: nothing to say, nothing handed over.
await ev("(__bg.arms.length = 0, __fv.state.talkMuted = true, true)");
await ev(`(__fv.sendText('two plus two'), true)`);
await sleep(300);
await ev("(__setVis('hidden'), true)");
await sleep(600);
check("3: muted: not handed over", (await ev("__bg.arms.length")) === 0);
await ev("(__setVis('visible'), true)");
await sleep(3000);
await ev("(__fv.state.talkMuted = false, true)");

// 4. Switch off: the old behavior (nothing handed over).
await ev("(localStorage.setItem('fleetvoice.bgVoice', 'off'), true)");
await ev(`(__fv.sendText('slow reply please'), true)`);
await waitFor("__fv.thinking.since > 0", 8000);
await ev("(__bg.arms.length = 0, __setVis('hidden'), true)");
await sleep(600);
check("4: switch off: not handed over", (await ev("__bg.arms.length")) === 0);
await ev("(__setVis('visible'), true)");
await ev("(localStorage.removeItem('fleetvoice.bgVoice'), true)");

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
