// Headless check: his headset taken away mid-session never makes replies play on the phone's
// speaker (2026-11-11: a Mac took his AirPods, 11 replies played on the speaker while the pill
// said "speaking"). The iPhone shell is faked as today's builds are: audioRoute events
// {outputs, headphones}, AgentAudio play/pause/stop/position with "player" started/ended; the
// fake renders 50 ms ticks and counts what it rendered on the speaker. On the real app.js in
// mock mode:
//  1. headset, reply playing, route goes to Speaker: paused at once, nothing more rendered on
//     the speaker, the next sentence does not start, the line shows, the reply is not heard
//  2. headset back: it resumes where it was and the reply finishes, heard
//  3. headset, then Speaker with nothing playing; a reply comes: it waits; "Play on this
//     phone": it plays on the speaker, and the next one too
//  4. a fresh page on the speaker from the start: replies play, nothing held
//  5. a clip "playing" whose position stops moving: the pill drops "speaking", speak-silent
//  6. (2026-11-12 12:42) headset gone, a reply comes while he is talking (held), he sends: it
//     waits for the route, then on the headset says "From earlier:" and the reply, once (never
//     heard, came while he was recording: the one exception of readstate.js mayPlayGeneral)
//  7. (2026-11-25) headset gone: a typed send, a session switch and back, and a press with
//     nothing said leave it held (a reply still waits); a dictated message sent ends it, and
//     the next reply plays on the speaker
// Muted, no microphone, closes and deletes the Chrome profile it makes.
//   node web/tests/routelost.check.mjs        (needs Chrome and node 22)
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
const VOICE = "11111111-aaaa-4bbb-8ccc-000000000001";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const profile = checkTemp("routelost");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  mock.kill();
  chrome.kill();
  for (let i = 0; i < 20; i++) {
    try {
      rmSync(profile, { recursive: true, force: true });
      break;
    } catch {}
  }
};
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

// The fake shell. Playback renders in 50 ms ticks; F.stall freezes rendering (position stops,
// the slot still "plays"). F.speakerMs counts what was rendered while the route is the speaker.
const FAKE = `(() => {
  try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}
  const L = {}, calls = [], slots = {};
  const F = (window.__fake = { calls, slots, route: location.hash === "#speaker" ? ["Speaker"] : ["BluetoothHFP"], stall: false,
    speakerMs: 0, renderedMs: 0, plays: [], fire: (n, d) => (L[n] || []).forEach((f) => f(d)),
    playingNow: () => Object.values(slots).filter((s) => s.playing).length,
    // The reply's element (the queue's), not a cue's.
    speech: () => slots[window.__fv?.queue?.audio?._id] || null,
    speechPlaying: () => Boolean(F.speech()?.playing) });
  const ok = (v = {}) => Promise.resolve(v);
  const DUR = 2.5;
  setInterval(() => {
    for (const s of Object.values(slots)) {
      if (!s.playing || F.stall) continue;
      s.pos += 0.05 * (s.rate || 1);
      F.renderedMs += 50;
      if (F.route.includes("Speaker")) F.speakerMs += 50;
      if (s.pos >= DUR) { s.playing = false; s.pos = DUR; F.fire("player", { id: s.id, type: "ended" }); }
    }
  }, 50);
  window.Capacitor = { Plugins: { AgentAudio: {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    captureStart: () => (calls.push("captureStart"), ok({ sampleRate: 16000, input: "MicrophoneBuiltIn" })),
    captureStop: () => (calls.push("captureStop"), ok()),
    restart: () => ok({ running: true }), resume: () => ok({ rebuilt: [] }), status: () => ok({ running: true }),
    background: ({ keep }) => ok({ keep }), backlog: () => ok({ frames: [], more: false, dropped: 0 }),
    setOwner: () => ok(),
    load: () => ok({ duration: DUR }),
    play: ({ id, at, rate }) => {
      calls.push("play"); F.plays.push({ id, at, route: F.route.join("+"), t: Date.now() });
      slots[id] = { id, pos: at || 0, rate: rate || 1, playing: true };
      setTimeout(() => F.fire("player", { id, type: "started", duration: DUR, deferred: false }), 0);
      return ok({ duration: DUR });
    },
    pause: ({ id }) => { calls.push("pause"); const s = slots[id]; if (s) s.playing = false; return ok({ time: s ? s.pos : 0 }); },
    stop: ({ id }) => { calls.push("stop"); const s = slots[id]; if (s) s.playing = false; return ok(); },
    seek: ({ id, time }) => { const s = slots[id]; if (s) s.pos = time; return ok({ time }); },
    setRate: () => ok(), setVolume: () => ok(),
    position: ({ id }) => { const s = slots[id]; return ok({ time: s ? s.pos : 0, duration: DUR, playing: !!(s && s.playing) }); },
  } } };
  window.fvNative = {
    capture: { native: true, version: 2, background: true }, interrupted: false,
    _emit(type, detail) { window.dispatchEvent(new CustomEvent("fvnative", { detail: Object.assign({ type }, detail || {}) })); },
    _release() { this.interrupted = false; },
    reportRoute() { setTimeout(() => window.__route(F.route, "page asked"), 0); },
    claimAudio() {},
  };
  window.__route = (outs, reason = "device gone") => {
    F.route = outs;
    window.fvNative._emit("audioRoute", { reason, outputs: outs, inputs: [outs.includes("Speaker") ? "MicrophoneBuiltIn" : "BluetoothHFP"],
      headphones: outs.some((o) => o.startsWith("Bluetooth")), category: "AVAudioSessionCategoryPlayAndRecord", outputVolume: 0.3 });
  };
})();`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });

