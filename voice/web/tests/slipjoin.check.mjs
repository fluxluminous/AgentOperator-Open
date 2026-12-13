// Headless check: a slipped finger on the talk button never splits a message (2026-11-22, his
// BTECH "PTT-1" at 7:17 PM: a 19 s hold, released for 51 ms, held 1.7 s more, arrived as three
// messages). The real app.js in mock mode, a fake ButtonLink that counts presses on the page:
//  1. hold, release, press again inside the hold-back window and hold: ONE send, its clip both parts
//  2. hold, release, one quick tap inside the window: the message is sent silently (it used to be
//     dropped: the tap's own drop bumped the utterance token)
//  3. hold, release, two quick taps: cancelled, nothing sent
//  4. hold, release, a press after the window: the first message went alone (not a slip)
//  5. the screen's mic button: the same slip is one message too
//  6-9. a long talk (3 s or more, 2026-11-30) gets the 0.5 s slip window even with the hold-back
//     at 0, its end cue waits for the window; short talks and slipWindowSec 0 are unchanged
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/slipjoin.check.mjs        (needs Chrome and node 22)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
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

const PROFILE = checkTemp("slipjoin");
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
  // A fake native ButtonLink: one Pryme-like device with three buttons (buttonmap.js).
  const BL = {}, maps = [];
  window.__btn = { maps, fire: (button, phase) => (BL.button || []).forEach((f) => f({ device: "dev1", button, phase, t: Date.now() })) };
  window.Capacitor.Plugins.ButtonLink = {
    addListener: (n, f) => ((BL[n] ||= []).push(f), ok()),
    status: () => ok({ supported: true, multipress: { gapMs: 400 }, devices: [{ id: "dev1", name: "PTT-M-Zello", connected: true, confidence: "guessed",
      buttons: [{ key: "ptt", label: "Talk", main: true }, { key: "ch_up", label: "Channel up" }, { key: "ch_down", label: "Channel down" }] }] }),
    setMap: (m) => (maps.push(m), ok()),
    setPins: () => ok(),
    use: () => ok({ ok: true }), find: () => ok(), forget: () => ok(),
  };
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
// Silence from the fake mic, the real detector muted: the check is the only speech.
await ev("(__fake.amp = 0, window.__fvNoVad = true, true)");
const sttSays = (text) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) });



await ev(`(() => {
  window.__chimes = [];
  const c = __fv.cues.chime.bind(__fv.cues);
  __fv.cues.chime = (n, o) => (__chimes.push(n), c(n, o));
  return true;
})()`);
const sendsTo = (sid) => ev(`__net.sends.filter((u) => u.includes(${JSON.stringify(sid)})).length`);
const setMap = (m) => ev(`(localStorage.setItem("fleetvoice.buttonMap", ${JSON.stringify(JSON.stringify(m))}), true)`);
async function holdButton(button, ms, words) {
  if (words) await sttSays(words);
  await ev("(__fake.amp = 2000, true)");
  await ev(`(__btn.fire(${JSON.stringify(button)}, "down"), true)`);
  await sleep(ms);
  await ev(`(__btn.fire(${JSON.stringify(button)}, "up"), true)`);
  await sleep(200);
  await ev("(__fake.amp = 0, true)");
}

const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const sendsNow = () => ev("__net.sends.length");
const fire = (phase) => ev(`(__btn.fire("ptt", ${JSON.stringify(phase)}), true)`);
const loud = (on) => ev(`(__fake.amp = ${on ? 2000 : 0}, true)`);
await ev("(__btn.maps.length > 0)");
await waitFor("__btn.maps.length > 0", 8000);

// 1. The slip: 3 s held, a 60 ms release, held 1.5 s more.
await sleep(800);
await sttSays("the version that does not have the slot for the velcro yeah");
let n0 = await sendsNow();
await loud(true);
await fire("down");
await sleep(3000);
await fire("up");
await sleep(60);
await fire("down");
await sleep(1500);
await fire("up");
await sleep(200);
await loud(false);
check("1: the slip sends one message", await waitFor(`__net.sends.length === ${n0 + 1}`, 15000), String((await sendsNow()) - n0));
await sleep(2500);
check("1: and only one (nothing after the window)", (await sendsNow()) === n0 + 1, String((await sendsNow()) - n0));
const joins = await clogs("hold-joined");
check("1: the second hold carried the first clip (both parts in one clip)", joins.length === 1 && joins[0].carriedSec >= 2.5 && joins[0].clipSec >= joins[0].carriedSec + 1, JSON.stringify(joins));
check("1: the verdict was a join", (await clogs("button-after")).some((e) => e.act === "join"));

