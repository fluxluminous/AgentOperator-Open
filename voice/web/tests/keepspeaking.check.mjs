// Headless check (from a phone report): a reply that is playing or paused when the app
// goes to the background or the lock screen goes on in the page, in the same clip and voice,
// when the page stays awake (a live conversation: native audio is kept); it is not handed to the
// shell's background voice (which cut it, re-fetched it 2 to 7 s later, or for a replay said
// nothing), and the lock screen card never goes away meanwhile (Play then opened Apple Music).
// Also: a kept reply that is not heard goes to the shell after all; a page that would freeze, or
// the switch off, hands over as before; after a reply ends the card lingers, and Play there plays
// the bar's Play. Real app.js in mock mode, a faked shell (AgentAudio, BgVoice, NowPlaying), muted.
//   node web/tests/keepspeaking.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "keepspeak-"))}`,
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

// The shell, faked. AgentAudio plays a clip for CLIP_MS (render beats every 0.4 s while it
// sounds, unless __fake.mute), then says "ended"; pause and stop end the timers.
const FAKE = `(() => {
  try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}
  let vis = "visible";
  Object.defineProperty(Document.prototype, "visibilityState", { get: () => vis, configurable: true });
  Object.defineProperty(Document.prototype, "hidden", { get: () => vis !== "visible", configurable: true });
  window.__setVis = (v) => {
    vis = v;
    document.dispatchEvent(new Event("visibilitychange"));
    if (v === "visible") window.dispatchEvent(new CustomEvent("fvnative", { detail: { type: "appActive" } }));
  };
  const live = () => localStorage.getItem("__fakeLive") === "1";
  const L = {}, calls = [];
  const F = (window.__fake = { calls, frames: false, wanted: false, keep: false, mute: false, clipMs: 1500, plays: [], stops: [], count: (m) => calls.filter((c) => c === m).length, fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  const timers = new Map();
  const end = (id) => { const t = timers.get(id); if (t) { clearTimeout(t.end); clearInterval(t.beat); timers.delete(id); } };
  const ok = (v = {}) => Promise.resolve(v);
  const status = () => ({ running: F.frames, live: live(), liveMinutes: 10, core: "voicecore" });
  window.Capacitor = { Plugins: { AgentAudio: {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    configure: () => (calls.push("configure"), ok({ core: "voicecore", idle: "pause", headset: "hfp", headsetActive: "hfp", hold: 0, guard: true, live: 10 })),
    conversation: ({ live: l }) => { calls.push("conversation:" + l); localStorage.setItem("__fakeLive", l ? "1" : "0"); return ok(status()); },
    captureStart: () => (calls.push("captureStart"), new Promise((r) => setTimeout(() => { F.frames = F.wanted = true; r({ sampleRate: 16000, input: "MicrophoneBuiltIn" }); }, 50))),
    captureStop: () => (calls.push("captureStop"), F.frames = F.wanted = false, ok()),
    restart: () => (calls.push("restart"), F.frames = true, ok({ running: true })),
    resume: () => (calls.push("resume"), ok({ rebuilt: [] })),
    status: () => (calls.push("status"), ok(status())),
    background: ({ keep }) => (calls.push("background:" + keep), F.keep = keep, ok({ keep })),
    backlog: () => (calls.push("backlog"), ok({ frames: [], more: false, dropped: 0 })),
    setOwner: ({ native }) => (calls.push("setOwner:" + native), ok()),
    load: () => ok({ duration: F.clipMs / 1000 }),
    play: ({ id, at = 0 }) => {
      end(id);
      F.plays.push({ id, at, vis });
      const left = Math.max(50, F.clipMs - at * 1000);
      let frames = 0;
      // Muted: the clip is scheduled but nothing renders (beats with frames that do not move) and it never ends.
      const t = { beat: setInterval(() => F.fire("player", { type: "rendering", id, frames: F.mute ? frames : (frames += 100) }), 400) };
      t.end = setTimeout(function fin() { if (F.mute) return void (t.end = setTimeout(fin, 300)); end(id); F.fire("player", { type: "ended", id }); }, left);
      timers.set(id, t);
      setTimeout(() => F.fire("player", { type: "started", id, duration: F.clipMs / 1000 }), 5);
      return ok({ duration: F.clipMs / 1000 });
    },
    pause: ({ id }) => (end(id), ok({ time: 0 })),
    stop: ({ id }) => (F.stops.push({ id, vis }), end(id), ok()),
    seek: () => ok(), setRate: () => ok(), setVolume: () => ok(), position: () => ok({ time: 0 }),
  } } };
  const B = (window.__bg = { arms: [], disarms: [] });
  window.Capacitor.Plugins.BgVoice = {
    arm: (p) => (B.arms.push(p), ok({ armed: true })),
    sentence: () => ok(),
    disarm: (o) => (B.disarms.push(o), ok({ spoken: [], finished: "page back" })),
    status: () => ok({ armed: false, speakExternal: true }),
  };
  window.__np = { updates: [], remote: null };
  window.Capacitor.Plugins.NowPlaying = {
    configure: (x) => Promise.resolve({ enabled: x.on }),
    update: (x) => (window.__np.updates.push({ ...x, at: Date.now(), vis }), Promise.resolve()),
    addListener: (ev, fn) => { if (ev === "remote") window.__np.remote = fn; return { remove() {} }; },
  };
  window.fvNative = { capture: { native: true, version: 3, background: true, core: true } };
})();`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const lastNp = () => ev("__np.updates.at(-1) || null");
const npSince = (t) => ev(`__np.updates.filter((u) => u.at >= ${t}).map((u) => u.state)`);
const q = () => ev("({ active: __fv.queue.isActive, paused: __fv.queue.paused, text: __fv.queue.playing ? __fv.queue.playing.text : null, armed: !!__fv.state.bgArmed, kept: !!__fv.state.bgKept })");

