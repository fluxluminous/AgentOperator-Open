// Headless check: typing lets go of the mic (typingmic.js: while typing, the app
// releases the microphone so Apple's built-in dictation stays easy to use). On the real app.js in mock mode, phone-sized, with the iPhone shell
// faked (VoiceCore with AgentAudio.typing; then an older VoiceCore shell without it):
//  1. Waiting for Hey: focus -> typing sent once, the page's capture stops, wake listening off,
//     the button says so; blur -> typing off sent, capture back, Waiting for Hey again
//  2. Hands-free: focus -> released; blur -> hands-free again (it was on)
//  3. Waiting for Hey: focus, then a press (hold) while focused -> the mic comes back for it
//  4. Mic off: focus -> typing sent (the shell's held call I/O lets go); blur -> still Mic off
//  5. The shell ends typing by itself (Push to Talk): the page restores at once
//  6. A focus while a hold is still finishing waits for it (the capture is not cut)
//  7. An older VoiceCore shell (no typing call): page-level release (capture stop and the
//     conversation ended), restored on blur
// Muted, no real microphone, closes what it starts.
//   node web/tests/typingmic.check.mjs        (needs Chrome and node 22)
import { spawn } from "node:child_process";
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

const mock = await startMock(root, PORT);
const PROFILE = mkdtempSync(join(tmpdir(), "typingmic-"));
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${PROFILE}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  try { rmSync(PROFILE, { recursive: true, force: true }); } catch {} // about 190 MB per run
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

// The fake VoiceCore shell. typing({on}) answers like AgentAudio.typing; the engine model:
// frames flow while capture is wanted. `TYPING` false: an older VoiceCore shell.
const fake = (typing) => `(() => {
  try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}
  // A phone: no fine pointer that hovers.
  const mm = window.matchMedia.bind(window);
  window.matchMedia = (q) => (/hover: hover/.test(q) ? { matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} } : mm(q));
  const L = {}, calls = [];
  const F = (window.__fake = { calls, frames: false, typing: false, amp: 300,
    count: (m) => calls.filter((c) => c === m || c.startsWith(m + ":")).length,
    fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  let seq = 0;
  const pcm = () => { const b = new Uint8Array(1024); for (let i = 0; i < 512; i++) { const v = Math.round((Math.random() - 0.5) * F.amp); b[2*i] = v & 255; b[2*i+1] = (v >> 8) & 255; } let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  setInterval(() => { if (F.frames) for (let k = 0; k < 3; k++) F.fire("frames", { pcm: pcm(), seq: ++seq, t: Date.now(), n: 512 }); }, 96);
  const ok = (v = {}) => Promise.resolve(v);
  const P = {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    configure: (o) => (calls.push("configure:" + JSON.stringify(o)), ok({ core: "voicecore", idle: "pause", headset: "hfp", live: 10 })),
    conversation: ({ live, why }) => (calls.push("conversation:" + live + ":" + why), ok({ live })),
    captureStart: () => {
      calls.push("captureStart");
      if (F.typing) { F.typing = false; setTimeout(() => F.fire("state", { type: "typing", on: false, why: "capture start" }), 0); }
      return new Promise((r) => setTimeout(() => { F.frames = true; r({ sampleRate: 16000, input: "MicrophoneBuiltIn" }); }, 40));
    },
    captureStop: ({ why } = {}) => (calls.push("captureStop:" + why), F.frames = false, ok()),
    restart: () => (calls.push("restart"), ok({ running: true })),
    resume: () => (calls.push("resume"), ok({ rebuilt: [] })),
    status: () => ok({ running: F.frames }),
    background: ({ keep }) => ok({ keep }), backlog: () => ok({ frames: [], more: false, dropped: 0 }),
    setOwner: ({ native }) => (calls.push("setOwner:" + native), ok()),
    load: () => ok({ duration: 1 }), play: () => ok({ duration: 1 }), pause: () => ok({ time: 0 }), stop: () => ok(),
    seek: () => ok(), setRate: () => ok(), setVolume: () => ok(), position: () => ok({ time: 0 }),
  };
  if (${typing}) P.typing = ({ on, why }) => { calls.push("typing:" + on + ":" + why); F.typing = on; return ok({ typing: on, engine: on ? "none" : "duplex", live: true }); };
  window.Capacitor = { Plugins: { AgentAudio: P } };
  window.fvNative = { capture: { native: true, version: 3, background: true, core: true, typing: ${typing}, frameSamples: 512, sampleRate: 16000 } };
})();`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Emulation.setFocusEmulationEnabled", { enabled: true }); // focus events without a focused window
let script = (await cdp("Page.addScriptToEvaluateOnNewDocument", { source: fake(true) })).result?.identifier;

