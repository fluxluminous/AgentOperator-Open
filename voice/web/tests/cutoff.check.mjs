// Headless check: a recording cut off by the app leaving the foreground keeps its words
// (a hands-free sentence was once cut by an app switch). The iPhone shell is faked
// (fvNative + a Capacitor AgentAudio plugin that stops capture when the page hands audio to
// WebKit, as AgentAudio.swift does). Checks, on the real app.js in mock mode:
//  1. a hold in progress, then the page hides: one message, marked, delivered to the
//     session it was recorded for although another session is open when it goes out
//  2. a short, quiet hold cut that way is kept (it used to be dropped as a silent hold)
//  3. a short hands-free clip cut that way is kept (under 0.8 s used to be dropped)
//  4. no second send when the original upload completes late: the outbox replay leaves a
//     recording alone while it is being handled (cut, and an ordinary hold)
//  5. a failed upload and a failed send are retried until it goes out
//  6. kept across a reload (the page died before it could send), and sent to its session
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/cutoff.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "cut-"))}`,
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
const [A, B] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 2).map((s) => s.session_id)");
const nameOf = async (sid) => ev(`(() => { const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(sid)}); return s.name || s.session_id; })()`);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);

const sttSays = (text) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) });
const said = async (sid, needle) => (await (await fetch(`${BASE}/api/sessions/${sid}/transcript`)).json()).filter((m) => m.role === "user" && String(m.text).includes(needle)).map((m) => m.text);
const micPoint = () => ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const press = async () => { const p = await micPoint(); await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] }); };
const lift = () => cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const outboxItems = () => ev(`new Promise((ok) => { const r = indexedDB.open("fleetvoice-outbox", 1); r.onupgradeneeded = () => r.result.createObjectStore("items", { keyPath: "id" }); r.onsuccess = () => { const g = r.result.transaction("items").objectStore("items").getAll(); g.onsuccess = () => ok(g.result.map((x) => ({ id: x.id, sid: x.sid, cut: x.cut || null, words: x.words || null, wav: Boolean(x.wav), text: x.text || null }))); g.onerror = () => ok([]); }; r.onerror = () => ok([]); })`);
const settled = async (n, ms = 20000) => waitFor(`(window.__clogData || []).filter((e) => e.ev === "cut-capture").length >= ${n}`, ms);
const inOutbox = async (pred, ms = 3000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if ((await outboxItems()).some(pred)) return true;
  return false;
};
const backInFront = async () => { await ev("(__setVis('visible'), true)"); await waitFor("__fake.frames", 5000); };

// 1. Hold, hidden, another session open on return; the transcription finishes late.
await sttSays("recently shelved several of the");
await ev("(__net.sttHold = true, true)");
await press();
check("a hold is recording (the detector's own frames)", await waitFor("__fv.state.hold?.confirmed && __fv.state.hold.viaVad", 3000));
await sleep(1200);
await ev("(__setVis('hidden'), true)");
await lift();
check("hidden: the hold is finished and kept", await waitFor("!__fv.state.hold && (window.__clog || []).includes('cut-kept')", 3000));
check("hidden: it is in the outbox before it is sent", await inOutbox((x) => x.cut === "background" && x.sid === A && x.wav));
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
await backInFront();
await ev("(__net.release(), true)");
check("1: delivered once", await settled(1));
const a1 = await said(A, "recently shelved several of the");
const b1 = await said(B, "recently shelved several of the");
check("1: to the session it was recorded for, marked", a1.length === 1 && a1[0] === "recently shelved several of the [recording cut off]", JSON.stringify(a1));
check("1: never to the session open now", b1.length === 0, JSON.stringify(b1));
check("1: the screen stays on the open session", (await ev("__fv.state.activeId")) === B);
const chip = await ev("[...document.querySelectorAll('.relay-chip')].map((e) => e.textContent).join(' | ')");
check("1: a line says where it went", chip.includes(`Sent to ${await nameOf(A)}`) && chip.includes("cut off when the app went to the background"), chip);
const c1 = (await clogs("cut-capture"))[0] || {};
check("1: one cut-capture event (cause, kind, sec, path, sent)", c1.cause === "background" && c1.kind === "hold" && c1.sent === true && c1.sec > 0.5 && c1.path === "native", JSON.stringify(c1));
await sleep(300);
check("1: the outbox is empty afterwards", (await outboxItems()).length === 0, JSON.stringify(await outboxItems()));

// 2. A short, quiet hold cut the same way is kept.
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await ev("(__fake.amp = 2, true)"); // about -84 dBFS: below the silent-hold floor
await sttSays("so");
await press();
await waitFor("__fv.state.hold?.confirmed", 2000);
await sleep(350);
await ev("(__setVis('hidden'), true)");
await lift();
check("2: a short, quiet hold is delivered", await settled(2));
const a2 = await said(A, "so [recording cut off]");
check("2: kept and sent, marked", a2.length === 1, JSON.stringify(a2));
const label = await ev("[...document.querySelectorAll('#transcript .msg.user')].pop()?.textContent || ''");
check("2: his bubble shows the words and a plain marker", label.includes("cut off when the app went to the background") && label.includes("so") && !label.includes("[recording cut off]"), label);
check("2: no silent-hold drop", !(await ev("(window.__clog || []).includes('silent-hold-dropped')")));
await backInFront();
await ev("(__fake.amp = 2000, true)");

// 3. A short hands-free clip cut by the background is kept.
await sttSays("and then");
await ev("__fv.enterHandsFree('test').then(() => true, () => true)"); // hands-free only on purpose
check("3: hands-free on", await waitFor("__fv.state.micOn", 8000));
await ev("(__fv.openSeg() && __fv.segFrames(300), true)");
await ev("(__setVis('hidden'), true)");
check("3: a 0.3 s clip is delivered", await settled(3));
check("3: kept and sent, marked", (await said(A, "and then [recording cut off]")).length === 1, JSON.stringify(await said(A, "and then")));
const c3 = (await clogs("cut-capture"))[2] || {};
check("3: logged as a hands-free cut", c3.kind === "handsfree" && c3.sent === true, JSON.stringify(c3));
await backInFront();
await ev("__fv.enterStandby('test').then(() => true, () => true)");

// 4. The original upload completes late: no second send.
// (a) a cut recording
await sttSays("the late one");
await ev("(__net.sttHold = true, true)");
await press();
await waitFor("__fv.state.hold?.confirmed", 2000);
await sleep(800);
await ev("(__setVis('hidden'), true)");
await lift();
await waitFor("(window.__clog || []).filter((e) => e === 'cut-kept').length >= 4", 3000);
await backInFront();
await ev("(window.dispatchEvent(new Event('online')), true)"); // the outbox replay runs while it is transcribing
await sleep(1500);
await ev("(__net.release(), true)");
check("4a: delivered", await settled(4));
await sleep(1500);
check("4a: exactly one send", (await said(A, "the late one")).length === 1, JSON.stringify(await said(A, "the late one")));
// (b) an ordinary hold, released by the user, transcribing while the replay runs
await sttSays("an ordinary hold");
await ev("(__net.sttHold = true, true)");
await press();
await waitFor("__fv.state.hold?.confirmed", 2000);
await sleep(900);
await lift();
check("4b: the ordinary hold is in the outbox while transcribing", await waitFor("__net.waiters.length > 0", 3000) && (await outboxItems()).some((x) => x.wav && !x.cut));
await ev("(window.dispatchEvent(new Event('online')), true)");
await sleep(1500);
const replayed = (await clogs("outbox-replay")).length;
await ev("(__net.release(), true)");
await waitFor("(window.__clog || []).filter((e) => e === 'send').length >= 5", 8000);
await sleep(1500);
check("4b: the replay left it alone", replayed === 0, `outbox-replay events: ${replayed}`);
check("4b: exactly one send", (await said(A, "an ordinary hold")).length === 1, JSON.stringify(await said(A, "an ordinary hold")));

// 5. The upload fails twice, then the send fails twice: it keeps trying until it is out.
await sttSays("keep trying");
await ev("(__net.sttFail = 2, __net.sendFail = 2, true)");
await press();
await waitFor("__fv.state.hold?.confirmed", 2000);
await sleep(800);
await ev("(__setVis('hidden'), true)");
await lift();
// Since truthful delivery (delivery.js) a failed send is the message outbox's to retry: the
// words move from the cut record to the message record ("msg:<id>") and stay until delivered.
check("5: a failed send is retried", await waitFor("(window.__clogData || []).some((e) => e.ev === 'send-kept') || (window.__clog || []).includes('cut-retry')", 10000));
check("5: still in the outbox while it fails", (await outboxItems()).some((x) => (x.cut && x.words === "keep trying") || (x.id.startsWith("msg:") && /^keep trying/.test(x.text || ""))), JSON.stringify(await outboxItems()));
await backInFront();
check("5: delivered after the failures", await settled(5, 30000));
for (const t0 = Date.now(); Date.now() - t0 < 15000 && !(await said(A, "keep trying [recording cut off]")).length; ) await sleep(200); // the outbox's backoff
check("5: exactly one send", (await said(A, "keep trying [recording cut off]")).length === 1, JSON.stringify({ said: await said(A, "keep trying"), ev: (await clogs("cut-capture"))[4], retries: await clogs("cut-retry") }));

// 6. The page dies before it can send; the reload sends it, to its own session.
await sttSays("after the reload");
await ev("(__net.block = true, true)");
await press();
await waitFor("__fv.state.hold?.confirmed", 2000);
await sleep(800);
await ev("(__setVis('hidden'), true)");
await lift();
check("6: kept in the outbox", await inOutbox((x) => x.cut && x.sid === A && x.wav));
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
await cdp("Page.reload", { ignoreCache: false });
await sleep(500);
check("6: reloaded", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
check("6: sent after the reload", await waitFor(`(window.__clogData || []).some((e) => e.ev === "cut-capture" && e.sent)`, 20000));
check("6: to the session it was recorded for", (await said(A, "after the reload [recording cut off]")).length === 1 && (await said(B, "after the reload")).length === 0,
  JSON.stringify({ a: await said(A, "after the reload"), b: await said(B, "after the reload") }));
check("6: the outbox is empty afterwards", (await outboxItems()).length === 0, JSON.stringify(await outboxItems()));

// 7. A cut hold that began "Hey <agent>": the wake it would have been on release.
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
const T = await ev(`(() => { const t = __fv.currentWakeTargets().find((x) => x.id !== ${JSON.stringify(A)}); return t && { id: t.id, label: t.label }; })()`);
check("7: another agent can be woken", Boolean(T), JSON.stringify(await ev("__fv.currentWakeTargets().map((t) => t.label)")));
await sttSays(`Hey ${T.label}, list the new arrivals`);
await press();
await waitFor("__fv.state.hold?.confirmed", 2000);
await sleep(800);
await ev("(__setVis('hidden'), true)");
await lift();
await backInFront();
check("7: the cut is a wake", await waitFor(`(window.__clogData || []).some((e) => e.ev === "cut-wake" && e.action === "wake" && e.id === ${JSON.stringify(T.id)})`, 15000),
  JSON.stringify({ wake: await clogs("cut-wake"), cut: (await clogs("cut-capture")).slice(-1) }));
check("7: switched to that agent", await waitFor(`__fv.state.activeId === ${JSON.stringify(T.id)}`, 5000));
check("7: the words after the name are its message", await waitFor(`__fv.state.dict?.sid === ${JSON.stringify(T.id)} && JSON.stringify(__fv.state.dict.parts || []).includes("list the new arrivals")`, 5000) ||
  (await said(T.id, "list the new arrivals")).length === 1, JSON.stringify(await ev("__fv.state.dict && { sid: __fv.state.dict.sid, parts: __fv.state.dict.parts }")));
await sleep(1000);
check("7: nothing to the session on screen when it was cut", (await said(A, "list the new arrivals")).length === 0, JSON.stringify(await said(A, "new arrivals")));

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