// 2. One quick tap inside the window: sent silently.
await sleep(1500);
await sttSays("send this one silently please");
n0 = await sendsNow();
await loud(true);
await fire("down");
await sleep(2000);
await fire("up");
await loud(false);
await sleep(250);
await fire("down");
await sleep(150);
await fire("up");
check("2: one tap after the release: the message goes", await waitFor(`__net.sends.length === ${n0 + 1}`, 15000), String((await sendsNow()) - n0));
check("2: silently (the tap's verdict)", (await clogs("button-holdback")).some((e) => e.act === "quiet"));
check("2: the tap dropped only itself", (await clogs("button-tap-drop")).length >= 1);

// 3. Two quick taps: cancelled.
await sleep(2500);
await sttSays("cancel this one");
n0 = await sendsNow();
await loud(true);
await fire("down");
await sleep(2000);
await fire("up");
await loud(false);
await sleep(200);
await fire("down");
await sleep(130);
await fire("up");
await sleep(150);
await fire("down");
await sleep(130);
await fire("up");
await sleep(4000);
check("3: two taps after the release: nothing sent", (await sendsNow()) === n0, String((await sendsNow()) - n0));

// 4. A press after the window: two messages (not a slip).
await sleep(1500);
await sttSays("two separate messages");
n0 = await sendsNow();
await loud(true);
await fire("down");
await sleep(2000);
await fire("up");
await sleep(900);
await sttSays("the second of two messages"); // the same words twice would be blocked as a duplicate
await fire("down");
await sleep(1500);
await fire("up");
await loud(false);
check("4: a press after the window is its own message", await waitFor(`__net.sends.length === ${n0 + 2}`, 15000), String((await sendsNow()) - n0));

// 5. The same rule on the screen's mic button: a slip held again is one message.
await sleep(2500);
await sttSays("the on screen mic slipped too");
n0 = await sendsNow();
const j0 = (await clogs("hold-joined")).length;
const mic = await ev("(() => { const r = document.querySelector('#micBtn').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
await loud(true);
await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: mic.x, y: mic.y }] });
await sleep(2000);
await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await sleep(80);
await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: mic.x, y: mic.y }] });
await sleep(1500);
await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await loud(false);
check("5: the mic button's slip sends one message", await waitFor(`__net.sends.length === ${n0 + 1}`, 15000), String((await sendsNow()) - n0));
await sleep(2500);
check("5: and only one, both parts in it", (await sendsNow()) === n0 + 1 && (await clogs("hold-joined")).length === j0 + 1, JSON.stringify(await clogs("mic-after")));

// ---- a long talk let go by accident (2026-11-30): the slip window, whatever the hold-back ----
// The hold-back set to 0 (no window for short talks): a talk of 3 s or more still gets 0.5 s.
await ev(`(localStorage.setItem("fleetvoice.buttonHoldBackSec", "0"), true)`);
const chimesNow = () => ev("__chimes.slice()");
const stops = (list) => list.filter((n) => n === "listen_stop").length;

// 6. Button, hold-back 0: a 3.5 s talk, released, pressed again 300 ms later and held: one message,
//    and no end cue between the two parts (it plays once, after the last release's window).
await sleep(2500);
await sttSays("a long thought that slipped while driving");
n0 = await sendsNow();
let c0 = await chimesNow();
await loud(true);
await fire("down");
await sleep(3500);
await fire("up");
await sleep(300);
const atRepress = await chimesNow();
await fire("down");
await sleep(1500);
const midHold = await chimesNow();
await fire("up");
await sleep(200);
await loud(false);
check("6: hold-back 0, a long talk's slip sends one message", await waitFor(`__net.sends.length === ${n0 + 1}`, 15000), String((await sendsNow()) - n0));
await sleep(2500);
check("6: and only one", (await sendsNow()) === n0 + 1, String((await sendsNow()) - n0));
check("6: no end cue at the release that slipped", stops(atRepress) === stops(c0) && stops(midHold) === stops(c0), JSON.stringify({ c0: stops(c0), atRepress: stops(atRepress), midHold: stops(midHold) }));
check("6: the end cue once, after the last release", stops(await chimesNow()) === stops(c0) + 1, String(stops(await chimesNow()) - stops(c0)));
check("6: the slip cue log says join, then send", JSON.stringify((await clogs("slip-cue")).slice(-2).map((e) => e.verdict)) === JSON.stringify(["join", "send"]), JSON.stringify(await clogs("slip-cue")));

