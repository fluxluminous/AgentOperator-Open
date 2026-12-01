// Headless check: the status pill says "speaking" (purple pulsing dot) only while a reply is
// really sounding. Invariant, sampled every 50 ms: pill "speaking" for more than GRACE_MS in a
// row implies the queue's audio element is playing (not paused, not ended, has data, and its
// position moved in the last 400 ms). Covers a reply that plays to the end, a reply that is
// not spoken here (another session's, dropped at play time), a barge-in and its resume, a
// session switch mid-speech, the page hidden mid-speech (the element paused under the queue)
// and back, and playback failures (TTS errors with retries, a play() that never settles, as
// the iPhone shell's interruption hold does). The speaking dot must never flash while nothing
// is being said.
// Also: only sound pulses (standby, listening, thinking are steady; I1), a switch while
// thinking does not carry "thinking" over (W1), a dropped link while waiting says
// "reconnecting" (I5).
// TTS is slowed to 1.5 s per clip, as on a real phone (idle -> playing to first sound: 1.6 to 1.8 s).
//   node web/tests/speakdot.check.mjs        (SHOTS=/some/dir saves phone screenshots)
// Needs Chrome and node 22. Silent: headless, --mute-audio, no microphone.
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const GRACE_MS = 800; // the pill may hold "speaking" across a gap between two sentences
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "sd-"))}`,
  "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) pending.get(d.id)(d);
};
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};
const shot = async (name) => {
  if (!process.env.SHOTS) return;
  // The status pill and the mic button under it (phone layout, bottom of the screen).
  const top = await ev(`Math.max(0, document.getElementById("status").getBoundingClientRect().top - 40)`);
  const s = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: top, width: 390, height: Math.min(260, 844 - top), scale: 2 } });
  writeFileSync(join(process.env.SHOTS, `${name}.png`), Buffer.from(s.result.data, "base64"));
};

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1` });
await sleep(2500);
const VOICE = "11111111-aaaa-4bbb-8ccc-000000000001";
const OTHER = "22222222-aaaa-4bbb-8ccc-000000000002";
await ev(`(__fv.selectSession(${JSON.stringify(VOICE)}), true)`);
await sleep(1200);

// Test controls: TTS latency and failures, and the sampler for the invariant.
await ev(`(() => {
  const S = (window.__sd = { ttsDelay: 1500, ttsFail: 0, tts: 0, activeN: 0, viol: [], spoke: 0, label: "", lastPos: -1, lastMove: 0, badSince: 0, states: new Set() });
  const realFetch = window.fetch.bind(window);
  window.fetch = async (url, opts) => {
    if (String(url).includes("api/tts")) {
      S.tts++;
      await new Promise((r) => setTimeout(r, S.ttsDelay));
      if (S.ttsFail > 0) { S.ttsFail--; return new Response(JSON.stringify({ detail: "tts down" }), { status: 503, headers: { "Content-Type": "application/json" } }); }
    }
    return realFetch(url, opts);
  };
  __fv.state.quiet = false;
  setInterval(() => {
    const a = __fv.queue.audio, now = performance.now();
    const pos = a ? a.currentTime : -1;
    if (a && pos !== S.lastPos) { S.lastPos = pos; S.lastMove = now; }
    const sounding = !!a && !a.paused && !a.ended && a.readyState >= 2 && now - S.lastMove < 400;
    const st = document.getElementById("status").dataset.state;
    S.states.add(st);
    if (__fv.queue.isActive) S.activeN++;
    const shown = st === "speaking";
    if (shown && sounding) S.spoke++;
    if (shown && !sounding) {
      S.badSince ||= now;
      if (now - S.badSince > ${GRACE_MS} && !S.badLogged) { S.badLogged = true; S.viol.push({ label: S.label, at: Math.round(now), paused: a ? a.paused : null, ended: a ? a.ended : null, active: __fv.queue.isActive, text: document.getElementById("statusText").textContent }); }
    } else { S.badSince = 0; S.badLogged = false; }
  }, 50);
  return true; })()`);

