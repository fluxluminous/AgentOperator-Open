// Headless check: two fingers and the mic hold (holdpointers.js). The real app.js
// in mock mode, the iPhone shell faked, touches emulated at 393x852 with CDP multi-touch:
//  1. hold with finger A, scroll the transcript with finger B: it scrolls, the hold keeps
//     recording, no gesture is armed, a tap on a bubble's play button does nothing
//  2. handoff A to B on the button: one recording, one send, on B's release
//  3. handoff, then B slides up: cancel armed, measured from where B was at the handoff
//  4. a second finger touches the button and lifts while the first stays: nothing happens
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/multitouch.check.mjs        (needs Chrome and node 22)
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

const PROFILE = mkdtempSync(join(tmpdir(), "mtouch-"));
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${PROFILE}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 3, mobile: true });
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
const trPoint = () => ev(`(() => { const r = document.getElementById("transcript").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height * 0.3 }; })()`);
// Fingers: the full list of points on the glass after each change (CDP diffs them by id).
const touch = (type, pts) => cdp("Input.dispatchTouchEvent", { type, touchPoints: pts.map((p) => ({ x: p.x, y: p.y, id: p.id })) });
const talk = (on) => ev(`(window.__talk = ${on}, true)`);
const counts = () => ev("({ stt: __net.stt, sends: __net.sends.length })");
const holding = () => ev("Boolean(__fv.state.hold && !__fv.state.hold.released && __fv.state.hold.confirmed)");
const gesture = () => ev("__fv.state.hold?.gesture ?? null");
const scrollTop = () => ev(`document.getElementById("transcript").scrollTop`);
const idle = () => waitFor("!__fv.state.hold && !__fv.state.transcribing && !(__fv.state.utterancePipeline > 0)", 15000);
const clogN = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)}).length`);

// Enough transcript to scroll.
await ev(`(() => { const st = document.createElement("style"); st.textContent = "#transcript::before { content: ''; display: block; flex: none; height: 1500px; }"; document.head.append(st); const t = document.getElementById("transcript"); t.scrollTop = t.scrollHeight; return true; })()`);
await sleep(300);

// 1. Hold with A, scroll with B.
await sttSays("words while scrolling");
let c0 = await counts();
const M = await micPoint();
const a = { id: 1, x: M.x, y: M.y };
await touch("touchStart", [a]);
check("1: the hold records", await waitFor("__fv.state.hold?.confirmed", 3000));
await talk(true);
const T = await trPoint();
const s0 = await scrollTop();
const b = { id: 2, x: T.x, y: T.y };
await touch("touchStart", [a, b]);
for (let k = 1; k <= 12; k++) { await touch("touchMove", [a, { ...b, y: b.y + k * 25 }]); await sleep(30); }
await sleep(120); // a still finger: no glide
await touch("touchEnd", [{ ...b, y: b.y + 300 }]); // B lifts
await sleep(200);
const s1 = await scrollTop();
check("1: the transcript scrolled under finger B", s0 - s1 > 100, JSON.stringify({ s0, s1 }));
check("1: the hold is still recording", await holding());
check("1: no gesture armed", (await gesture()) === null, String(await gesture()));
await sleep(1000);
const s2 = await scrollTop();
check("1: his scroll position is held", Math.abs(s2 - s1) < 5, JSON.stringify({ s1, s2 }));
// A tap on a play button while holding: nothing plays.
const rb = await ev(`(() => { const t = document.getElementById("transcript").getBoundingClientRect(); const b = [...document.querySelectorAll("#transcript .replay-btn")].find((x) => { const r = x.getBoundingClientRect(); return r.top > t.top + 10 && r.bottom < t.bottom - 10 && r.width > 0; }); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
if (rb) {
  await ev(`(window.__played = 0, document.addEventListener("click", (e) => e.target.closest?.(".replay-btn") && window.__played++, false), true)`);
  await touch("touchStart", [a, { id: 3, ...rb }]);
  await sleep(60);
  await touch("touchEnd", [{ id: 3, ...rb }]);
  await sleep(300);
  check("1: a tap on a play button does nothing while holding", (await ev("window.__played")) === 0 && !(await ev("Boolean(__fv.state.replay)")), JSON.stringify(await ev("({ p: window.__played, r: Boolean(__fv.state.replay) })")));
  check("1: still recording after the tap", await holding());
} else console.log("1: (no play button in view: tap skipped)");
await talk(false);
await sleep(900);
await touch("touchEnd", []);
check("1: sent once on release", await waitFor(`__net.sends.length === ${c0.sends + 1}`, 5000));
await idle();
check("1: one message", (await said("words while scrolling")).length === 1);
await sleep(1200);

// 2. Handoff A to B on the button.
await sttSays("handed over words");
c0 = await counts();
const join0 = await clogN("hold-finger-join");
const hand0 = await clogN("hold-handoff");
await touch("touchStart", [a]);
await waitFor("__fv.state.hold?.confirmed", 3000);
await talk(true);
await sleep(500);
const b2 = { id: 4, x: a.x + 40, y: a.y + 10 };
await touch("touchStart", [a, b2]);
await sleep(150);
await touch("touchEnd", [a]); // A lifts, B stays
await sleep(400);
check("2: the hold goes on with B", await holding());
check("2: logged a join and a handoff", (await clogN("hold-finger-join")) === join0 + 1 && (await clogN("hold-handoff")) === hand0 + 1);
check("2: nothing sent at A's lift", (await counts()).sends === c0.sends && (await counts()).stt === c0.stt);
check("2: no release tail", !(await ev("Boolean(__fv.state.hold?.tail)")));
await sleep(500);
await talk(false);
await sleep(900);
await touch("touchEnd", []);
check("2: one upload, one send on B's release", await waitFor(`__net.sends.length === ${c0.sends + 1}`, 5000) && (await counts()).stt === c0.stt + 1, JSON.stringify([c0, await counts()]));
await idle();
check("2: one message", (await said("handed over words")).length === 1);
await sleep(1200);

// 3. Handoff, then B slides up: cancel, measured from B's handoff spot. B lands 80 px to the
// side: measured from A's press, that alone would arm the sideways send.
await sttSays("never sent words");
c0 = await counts();
await touch("touchStart", [a]);
await waitFor("__fv.state.hold?.confirmed", 3000);
await talk(true);
const b3 = { id: 5, x: a.x + 80, y: a.y };
await touch("touchStart", [a, b3]);
await sleep(100);
await touch("touchEnd", [a]);
await touch("touchMove", [{ ...b3, y: b3.y - 2 }]);
await sleep(100);
check("3: the handoff itself arms nothing", (await gesture()) === null, String(await gesture()));
for (let k = 1; k <= 8; k++) { await touch("touchMove", [{ ...b3, y: b3.y - k * 10 }]); await sleep(16); }
check("3: B's slide up arms cancel", (await gesture()) === "cancel", String(await gesture()));
await talk(false);
await touch("touchEnd", []);
await idle();
await sleep(800);
check("3: cancelled, nothing sent", (await counts()).sends === c0.sends && (await said("never sent words")).length === 0, JSON.stringify([c0, await counts()]));
await sleep(1200);

// 4. A second finger touches the button and lifts while the first stays.
await sttSays("first finger words");
c0 = await counts();
await touch("touchStart", [a]);
await waitFor("__fv.state.hold?.confirmed", 3000);
await talk(true);
await sleep(300);
const b4 = { id: 6, x: a.x + 30, y: a.y };
await touch("touchStart", [a, b4]);
await sleep(100);
await touch("touchEnd", [b4]);
await sleep(300);
check("4: nothing happens (still recording, no gesture)", (await holding()) && (await gesture()) === null);
await talk(false);
await sleep(900);
await touch("touchEnd", []);
check("4: one send on A's release", await waitFor(`__net.sends.length === ${c0.sends + 1}`, 5000));
await idle();

check("no page errors", errors.length === 0, errors.join(" | "));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