const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const focus = () => ev(`(document.getElementById("typeInput").focus(), true)`);
const blur = () => ev(`(document.getElementById("typeInput").blur(), true)`);
const label = () => ev(`document.getElementById("micLabel").textContent`);
const reset = () => ev("(__fake.calls.length = 0, true)");
const calls = () => ev("__fake.calls.slice()");
const count = (m) => ev(`__fake.count(${JSON.stringify(m)})`);
const center = () => ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const touch = (type, p) => cdp("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [p] });

async function boot() {
  await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
  check("page loads with the fake shell", await waitFor("!!window.__fv && !!window.__fvTyping && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000));
  const [A] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 1).map((s) => s.session_id)");
  await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
  await ev("__fv.enterStandby('test').then(() => true, () => true)");
  return waitFor("__fv.state.micOn && __fv.state.standby && __fake.frames && __fv.vad.running", 15000);
}

check("Waiting for Hey with a warm native mic", await boot());

// 1. Waiting for Hey: focus releases, blur restores.
await reset();
await focus();
check("1: typing sent once", await waitFor("__fake.count('typing:true') === 1", 3000), JSON.stringify(await calls()));
await sleep(500);
check("1: still once after a moment", (await count("typing:true")) === 1);
check("1: the page's capture stopped", (await count("captureStop")) >= 1 && !(await ev("__fake.frames")), JSON.stringify(await calls()));
check("1: wake listening off", (await ev("!__fv.state.micOn && !__fv.vad.running")) === true);
check("1: the button says the mic is released", /^Typing: mic released/.test(await label()), await label());
check("1: Waiting for Hey is kept as the mode", (await ev("__fv.state.standby && !__fv.state.voiceOff")) === true);
await reset();
await blur();
check("1: blur: typing off sent", await waitFor("__fake.count('typing:false') === 1", 3000), JSON.stringify(await calls()));
check("1: blur: Waiting for Hey again with frames", await waitFor("__fv.state.micOn && __fv.state.standby && __fake.frames && __fv.vad.running", 8000));
const order = await calls();
check("1: typing off reaches the shell before the capture start", order.indexOf("typing:false:blur") >= 0 && order.indexOf("typing:false:blur") < order.indexOf("captureStart"), JSON.stringify(order));
check("1: no restarts asked", (await count("restart")) === 0, JSON.stringify(order));

// 2. Hands-free: back to hands-free on blur.
await ev("__fv.enterHandsFree('test').then(() => true, () => true)");
check("2: hands-free on", await waitFor("__fv.state.micOn && !__fv.state.standby", 8000));
await reset();
await focus();
check("2: released", await waitFor("__fake.count('typing:true') === 1 && !__fv.state.micOn && !__fake.frames", 3000), JSON.stringify(await calls()));
check("2: label says hands-free comes back", /Hands-free comes back/.test(await ev(`document.getElementById("micSub").textContent`)));
await blur();
check("2: blur: hands-free again", await waitFor("__fv.state.micOn && !__fv.state.standby && __fake.frames", 8000));
await ev("__fv.enterStandby('test').then(() => true, () => true)");
await waitFor("__fv.state.micOn && __fv.state.standby", 5000);

// 3. A press while focused takes the mic back (the keyboard may stay).
await focus();
await waitFor("__fake.count('typing:true') >= 1 && !__fake.frames", 3000);
await reset();
const p = await center();
await touch("touchStart", p);
await sleep(900);
check("3: press while typing: the mic is back for the hold", await waitFor("__fake.frames", 3000), JSON.stringify(await calls()));
const why3 = (await clogs("typing-mic")).filter((e) => e.on === false).at(-1)?.why;
check(`3: typing ended by the press (or the button taking focus): ${why3}`, why3 === "press" || why3 === "blur", String(why3));
check("3: typing off told to the shell", (await count("typing:false")) >= 1, JSON.stringify(await calls()));
await touch("touchEnd");
check("3: after the hold: Waiting for Hey again", await waitFor("__fv.state.micOn && __fv.state.standby && !__fv.state.hold", 10000));
await blur();
await sleep(300);

// 4. Mic off: the shell is told (its held I/O lets go); blur leaves Mic off.
await ev("__fv.voiceOff('test').then(() => true, () => true)");
await waitFor("__fv.state.voiceOff && !__fake.frames", 5000);
await reset();
await focus();
check("4: Mic off: typing sent", await waitFor("__fake.count('typing:true') === 1", 3000), JSON.stringify(await calls()));
await blur();
check("4: blur: typing off sent", await waitFor("__fake.count('typing:false') === 1", 3000));
await sleep(600);
check("4: still Mic off, no capture", (await ev("__fv.state.voiceOff && !__fv.state.micOn")) === true && (await count("captureStart")) === 0, JSON.stringify(await calls()));
await ev("(__fv.voiceOn('test'), true)");
await waitFor("__fv.state.micOn && __fv.state.standby && __fake.frames", 8000);

// 5. The shell ends it (Push to Talk).
await focus();
await waitFor("__fake.count('typing:true') >= 1 && !__fake.frames", 3000);
await reset();
await ev(`(__fake.typing = false, __fake.fire("state", { type: "typing", on: false, why: "push to talk" }), true)`);
check("5: the shell ended it: Waiting for Hey again", await waitFor("__fv.state.micOn && __fv.state.standby && __fake.frames", 8000));
check("5: the page does not echo typing off", (await count("typing:false")) === 0, JSON.stringify(await calls()));
await blur();
await sleep(300);

// 6. A focus while a hold is finishing waits for it.
await reset();
await touch("touchStart", await center());
await sleep(800);
await focus(); // as the swipe "into the text field" does
await sleep(400);
check("6: hold in progress: typing waits", (await count("typing:true")) === 0 && (await ev("__fake.frames")) === true, JSON.stringify(await calls()));
await touch("touchEnd");
check("6: after the hold: typing begins", await waitFor("__fake.count('typing:true') === 1 && !__fake.frames", 15000), JSON.stringify(await calls()));
await blur();
await waitFor("__fv.state.micOn && __fake.frames", 8000);

// 7. An older VoiceCore shell (no typing call): page-level release, restored on blur.
await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier: script });
script = (await cdp("Page.addScriptToEvaluateOnNewDocument", { source: fake(false) })).result?.identifier;
check("7: old shell: Waiting for Hey", await boot());
await reset();
await focus();
check("7: old shell: capture stopped, conversation ended, no typing call", await waitFor("!__fake.frames && __fake.count('conversation:false') === 1", 4000) && (await count("typing")) === 0, JSON.stringify(await calls()));
check("7: old shell: wake listening off", (await ev("!__fv.state.micOn")) === true);
await blur();
check("7: old shell: blur restores", await waitFor("__fv.state.micOn && __fv.state.standby && __fake.frames", 8000), JSON.stringify(await calls()));

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
console.log(fails ? `${fails} failed` : "all passed");
chrome.kill();
mock.kill();
await sleep(800); // Chrome lets go of its profile
process.exit(fails ? 1 : 0);