const start = (label) => ev(`(Object.assign(__sd, { label: ${JSON.stringify(label)}, viol: [], spoke: 0, tts: 0, activeN: 0, badSince: 0, badLogged: false, states: new Set() }), true)`);
const idle = async (ms = 30000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (!(await ev(`__fv.queue.isActive`))) return true;
    await sleep(100);
  }
  return false;
};
const result = () => ev(`({ viol: __sd.viol, spoke: __sd.spoke, tts: __sd.tts, activeN: __sd.activeN, states: [...__sd.states] })`);
const say = (text, meta = {}, sid = VOICE) => ev(`(__fv.speak(${JSON.stringify(text)}, ${JSON.stringify(sid)}, ${JSON.stringify(meta)}), true)`);
const waitSounding = async (ms = 15000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await ev(`!!__fv.queue.audio && !__fv.queue.audio.paused && __fv.queue.audio.currentTime > 0`)) return true;
    await sleep(50);
  }
  return false;
};
let turn = 1;
const reply = (text) => say(text, { turn_id: `sd-${turn}`, index: turn++ });

// 1. A reply that plays to the end (two sentences).
await start("normal");
await reply("The build finished and every test passed this time.");
await reply("Nothing else needs your attention tonight.");
await sleep(700);
await shot("before-audio-starts");
const s1 = await waitSounding();
await sleep(300);
await shot("speaking");
check("normal: idle again after the reply", s1 && (await idle()));
let r = await result();
check("normal: the pill said speaking while it sounded", r.spoke > 0, JSON.stringify({ spoke: r.spoke }));
check("normal: never speaking while silent", r.viol.length === 0, JSON.stringify(r.viol));

// 2. A reply that is not spoken here: another session's, found out at play time (dropped unheard).
await start("skipped");
await say("A reply from another session that waits for its chip.", { turn_id: "sd-other", index: 0, earlier: true }, OTHER);
await sleep(600);
await shot("skipped-pending");
check("skipped: idle afterwards", await idle());
r = await result();
check("skipped: never speaking for a reply that is not spoken", r.viol.length === 0 && r.spoke === 0 && !r.states.includes("speaking"), JSON.stringify(r));

// 3. Barge-in mid-speech, then the utterance comes to nothing: the reply resumes.
await start("barge");
await reply("This is a reply long enough that he talks over it halfway through the sentence.");
await reply("And a second sentence that comes back after the barge in settles.");
await waitSounding();
await sleep(300);
await ev(`(__fv.bargeIn(), true)`);
await sleep(1200);
await ev(`(__fv.settleBargeIn(false), true)`);
check("barge: idle after the resumed reply", await idle());
r = await result();
check("barge: never speaking while silent (cut and resume)", r.viol.length === 0, JSON.stringify(r.viol));

// 4. Session switch mid-speech.
await start("switch");
await reply("A reply in the voice session that is cut by a switch to another session.");
await waitSounding();
await sleep(200);
await ev(`(__fv.selectSession(${JSON.stringify(OTHER)}), true)`);
await sleep(2500);
check("switch: idle after the switch", await idle(15000));
r = await result();
check("switch: never speaking while silent", r.viol.length === 0, JSON.stringify(r.viol));
await ev(`(__fv.selectSession(${JSON.stringify(VOICE)}), true)`);
await sleep(1500);
await idle(15000);

// 5. Page hidden mid-speech: the browser pauses the element under the queue (no event the
// queue listens to), then the page is back.
await start("hidden");
await reply("A reply that is playing when he locks the phone and comes back a little later.");
await waitSounding();
await ev(`(() => { Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
  Object.defineProperty(document, "hidden", { value: true, configurable: true });
  document.dispatchEvent(new Event("visibilitychange")); __fv.queue.audio.pause(); return true; })()`);
await sleep(1500);
await ev(`(() => { Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
  document.dispatchEvent(new Event("visibilitychange")); return true; })()`);
await sleep(2000);
await shot("hidden-back-paused");
r = await result();
check("hidden: back in view with the clip paused, not speaking", r.viol.length === 0, JSON.stringify(r.viol));
await ev(`(__fv.queue.flush(), true)`);
await idle();

// 6a. Playback failure: TTS errors (retried with backoff, then dropped).
await start("tts-fail");
await ev(`(__sd.ttsFail = 3, __sd.ttsDelay = 300, true)`);
await reply("A sentence whose audio fails to synthesize a few times.");
check("tts-fail: idle afterwards", await idle(30000));
r = await result();
check("tts-fail: the queue did retry (the case ran)", r.tts >= 3 && r.activeN > 20, JSON.stringify({ tts: r.tts, activeN: r.activeN }));
check("tts-fail: never speaking while it retries", r.viol.length === 0, JSON.stringify(r.viol));
await ev(`(__sd.ttsFail = 0, __sd.ttsDelay = 1500, true)`);

