// Headless check: "Quietly" as a second wake word (2026-11-11). "Quietly FitBot, log two
// eggs" is sent confirm only (the reply shown, never spoken), with a soft cue instead of the
// wake tone and greeting, and once the bridge says "delivered" (not merely accepted) the
// target agent says "Received." once, in its own voice. The real app.js in mock mode, the mock
// bridge in delivery lifecycle mode, every spoken line recorded at the speech queue:
//  1. a quiet wake from Waiting for Hey: confirm only, no reply spoken, one "Received." in the
//     target's voice, and only after the state is delivered (held on unsent text first)
//  2. a bare "Quietly <name>": the soft cue, no greeting, no wake tone
//  3. a quiet message whose delivery fails: no "Received."
//  4. an ordinary "Hey" message: no "Received.", its reply is spoken
//  5. "Quietly, check the logs" (no name): to the session on screen, confirm only
//  6-8. "Silently" is the same wake word: named, nameless (session on screen), and mid-sentence
//     ("he left silently") no wake
//  2026-12-03: Quietly, Silently and Briefly never switch (he stays on the session he was on).
//  9-11. "Briefly": its own cue, sent brief to the target, its first sentence spoken in the
//     target's voice while he stays put; a follow-up in the window is brief to it too; a bare
//     "Briefly <name>" opens a message for it
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/quietly.check.mjs        (needs Chrome and node 22)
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

const PROFILE = checkTemp("quietly");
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
// Silence from the fake mic, the real detector muted: the check is the only speech.
await ev("(__fake.amp = 0, window.__fvNoVad = true, true)");
const sttSays = (text) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) });


const dlv = (d) => fetch(`${BASE}/mock/delivery`, { method: "POST", body: JSON.stringify(d) });
await dlv({ mode: "lifecycle", deliver_ms: 300, hold: null, fail: null, fail_count: 0, reset: true });
// Every line that reaches the speech queue, with its voice and the delivery states of quiet
// messages at that moment; every chime by name.
await ev(`(() => {
  window.__said = [];
  const q = __fv.queue, f = q.enqueue.bind(q);
  q.enqueue = (text, v, meta) => {
    __said.push({ text, voice: v?.voice, turn: meta?.turn_id ?? null, greeting: !!meta?.greeting, received: !!meta?.received, sid: meta?.sid,
      ack: [...__fv.deliveries.items.values()].filter((x) => x.ack).map((x) => ({ id: x.id, state: x.state, legacy: !!x.legacy })) });
    return f(text, v, meta);
  };
  window.__chimes = [];
  const c = __fv.cues.chime.bind(__fv.cues);
  __fv.cues.chime = (n, o) => (__chimes.push(n), c(n, o));
  __fv.state.talkMuted = false;
  __fv.wakeCfg.sendPauseSec = 1.5;
  return true;
})()`);
const T = await ev("__fv.currentWakeTargets().filter((t) => t.label === 'FitBot').map((t) => ({ id: t.id, label: t.label }))[0]");
const HB = T.id;
const VOICE = "af_bella"; // FitBot's own voice in the mock roster (the system voice is af_heart)
const said = () => ev("__said.slice()");
const received = async () => (await said()).filter((x) => x.text === "Received.");
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)}).length`);

async function standby() {
  await ev("__fv.enterStandby('test').then?.(() => true) ?? true");
  await waitFor("__fv.state.micOn && __fv.state.standby && !__fv.state.dict", 8000);
  await sleep(600);
}
async function wakeWith(text) {
  await sttSays(text);
  await ev("(__fv.inject(1.2, {}), true)");
}

// 1. Quietly <name>, a message, held on unsent text before it is delivered.
await standby();
await dlv({ hold: "unsent_text" });
const sends0 = await clogs("send");
await ev("(__said.length = 0, __chimes.length = 0, true)");
await wakeWith(`Quietly ${T.label}, log two eggs`);
const open1 = await waitFor(`!!__fv.state.dict && __fv.state.dict.sid === ${JSON.stringify(HB)} && __fv.state.dict.quietWake`, 8000);
check("1: a quiet message is open to the target", open1, JSON.stringify(await ev("(window.__clogData || []).slice(-12).map((e) => e.ev + ' ' + JSON.stringify(e).slice(0, 140))")));
check("1: sent after the pause", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "send").length > ${sends0}`, 10000));
check("1: logged as confirm only", await waitFor(`(window.__clogData || []).some((e) => e.ev === "send-quiet")`, 3000));
const it1 = await ev("[...__fv.deliveries.items.values()].filter((x) => x.ack).map((x) => ({ id: x.id, state: x.state, confirmOnly: !!x.confirmOnly, text: x.text }))");
check("1: the delivery record is confirm only, the words after the name", it1.length === 1 && it1[0].confirmOnly && /log two eggs/i.test(it1[0].text) && !/quietly/i.test(it1[0].text), JSON.stringify(it1));
await sleep(1800);
check("1: no Received while the terminal has unsent text", (await received()).length === 0 && it1[0].state !== "delivered", JSON.stringify(await received()));
await fetch(`${BASE}/mock/delivery/release`, { method: "POST", body: "{}" });
check("1: delivered", await waitFor(`[...__fv.deliveries.items.values()].some((x) => x.ack && x.state === "delivered")`, 8000));
await waitFor(`__said.some((x) => x.text === "Received.")`, 5000);
await sleep(4000); // the mock's reply streams in
const r1 = await received();
check("1: exactly one Received.", r1.length === 1, JSON.stringify(r1));
check("1: in the target's own voice", r1[0]?.voice === VOICE && r1[0]?.sid === HB, JSON.stringify(r1[0]));
check("1: said only once the state was delivered", r1[0]?.ack?.every((x) => x.state === "delivered" && !x.legacy), JSON.stringify(r1[0]?.ack));
const s1 = await said();
check("1: zero speech of the reply", s1.filter((x) => x.turn != null).length === 0, JSON.stringify(s1.map((x) => x.text)));
check("1: the reply came and ended with the done cue (confirm only)", await waitFor("__chimes.includes('typed')", 8000), JSON.stringify(await ev("__chimes")));
// 2026-12-03: Quietly never switches. He stays on the session he was on; the reply is shown in
// the target's notice (or the transcript, when the target is the one on screen).
check("1: no switch: still on the session he was on", (await ev("__fv.state.activeId")) === A, JSON.stringify({ active: await ev("__fv.state.activeId"), A, HB }));
check("1: the reply is shown", await ev(A === HB ? "[...document.querySelectorAll('#transcript .msg.assistant')].some((b) => b.textContent.trim().length > 10)"
  : `(__fv.state.sessionHeld[${JSON.stringify(HB)}] || []).length > 0`), JSON.stringify(await ev("Object.keys(__fv.state.sessionHeld || {})")));