const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const status = () => ev(`document.getElementById("status").dataset.state`);
const banner = () => ev(`(() => { const b = document.getElementById("routeBanner"); return b && !b.hidden ? b.textContent : null; })()`);
let turn = 1;
const reply = (text) => ev(`(__fv.speak(${JSON.stringify(text)}, ${JSON.stringify(VOICE)}, { turn_id: "rl-${turn}", index: ${turn++} }), true)`);
const idle = () => waitFor(`!__fv.queue.isActive`, 30000);

async function boot(hash = "") {
  await cdp("Page.navigate", { url: `${BASE}/?mock=1${hash}` });
  await sleep(500);
  const okLoad = await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000);
  await ev(`__fv.selectSession(${JSON.stringify(VOICE)}).then(() => true)`);
  await ev(`(() => { __fv.state.quiet = false; window.__done = []; const q = __fv.queue, od = q.onDone;
    q.onDone = (it, heard) => (window.__done.push({ turn: it.meta?.turn_id, heard, lead: it.opts?.lead || null }), od(it, heard)); return true; })()`);
  await ev(`(window.__route(__fake.route, "page asked"), true)`);
  await sleep(300);
  return okLoad;
}

check("page loads with the fake shell (headset)", await boot());

// 1. Headset, reply playing, the route goes to the speaker.
await reply("The first sentence of a reply that is playing in his ears when a Mac takes them.");
await reply("The second sentence that must not start on the speaker.");
check("1: playing on the headset", await waitFor("__fake.speechPlaying() && __fake.speech().pos > 0.3", 15000));
check("1: the pill says speaking while it renders", await waitFor(`document.getElementById("status").dataset.state === "speaking"`, 2000));
const plays0 = await ev("__fake.plays.length");
await ev(`(window.__route(["Speaker"]), true)`);
await sleep(300);
check("1: paused at once, the cues too", (await ev("__fake.playingNow()")) === 0 && (await ev("__fv.queue.audio.paused")) === true);
const spk0 = await ev("__fake.speakerMs");
await sleep(2500);
check("1: nothing rendered on the speaker", (await ev("__fake.speakerMs")) - spk0 === 0 && spk0 <= 50, JSON.stringify({ spk0, now: await ev("__fake.speakerMs") }));
check("1: the next sentence did not start", (await ev("__fake.plays.length")) === plays0, JSON.stringify(await ev("__fake.plays")));
check("1: the line shows", (await banner()) === "Your headphones switched away. Speech is paused so it does not play out loud.Play on this phone", String(await banner()));
check("1: the pill does not say speaking", ["audio-held"].includes(await status()), await status());
check("1: the reply is not heard", (await ev("__done.length")) === 0 && (await ev("__fv.queue.isActive")), JSON.stringify(await ev("__done")));
const lost = (await clogs("route-lost")).at(-1) || {};
check("1: route-lost logged", lost.from === "headset" && lost.to === "Speaker" && lost.playing === true, JSON.stringify(lost));
check("1: no play-stalled while held", (await clogs("play-stalled")).length === 0);