// 6b. Playback failure: play() never settles (the shell's interruption hold), then flushed.
await start("play-hang");
await ev(`(() => { const a = __fv.queue._audioEl(); const real = a.play.bind(a); a.play = () => { a.play = real; return new Promise(() => {}); }; return true; })()`);
await reply("A sentence whose play call hangs and never starts.");
await sleep(4000);
await shot("play-hang");
r = await result();
check("play-hang: never speaking while play() is pending", r.viol.length === 0, JSON.stringify(r.viol));
await ev(`(__fv.queue.flush(), true)`);
await idle();

// 6c. Playback failure: the element errors mid-clip.
await start("play-error");
await reply("A sentence that errors while it plays.");
await waitSounding();
await sleep(400);
await ev(`(() => { const a = __fv.queue.audio; a.pause(); a.onerror && a.onerror(new Event("error")); return true; })()`);
check("play-error: idle afterwards", await idle());
r = await result();
check("play-error: the clip had started (the case ran)", r.spoke > 0, JSON.stringify({ spoke: r.spoke }));
check("play-error: never speaking after the failure", r.viol.length === 0, JSON.stringify(r.viol));

// 7. Only sound pulses: standby, listening, thinking and the rest are a steady dot, and
// thinking does not look like speaking (iOS sweep I1).
const dotFor = (flags) => ev(`(() => { const st = __fv.state, keep = {};
  const f = ${JSON.stringify(flags)};
  for (const k of Object.keys(f)) { keep[k] = st[k]; st[k] = f[k]; }
  __fv.renderStatus();
  const dot = document.querySelector("#status .dot"), cs = getComputedStyle(dot);
  const out = { state: document.getElementById("status").dataset.state, anim: cs.animationName, bg: cs.backgroundColor };
  Object.assign(st, keep); __fv.renderStatus();
  return out; })()`);
const still = {
  standby: { micOn: true, standby: true },
  listening: { micOn: true, standby: false },
  thinking: { awaitingReply: true },
  waiting: { awaitingReply: true, relayStatus: "waiting" },
  idle: {},
};
let thinkingBg = null;
for (const [want, flags] of Object.entries(still)) {
  const d = await dotFor(flags);
  if (want === "thinking") thinkingBg = d.bg;
  check(`steady dot: ${want}`, d.state === want && d.anim === "none", JSON.stringify(d));
}
await reply("A sentence to see the speaking dot.");
await waitSounding();
await sleep(300);
const sp = await ev(`(() => { const cs = getComputedStyle(document.querySelector("#status .dot")); return { state: document.getElementById("status").dataset.state, anim: cs.animationName, bg: cs.backgroundColor }; })()`);
check("speaking pulses, in its own colour", sp.state === "speaking" && sp.anim !== "none" && sp.bg !== thinkingBg, JSON.stringify({ sp, thinkingBg }));
await idle();

// 8. Switch away while the session is thinking: the pill does not carry "thinking" over (web W1).
await ev(`(__fv.sendText("hello from the dot check"), true)`);
await sleep(150);
const before = await ev(`document.getElementById("status").dataset.state`);
await ev(`(__fv.selectSession(${JSON.stringify(OTHER)}), true)`);
await sleep(300);
const after = await ev(`document.getElementById("status").dataset.state`);
check("switch while thinking: the new session is not thinking", before === "thinking" && after !== "thinking", JSON.stringify({ before, after }));
await idle(15000);

// 9. Link down while waiting for a reply: "reconnecting", not "thinking" (iOS sweep I5).
const link = await ev(`(() => { __fv.state.awaitingReply = true; window.dispatchEvent(new Event("offline"));
  const s = document.getElementById("status").dataset.state, t = document.getElementById("statusText").textContent;
  __fv.state.awaitingReply = false; __fv.state.offline = false; __fv.renderStatus(); return { s, t }; })()`);
check("link down while waiting: says reconnecting", link.s === "reconnecting" && link.t === "Reconnecting", JSON.stringify(link));

console.log(fails ? `SOME FAILED (${fails})` : "ALL PASS");
cleanup();
process.exit(fails ? 1 : 0);
