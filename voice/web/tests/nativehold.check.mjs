// Headless check: a Bluetooth button hold begun with the page away (locked, another app) is the
// app's own recording (nativehold.js). Opened with the button still down, the page
// shows it as a button hold and a finger's slides decide it, as on any hold. The real app.js in
// mock mode; the iPhone shell, ButtonLink and the app's recordings (PushToTalk) faked:
//  1. begun locked, opened, slide up: the app discards it, the cancel cue, nothing sent; the
//     button's release after it sends nothing; the next press works as usual
//  2. begun in another app, opened, slide down: the words go to the text field, nothing sent
//  3. slide sideways: one silent send (confirm only)
//  4. a slide short of the threshold arms nothing: the talk goes on, the release sends it once
//  5. the button let go while the finger still has up armed: the clip waits for the finger, dropped
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/nativehold.check.mjs        (needs Chrome and node 22)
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

const PROFILE = mkdtempSync(join(tmpdir(), "nativehold-"));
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
  // A fake native ButtonLink: one Pryme-like device (buttonmap.js), as buttons.check.mjs.
  const BL = {}, maps = [];
  window.__btn = { maps, fire: (button, phase) => (BL.button || []).forEach((f) => f({ device: "dev1", button, phase, t: Date.now() })) };
  window.Capacitor.Plugins.ButtonLink = {
    addListener: (n, f) => ((BL[n] ||= []).push(f), ok()),
    status: () => ok({ supported: true, devices: [{ id: "dev1", name: "PTT-M-Zello", connected: true, confidence: "guessed",
      buttons: [{ key: "ptt", label: "Talk", main: true }, { key: "ch_up", label: "Channel up" }, { key: "ch_down", label: "Channel down" }] }] }),
    setMap: (m) => (maps.push(m), ok()),
  };
  // The app's own recordings (PushToTalk.pending/claim/done/release) and its dictation act
  // (ButtonLink.dictation), as PushToTalkLink.swift and NativeDictation.act do them.
  const PL = {};
  const PT = (window.__ptt = { items: [], calls: [], fire: (d) => (PL.ptt || []).forEach((f) => f(d)) });
  PT.pcm = () => { const n = 24000, b = new Uint8Array(n * 2); for (let i = 0; i < n; i++) { const v = Math.round(Math.sin(i / 7) * 6000 + (Math.random() - 0.5) * 2000); b[2*i] = v & 255; b[2*i+1] = (v >> 8) & 255; } let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  PT.begin = (uid, sid) => { PT.items.push({ uid, sid, name: "", state: "recording", source: "ble", created: Date.now(), ms: 0 }); PT.fire({ type: "begin", uid, source: "ble", sid }); };
  // The button's release in the app: a recording still open is recorded and offered to the page.
  PT.end = (quiet = false) => { const it = PT.items.find((x) => x.state === "recording"); if (!it) return "nothing"; it.state = "recorded"; it.ms = 1500; if (quiet) it.quiet = true; PT.fire({ type: "offer", uid: it.uid, sid: it.sid, ms: 1500 }); return "own"; };
  window.Capacitor.Plugins.PushToTalk = {
    addListener: (n, f) => ((PL[n] ||= []).push(f), ok()),
    status: () => ok({ supported: true, enabled: true, joined: true, auto: true, state: "joined" }),
    hello: () => ok({}),
    setTarget: () => ok({}),
    pending: () => ok({ items: PT.items.map((x) => ({ ...x })) }),
    claim: ({ uid }) => { PT.calls.push(["claim", uid]); const it = PT.items.find((x) => x.uid === uid); if (!it || it.state === "recording") return ok({ ok: false }); it.state = "claimed"; return ok({ ok: true, uid, ms: 1500, pcm: PT.pcm(), quiet: Boolean(it.quiet), source: "ble" }); },
    done: ({ uid, outcome }) => (PT.calls.push(["done", uid, outcome]), (PT.items = PT.items.filter((x) => x.uid !== uid)), ok()),
    release: ({ uid }) => (PT.calls.push(["release", uid]), ok()),
  };
  window.Capacitor.Plugins.ButtonLink.dictation = ({ do: kind }) => {
    PT.calls.push(["dictation", kind]);
    const it = PT.items.find((x) => x.state === "recording");
    if (!it) return ok({ acted: "nothing" });
    if (kind === "cancel") { PT.items = PT.items.filter((x) => x !== it); PT.fire({ type: "discarded", uid: it.uid }); return ok({ acted: "own" }); }
    if (kind === "text") return ok({ acted: "cannot" });
    return ok({ acted: PT.end(kind === "quiet") });
  };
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

// ---- a button talk the app records, shown on screen ----
const fire = (button, phase) => ev(`(__btn.fire(${JSON.stringify(button)}, ${JSON.stringify(phase)}), true)`);
const micData = () => ev(`(() => { const b = document.getElementById("micBtn"); return { held: b.dataset.held, gesture: b.dataset.gesture, label: document.getElementById("micLabel").textContent, sub: document.getElementById("micSub")?.textContent || "" }; })()`);
const M = await micPoint();
const f = (id, dx = 0, dy = 0) => ({ id, x: M.x + dx, y: M.y + dy });
const settle = async () => { await idle(); await sleep(1200); };
const shown = () => waitFor("Boolean(__fv.state.hold?.native && !__fv.state.hold.released)", 4000);
const pcalls = (k) => ev(`__ptt.calls.filter((c) => c[0] === ${JSON.stringify(k)}).map((c) => c.slice(1))`);
const chimes = (n) => ev(`__chimes.filter((c) => c.n === ${JSON.stringify(n)}).length`);
const away = async (uid) => {
  await ev(`(__setVis("hidden"), true)`);
  await sleep(200);
  await ev(`(__ptt.begin(${JSON.stringify(uid)}, ${JSON.stringify(A)}), true)`);
  await sleep(300);
  check(`${uid}: nothing shown while away`, !(await ev("Boolean(__fv.state.hold)")));
  await ev(`(__setVis("visible"), true)`);
  check(`${uid}: opened with the button down, the talk shows as a button hold`, await shown());
  const d = await micData();
  check(`${uid}: the same look as a button hold`, d.held === "true" && d.label === "Holding", JSON.stringify(d));
};
const slide = async (id, dx, dy) => {
  await touch("touchStart", [f(id)]);
  await sleep(120);
  for (let k = 1; k <= 6; k++) { await touch("touchMove", [f(id, (dx * k) / 6, (dy * k) / 6)]); await sleep(20); }
};

// 1. Begun locked, opened, slide up: cancelled.
let c0 = await counts();
const cancel0 = await chimes("cancel");
await away("lock1");
await slide(1, 0, -90);
check("1: up arms cancel", (await gesture()) === "cancel");
await touch("touchEnd", []);
check("1: the app is told to discard it", await waitFor(`__ptt.calls.some((c) => c[0] === "dictation" && c[1] === "cancel")`, 3000));
check("1: the hold is gone", await waitFor("!__fv.state.hold", 2000));
check("1: the cancel cue, as a swipe up", (await chimes("cancel")) === cancel0 + 1);
await ev(`(__ptt.end(), true)`); // the button's release in the app afterwards: nothing open
await sleep(2500);
let n = await counts();
check("1: nothing sent, nothing transcribed", n.sends === c0.sends && n.stt === c0.stt, JSON.stringify([c0, n]));
check("1: not shown again", !(await ev("Boolean(__fv.state.hold)")));
// The next press works as usual (the page awake: the button records in the page).
await sttSays("next press words");
c0 = await counts();
await fire("ptt", "down");
check("1: the next press records in the page", await waitFor("__fv.state.hold?.confirmed && !__fv.state.hold.released && !__fv.state.hold.native", 3000));
await talk(true);
await sleep(900);
await talk(false);
await sleep(300);
await fire("ptt", "up");
check("1: and sends once", await waitFor(`__net.sends.length === ${c0.sends + 1}`, 8000), JSON.stringify([c0, await counts()]));
await settle();

// 2. Begun in another app, opened, slide down: to the text field.
await sttSays("native down words");
c0 = await counts();
await ev(`(document.getElementById("typeInput").value = "", true)`);
await away("app2");
await slide(2, 0, 90);
check("2: down arms text", (await gesture()) === "text");
await touch("touchEnd", []);
check("2: the words go to the text field", await waitFor(`/native down words/.test(document.getElementById("typeInput").value)`, 8000), await ev(`document.getElementById("typeInput").value`));
await sleep(800);
n = await counts();
check("2: nothing sent", n.sends === c0.sends, JSON.stringify([c0, n]));
check("2: the app forgot the clip", (await pcalls("done")).some((x) => x[0] === "app2"));
await ev(`(document.getElementById("typeInput").value = "", document.getElementById("typeInput").blur(), true)`);
await settle();

// 3. Slide sideways: sent silently.
await sttSays("native side words");
c0 = await counts();
await away("side3");
await slide(3, 110, 0);
check("3: sideways arms quiet", (await gesture()) === "quiet");
await touch("touchEnd", []);
check("3: one send", await waitFor(`__net.sends.length === ${c0.sends + 1}`, 8000), JSON.stringify([c0, await counts()]));
check("3: as confirm only", await waitFor("[...__fv.deliveries.items.values()].some((x) => x.confirmOnly && /native side words/i.test(x.text || ''))", 5000));
await settle();

// 4. A slide short of the threshold arms nothing: the talk goes on, the release sends it once.
await sttSays("native short words");
c0 = await counts();
await away("short4");
await slide(4, 0, -12);
check("4: a short slide arms nothing", (await gesture()) === null);
await touch("touchEnd", []);
await sleep(400);
check("4: the talk goes on, nothing asked of the app", (await ev("Boolean(__fv.state.hold?.native && !__fv.state.hold.released)")) && (await counts()).sends === c0.sends);
const dict4 = (await pcalls("dictation")).length;
await ev(`(__ptt.end(), true)`); // the button's release
check("4: the release sends it once", await waitFor(`__net.sends.length === ${c0.sends + 1}`, 8000), JSON.stringify([c0, await counts()]));
check("4: no dictation act from the page", (await pcalls("dictation")).length === dict4);
check("4: the hold is gone", await waitFor("!__fv.state.hold", 3000));
await settle();

// 5. The button let go while the finger still has up armed: the clip waits for the finger, dropped.
await sttSays("native late words");
c0 = await counts();
await away("late5");
await slide(5, 0, -90);
check("5: up armed", (await gesture()) === "cancel");
await ev(`(__ptt.end(), true)`); // the button's release while the finger is down
await sleep(1200);
check("5: still shown under the finger, nothing sent", (await ev("Boolean(__fv.state.hold?.native && !__fv.state.hold.released)")) && (await counts()).sends === c0.sends);
await touch("touchEnd", []);
await sleep(2500);
n = await counts();
check("5: dropped at the lift, nothing sent", n.sends === c0.sends && (await said("native late words")).length === 0, JSON.stringify([c0, n]));
check("5: the app forgot the clip", (await pcalls("done")).some((x) => x[0] === "late5"));

check("no page errors", errors.length === 0, errors.join(" | "));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