// 2. Headset back: resumes where it was, both sentences heard.
await ev(`(window.__route(["BluetoothHFP"], "new device"), true)`);
check("2: resumes on the headset", await waitFor("__fake.speechPlaying()", 3000));
const resumed = (await ev("__fake.plays")).at(-1);
check("2: from where it was, not the start", resumed.at > 0.1 && resumed.route === "BluetoothHFP", JSON.stringify(resumed));
check("2: the line is gone", (await banner()) === null);
check("2: the reply finishes", await idle());
check("2: both sentences heard", JSON.stringify(await ev("__done.map((d) => d.heard)")) === "[true,true]", JSON.stringify(await ev("__done")));
const back = (await clogs("route-back")).at(-1) || {};
check("2: route-back logged with the held count", back.held === 2 && back.ms > 2000, JSON.stringify(back));
check("2: nothing ever rendered on the speaker", (await ev("__fake.speakerMs")) <= 50, String(await ev("__fake.speakerMs")));

// 3. Taken away while idle; a reply waits; Play on this phone.
await ev(`(window.__route(["Speaker"]), __done.length = 0, true)`);
const plays3 = await ev("__fake.plays.length");
await reply("A reply that arrives while his headphones are on a Mac.");
await sleep(2500);
check("3: it does not start", (await ev("__fake.plays.length")) === plays3 && (await ev("__fake.speakerMs")) <= 50);
check("3: the line shows", (await banner()) !== null);
await ev(`(document.querySelector("#routeBanner .route-play").click(), true)`);
check("3: Play on this phone plays it", await waitFor("__fake.speechPlaying()", 3000));
check("3: on the speaker", (await ev("__fake.plays")).at(-1).route === "Speaker");
check("3: the line is gone", (await banner()) === null);
check("3: finishes, heard", (await idle()) && JSON.stringify(await ev("__done.map((d) => d.heard)")) === "[true]", JSON.stringify(await ev("__done")));
await reply("And the next one plays on the speaker too.");
check("3: the next one plays at once", await waitFor("__fake.speechPlaying()", 5000));
await idle();
check("3: play-on-phone logged", (await clogs("route-play-on-phone")).length === 1);

// 4. A fresh page on the speaker from the start: nothing changes.
check("4: page loads on the speaker", await boot("#speaker"));
await reply("A reply on a phone that never had headphones.");
check("4: plays on the speaker", await waitFor("__fake.speechPlaying()", 15000));
check("4: no line, nothing held", (await banner()) === null && !(await ev("__fv.routeWatch.holding")));
check("4: finishes, heard", (await idle()) && (await ev("__done.every((d) => d.heard)")));

// 5. Playing, then position stops moving: the pill drops "speaking" and logs it.
await reply("A sentence whose sound stops coming out while the shell still says playing.");
check("5: speaking first", await waitFor(`__fake.speechPlaying() && document.getElementById("status").dataset.state === "speaking"`, 15000));
await ev("(__fake.stall = true, true)");
check("5: the pill drops speaking within about 2 s", await waitFor(`document.getElementById("status").dataset.state !== "speaking"`, 2600), await status());
const silent = (await clogs("speak-silent")).at(-1) || {};
check("5: speak-silent logged with the route", silent.route === "Speaker" && silent.ms >= 1500, JSON.stringify(silent));
await ev("(__fake.stall = false, true)");
check("5: speaking again once it renders", await waitFor(`document.getElementById("status").dataset.state === "speaking"`, 3000), await status());
await idle();

// 6. Headset gone; a reply arrives while he is talking; he sends; the headset comes back.
check("6: page loads with the headset", await boot());
await ev(`(window.__route(["Speaker"]), __done.length = 0, true)`);
const plays6 = await ev("__fake.plays.length");
await ev(`(__fv.state.utterancePipeline = 1, true)`); // his message is being transcribed and sent
await ev(`(() => { const s = __fv.state.stream; s.onEvent({ type: "turn_start", turn_id: "rl-held" });
  ["A reply that came while he was talking.", "Its second sentence."].forEach((t, i) => { s.onEvent({ type: "delta", turn_id: "rl-held", text: t + " " }); s.onEvent({ type: "sentence", turn_id: "rl-held", index: i, text: t }); });
  s.onEvent({ type: "turn_end", turn_id: "rl-held", text: "A reply that came while he was talking. Its second sentence." }); return true; })()`);