async function open({ live = true } = {}) {
  await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
  await ev(`(localStorage.setItem("__fakeLive", ${live ? '"1"' : '"0"'}), true)`).catch(() => {});
  await waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 20000);
  await ev(`(localStorage.setItem("__fakeLive", ${live ? '"1"' : '"0"'}), true)`);
  const [A] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 1).map((s) => s.session_id)");
  await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
  await sleep(1500);
  await ev("(__fv.state.quiet = false, __fv.state.talkMuted = false, true)");
  // The shell's conversation state is read at load and on each return: live as asked.
  await ev("(__setVis('hidden'), __setVis('visible'), true)");
  await sleep(800);
  return A;
}
let turnN = 0;
/** An automatic reply of four sentences, spoken as it streams in. */
async function reply(sid) {
  const turn = `keep${++turnN}`;
  for (let i = 0; i < 4; i++) await ev(`(__fv.speak(${JSON.stringify(`Kept reply ${turnN} sentence ${i + 1} is here and it says a few plain words.`)}, ${JSON.stringify(sid)}, { turn_id: ${JSON.stringify(turn)}, index: ${i} }), true)`);
  return turn;
}

// K1. A reply playing in front, then the lock screen: it goes on in the page, same clip.
let A = await open({ live: true });
check("K1: a live conversation", await waitFor("__fake.calls.includes('status')", 3000));
await reply(A);
check("K1: the reply sounds in front", await waitFor("__fv.queue.audible", 10000));
await sleep(300);
const before = await q();
const t0 = Date.now();
await ev("(__fake.stops.length = 0, __setVis('hidden'), true)");
await sleep(400);
let a = await q();
check("K1: not handed to the background voice", (await ev("__bg.arms.length")) === 0 && !a.armed, JSON.stringify(a));
check("K1: the same sentence goes on (not cut, not restarted)", a.active && a.text === before.text && (await ev("__fake.stops.length")) === 0 && (await ev(`__fake.plays.filter((p) => p.vis === 'hidden').length`)) === 0, JSON.stringify({ a, before, stops: await ev("__fake.stops") }));
check("K1: bg-keep-speaking logged", ((await clogs("bg-keep-speaking")).at(-1) || {}).paused === false);
check("K1: native audio kept through the background (no WebKit hand-off)", (await ev("__fake.count('setOwner:false')")) === 0 && (await ev("__fake.count('background:true')")) >= 1, JSON.stringify(await ev("__fake.calls.slice(-8)")));
check("K1: the next sentences play while hidden", await waitFor("__fake.plays.filter((p) => p.vis === 'hidden').length >= 2", 8000), JSON.stringify(await ev("__fake.plays.slice(-4)")));
check("K1: the card never says none while it speaks", !(await npSince(t0)).includes("none"), JSON.stringify(await npSince(t0)));

// K2. Pause in Control Center, then away, then Play: same sentence, card paused all along.
await reply(A);
await waitFor("__fv.queue.audible", 10000);
await ev("(__setVis('visible'), true)");
await sleep(600);
await waitFor("__fv.queue.audible", 10000);
const p0 = await q();
await ev(`(__np.remote({ cmd: "pause", act: "pause", id: 9, appActive: false }), true)`);
await sleep(300);
const t2 = Date.now();
await ev("(__setVis('hidden'), true)");
await sleep(2500);
a = await q();
check("K2: paused and away: still paused on the page, nothing handed over", a.active && a.paused && a.text === p0.text && (await ev("__bg.arms.length")) === 0, JSON.stringify(a));
const st2 = await npSince(t2);
check("K2: the card stays paused (Play has a target)", (await lastNp())?.state === "paused" && !st2.includes("none"), JSON.stringify(st2));
await ev(`(__np.remote({ cmd: "play", act: "resume", id: 10, appActive: false }), true)`);
await sleep(300);
a = await q();
check("K2: Play goes on from the same sentence", a.active && !a.paused && a.text === p0.text && (await ev("__fv.queue.audible")), JSON.stringify(a));

