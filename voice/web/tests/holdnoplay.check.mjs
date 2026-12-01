// Headless check: while a talk is open on this device, no reply or message from any session
// starts to play (while the button is held outside the app, new messages from sessions are not
// played). The bug: a Bluetooth hold begun locked (the app's own recording); 6 s in, an
// agent's reply to the operator arrived and the hidden page started it, then handed it to the
// app's background voice, which spoke over the dictation; opened, the page went on with it.
// The real app.js in mock mode; the iPhone shell, ButtonLink and the app's recordings faked:
//  0. control: hidden, no talk open, a reply plays at once
//  1. hidden, a button talk the app records: a reply, an agent's reply and an app line arrive;
//     nothing is said (no clip asked for, nothing queued); released, the user's message goes first and
//     then all of them play, in the order they came, none dropped
//  2. begun hidden, opened with the button still down: still nothing said, before or after the
//     opening; released, it plays in order
//  3. the app sends it itself (another session's talk released to the app): plays after "sent"
//  4. cancelled in the app (nothing kept): what waited plays
//  5. the page's own button hold with the app in front: the same rule (already held before)
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/holdnoplay.check.mjs        (needs Chrome and node 22)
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

const PROFILE = mkdtempSync(join(tmpdir(), "holdnoplay-"));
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

const fire = (button, phase) => ev(`(__btn.fire(${JSON.stringify(button)}, ${JSON.stringify(phase)}), true)`);
const shown = () => waitFor("Boolean(__fv.state.hold?.native && !__fv.state.hold.released)", 4000);

const ttsLog = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
const inject = (e) => ev(`(__fv.onStreamEvent(${JSON.stringify(e)}, __fv.state.stream), true)`);
const spoken = () => ev(`[...__fv.queue.history.map((x) => x.text), ...(__fv.queue.playing ? [__fv.queue.playing.text] : []), ...__fv.queue.items.map((x) => x.text)]`);
const silent = () => ev(`!__fv.queue.isActive && !__fv.queue.playing && __fv.queue.items.length === 0`);
const sendsN = () => ev("__net.sends.length");
const quietAll = async () => {
  await ev(`(__fv.queue.flush?.(), true)`);
  await waitFor("!__fv.queue.isActive", 8000);
  await sleep(300);
};
let turnN = 0;
/** A reply in the session on screen: sentences as the bridge sends them. */
const reply = async (texts) => {
  const tid = `hnp${++turnN}`;
  for (let i = 0; i < texts.length; i++) await inject({ type: "sentence", turn_id: tid, index: i, text: texts[i] });
  return tid;
};
/** An agent's turn in the session on screen (not the user's), as in the bug. */
const agentReply = async (texts) => {
  const tid = `ext-hnp${++turnN}`;
  await inject({ external: true, type: "turn_start", turn_id: tid, origin: "agent", attention: true });
  for (let i = 0; i < texts.length; i++) await inject({ external: true, type: "sentence", turn_id: tid, index: i, text: texts[i] });
  return tid;
};
const inOrder = (list, want) => {
  let k = -1;
  for (const w of want) {
    const j = list.indexOf(w, k + 1);
    if (j < 0) return false;
    k = j;
  }
  return true;
};
await ev(`(() => { localStorage.setItem('fleetvoice.lastTouchAt', String(Date.now())); __fv.state.quiet = false; __fv.state.voiceOff = false; __fv.state.talkMuted = false; return true; })()`);

// 0. Control: hidden, no talk open: a reply plays at once.
await ev(`(__setVis("hidden"), true)`);
await sleep(300);
const C0 = ["Control reply plays while hidden."];
await reply(C0);
check("0: hidden, no talk open: the reply plays", await waitFor(`__fv.queue.history.some((x) => x.text === ${JSON.stringify(C0[0])}) || __fv.queue.playing?.text === ${JSON.stringify(C0[0])}`, 8000));
await quietAll();

// 1. Hidden, a button talk the app records.
await sttSays("first held message words");
let s0 = await sendsN();
let t0 = (await ttsLog()).length;
await ev(`(__ptt.begin("bt1", ${JSON.stringify(A)}), true)`);
await sleep(200);
check("1: the page knows a talk is open", await ev("__fv.talkOpen() === true"));
const R1 = ["Reply one arrives during the hold.", "Reply one second sentence."];
const G1 = ["An agent reply arrives during the hold."];
await reply(R1);
await agentReply(G1);
await ev(`(__fv.speakSystem("An app line during the hold."), true)`);
await sleep(1500);
check("1: nothing is said while he holds", await silent(), JSON.stringify(await spoken()));
check("1: no clip asked for", (await ttsLog()).length === t0, JSON.stringify((await ttsLog()).slice(t0)));
check("1: the replies wait (none dropped)", (await ev("(__fv.state.held || []).length + (__fv.state.holdSpeech || []).length")) === 4);
check("1: no hand-over to the background voice", (await clogN("bg-enter")) === 0);
let before = (await spoken()).length;
await ev(`(__ptt.end(), true)`); // the button's release: the app offers the clip, the page sends it
check("1: his message is sent", await waitFor(`__net.sends.length === ${s0 + 1}`, 8000));
check("1: then what waited plays, in the order it came", await waitFor(`(() => { const l = [...__fv.queue.history.map((x) => x.text)]; return ${JSON.stringify([...R1, ...G1])}.every((t) => l.includes(t)); })()`, 20000), JSON.stringify(await spoken()));
check("1: in order", inOrder(await spoken(), [...R1, ...G1]), JSON.stringify(await spoken()));
check("1: the app line too", await waitFor(`__fv.queue.history.some((x) => /An app line during the hold/.test(x.text))`, 10000), JSON.stringify(await spoken()));
check("1: the talk is closed", await ev("__fv.talkOpen() === false"));
await quietAll();