check("1: no greeting spoken, soft cue instead of the wake tone", !s1.some((x) => x.greeting) && (await ev("__chimes.includes('listen_start') && !__chimes.includes('wake')")), JSON.stringify(await ev("__chimes")));
await waitFor("!__fv.state.followUp && !__fv.state.dict", 8000);

// 2. A bare "Quietly <name>": soft cue, no greeting; then the words, still quiet.
await standby();
await ev("(__said.length = 0, __chimes.length = 0, true)");
await wakeWith(`Quietly ${T.label}`);
check("2: a quiet message is open", await waitFor(`!!__fv.state.dict && __fv.state.dict.quietWake`, 8000));
await sleep(1200);
const s2 = await said();
check("2: no greeting, no wake tone, the soft cue", !s2.some((x) => x.greeting) && s2.length === 0 && (await ev("__chimes.includes('listen_start') && !__chimes.includes('wake')")), JSON.stringify({ s2, ch: await ev("__chimes") }));
await wakeWith("log a banana");
check("2: the words after the pause go confirm only", await waitFor(`[...__fv.deliveries.items.values()].some((x) => x.ack && x.confirmOnly && /log a banana/.test(x.text))`, 10000));
check("2: Received once delivered", await waitFor(`__said.filter((x) => x.text === "Received.").length === 1`, 8000));
await sleep(3000);
await waitFor("!__fv.state.followUp && !__fv.state.dict", 8000);

