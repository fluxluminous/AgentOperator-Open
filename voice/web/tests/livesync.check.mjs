// Headless check (2026-11-11, background audio): a page reloaded during a live conversation
// adopts the shell's state, so a hide keeps native audio (no WebKit hand-off, which let iOS
// freeze the page: the thinking sound and the reply stopped). Also: a reload while hidden
// boots hidden and keeps; nothing live hands off as before; an update reload waits for the
// return. Real app.js in mock mode, a faked VoiceCore shell, muted, no real microphone.
//   node web/tests/livesync.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("livesync")}`,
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


// A VoiceCore shell as on his phone (builds 2611111238 / 2611111351): configure, conversation,
// status().live (a boolean). The shell outlives a page reload, so its conversation state and
// the app's visibility are kept in storage across reloads.
const FAKE = `(() => {
  // The page only: injected scripts run in every frame, and the usage sheet's sandboxed frame
  // (index.html tokenPageFrame since Dec 9, no allow-same-origin) throws on sessionStorage.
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
  window.fvNative = { capture: { native: true, version: 3, background: true, core: true } };
})();`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const loaded = () => waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 20000);
const reload = async () => { await ev("(window.__old = 1, location.reload(), true)"); await sleep(300); return loaded(); };

check("page loads with the VoiceCore shell", await loaded());
// 1. A conversation is live in the shell (as before a deploy reload); the page never got a
//    "conversation" event. Reload, then hide: native keeps the audio (no WebKit hand-off).
await ev("(localStorage.setItem('__fakeLive', '1'), true)");
check("1: reloaded mid-conversation", await reload());
check("1: the page adopted the live conversation", await waitFor("(window.__clogData || []).some((e) => e.ev === 'native-conversation-sync' && e.live === true)", 5000));
await sleep(1500);
await ev("(__fake.calls.length = 0, __setVis('hidden'), true)");
await sleep(1500);
check("1: hidden: kept, not handed to WebKit", (await ev("__fake.count('background:true')")) >= 1 && (await ev("__fake.count('setOwner:false')")) === 0, JSON.stringify(await ev("__fake.calls")));
await ev("(__setVis('visible'), true)");
await sleep(1500);

// 2. A reload while hidden (a deploy reload in the background): the new page boots hidden and keeps.
await ev("(sessionStorage.setItem('__fakeVis', 'hidden'), true)");
check("2: reloaded while hidden", await reload());
await sleep(2500);
const boot = (await clogs("app-lifecycle")).find((e) => e.state === "boot") || {};
check("2: booted hidden", boot.visible === "hidden", JSON.stringify(boot));
check("2: kept, never handed to WebKit", (await ev("__fake.count('background:true')")) >= 1 && (await ev("__fake.count('setOwner:false')")) === 0, JSON.stringify(await ev("__fake.calls")));
await ev("(__setVis('visible'), true)");
await sleep(1500);

// 3. No live conversation: idle Off hides as before (hand-off, no mic in the background).
await ev("(localStorage.setItem('__fakeLive', '0'), true)");
check("3: reloaded, nothing live", await reload());
await sleep(2500);
await ev("(__fake.calls.length = 0, __setVis('hidden'), true)");
await sleep(1500);
check("3: hand-off to WebKit as before", (await ev("__fake.count('setOwner:false')")) === 1 && (await ev("__fake.count('background:true')")) === 0, JSON.stringify(await ev("__fake.calls")));

// 4. An update reload asked while hidden waits for the return.
await ev("(window.__marker = 1, __fv.reloadNow('bridge'), true)");
await sleep(6000);
check("4: no reload while hidden", (await ev("window.__marker === 1")) === true);
await ev("(__setVis('visible'), true)");
let reloaded = false;
for (let i = 0; i < 100 && !reloaded; i++) {
  await sleep(150);
  try { reloaded = (await ev("window.__marker === undefined")) === true; } catch {}
}
check("4: reloads once back in front", reloaded);

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
