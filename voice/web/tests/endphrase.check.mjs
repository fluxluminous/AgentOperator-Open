// Headless check: an end phrase sends at once. The detector used to wait its whole
// pause (2.5 s) before a clip ended, and only then was "send it" seen. The real app.js in mock
// mode with the iPhone shell faked (frames of silence from the check; the real detector is
// muted, __fvNoVad, and the clip is fed by the check: openSeg / segFrames / closeSeg):
//  1. hands-free, "Check the deploy, send it.": sent well before the 2.5 s pause, without the phrase
//  2. hands-free, "The box is over" + a short pause + "there by the door": one message, whole
//     (a phrase mid-sentence never ends it)
//  3. a "Hey" message (send pause 6 s), a part ending "send it": the message goes at once,
//     whole, without the phrase
// If a clip is not ended early, the check ends it as the detector would at 2.5 s, so the run
// on an older app.js reports what happened instead of hanging.
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/endphrase.check.mjs        (needs Chrome and node 22)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync } from "node:fs";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "endp-"))}`,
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
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });

check("page loads with the fake shell", await waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000));
check("the warm mic captures", await waitFor("__fake.frames && __fv.vad.running", 20000));
const [A] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 1).map((s) => s.session_id)");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
// Silence from the fake mic, the real detector muted: the check is the only speech.
await ev("(__fake.amp = 0, window.__fvNoVad = true, __fv.state.stream.notifySend = () => {}, true)");
const sttSays = (text) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) });
const said = async (sid, needle) => (await (await fetch(`${BASE}/api/sessions/${sid}/transcript`)).json()).filter((m) => m.role === "user" && String(m.text).includes(needle)).map((m) => m.text);
const sendCount = () => ev(`(window.__clogData || []).filter((e) => e.ev === "send").length`);

/** Speak `ms` of voiced frames into an open clip, then stay quiet; returns ms from the last
 * voiced frame to the send (or null), ending the clip at the detector's pause if nothing did. */
async function speakThenQuiet(ms, { max = 2500 } = {}) {
  const n0 = await sendCount();
  const tLast = await ev(`(__fv.state.seg || __fv.openSeg(), __fv.segFrames(${ms}, 0.95), performance.now())`);
  for (;;) {
    const r = await ev(`({ t: performance.now(), sent: (window.__clogData || []).filter((e) => e.ev === "send").length > ${n0}, seg: !!__fv.state.seg })`);
    if (r.sent) return Math.round(r.t - tLast);
    if (r.t - tLast > max && r.seg) {
      await ev("__fv.closeSeg()"); // the detector's own end, 2.5 s after the last speech
      await waitFor(`(window.__clogData || []).filter((e) => e.ev === "send").length > ${n0}`, 5000);
      return null;
    }
    if (r.t - tLast > max + 6000) return null;
    await sleep(40);
  }
}

// 1. Hands-free, an end phrase at the end.
await ev("__fv.enterHandsFree('test').then(() => true, () => true)");
check("1: hands-free on", await waitFor("__fv.state.micOn && !__fv.state.standby", 8000));
await waitFor("!__fv.queue.isActive", 6000);
await sttSays("Check the deploy, send it.");
const ms1 = await speakThenQuiet(1500);
console.log(`1: last speech to send ${ms1} ms (the detector's pause is 2500)`);
check("1: sent at once, well before the 2.5 s pause", ms1 != null && ms1 < 1800, String(ms1));
await sleep(500);
const s1 = await said(A, "Check the deploy");
check("1: the phrase is not part of the text", s1.length === 1 && s1[0] === "Check the deploy", JSON.stringify(s1));
check("1: logged", (await ev(`(window.__clogData || []).filter((e) => e.ev === "end-phrase-early").length`)) === 1);
await sleep(1500);

// 2. Mid-sentence: "over" then a short pause, then more words.
await sttSays("The box is over");
const n2 = await sendCount();
await ev("(__fv.openSeg(), __fv.segFrames(1500, 0.95), true)");
await sleep(950); // the check at 600 ms hears "over"; it waits for a longer quiet
check("2: not sent during the short pause", (await sendCount()) === n2 && (await ev("!!__fv.state.seg")));
await sttSays("The box is over there by the door.");
const ms2 = await speakThenQuiet(600);
check("2: not ended early (no end phrase at the end)", ms2 == null, String(ms2));
await sleep(500);
const s2 = await said(A, "The box is over");
check("2: one message, whole", s2.length === 1 && s2[0] === "The box is over there by the door.", JSON.stringify(s2));
await sleep(1500);

// 3. A "Hey" message: a part ending "send it" sends the message at once.
await ev("(__fv.wakeCfg.sendPauseSec = 6, __fv.enterStandby('test'), true)");
await sleep(1200);
const name = await ev("__fv.currentWakeTargets()[0]?.label");
const sid3 = await ev("__fv.currentWakeTargets()[0]?.id");
await sttSays(`Hey ${name}, the first part`);
await ev("__fv.inject(1.2, {}); true");
check(`3: a "Hey" message is open`, await waitFor("!!__fv.state.dict", 8000), String(name));
await waitFor("!__fv.queue.isActive", 8000); // the greeting has played
await sleep(300);
await sttSays("and check the logs, send it.");
const ms3 = await speakThenQuiet(1500, { max: 2500 });
console.log(`3: last speech to send ${ms3} ms (send pause 6000, detector pause 2500)`);
check("3: the message goes at once", ms3 != null && ms3 < 1800, String(ms3));
await sleep(500);
const s3 = await said(sid3, "the first part");
check("3: whole, without the phrase", s3.length === 1 && /the first part/i.test(s3[0]) && /check the logs$/i.test(s3[0].trim()) && !/send it/i.test(s3[0]), JSON.stringify(s3));

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
