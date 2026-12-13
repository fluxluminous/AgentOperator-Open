// Headless check: "Go to <agent>" and "Show <agent>" switch only (Casey, 2026-12-09: [the owner's words, omitted]
// ; [the owner's words, omitted]
// ). The real app.js in mock mode, the real bridge matcher (the mock imports wake.py):
//  1. Waiting for Hey, "Go to FitBot": it switches; no message window, still Waiting for Hey,
//     the switch sound ("wake") and not the listening tone, nothing said (no name, no greeting),
//     FitBot's waiting reply not played and still held; logged as "wake" with goto
//  2. hands-free, "Show FitBot": it switches, still hands-free, no message window, nothing sent
//  3. hands-free, "Show FitBot the logs": ordinary speech, sent to the agent on screen (no switch)
//  4. unchanged: a bare "Hey FitBot" from Waiting for Hey still opens a message window
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/gotowake.check.mjs        (needs Chrome and node 22)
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

const PROFILE = checkTemp("gotowake");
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
const hook = () => ev(`(() => {
  window.__said = [];
  const q = __fv.queue, f = q.enqueue.bind(q);
  q.enqueue = (text, v, meta) => {
    __said.push({ text, voice: v?.voice, turn: meta?.turn_id ?? null, name: !!meta?.agentName, sid: meta?.sid });
    return f(text, v, meta);
  };
  __fv.state.talkMuted = false;
  __fv.wakeCfg.sendPauseSec = 1.5;
  window.__fake.amp = 0;
  window.__fvNoVad = true; // silence from the fake mic: the check is the only speech
  return true;
})()`);
await hook();
const sidOf = (name) => ev(`__fv.state.sessions.find((s) => s.name === ${JSON.stringify(name)})?.session_id`);
const clear = () => ev("(__said.length = 0, true)");
const arrive = (sid) => waitFor(`__fv.state.activeId === ${JSON.stringify(sid)} && !!__fv.state.stream`, 8000);
const sttSays = (text) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) });
const reply = (sid, turn, text) => ev(`(__fv.otherSessionReply({ sid: ${JSON.stringify(sid)}, turn_id: ${JSON.stringify(turn)}, index: 0, text: ${JSON.stringify(text)}, priority: 1 }), true)`);
async function standby() {
  await ev("__fv.enterStandby('test').then?.(() => true) ?? true");
  await waitFor("__fv.state.micOn && __fv.state.standby && !__fv.state.dict", 8000);
  await sleep(600);
}
async function wakeWith(text) {
  await sttSays(text);
  await ev("(__fv.inject(1.2, {}), true)");
}


const HB = await sidOf("FitBot"), OP = await sidOf("Agent Operator");
const said = (turn) => ev(`__said.some((x) => x.turn === ${JSON.stringify(turn)})`);
const heldHas = (sid, turn) => ev(`(__fv.state.sessionHeld[${JSON.stringify(sid)}] || []).some((x) => x.meta?.turn_id === ${JSON.stringify(turn)} && !x.heard)`);
const mark = () => ev("(window.__clogData || []).length");
const autoplayEnter = (from) => ev(`(window.__clogData || []).slice(${from}).filter((e) => (e.ev === "unheard-autoplay" || e.ev === "unheard-reply") && e.why === "enter").length`);
async function fromOperator() {
  await waitFor("!__fv.state.dict && !__fv.state.followUp", 20000);
  await ev(`__fv.selectSession(${JSON.stringify(OP)}, { by: "row" }).then(() => true)`);
  await arrive(OP);
  await ev("(__fv.queue.flush(), true)");
}


await ev(`(() => {
  window.__chimes = [];
  const c = __fv.cues, f = c.chime.bind(c);
  c.chime = (n, o) => (__chimes.push(n), f(n, o));
  return true;
})()`);
const evs = (from, name) => ev(`(window.__clogData || []).slice(${from}).filter((e) => e.ev === ${JSON.stringify(name)})`);

