// Headless check: the system voice says a session is blocked on a permission prompt, only in a
// gap (blockedvoice.js; Casey, 2026-11-28)
// The real app.js in mock mode; the roster's blocked rows and the
// app's own recordings (Push to Talk events) faked:
//  1. blocked while nothing plays: the line is said, in the system voice, once
//  2. a reply playing: the line waits for its end, then follows it (the reply is not cut)
//  3. a talk open (the app's recording): nothing said until the talk ends, then the line
//  4. still blocked on later roster polls and after a reload: never said again
//  5. unblocked and blocked anew (and a new ask, need_at): said again
//  6. two at once: one line naming both
//  7. setting blockedVoice off: nothing said; on again, a new block is said
//  8. muted: not said; nothing is marked heard or unheard by it
// Muted audio, fake media devices only, closes what it starts.
//   node web/tests/blockedvoice.check.mjs        (needs Chrome and node 22)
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

const PROFILE = checkTemp("blockedvoice");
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

// The fake shell, visibility, the app's recordings and the roster, installed before app.js runs.
const FAKE = `(() => {
  // The page only: injected scripts run in every frame, and the usage sheet's sandboxed frame
  // (index.html tokenPageFrame since Dec 9, no allow-same-origin) throws on sessionStorage.
  if (window !== window.top) return;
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
  // The roster as the bridge lists it, with the sessions this check blocks (needs_attention).
  const B = (window.__blocked = JSON.parse(sessionStorage.getItem("__blocked") || "{}")); // kept over a reload
  const of = window.fetch.bind(window);
  window.fetch = async (url, init) => {
    const u = String(url);
    const r = await of(url, init);
    if (!/api\\/sessions(\\?|$)/.test(u.replace(/^.*?(api\\/)/, "$1")) || (init?.method && init.method !== "GET")) return r;
    let rows;
    try { rows = await r.clone().json(); } catch { return r; }
    if (!Array.isArray(rows)) return r;
    for (const row of rows) row.attachable = true; // every agent the app can open: each has its pill (Dec 17)
    for (const row of rows) if (row.session_id in B) { row.state = "needs_attention"; row.need = "Claude needs your permission to use Bash"; row.need_at = B[row.session_id]; }
      else if (row.state === "needs_attention" || row.state === "blocked") row.state = "idle";
    return new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json" } });
  };
})();`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 3, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads with the fake shell", await waitFor("!!window.__fv && !!__fv.blockedWatch && __fv.state.sessions.length > 3", 15000));
const [A] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).map((s) => s.session_id)");
// Agents the app can open: only those have a pill, and nothing is said without its pill (Dec 17).
const [B, C, D] = await ev(`__fv.state.sessions.filter((s) => s.session_id !== ${JSON.stringify(A)} && s.attachable !== false && (s.name || s.summary) && !(s.aliases || []).includes("operator")).map((s) => s.session_id)`);
// Who may interrupt him (interrupt.js, Dec 17): B, C and D are agents he started with himself just now;
// In case 9 his start with C is gone, so its block waits silently as its red pill.
await ev(`(localStorage.setItem("fleetvoice.startedByHim", JSON.stringify({ [${JSON.stringify(B)}]: Date.now(), [${JSON.stringify(C)}]: Date.now(), [${JSON.stringify(D)}]: Date.now() })), true)`);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
const nameOf = (sid) => ev(`(() => { const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(sid)}); return s.name || s.summary || ""; })()`);
const NB = await nameOf(B), NC = await nameOf(C), ND = await nameOf(D);
const lineOf = (n) => `${n} is blocked and needs you.`;
// The red pill first, then the line (Dec 17): every 20 ms, the first moment each line is queued and
// whether its agent's pill was on screen at that moment.
const SIDS = { [NB]: B, [NC]: C, [ND]: D };
await ev(`(() => {
  window.__pillFirst = {};
  const sids = ${JSON.stringify(SIDS)};
  setInterval(() => {
    const q = __fv.queue;
    for (const x of [...(q.playing ? [q.playing] : []), ...q.items]) {
      const m = /^(.*) is blocked and needs you\.$/.exec(x.text || "");
      if (!m || !sids[m[1]] || x.text in __pillFirst) continue;
      __pillFirst[x.text] = !!document.querySelector('#heldChips .held-chip-wrap[data-sid="' + sids[m[1]] + '"][data-blocked]');
    }
  }, 20);
  return true;
})()`);