// 3. A quiet message that fails: no Received.
await standby();
await ev("(__said.length = 0, true)");
await dlv({ hold: null, fail: "404", fail_count: 1 });
const f0 = await clogs("delivery-failed");
await wakeWith(`Quietly ${T.label}, log a coffee`);
check("3: the send failed", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "delivery-failed").length > ${f0}`, 15000));
await sleep(2000);
check("3: no Received on failure", (await received()).length === 0, JSON.stringify(await said()));
await dlv({ fail: null, fail_count: 0 });
await waitFor("!__fv.state.followUp && !__fv.state.dict", 8000);

// 4. An ordinary Hey message: no Received, its reply is spoken.
await standby();
await ev("(__said.length = 0, __chimes.length = 0, true)");
await wakeWith(`Hey ${T.label}, how did I sleep`);
check("4: a Hey message is open, not quiet", await waitFor(`!!__fv.state.dict && !__fv.state.dict.quietWake`, 8000));
check("4: its reply is spoken", await waitFor(`__said.some((x) => x.turn != null)`, 15000));
await sleep(1000);
check("4: no Received for a Hey message", (await received()).length === 0, JSON.stringify((await said()).map((x) => x.text)));
check("4: the wake tone", await ev("__chimes.includes('wake')"));
await waitFor("!__fv.queue.isActive", 15000);
await waitFor("!__fv.state.followUp && !__fv.state.dict", 8000);

// 5. "Quietly, check the logs" (no name): the session on screen, confirm only.
await standby();
const onScreen = await ev("__fv.state.activeId");
await ev("(__said.length = 0, true)");
const q5 = await ev(`(window.__clogData || []).filter((e) => e.ev === "wake" && e.quiet && e.id === ${JSON.stringify(onScreen)}).length`);
await wakeWith("Quietly, check the logs");
check("5: a quiet wake to the session on screen", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "wake" && e.quiet && e.id === ${JSON.stringify(onScreen)}).length > ${q5}`, 8000));
check("5: sent confirm only", await waitFor(`[...__fv.deliveries.items.values()].some((x) => x.ack && x.confirmOnly && /check the logs/.test(x.text) && x.sid === ${JSON.stringify(onScreen)})`, 10000));
check("5: Received once delivered", await waitFor(`__said.some((x) => x.text === "Received." && x.sid === ${JSON.stringify(onScreen)})`, 8000));
await sleep(3000);
await waitFor("!__fv.state.followUp && !__fv.state.dict", 8000);

// 6. "Silently" is the same word: "Silently FitBot, log two eggs".
await standby();
await ev("(__said.length = 0, __chimes.length = 0, true)");
await wakeWith(`Silently ${T.label}, log two eggs`);
check("6: Silently opens a quiet message to the target", await waitFor(`!!__fv.state.dict && __fv.state.dict.sid === ${JSON.stringify(HB)} && __fv.state.dict.quietWake`, 8000));
check("6: sent confirm only, without the wake word", await waitFor(`[...__fv.deliveries.items.values()].some((x) => x.ack && x.confirmOnly && x.sid === ${JSON.stringify(HB)} && /log two eggs/.test(x.text) && !/silent/i.test(x.text))`, 10000));
check("6: Received in the target's own voice", await waitFor(`__said.some((x) => x.text === "Received." && x.sid === ${JSON.stringify(HB)} && x.voice === ${JSON.stringify(VOICE)})`, 8000));
await sleep(4000);
const s6 = await said();
check("6: zero speech of the reply, no greeting, soft cue", s6.filter((x) => x.turn != null).length === 0 && !s6.some((x) => x.greeting) && (await ev("__chimes.includes('listen_start') && !__chimes.includes('wake')")), JSON.stringify({ s6: s6.map((x) => x.text), ch: await ev("__chimes") }));
await waitFor("!__fv.state.followUp && !__fv.state.dict", 8000);

// 7. "Silently, check the logs" (no name): the session on screen, confirm only.
await standby();
await ev("(__said.length = 0, true)");
await wakeWith("Silently, check the logs");
check("7: Silently with no name goes to the session on screen, confirm only", await waitFor(`[...__fv.deliveries.items.values()].some((x) => x.ack && x.confirmOnly && /check the logs/.test(x.text) && !/silent/i.test(x.text) && x.sid === ${JSON.stringify(onScreen)})`, 10000));
check("7: Received once delivered", await waitFor(`__said.filter((x) => x.text === "Received." && x.sid === ${JSON.stringify(onScreen)}).length === 1`, 8000));
await sleep(3000);
await waitFor("!__fv.state.followUp && !__fv.state.dict", 8000);

// 8. "he left silently": the word mid-sentence is not a wake.
await standby();
await ev("(__said.length = 0, __chimes.length = 0, true)");
const w8 = await clogs("wake"), n8 = await ev("__fv.deliveries.items.size");
await wakeWith("he left silently");
await sleep(3000);
check("8: mid-sentence Silently does not wake or send", !(await ev("!!__fv.state.dict")) && (await clogs("wake")) === w8 && (await ev("__fv.deliveries.items.size")) === n8 && (await received()).length === 0,
  JSON.stringify({ dict: await ev("!!__fv.state.dict"), wakes: (await clogs("wake")) - w8, said: await said() }));