// 1. Waiting for Hey: "Go to FitBot" while FitBot has a reply waiting.
await fromOperator();
await reply(HB, "gw1", "A reply that waited for him. It has news in it. And a third sentence, so it is not an acknowledgement.");
check("1: FitBot's notice shows", await waitFor(`!!document.querySelector('.held-chip[data-sid="${HB}"]')`, 5000));
await standby();
await clear();
await ev("(__chimes.length = 0, true)");
let m = await mark();
await wakeWith("Go to FitBot");
check("1: it switches", await waitFor(`__fv.state.activeId === ${JSON.stringify(HB)}`, 8000));
await sleep(3500);
check("1: no message window opened", !(await ev("!!__fv.state.dict")));
check("1: still Waiting for Hey", await ev("__fv.state.standby && __fv.state.micOn"));
// The switch sound once, never the listening tone (other status cues, a mock turn's "typed", may come).
const okChimes = (c) => c.filter((x) => x === "wake").length === 1 && !c.includes("listen_start") && !c.includes("brief");
check("1: the switch sound, not the listening tone", okChimes(await ev("__chimes")), JSON.stringify(await ev("__chimes")));
check("1: nothing said (no name, no greeting)", (await ev("__said.length")) === 0, JSON.stringify(await ev("__said")));
check("1: its waiting reply is not played", !(await said("gw1")));
check("1: the reply keeps its place (still held, unread)", await heldHas(HB, "gw1"));
const w1 = await evs(m, "wake");
check("1: logged as a wake with goto", w1.length === 1 && w1[0].goto === "go to" && w1[0].prior === "standby", JSON.stringify(w1));
check("1: nothing sent", (await evs(m, "send")).length === 0);

// 2. Hands-free: "Show FitBot" from the operator.
await fromOperator();
await ev("__fv.enterHandsFree('test').then(() => true, () => true)");
check("2: hands-free on", await waitFor("__fv.state.micOn && !__fv.state.standby", 8000));
await waitFor("!__fv.queue.isActive", 6000);
await clear();
await ev("(__chimes.length = 0, true)");
m = await mark();
await wakeWith("Show FitBot");
check("2: it switches", await waitFor(`__fv.state.activeId === ${JSON.stringify(HB)}`, 8000));
await sleep(3000);
check("2: still hands-free", await ev("__fv.state.micOn && !__fv.state.standby"));
check("2: no message window", !(await ev("!!__fv.state.dict")));
check("2: nothing sent", (await evs(m, "send")).length === 0, JSON.stringify(await evs(m, "send")));
check("2: the switch sound, not the listening tone", okChimes(await ev("__chimes")), JSON.stringify(await ev("__chimes")));
check("2: nothing said", (await ev("__said.filter((x) => x.name || /^Hey, /.test(x.text)).length")) === 0, JSON.stringify(await ev("__said")));
const w2 = await evs(m, "wake");
check("2: logged as a wake with goto show", w2.length === 1 && w2[0].goto === "show" && w2[0].prior === "handsfree", JSON.stringify(w2));

// 3. Hands-free on the operator: "Show FitBot the logs" is a message to it, not a switch.
await fromOperator();
await waitFor("!__fv.queue.isActive", 6000);
m = await mark();
await wakeWith("Show FitBot the logs");
check("3: sent as a message", await waitFor(`(window.__clogData || []).slice(${m}).some((e) => e.ev === "send")`, 10000));
check("3: no switch", (await ev("__fv.state.activeId")) === OP);
check("3: no goto wake", (await evs(m, "wake")).length === 0);

// 4. Unchanged: a bare "Hey FitBot" from Waiting for Hey opens a message window.
await sleep(4000);
await fromOperator();
await standby();
m = await mark();
await wakeWith("Hey FitBot");
check("4: the Hey wake switches", await waitFor(`__fv.state.activeId === ${JSON.stringify(HB)}`, 8000));
check("4: and opens a message window", await waitFor("!!__fv.state.dict", 4000));

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
