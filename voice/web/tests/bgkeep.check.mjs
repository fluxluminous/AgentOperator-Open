// Headless check: a live native mic is kept through the background (2026-11-10 21:40: a
// hands-free sentence cut by an app switch). The iPhone shell is faked as a background-
// capable one (fvNative.capture.background, AgentAudio background/backlog). On the real
// app.js in mock mode:
//  1. hands-free, mid-utterance, hidden: kept (no hand-off, nothing cut); the page, frozen
//     while hidden, drains the frames it missed on return; the detector takes all of them;
//     the resume code leaves the mic alone; the utterance is still the same one
//  2. Off with nothing being said, hidden: the old hand-off (no mic in the background)
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/bgkeep.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("bgkeep")}`,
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

// The fake shell (version 2: background capture). As AgentAudio.swift: background({keep})
// keeps capture running while hidden (frames keep coming; a frozen page is simulated by
// dropping them, then backlog() returns them), setOwner(false) tears the engine down.
const FAKE = `(() => {
  // A phone that has used the mic before (2026-11-11: a first launch is Mic off).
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
  const F = (window.__fake = { calls, frames: false, wanted: false, keep: false, frozen: false, kept: [], amp: 2000,
    count: (m) => calls.filter((c) => c === m).length,
    fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  let seq = 0;
  const pcm = () => { const b = new Uint8Array(1024); for (let i = 0; i < 512; i++) { const v = Math.round((Math.random() - 0.5) * F.amp); b[2*i] = v & 255; b[2*i+1] = (v >> 8) & 255; } let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  setInterval(() => {
    if (!F.frames) return;
    for (let k = 0; k < 3; k++) {
      const e = { pcm: pcm(), seq: ++seq, t: Date.now(), n: 512 };
      if (F.keep) F.kept.push(e);
      if (!(F.frozen && vis !== "visible")) F.fire("frames", e);
    }
  }, 96);
  const ok = (v = {}) => Promise.resolve(v);
  window.Capacitor = { Plugins: { AgentAudio: {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    captureStart: () => (calls.push("captureStart"), new Promise((r) => setTimeout(() => { F.frames = F.wanted = true; r({ sampleRate: 16000, input: "MicrophoneBuiltIn" }); }, 50))),
    captureStop: () => (calls.push("captureStop"), F.frames = F.wanted = false, ok()),
    restart: () => (calls.push("restart"), F.frames = true, ok({ running: true })),
    resume: () => (calls.push("resume"), ok({ rebuilt: [] })),
    status: () => (calls.push("status"), ok({ running: F.frames })),
    background: ({ keep }) => { calls.push("background:" + keep); if (keep && !F.keep) F.kept = []; F.keep = keep; if (!keep) F.kept = []; return ok({ keep }); },
    backlog: ({ after }) => { calls.push("backlog"); const all = F.kept.filter((e) => e.seq > after); return ok({ frames: all.slice(0, 100), more: all.length > 100, dropped: 0 }); },
    setOwner: ({ native }) => {
      calls.push("setOwner:" + native);
      if (!native && F.frames) { F.frames = false; F.keep = false; setTimeout(() => F.fire("state", { type: "captureStopped", why: "background" }), 30); }
      if (native && F.wanted && !F.frames) { F.frames = true; F.fire("state", { type: "captureStarted", why: "foreground" }); }
      return ok();
    },
    load: () => ok({ duration: 1 }), play: () => ok({ duration: 1 }), pause: () => ok({ time: 0 }), stop: () => ok(),
    seek: () => ok(), setRate: () => ok(), setVolume: () => ok(), position: () => ok({ time: 0 }),
  } } };
  window.fvNative = { capture: { native: true, version: 2, background: true } };
})();`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });

check("page loads with the fake shell", await waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000));
check("the warm mic captures", await waitFor("__fake.frames && __fv.vad.running", 20000));
const [A] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 1).map((s) => s.session_id)");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const backInFront = async () => { await ev("(__setVis('visible'), true)"); await waitFor("__fake.frames", 5000); await sleep(800); };

// 1. Hands-free, mid-utterance, the app goes to the background: nothing is cut, capture
//    goes on, the page (frozen: it gets no live frames) drains them on return.
await ev("__fv.enterHandsFree('test').then(() => true, () => true)"); // only on purpose since 2026-11-11
check("1: hands-free on", await waitFor("__fv.state.micOn", 8000));
await ev("(__fv.openSeg() && __fv.segFrames(1500), true)");
const uid = await ev("__fv.state.seg?.uid || null");
const fc0 = await ev("__fv.state.frameCount");
await ev("(__fake.frozen = true, __fake.calls.length = 0, __setVis('hidden'), true)");
await sleep(3500);
check("1: kept, not handed to WebKit", (await ev("__fake.count('background:true')")) >= 1 && (await ev("__fake.count('setOwner:false')")) === 0, JSON.stringify(await ev("__fake.calls")));
check("1: nothing cut", (await clogs("cut-kept")).length === 0);
check("1: the utterance is still open", (await ev("__fv.state.seg?.uid || null")) === uid);
const keptN = await ev("__fake.kept.length");
await ev("(__fake.frozen = false, true)");
await backInFront();
const r = (await clogs("native-bg-return")).at(-1) || {};
check("1: drained what the frozen page missed", r.survived === true && r.drained >= keptN - 3 && keptN > 60, JSON.stringify({ r, keptN }));
check("1: the detector took every frame", (await ev("__fv.state.frameCount")) - fc0 >= keptN, JSON.stringify({ got: (await ev("__fv.state.frameCount")) - fc0, keptN }));
check("1: resume left the mic alone", (await ev("__fake.count('restart')")) === 0 && (await ev("__fake.count('captureStop')")) === 0, JSON.stringify(await ev("__fake.calls")));
check("1: keep released on return", (await ev("__fake.count('background:false')")) === 1);
check("1: still the same utterance after the return", (await ev("__fv.state.seg?.uid || null")) === uid);

// 2. Off with nothing being said: hidden hands off as before (no mic in the background).
await ev("__fv.enterStandby('test').then(() => true, () => true)");
await ev("(__fv.state.seg && (__fv.state.seg = null), true)");
await sleep(500);
await ev("(__fake.calls.length = 0, __setVis('hidden'), true)");
await sleep(500);
check("2: idle Off: hand-off to WebKit, no keep", (await ev("__fake.count('setOwner:false')")) === 1 && (await ev("__fake.count('background:true')")) === 0, JSON.stringify(await ev("__fake.calls")));
await backInFront();

// 3. A Bluetooth button holds to talk and he switches apps mid-sentence (2026-11-22 ~2:35 PM,
//    [the owner's words, omitted]): the button
//    still holds, so the recording goes on (kept capture) and its release sends it whole.
await fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text: "it is currently on version three" }) });
await ev("(__fv.buttonTalkBegin(), true)");
check("3: the button holds", await waitFor("__fv.state.hold?.confirmed && __fv.state.hold.button", 3000));
await sleep(800);
await ev("(__fake.calls.length = 0, window.dispatchEvent(new Event('blur')), __setVis('hidden'), true)");
await sleep(1500);
check("3: nothing cut", (await clogs("cut-kept")).length === 0, JSON.stringify(await clogs("cut-kept")));
check("3: still recording", await ev("Boolean(__fv.state.hold && !__fv.state.hold.released)"));
check("3: capture kept, not handed to WebKit", (await ev("__fake.count('background:true')")) >= 1 && (await ev("__fake.count('setOwner:false')")) === 0, JSON.stringify(await ev("__fake.calls")));
await ev("(__fv.buttonTalkEnd('send'), true)");
const sent3 = async () => (await (await fetch(`${BASE}/api/sessions/${A}/transcript`)).json()).filter((m) => m.role === "user" && String(m.text).includes("currently on version three")).map((m) => m.text);
for (const t0 = Date.now(); Date.now() - t0 < 15000 && !(await sent3()).length; ) await sleep(200);
const s3 = await sent3();
check("3: the release sends it whole, not marked cut off", s3.length === 1 && !s3[0].includes("cut off"), JSON.stringify(s3));
await backInFront();

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