await sleep(1500);
check("6: not said while he talks", (await ev("__fake.plays.length")) === plays6 && (await ev("__fv.state.held.length")) === 2);
await ev(`(__fv.noteSent(${JSON.stringify(VOICE)}), __fv.state.utterancePipeline = 0, true)`); // sent: the marker moves past it
await sleep(2500);
check("6: released, but waits for the headset", (await ev("__fv.state.held.length")) === 0 && (await ev("__fake.plays.length")) === plays6 && (await ev("__fv.queue.isActive")));
check("6: the line shows", (await banner()) !== null);
await ev(`(window.__route(["BluetoothHFP"], "new device"), true)`);
check("6: headset back: it plays", (await idle()) && (await ev("__fake.plays.length")) > plays6);
const d6 = await ev("__done.filter((d) => d.turn === 'rl-held')");
check("6: 'From earlier:' then both sentences, heard, once", JSON.stringify(d6) === JSON.stringify([{ turn: "rl-held", heard: true, lead: "From earlier:" }, { turn: "rl-held", heard: true, lead: null }]), JSON.stringify(d6));
check("6: nothing on the speaker", (await ev("__fake.plays")).slice(plays6).every((p) => p.route === "BluetoothHFP"), JSON.stringify((await ev("__fake.plays")).slice(plays6)));

// 7. Headset gone; only a dictated message he sends ends the hold.
check("7: page loads with the headset", await boot());
await ev(`(window.__route(["Speaker"]), __done.length = 0, true)`);
check("7: held", await ev("__fv.routeWatch.holding"));
await ev(`__fv.handleText("Typed while the headset is away.", { typed: true }).then(() => true)`);
await sleep(800);
check("7: a typed send leaves it held", (await ev("__fv.routeWatch.holding")) && (await clogs("route-voice-sent")).length === 0);
const other = await ev(`__fv.state.sessions.map((x) => x.session_id).find((x) => x !== ${JSON.stringify(VOICE)})`);
await ev(`__fv.selectSession(${JSON.stringify(other)}).then(() => __fv.selectSession(${JSON.stringify(VOICE)})).then(() => true)`);
check("7: a session switch leaves it held", await ev("__fv.routeWatch.holding"));
// A real press and hold of the talk button with nothing said (nothing reaches the STT).
const mp = await ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const hold0 = (await clogs("hold-release")).length;
await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: mp.x, y: mp.y }] });
await sleep(1200);
await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await sleep(1500);
check("7: the press was a hold", (await clogs("hold-release")).length > hold0, JSON.stringify((await clogs("hold-release")).slice(-1)));
check("7: a press with nothing said leaves it held", await ev("__fv.routeWatch.holding"));
await ev(`__fv.handleText("   ", { uid: "rl-empty" }).then(() => true)`);
check("7: an empty dictation leaves it held", await ev("__fv.routeWatch.holding"));
await idle();
const plays7 = await ev("__fake.plays.length");
await reply("A reply that must wait after a typed send.");
await sleep(2000);
check("7: a reply still waits", (await ev("__fake.plays.length")) === plays7 && (await ev("__fv.queue.isActive")));
await ev(`__fv.handleText("Dictated while the headset is away.", { uid: "rl-voice-7" }).then(() => true)`);
check("7: a dictated send ends the hold", await waitFor("!__fv.routeWatch.holding", 3000));
check("7: route-voice-sent logged", (await clogs("route-voice-sent")).length === 1);
await idle();
const plays7b = await ev("__fake.plays.length");
await reply("The reply to his voice, on the speaker.");
check("7: the next reply plays", await waitFor("__fake.speechPlaying()", 5000));
check("7: on the speaker", (await ev("__fake.plays")).slice(plays7b).every((p) => p.route === "Speaker"), JSON.stringify((await ev("__fake.plays")).slice(plays7b)));
await idle();

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