const inject = (e) => ev(`(__fv.onStreamEvent(${JSON.stringify(e)}, __fv.state.stream), true)`);
const ttsLog = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json());
const said = (text) => ev(`__fv.queue.history.filter((x) => x.text === ${JSON.stringify(text)}).length + (__fv.queue.playing?.text === ${JSON.stringify(text)} && !__fv.queue.history.includes(__fv.queue.playing) ? 1 : 0)`);
const queued = (text) => ev(`[...(__fv.queue.playing ? [__fv.queue.playing] : []), ...__fv.queue.items, ...__fv.queue.history].some((x) => x.text === ${JSON.stringify(text)})`);
const clogN = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)}).length`);
const block = async (sid, at = 1000) => { await ev(`(__blocked[${JSON.stringify(sid)}] = ${at}, true)`); await ev("__fv.loadSessions().then(() => true)"); };
const unblock = async (sid) => { await ev(`(delete __blocked[${JSON.stringify(sid)}], true)`); await ev("__fv.loadSessions().then(() => true)"); };
const idle = () => waitFor("!__fv.queue.isActive", 60000);
const unheardN = () => ev(`document.querySelectorAll("#transcript .unheard, #transcript .unplayed").length`);
let turnN = 0;
const reply = async (texts) => {
  const tid = `bv${++turnN}`;
  for (let i = 0; i < texts.length; i++) await inject({ type: "sentence", turn_id: tid, index: i, text: texts[i] });
  return tid;
};
// The mic hears silence (no speech segment: hands-free is not dictating), as holdnoplay.check.mjs.
const silence = () => ev(`(() => { __fake.amp = 0; window.__fvNoVad = true; setInterval(() => __fv.segFrames(32, 0.02), 32); return true; })()`);
await silence();
// Every 20 ms: what the queue holds (playing first). The line must never share it with a reply.
await ev(`(() => {
  window.__snaps = [];
  setInterval(() => { const q = __fv.queue; const s = [...(q.playing ? [q.playing.text] : []), ...q.items.map((x) => x.text)]; if (s.length) __snaps.push(s); }, 20);
  return true;
})()`);
const mixed = (line) => ev(`__snaps.filter((s) => s.includes(${JSON.stringify(line)}) && s.some((t) => t.startsWith("Reply"))).length`);

// 1. Nothing playing: said once, in the system voice; nothing marked heard or unheard by it.
await idle();
await sleep(3000);
const u0 = await unheardN();
const t0 = (await ttsLog()).length;
await block(B, 1001);
check("1: said in a gap", await waitFor(`__fv.queue.history.some((x) => x.text === ${JSON.stringify(lineOf(NB))})`, 8000), JSON.stringify(await ev("__fv.queue.history.map((x) => x.text)")));
await idle();
const entry = (await ttsLog()).slice(t0).find((x) => x.text === lineOf(NB));
const opV = await ev(`__fv.state.sessions.find((s) => (s.aliases || []).includes("operator"))?.voice`);
const opt = await ev(`__fv.queue.history.find((x) => x.text === ${JSON.stringify(lineOf(NB))})?.opts?.voice`);
check("1: in the operator's voice (Dec 17)", opV && (entry ? entry.voice === opV : true) && opt === opV, JSON.stringify({ entry, opt, opV }));
check("1: its red pill was on screen before the line", (await ev(`__pillFirst[${JSON.stringify(lineOf(NB))}]`)) === true, JSON.stringify(await ev("__pillFirst")));
check("1: nothing marked heard or unheard by it", (await unheardN()) === u0);
await sleep(1500);
await ev("__fv.loadSessions().then(() => true)");
await sleep(3500);
check("1: still blocked on the next poll: not said again", (await said(lineOf(NB))) === 1);

// 2. A reply playing: the line waits for its end and follows it.
const R2 = ["Reply two, first sentence of a longer answer.", "Reply two, second sentence keeps going.", "Reply two, third and last sentence."];
await reply(R2);
check("2: the reply plays", await waitFor("__fv.queue.isActive", 4000));
await block(C, 2001);
await reply(["Reply two, a fourth sentence streams in late."]);
check("2: not queued while the reply plays", !(await queued(lineOf(NC))));
check("2: said after the reply", await waitFor(`__fv.queue.history.some((x) => x.text === ${JSON.stringify(lineOf(NC))})`, 60000), JSON.stringify(await ev(`({ pending: [...__fv.blockedWatch.pending.entries()], seen: __fv.blockedWatch.seen, C: ${JSON.stringify(C)}, active: __fv.queue.isActive, held: __fv.state.held.length, hs: __fv.state.holdSpeech?.length, intr: !!__fv.state.interrupted, put: !!__fv.state.pausedUnderTalk, talk: __fv.talkOpen(), bg: !!__fv.state.bgArmed, quiet: !!__fv.state.quiet, row: __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(C)})?.state, clog: (window.__clogData || []).filter((e) => /blocked/.test(e.ev)), facts: __fv.blockedFacts(), snaps: [...new Set(__snaps.slice(-400).map((x) => x.join('|')))].slice(-8), ends: (window.__clogData || []).filter((e) => e.ev === 'playback-end').length, now: Date.now(), seg: !!__fv.state.seg, dict: !!__fv.state.dict, pipe: __fv.state.utterancePipeline, hold: !!__fv.state.hold })`)));
const hist = await ev("__fv.queue.history.map((x) => x.text)");
check("2: after every sentence of the reply", hist.indexOf(lineOf(NC)) > hist.indexOf("Reply two, a fourth sentence streams in late."), JSON.stringify(hist));
check("2: never in the queue together with a reply", (await mixed(lineOf(NC))) === 0);
await idle();

// 3. A talk open (the app's own recording, page hidden): nothing until it ends.
await unblock(B);
await ev(`(__setVis("hidden"), true)`);
await sleep(300);
await ev(`(__ptt.begin("bv3", ${JSON.stringify(A)}), true)`);
check("3: the talk is open", await waitFor("__fv.talkOpen()", 3000));
await block(B, 3001);
await sleep(5000);
check("3: not said while he talks", (await ev(`__fv.queue.history.filter((x) => x.text === ${JSON.stringify(lineOf(NB))}).length`)) === 1 && !(await ev("__fv.queue.isActive")));
await ev(`(__ptt.items = __ptt.items.filter((x) => x.uid !== "bv3"), __ptt.fire({ type: "discarded", uid: "bv3" }), true)`);
check("3: the talk ended: said (page hidden)", await waitFor(`__fv.queue.history.filter((x) => x.text === ${JSON.stringify(lineOf(NB))}).length === 2`, 30000), JSON.stringify(await ev("({ facts: __fv.blockedFacts(), now: Date.now(), pending: [...__fv.blockedWatch.pending.keys()], talk: __fv.talkOpen(), h: __fv.queue.history.map((x) => x.text).slice(-3) })")));
await idle();
await ev(`(__setVis("visible"), true)`);

// 4. A reload with the same blocks: never said again.
await ev(`(Object.assign(__blocked, ${JSON.stringify({ [B]: 3001, [C]: 2001 })}), sessionStorage.setItem("__blocked", JSON.stringify(__blocked)), true)`);
await cdp("Page.reload");
await sleep(500);
check("4: reloaded", await waitFor("!!window.__fv && !!__fv.blockedWatch && __fv.state.sessions.length > 3", 15000));
await silence();
await ev(`(() => { window.__snaps = []; setInterval(() => { const q = __fv.queue; const s = [...(q.playing ? [q.playing.text] : []), ...q.items.map((x) => x.text)]; if (s.length) __snaps.push(s); }, 20); return true; })()`);
await ev("__fv.loadSessions().then(() => true)");
await sleep(5000);
check("4: same blocks after a reload: nothing said", (await clogN("blocked-voice-say")) === 0 && !(await queued(lineOf(NB))) && !(await queued(lineOf(NC))), JSON.stringify(await ev("({ h: __fv.queue.history.map((x) => x.text), c: (window.__clogData || []).filter((e) => /blocked/.test(e.ev)) })")));

// 5. A new ask in the same session (need_at moved): said again.
await block(B, 5001);
check("5: a new ask is a new block", await waitFor(`__fv.queue.history.some((x) => x.text === ${JSON.stringify(lineOf(NB))})`, 8000));
await idle();

// 6. Two at once: one line naming both.
await unblock(B);
await unblock(C);
await sleep(3000);
await ev(`(Object.assign(__blocked, ${JSON.stringify({ [B]: 6001, [D]: 6002 })}), true)`);
await ev("__fv.loadSessions().then(() => true)");
const two = `Two sessions are blocked: ${NB} and ${ND}.`;
check("6: one line for both", await waitFor(`__fv.queue.history.some((x) => x.text === ${JSON.stringify(two)})`, 8000), JSON.stringify(await ev("__fv.queue.history.map((x) => x.text)")));
await idle();

// 7. The setting off: nothing said; on again, a new block is said.
await ev(`(localStorage.setItem("fleetvoice.blockedVoice", "false"), true)`);
const n7 = await clogN("blocked-voice-say");
await block(C, 7001);
await sleep(5000);
check("7: off: nothing said", (await clogN("blocked-voice-say")) === n7 && !(await queued(lineOf(NC))));
await ev(`(localStorage.removeItem("fleetvoice.blockedVoice"), true)`);
await sleep(3000);
check("7: on again: an old block is not said late", (await clogN("blocked-voice-say")) === n7);
await block(C, 7002);
check("7: on again: a new block is said", await waitFor(`__fv.queue.history.some((x) => x.text === ${JSON.stringify(lineOf(NC))})`, 8000));
await idle();

// 8. Muted: not said, and not kept for later.
await ev("(__fv.state.talkMuted = true, true)");
const n8 = await clogN("blocked-voice-say");
await block(D, 8001);
check("8: muted: taken in the gap", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "blocked-voice-say").length > ${n8}`, 8000));
await sleep(500);
check("8: muted: not spoken", (await ev(`__fv.queue.history.filter((x) => x.text === ${JSON.stringify(lineOf(ND))}).length`)) === 0 && !(await ev("__fv.queue.isActive")));
await ev("(__fv.state.talkMuted = false, true)");
await sleep(3500);
check("8: unmuted: not said late", (await ev(`__fv.queue.history.filter((x) => x.text === ${JSON.stringify(lineOf(ND))}).length`)) === 0);

// 9. An agent he never started with and no Important high: its block is its red pill only, never said.
const E = C, NE = NC;
await unblock(C);
await sleep(3000);
await ev(`(localStorage.setItem("fleetvoice.startedByHim", JSON.stringify({ [${JSON.stringify(B)}]: Date.now() })), true)`);
await idle();
const n9 = await clogN("blocked-voice-say");
const h9 = await said(lineOf(NE));
await block(E, 9001);
check("9: not started by him: a red pill", await waitFor(`!!document.querySelector('#heldChips .held-chip-wrap[data-sid="${E}"][data-blocked]')`, 8000));
check("9: and no line", await waitFor(`(window.__clogData || []).some((e) => e.ev === "interrupt-held" && e.by === "blocked" && "${E}".startsWith(e.sid))`, 8000) && (await clogN("blocked-voice-say")) === n9 && (await said(lineOf(NE))) === h9,
  JSON.stringify(await ev("(window.__clogData || []).filter((e) => /interrupt|blocked/.test(e.ev)).slice(-5)")));

check("no page errors", errors.length === 0, errors.join(" | "));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
