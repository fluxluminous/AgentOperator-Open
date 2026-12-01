// Headless check: a talk press never sends words said before it (a conversation near the phone
// was sent by a later press). The real app.js in mock mode, the
// iPhone shell faked, speech frames scripted (presstake.js):
//  1. Waiting for Hey, talking for 3 s, then a button hold of 1 s: the clip is the hold's 1 s only,
//     one message goes, and the open clip's own end sends nothing more
//  2. the same with the on-screen mic button
//  3. unchanged: hands-free, talking for 2 s, then a hold: the hold continues the same utterance
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/prepress.check.mjs        (needs Chrome and node 22)
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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

const PROFILE = mkdtempSync(join(tmpdir(), "prepress-"));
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
  // A phone that has used the mic before (a first launch starts in Mic off and asks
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
const micPoint = () => ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const talk = (on) => ev(`(window.__talk = ${on}, true)`);
const releases = () => ev(`(window.__clogData || []).filter((e) => e.ev === "hold-release")`);
const clogN = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)}).length`);
const lastClog = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)}).slice(-1)[0] || null`);
const sends = () => ev("__net.sends.length");
const idle = () => waitFor("!__fv.state.hold && !__fv.state.transcribing && !(__fv.state.utterancePipeline > 0)", 15000);

/** Talk for beforeMs with a detector clip open, then hold for holdMs (talking on), release. */
async function talkThenHold({ beforeMs, holdMs, by = "button" }) {
  const r0 = (await releases()).length;
  await talk(true);
  check(`${by}: a detector clip is open`, await ev("__fv.openSeg()"));
  await sleep(beforeMs);
  let P = null;
  // The audio the hold holds at the moment of its press: what came from before it.
  let atPressMs = null;
  if (by === "button") atPressMs = await ev("(__fv.buttonTalkBegin(), (__fv.state.hold?.frames.length ?? -1) * 32)");
  else {
    P = await micPoint();
    await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: P.x, y: P.y }] });
    atPressMs = await ev("(__fv.state.hold?.frames.length ?? -1) * 32");
  }
  await waitFor("__fv.state.hold?.confirmed", 3000);
  await sleep(holdMs);
  await talk(false); // quiet at the lift: no grace tail (releasetail.js)
  if (by === "button") await ev(`(__fv.buttonTalkEnd("send"), true)`);
  else await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await waitFor(`(window.__clogData || []).filter((e) => e.ev === "hold-release").length > ${r0}`, 8000);
  await ev("(__fv.closeSeg(), true)"); // the detector's own end of the clip that was open
  await idle();
  await sleep(800);
  const rel = (await releases()).slice(-1)[0] || {};
  rel.atPressMs = atPressMs;
  return rel;
}

// 1. Waiting for Hey, a button hold in the middle of talk.
await ev("__fv.enterStandby('test').then(() => true, () => true)");
check("1: Waiting for Hey", await waitFor("__fv.state.standby && __fv.state.micOn && !__fv.state.dict", 8000));
await sttSays("only the pressed words");
let s0 = await sends();
let rel = await talkThenHold({ beforeMs: 3000, holdMs: 1000, by: "button" });
check("1: the clip is the hold's audio only", rel.clipSec > 0.5 && rel.atPressMs >= 0 && rel.atPressMs <= 200, JSON.stringify(rel));
const skip = await lastClog("press-skips-before");
check("1: the words before the press were skipped, and logged", skip && skip.ms >= 2500, JSON.stringify(skip));
check("1: one message went", (await sends()) === s0 + 1, `${(await sends()) - s0}`);
check("1: it is the pressed words", (await said("only the pressed words")).length === 1);

// 2. The same with the on-screen mic button.
await sttSays("screen pressed words");
s0 = await sends();
const k0 = await clogN("press-skips-before");
rel = await talkThenHold({ beforeMs: 3000, holdMs: 1200, by: "screen" });
check("2: the clip is the hold's audio only", rel.clipSec > 0.5 && rel.atPressMs >= 0 && rel.atPressMs <= 200, JSON.stringify(rel));
check("2: logged as skipped", (await clogN("press-skips-before")) === k0 + 1);
check("2: one message went", (await sends()) === s0 + 1, `${(await sends()) - s0}`);

// 3. Hands-free: a hold continues the utterance already being sent (by design, unchanged).
await sttSays("hands free continued");
await ev("__fv.enterHandsFree('test').then(() => true, () => true)");
check("3: hands-free on", await waitFor("__fv.state.micOn && !__fv.state.standby", 8000));
const k1 = await clogN("press-skips-before");
rel = await talkThenHold({ beforeMs: 2000, holdMs: 1000, by: "button" });
check("3: the hold kept the utterance before it", rel.atPressMs >= 1500, JSON.stringify(rel));
check("3: nothing logged as skipped", (await clogN("press-skips-before")) === k1);
await ev("__fv.enterStandby('test').then(() => true, () => true)");

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
