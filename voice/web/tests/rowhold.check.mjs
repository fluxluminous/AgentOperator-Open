// Headless check: press and hold a session's row to talk to THAT session (rowhold.js,
// 2026-11-11). The real app.js in mock mode at 393x852, real touches through the DevTools
// protocol (so pointer events, the click and the list's own scroll are the browser's):
//  1. a tap on row B opens B
//  2. a press that moves vertically scrolls: nothing recorded, nothing sent, nothing opened
//  3. a 1 s hold on row B while A is open: one message to B (not A), not spoken, its reply
//     held unheard for B, A's transcript unchanged, the row shows Listening, Sending, Sent
//     (a screenshot of Listening is saved), and opening B catches the reply up
//  4. a hold slid sideways (cancel): nothing sent
//  5. a row that cannot take a message: the hold does nothing and says why
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/rowhold.check.mjs        (needs Chrome and node 22)
import { writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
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

const PROFILE = checkTemp("rowhold");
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
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });

check("page loads with the fake shell", await waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000));
check("the warm mic captures", await waitFor("__fake.frames && __fv.vad.running", 20000));
const ids = await ev("__fv.state.sessions.filter((s) => s.attachable === true && !s.internal && s.state !== 'closed').map((s) => s.session_id)");
const [A, B] = ids;
check("two sessions to talk to", Boolean(A && B), JSON.stringify(ids));
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
await ev("(window.__fvNoVad = true, __fake.amp = 3000, true)"); // the detector stays out of it; the hold records loud noise
const dlv = (d) => fetch(`${BASE}/mock/delivery`, { method: "POST", body: JSON.stringify(d) });
await dlv({ mode: "lifecycle", deliver_ms: 300, hold: null, fail: null, fail_count: 0, reset: true });
const sttSays = (text) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) });
const mockSends = async () => (await (await fetch(`${BASE}/mock/sends`)).json());
const sendsTo = async (sid) => { const j = await mockSends(); return (Array.isArray(j) ? j : j.sends || []).filter((x) => x.sid === sid); };
await ev(`(() => {
  window.__said = [];
  const q = __fv.queue, f = q.enqueue.bind(q);
  q.enqueue = (text, v, meta) => (__said.push({ text, turn: meta?.turn_id ?? null, sid: meta?.sid }), f(text, v, meta));
  window.__chimes = [];
  const c = __fv.cues.chime.bind(__fv.cues);
  __fv.cues.chime = (n, o) => (__chimes.push(n), c(n, o));
  __fv.state.talkMuted = false;
  return true;
})()`);
const clogs = (name, extra = "true") => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)} && (${extra})).length`);

async function openDrawer() {
  if (!(await ev("document.body.classList.contains('roster-open')"))) await ev("(document.getElementById('rosterToggle').click(), true)");
  await sleep(400);
}
const rowAt = (sid) => ev(`(() => { const b = [...document.querySelectorAll('#sessionList button.session')].find((x) => x.dataset.sid === ${JSON.stringify(sid)}); if (!b) return null; b.scrollIntoView({ block: "center" }); const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
const touch = (type, pts) => cdp("Input.dispatchTouchEvent", { type, touchPoints: pts.map(([x, y]) => ({ x, y, id: 1, radiusX: 2, radiusY: 2, force: 1 })) });
const rowTalk = () => ev("__fv.state.rowTalk ? __fv.state.rowTalk.phase : null");

// 1. A tap opens the session.
await openDrawer();
let p = await rowAt(B);
await touch("touchStart", [[p.x, p.y]]);
await sleep(80);
await touch("touchEnd", []);
check("1: a tap on row B opens B", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 5000));
check("1: a tap starts no hold and sends nothing", !(await ev("!!__fv.state.hold")) && (await sendsTo(B)).length === 0);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(1000);

// 2. A press that moves vertically is a scroll.
await openDrawer();
await ev("(document.querySelector('.roster').style.paddingBottom = '900px', true)"); // room to scroll
p = await rowAt(B);
const top0 = await ev("document.querySelector('.roster').scrollTop");
const capt0 = await ev("__fake.count('captureStart')");
await touch("touchStart", [[p.x, p.y]]);
for (let i = 1; i <= 8; i++) { await sleep(25); await touch("touchMove", [[p.x, p.y - i * 12]]); }
await sleep(700); // past the hold threshold, finger still down
const holdMid = await ev("!!__fv.state.hold");
await touch("touchEnd", []);
await sleep(400);
check("2: the list scrolled", (await ev("document.querySelector('.roster').scrollTop")) !== top0, String(top0));
check("2: no hold, nothing recorded or sent, nothing opened", !holdMid && (await rowTalk()) === null && (await clogs("row-hold", "e.phase === 'started'")) === 0 &&
  (await sendsTo(B)).length === 0 && (await ev("__fv.state.activeId")) === A, JSON.stringify({ holdMid, capt0 }));
await ev("(document.querySelector('.roster').style.paddingBottom = '', document.querySelector('.roster').scrollTop = 0, true)");

// 3. Hold row B for 1 s while A is open.
const aUser0 = await ev("document.querySelectorAll('#transcript .msg').length");
const aText0 = await ev("document.getElementById('transcript').innerText");
await sttSays("two plus two");
await ev("(__said.length = 0, __chimes.length = 0, true)");
p = await rowAt(B);
await touch("touchStart", [[p.x, p.y]]);
await sleep(750);
const phaseHeld = await rowTalk();
const rowAttr = await ev(`[...document.querySelectorAll('#sessionList button.session')].find((x) => x.dataset.sid === ${JSON.stringify(B)})?.dataset.talk || ""`);
const shot = await cdp("Page.captureScreenshot", { format: "png" });
const SHOT = process.env.ROWHOLD_SHOT || join(tmpdir(), "rowhold-listening.png");
writeFileSync(SHOT, Buffer.from(shot.result.data, "base64"));
console.log("     screenshot:", SHOT);
await touch("touchMove", [[p.x, p.y + 30]]); // a vertical move while holding: no scroll, still holding
await sleep(300);
await touch("touchEnd", []);
check("3: the row says Listening while held", phaseHeld === "listening" && rowAttr === "listening", JSON.stringify({ phaseHeld, rowAttr }));
const sawSending = await waitFor("__fv.state.rowTalk?.phase === 'sending'", 2000);
check("3: then Sending", sawSending || (await rowTalk()) === "sent");
check("3: one message sent to B", await waitFor(`fetch('/mock/sends').then((r) => r.json()).then((j) => (Array.isArray(j) ? j : j.sends || []).filter((x) => x.sid === ${JSON.stringify(B)}).length === 1)`, 15000), JSON.stringify(await mockSends()));
check("3: nothing sent to A", (await sendsTo(A)).length === 0);
const rec = await ev(`[...__fv.deliveries.items.values()].filter((x) => x.sid === ${JSON.stringify(B)}).map((x) => ({ state: x.state, confirmOnly: !!x.confirmOnly, text: x.text }))`);
check("3: the delivery record is B's, with the words", rec.length === 1 && /two plus two/i.test(rec[0].text), JSON.stringify(rec));
check("3: then Sent", await waitFor("__fv.state.rowTalk?.phase === 'sent' || (__fv.state.sessionHeld[" + JSON.stringify(B) + "] || []).length > 0", 10000));
check("3: the delivered tick and the sending chime", await waitFor("__chimes.includes('received')", 8000) && (await ev("__chimes.includes('listen_stop')")), JSON.stringify(await ev("__chimes")));
check("3: the reply is held for B, unheard", await waitFor(`(__fv.state.sessionHeld[${JSON.stringify(B)}] || []).filter((x) => !x.heard).length > 0`, 15000));
await sleep(2500);
const said3 = await ev("__said.slice()");
check("3: zero speech of the reply", said3.filter((x) => x.turn != null).length === 0, JSON.stringify(said3));
check("3: A's transcript unchanged", (await ev("document.querySelectorAll('#transcript .msg').length")) === aUser0 && (await ev("document.getElementById('transcript').innerText")) === aText0);
check("3: still on A", (await ev("__fv.state.activeId")) === A);
await ev("__fv.renderRoster()");
const markB = await ev(`[...document.querySelectorAll('#sessionList button.session')].find((x) => x.dataset.sid === ${JSON.stringify(B)})?.querySelector('.s-mark')?.textContent || ""`);
check("3: the row shows its usual unheard marker", markB === "reply for you" && (await rowTalk()) === null, JSON.stringify({ markB, rt: await rowTalk() }));
check("3: logged started and sent", (await clogs("row-hold", "e.phase === 'started'")) === 1 && (await clogs("row-hold", "e.phase === 'sent'")) === 1);
// Opening B plays the reply (the catch-up).
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
check("3: opening B speaks the held reply", await waitFor(`__said.some((x) => x.turn != null && x.sid === ${JSON.stringify(B)})`, 10000), JSON.stringify(await ev("__said.slice()")));
await ev("__fv.queue.flush?.(), true");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(1200);

// 4. Cancel: slide sideways while holding.
await openDrawer();
const n4 = (await sendsTo(B)).length;
await sttSays("do not send this");
p = await rowAt(B);
await touch("touchStart", [[p.x, p.y]]);
await sleep(700);
for (let i = 1; i <= 6; i++) { await sleep(20); await touch("touchMove", [[p.x - i * 22, p.y]]); }
await sleep(100);
const armed = await rowTalk();
await touch("touchEnd", []);
await sleep(3000);
check("4: sliding sideways arms cancel", armed === "cancel", String(armed));
check("4: a cancelled hold sends nothing", (await sendsTo(B)).length === n4 && (await ev("__fv.state.activeId")) === A && (await rowTalk()) === null);
check("4: logged cancelled", (await clogs("row-hold", "e.phase === 'cancelled'")) === 1);

// 5. A row that cannot take a message.
const bad = await ev("__fv.state.sessions.filter((s) => s.attachable !== true).map((s) => s.session_id)[0] || null");
if (!bad) check("5: a non-attachable row exists", false);
else {
  await ev("__fv.renderRoster()");
  p = await rowAt(bad);
  const all0 = (await mockSends());
  await touch("touchStart", [[p.x, p.y]]);
  await sleep(1000);
  const h5 = await ev("!!__fv.state.hold");
  await touch("touchEnd", []);
  await sleep(500);
  check("5: the hold does nothing there", !h5 && (await rowTalk()) === null && JSON.stringify(await mockSends()) === JSON.stringify(all0) && (await ev("__fv.state.activeId")) === A);
  check("5: and says why", (await clogs("row-hold", "e.phase === 'blocked'")) === 1);
}

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