// 7. Button, hold-back 0: a 2 s talk (short), pressed again 300 ms later: two messages, as before.
await sleep(1500);
await sttSays("a short first message");
n0 = await sendsNow();
c0 = await chimesNow();
let stt0 = await ev("__net.stt");
let hj0 = (await clogs("hold-join")).length;
let open0 = (await clogs("button-holdback")).filter((e) => e.act === "open").length;
await loud(true);
await fire("down");
await sleep(2000);
await fire("up");
await sleep(300);
check("7: a short talk's end cue at once (no added delay)", stops(await chimesNow()) === stops(c0) + 1);
await fire("down");
await sleep(1500);
await fire("up");
await loud(false);
// The mock answers every clip with the same words (the page then drops the repeat), so two
// messages show as two clips transcribed, no join and no window.
check("7: hold-back 0, a short talk then a press: two clips, no window, no join (unchanged)",
  (await waitFor(`__net.stt >= ${stt0 + 2}`, 15000)) && (await clogs("hold-join")).length === hj0 &&
  (await clogs("button-holdback")).filter((e) => e.act === "open").length === open0, String((await ev("__net.stt")) - stt0));

// 8. The screen's mic, hold-back 0: a 3.5 s hold, released, pressed again 350 ms later: one
//    message, and the warm mic's frames from the gap are kept (hold-join gapMs).
await sleep(2500);
await sttSays("the screen mic long slip");
n0 = await sendsNow();
const j8 = (await clogs("hold-joined")).length;
await loud(true);
await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: mic.x, y: mic.y }] });
await sleep(3500);
await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await sleep(350);
await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: mic.x, y: mic.y }] });
await sleep(1500);
await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await loud(false);
check("8: the mic button's long slip sends one message", await waitFor(`__net.sends.length === ${n0 + 1}`, 15000), String((await sendsNow()) - n0));
await sleep(2500);
check("8: and only one, both parts in it", (await sendsNow()) === n0 + 1 && (await clogs("hold-joined")).length === j8 + 1);
const gj = (await clogs("hold-join")).slice(-1)[0];
check("8: the gap between the cut and the re-press is kept", gj && gj.gapMs > 0, JSON.stringify(gj));

// 9. Slip setting 0: the feature is off, a long talk with hold-back 0 goes at once.
await ev(`(localStorage.setItem("fleetvoice.slipWindowSec", "0"), true)`);
await sleep(1500);
await sttSays("slip off first part");
stt0 = await ev("__net.stt");
hj0 = (await clogs("hold-join")).length;
open0 = (await clogs("button-holdback")).filter((e) => e.act === "open").length;
c0 = await chimesNow();
await loud(true);
await fire("down");
await sleep(3500);
await fire("up");
await sleep(300);
check("9: slipWindowSec 0: the end cue at once", stops(await chimesNow()) === stops(c0) + 1);
await fire("down");
await sleep(1500);
await fire("up");
await loud(false);
check("9: slipWindowSec 0: two clips, no window, no join (off)",
  (await waitFor(`__net.stt >= ${stt0 + 2}`, 15000)) && (await clogs("hold-join")).length === hj0 &&
  (await clogs("button-holdback")).filter((e) => e.act === "open").length === open0, String((await ev("__net.stt")) - stt0));
await ev(`(localStorage.removeItem("fleetvoice.slipWindowSec"), localStorage.removeItem("fleetvoice.buttonHoldBackSec"), true)`);

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `\n${fails} failed` : "\nall passed");
cleanup();
process.exit(fails ? 1 : 0);