// K3. A kept reply that is not heard (render beats stop moving): handed to the shell after all.
await ev("(__setVis('visible'), __fv.queue.flush(), true)");
await sleep(800);
await reply(A);
await waitFor("__fv.queue.audible", 10000);
await ev("(__setVis('hidden'), true)");
await sleep(300);
await ev("(__fake.mute = true, true)");
check("K3: silent kept clip goes to the background voice", await waitFor("__bg.arms.length === 1", 8000), JSON.stringify(await clogs("bg-keep-silent")));
check("K3: bg-keep-silent logged", (await clogs("bg-keep-silent")).length === 1);
await ev("(__fake.mute = false, __setVis('visible'), true)");
await sleep(1000);

// K4. After the reply ends the card lingers paused; Play there plays the bar's Play; Stop ends it.
await ev("(__fv.queue.flush(), true)");
await sleep(300);
await reply(A);
await waitFor("__fv.queue.audible", 10000);
check("K4: the reply ends", await waitFor("!__fv.queue.isActive", 20000));
await sleep(2500);
check("K4: the card lingers, paused", (await lastNp())?.state === "paused", JSON.stringify(await lastNp()));
await ev(`(__np.remote({ cmd: "play", act: "resume", id: 11, appActive: false }), true)`);
check("K4: Play on the lingering card plays a reply (the bar's Play)", await waitFor("__fv.queue.isActive", 5000));
await ev(`(__np.remote({ cmd: "stop", act: "stop", id: 12, appActive: false }), true)`);
await sleep(1500);
check("K4: Stop: the card goes", (await lastNp())?.state === "none" && !(await ev("__fv.queue.isActive")), JSON.stringify(await lastNp()));

// K7 (simtest-actionbutton J). A user turn in flight while a reply of another turn
// is kept: the kept reply finishes on the page, then the shell takes the user's turn (thinking sound,
// its reply), as at any hide. A reply of a third turn that comes while kept also goes to the shell.
await ev("(__setVis('visible'), __fv.queue.flush(), __bg.arms.length = 0, true)");
await sleep(800);
await reply(A);
await waitFor("__fv.queue.audible", 10000);
await ev("(__fv.startThinking(), true)");
await ev("(__setVis('hidden'), true)");
await sleep(400);
a = await q();
check("K7: hidden with a reply playing and his turn in flight: the reply is kept", a.kept && a.active && (await ev("__bg.arms.length")) === 0, JSON.stringify(a));
check("K7: when the kept reply ends, the shell takes his turn", await waitFor("__bg.arms.length === 1", 15000), JSON.stringify(await q()));
const arm7 = await ev("__bg.arms[0] || {}");
const enter7 = (await clogs("bg-enter")).at(-1) || {};
check("K7: handed over as a turn in flight, with the thinking sound", arm7.awaiting === true && Boolean(arm7.thinking) && enter7.why === "kept-done", JSON.stringify({ awaiting: arm7.awaiting, thinking: Boolean(arm7.thinking), why: enter7.why }));
check("K7: bg-keep-done logged", ((await clogs("bg-keep-done")).at(-1) || {}).armed === true);
check("K7: the page's own thinking sound is off once handed over", (await ev("__fv.soundInputs ? __fv.soundInputs().muted : !!__fv.state.bgArmed")) === true);
await ev("(__fv.stopThinking('test'), __setVis('visible'), true)");
await sleep(1000);
await ev("(__fv.queue.flush(), __bg.arms.length = 0, true)");
await sleep(300);
const kt = await reply(A);
await waitFor("__fv.queue.audible", 10000);
await ev("(__setVis('hidden'), true)");
await sleep(400);
await ev(`(__fv.speak("A routine reply of another turn.", ${JSON.stringify(A)}, { turn_id: "other-turn", index: 0 }), true)`);
await sleep(300);
check("K7: the kept reply's own sentences still play on the page", (await q()).kept && (await ev("__bg.arms.length")) === 0, JSON.stringify(await q()));
check("K7: a reply of another turn that comes while kept goes to the shell", await waitFor("__bg.arms.length === 1", 20000), JSON.stringify({ q: await q(), kt }));
await ev("(__setVis('visible'), true)");
await sleep(1000);

// K5. A page that would freeze (native audio not kept through the background): handed over as before.
A = await open({ live: false });
await ev("(localStorage.setItem('fleetvoice.bgKeep', 'off'), __bg.arms.length = 0, true)");
await reply(A);
await waitFor("__fv.queue.audible", 10000);
await ev("(__setVis('hidden'), true)");
await sleep(500);
check("K5: not awake: handed to the background voice as before", (await ev("__bg.arms.length")) === 1 && (await clogs("bg-keep-speaking")).length === 0, JSON.stringify(await q()));
await ev("(__setVis('visible'), localStorage.removeItem('fleetvoice.bgKeep'), true)");
await sleep(800);

// K6. Switch off: handed over as before.
A = await open({ live: true });
await ev("(localStorage.setItem('fleetvoice.keepSpeaking', 'off'), __bg.arms.length = 0, true)");
await reply(A);
await waitFor("__fv.queue.audible", 10000);
await ev("(__setVis('hidden'), true)");
await sleep(500);
check("K6: switch off: handed over as before", (await ev("__bg.arms.length")) === 1);
await ev("(__setVis('visible'), localStorage.removeItem('fleetvoice.keepSpeaking'), true)");

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