// 9-11. "Briefly" (2026-12-03): a one-line answer, spoken, its own cue, no switch; from another
// session on screen. 9: "Briefly FitBot, ..."; 10: a follow-up in the window is brief and to
// FitBot too; 11: a bare "Briefly FitBot" opens a message for it, still no switch.
const [B] = await ev(`__fv.state.sessions.filter((s) => s.attachable !== false && s.session_id !== ${JSON.stringify(HB)}).slice(0, 1).map((s) => s.session_id)`);
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 5000);
await standby();
await ev("(__said.length = 0, __chimes.length = 0, true)");
await wakeWith(`Briefly ${T.label}, I just had two eggs`);
check("9: a brief message is open to the target, he stays where he was", await waitFor(`!!__fv.state.dict && __fv.state.dict.sid === ${JSON.stringify(HB)} && __fv.state.dict.briefWake && __fv.state.activeId === ${JSON.stringify(B)}`, 8000));
check("9: its own cue, not the wake tone or the soft one", await ev("__chimes.includes('brief') && !__chimes.includes('wake') && !__chimes.includes('listen_start')"), JSON.stringify(await ev("__chimes")));
check("9: sent brief to the target, without the wake word", await waitFor(`[...__fv.deliveries.items.values()].some((x) => x.brief && x.sid === ${JSON.stringify(HB)} && /two eggs/.test(x.text) && !/briefly/i.test(x.text) && !x.confirmOnly)`, 10000));
check("9: a chip says where it went", await waitFor(`[...document.querySelectorAll('.relay-chip')].some((el) => /two eggs/.test(el.textContent) && /Sent to/.test(el.textContent))`, 5000));
check("9: its one-line answer is spoken, in the target's voice", await waitFor(`__said.some((x) => x.turn != null && x.sid === ${JSON.stringify(HB)})`, 15000), JSON.stringify(await said()));
await sleep(4000); // the rest of the mock's reply streams in
const s9 = await said();
const t9 = s9.filter((x) => x.turn != null && x.sid === HB);
check("9: only its first sentence is spoken, in FitBot's voice", t9.length === 1 && t9[0].voice === VOICE, JSON.stringify(s9.map((x) => [x.text, x.sid, x.voice])));
check("9: no Received., no greeting", !s9.some((x) => x.text === "Received." || x.greeting), JSON.stringify(s9.map((x) => x.text)));
check("9: still on the session he was on", (await ev("__fv.state.activeId")) === B);

// 10. A follow-up in the window: to FitBot, brief, no switch (its reply held back meanwhile,
// so no reply is playing when he goes on: speech over a reply is taken for its echo).
await waitFor("!__fv.state.followUp && !__fv.state.dict && !__fv.queue.isActive", 15000);
await standby();
await dlv({ hold: "unsent_text" });
await wakeWith(`Briefly ${T.label}, I had a banana`);
await waitFor(`[...__fv.deliveries.items.values()].some((x) => x.brief && /banana/.test(x.text))`, 10000);
const fuOpen = await waitFor(`!!__fv.state.followUp && __fv.state.followUp.sid === ${JSON.stringify(HB)} && __fv.state.followUp.brief`, 3000);
if (fuOpen) {
  await wakeWith("and a coffee");
  check("10: a follow-up to FitBot, brief", await waitFor(`[...__fv.deliveries.items.values()].some((x) => x.brief && x.sid === ${JSON.stringify(HB)} && /coffee/.test(x.text))`, 10000));
  check("10: still on the session he was on", (await ev("__fv.state.activeId")) === B);
} else check("10: the follow-up window opened for FitBot", false, JSON.stringify(await ev("__fv.state.followUp")));
await dlv({ hold: null });
await fetch(`${BASE}/mock/delivery/release`, { method: "POST", body: "{}" });
await sleep(3000);
await waitFor("!__fv.state.followUp && !__fv.state.dict", 10000);

// 11. A bare "Briefly FitBot": a message for FitBot, no greeting, no switch.
await standby();
await ev("(__said.length = 0, __chimes.length = 0, true)");
await wakeWith(`Briefly ${T.label}`);
check("11: a brief message is open to FitBot", await waitFor(`!!__fv.state.dict && __fv.state.dict.sid === ${JSON.stringify(HB)} && __fv.state.dict.briefWake`, 8000));
await sleep(1500);
check("11: no greeting, still on his session", !(await said()).some((x) => x.greeting) && (await ev("__fv.state.activeId")) === B, JSON.stringify(await said()));
await wakeWith("what's my step count");
check("11: the words go brief to FitBot", await waitFor(`[...__fv.deliveries.items.values()].some((x) => x.brief && x.sid === ${JSON.stringify(HB)} && /step count/.test(x.text))`, 10000));
check("11: still on his session after it went", (await ev("__fv.state.activeId")) === B);

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
