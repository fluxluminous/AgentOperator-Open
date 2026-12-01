// Headless check: "Hey X" switches without playing X's waiting reply (invoking an agent by
// "Hey" and its name must not start playing where it left off). The real app.js in mock mode:
//  1. a bare "Hey AtlasBot" from another agent: it switches and listens; AtlasBot's waiting
//     reply is not spoken and keeps its place (still held, unread)
//  2. a single tap with nothing speaking then plays it (the normal play control)
//  3. "Hey AtlasBot, list the new arrivals": the message is sent; the waiting reply is not spoken
//  4. unchanged: a tap switch (selectSession by tap) still plays the waiting reply on arrival
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/heysilent.check.mjs        (needs Chrome and node 22)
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

const PROFILE = mkdtempSync(join(tmpdir(), "heysilent-"));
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


const RB = await sidOf("AtlasBot"), OP = await sidOf("Agent Operator");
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

// 1. A bare "Hey AtlasBot" while AtlasBot has a reply waiting.
await fromOperator();
await reply(RB, "hs1", "A reply that waited for him.");
check("1: AtlasBot's notice shows", await waitFor(`!!document.querySelector('.held-chip[data-sid="${RB}"]')`, 5000));
await standby();
await clear();
let m = await mark();
await wakeWith("Hey AtlasBot");
check("1: the bare wake switches", await waitFor(`__fv.state.activeId === ${JSON.stringify(RB)}`, 8000));
await sleep(4000);
check("1: its waiting reply is not spoken", !(await said("hs1")), JSON.stringify(await ev("__said")));
check("1: no arrival autoplay", (await autoplayEnter(m)) === 0);
check("1: the reply keeps its place (still held, unread)", await heldHas(RB, "hs1"));
check("1: nothing but the name is said (as before)", (await ev("__said.slice()")).every((x) => x.name || /^Hey, /.test(x.text)), JSON.stringify(await ev("__said")));

// 2. A tap with nothing speaking plays it (the normal control). The wake's message window is
// still open with nothing said: a first tap ends it ("Nothing to send"), as it would for the user.
if (await ev("!!__fv.state.dict")) await ev("(__fv.tapAction('tap'), true)");
await waitFor("!__fv.state.dict", 8000);
await sleep(1500); // past the tap gap: the next tap is a new single press
check("2: the reply still waits after the window closes", !(await said("hs1")) && (await heldHas(RB, "hs1")), JSON.stringify(await ev("__said")));
await waitFor("!__fv.queue.isActive", 8000);
await clear();
m = await mark();
await ev("(__fv.tapAction('tap'), true)");
check("2: a tap then plays the waiting reply", await waitFor(`__said.some((x) => x.turn === "hs1")`, 6000),
  JSON.stringify(await ev(`[__said, (window.__clogData || []).slice(${m}).map((e) => e.ev + (e.why ? ":" + e.why : ""))]`)));
await ev("(__fv.queue.flush(), true)");

// 3. "Hey AtlasBot, list the new arrivals" while a reply waits: the message goes, the reply stays.
await fromOperator();
await reply(RB, "hs3", "Another reply that waited for him.");
await standby();
await clear();
m = await mark();
await wakeWith("Hey AtlasBot, list the new arrivals");
check("3: the wake opens a message to AtlasBot", await waitFor(`__fv.state.activeId === ${JSON.stringify(RB)}`, 8000));
check("3: sent", await waitFor(`(window.__clogData || []).slice(${m}).some((e) => e.ev === "send")`, 10000));
await sleep(3000);
check("3: its waiting reply is not spoken", !(await said("hs3")), JSON.stringify(await ev("__said")));
check("3: no arrival autoplay", (await autoplayEnter(m)) === 0);

// 4. Unchanged: a tap switch still plays the waiting reply on arrival.
await sleep(4000); // the mock's reply to "list the new arrivals" streams in
await fromOperator();
await reply(RB, "hs4", "A reply for a tap switch.");
await sleep(300);
await clear();
await ev(`__fv.selectSession(${JSON.stringify(RB)}).then(() => true)`);
check("4: the tap switch arrives", await arrive(RB));
check("4: a tap switch still plays the waiting reply", await waitFor(`__said.some((x) => x.turn === "hs4")`, 6000), JSON.stringify(await ev("__said")));

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