// 2. Begun hidden, opened with the button still down.
await sttSays("second held message words");
s0 = await sendsN();
t0 = (await ttsLog()).length;
await ev(`(__ptt.begin("bt2", ${JSON.stringify(A)}), true)`);
await sleep(200);
const R2 = ["Reply two arrives while locked."];
const R2b = ["Reply two more arrives once opened."];
await reply(R2);
await ev(`(__setVis("visible"), true)`);
check("2: opened: the talk shows as a button hold", await shown());
await sleep(300);
await reply(R2b);
await sleep(1200);
check("2: still nothing said after the opening", (await silent()) && (await ttsLog()).length === t0, JSON.stringify(await spoken()));
await ev(`(__ptt.end(), true)`);
check("2: his message is sent", await waitFor(`__net.sends.length === ${s0 + 1}`, 8000));
check("2: then both play in order", await waitFor(`${JSON.stringify([...R2, ...R2b])}.every((t) => __fv.queue.history.some((x) => x.text === t))`, 20000) && inOrder(await spoken(), [...R2, ...R2b]), JSON.stringify(await spoken()));
await quietAll();
await idle();

// 3. The app sends it itself: plays after its "sent".
await ev(`(__setVis("hidden"), true)`);
await sleep(300);
t0 = (await ttsLog()).length;
await ev(`(__ptt.begin("bt3", "someone-else"), true)`);
const R3 = ["Reply three waits for the app's send."];
await reply(R3);
await sleep(1000);
check("3: nothing said while he holds", (await silent()) && (await ttsLog()).length === t0);
await ev(`(() => { const it = __ptt.items.find((x) => x.uid === "bt3"); it.state = "sending"; __ptt.fire({ type: "recording", uid: "bt3", ms: 1500, sid: "someone-else" }); return true; })()`);
await sleep(800);
check("3: released, still being sent: still nothing said", (await silent()) && (await ttsLog()).length === t0, JSON.stringify(await spoken()));
await ev(`(() => { const it = __ptt.items.find((x) => x.uid === "bt3"); it.state = "sent"; it.sentAt = Date.now(); __ptt.fire({ type: "sent", uid: "bt3", sid: "someone-else" }); return true; })()`);
check("3: sent: it plays", await waitFor(`__fv.queue.history.some((x) => x.text === ${JSON.stringify(R3[0])}) || __fv.queue.playing?.text === ${JSON.stringify(R3[0])}`, 10000), JSON.stringify(await spoken()));
await ev(`(__ptt.items = __ptt.items.filter((x) => x.uid !== "bt3"), true)`);
await quietAll();

// 4. Cancelled in the app (nothing kept): what waited plays.
t0 = (await ttsLog()).length;
await ev(`(__ptt.begin("bt4", ${JSON.stringify(A)}), true)`);
const R4 = ["Reply four waits for the cancel."];
await reply(R4);
await sleep(1000);
check("4: nothing said while he holds", (await silent()) && (await ttsLog()).length === t0);
await ev(`(__ptt.items = __ptt.items.filter((x) => x.uid !== "bt4"), __ptt.fire({ type: "discarded", uid: "bt4" }), true)`);
check("4: cancelled: it plays", await waitFor(`__fv.queue.history.some((x) => x.text === ${JSON.stringify(R4[0])}) || __fv.queue.playing?.text === ${JSON.stringify(R4[0])}`, 10000), JSON.stringify(await spoken()));
await quietAll();

// 5. The page's own button hold, app in front: the same rule.
await ev(`(__setVis("visible"), true)`);
await sleep(300);
await sttSays("page hold words");
s0 = await sendsN();
t0 = (await ttsLog()).length;
await fire("ptt", "down");
check("5: the page records the button's talk", await waitFor("__fv.state.hold?.confirmed && !__fv.state.hold.released && !__fv.state.hold.native", 3000));
await talk(true);
const R5 = ["Reply five arrives during a page hold."];
await reply(R5);
await sleep(1000);
check("5: nothing said while he holds", (await silent()) && (await ttsLog()).length === t0, JSON.stringify(await spoken()));
await talk(false);
await sleep(300);
await fire("ptt", "up");
check("5: his message is sent", await waitFor(`__net.sends.length === ${s0 + 1}`, 8000));
check("5: then it plays", await waitFor(`__fv.queue.history.some((x) => x.text === ${JSON.stringify(R5[0])}) || __fv.queue.playing?.text === ${JSON.stringify(R5[0])}`, 15000), JSON.stringify(await spoken()));

check("no page errors", errors.length === 0, errors.join(" | "));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
