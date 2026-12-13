// Headless check (2026-11-11, system media controls): with a shell that has the NowPlaying
// plugin (faked here), the page reports its reply state (playing, paused, none) with the agent's
// name and never the words; remote commands from the shell (Control Center, lock screen,
// headset) run the transport bar's own functions and the bar follows; the switch off sends
// nothing. Real app.js in mock mode, muted.
//   node web/tests/nowplaying.check.mjs        (needs Chrome and node 22)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const profile = checkTemp("nowplaying");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  mock.kill();
  chrome.kill("SIGKILL");
  for (let i = 0; i < 5; i++) {
    try { rmSync(profile, { recursive: true, force: true }); break; } catch {}
  }
};
process.on("exit", cleanup);

async function connect() {
  for (let i = 0; i < 150; i++) { // a busy machine can take 20 s to start Chrome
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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 600));
  return r.result?.result?.value;
};

const VOICE = "11111111-aaaa-4bbb-8ccc-000000000001";
const OTHER = "22222222-aaaa-4bbb-8ccc-000000000002";
const say = (i, n) => Array.from({ length: n }, (_, k) => `Reply ${i} sentence ${k + 1} is about the history of item ${i} and says enough to wrap on a phone.`).join(" ");
// Twenty turns, the replies four to twelve sentences; reply 6 is long (taller than a phone screen).
const history = [];
for (let i = 1; i <= 20; i++) {
  history.push({ role: "user", text: `question ${i}?`, ts: `2026-11-10T08:${String(i).padStart(2, "0")}:00Z` });
  const md = i === 9 ? "Reply 9 has **bold words** in its first sentence for the rendered view. Then a list follows.\n\n- First item of the list is here.\n- Second item of the list is here.\n\nAnd the last sentence of reply 9 closes it." : null;
  const md2 = i === 12 ? "Reply 12 opens with **strong words** here. The second sentence of reply 12 is plain. The third has *emphasis* in it. The fourth sentence of reply 12 is here. The fifth sentence of reply 12 is here. The sixth sentence of reply 12 is here. The seventh sentence of reply 12 is here. The eighth sentence of reply 12 is here. The ninth and last sentence of reply 12." : null;
  history.push({ role: "assistant", text: md || md2 || say(i, i === 6 ? 14 : 4), ts: `2026-11-10T08:${String(i).padStart(2, "0")}:05Z` });
}

// Before the app loads: the transcript endpoint serves the long history, TTS clips are short.
await cdp("Page.enable");
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
  // The shell's NowPlaying plugin (NowPlaying.swift), faked: it records what the page says.
  window.__np = { updates: [], configure: [], remote: null };
  window.Capacitor = window.Capacitor || {};
  window.Capacitor.Plugins = window.Capacitor.Plugins || {};
  window.Capacitor.Plugins.NowPlaying = {
    configure: (x) => (window.__np.configure.push(x), Promise.resolve({ enabled: x.on })),
    update: (x) => (window.__np.updates.push(x), Promise.resolve()),
    addListener: (ev, fn) => { if (ev === "remote") window.__np.remote = fn; return { remove() {} }; },
  };
  const H = ${JSON.stringify(history)};
  const real = window.fetch.bind(window);
  window.fetch = async (url, opts) => {
    const u = String(url);
    if (/api\\/sessions\\/[^/]+\\/transcript/.test(u)) return new Response(JSON.stringify(H), { headers: { "Content-Type": "application/json" } });
    if (/api\\/tts/.test(u) && opts?.body) { // clips of about 0.8 s, so a sentence advances quickly
      const b = JSON.parse(opts.body);
      (window.__tts ||= []).push({ at: performance.now(), text: b.text, speed: b.speed }); // what was sent to be spoken
      const len = window.__ttsLen || 16; // 16 characters: a clip of about 0.8 s
      b.text = String(b.text).slice(0, len).padEnd(len, ".");
      opts = { ...opts, body: JSON.stringify(b) };
      // window.__ttsMs: act like the voice service, one request at a time, each taking that
      // long, finished even when the page gives up on it (measured: 0.6 s alone, 6.1 s behind
      // three abandoned long ones).
      const { signal, ...rest } = opts;
      const job = (window.__ttsChain || Promise.resolve()).then(() => new Promise((r) => setTimeout(r, window.__ttsMs || 0))).then(() => real(url, rest));
      window.__ttsChain = job.catch(() => {});
      return new Promise((res, rej) => {
        signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), { once: true });
        job.then(res, rej);
      });
    }
    return real(url, opts);
  };
})();` });


const until = async (expr, ms = 15000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await ev(expr)) return true;
    await sleep(100);
  }
  return false;
};

const sleep2 = sleep;
const tapEl = async (sel) => {
  const p = await ev(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
};
const sounding = () => until(`__fv.queue.audible`, 15000);
async function open(extra = "") {
  await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&ttscache=1${extra}` });
  await until(`!!window.__fv && !!document.querySelector('#sessionList')`, 20000);
  await sleep2(500);
  await ev(`(__fv.state.quiet = false, __fv.state.talkMuted = false, true)`);
  await ev(`(__fv.selectSession(${JSON.stringify(VOICE)}), true)`);
  await until(`document.querySelectorAll('#transcript .msg.assistant').length === 20`, 10000);
  await sleep2(800);
}
const last = () => ev(`(() => { const u = __np.updates; return u.length ? u[u.length - 1] : null; })()`);
const remote = (cmd, act, by = "") => ev(`(__np.remote({ cmd: ${JSON.stringify(cmd)}, act: ${JSON.stringify(act)}, id: 1, appActive: false${by ? `, by: ${JSON.stringify(by)}` : ""} }), true)`);
const q = () => ev(`({ active: __fv.queue.isActive, paused: __fv.queue.paused, item: __fv.queue.playing ? __fv.queue.playing.text.slice(0, 40) : null, t: __fv.queue.audio ? __fv.queue.audio.currentTime : 0, bar: document.getElementById('transport').dataset.playing, label: document.querySelector('#transport .tp-play').getAttribute('aria-label') })`);

await open();
check("configure sent with the switch on", (await ev(`JSON.stringify(__np.configure)`)) === '[{"on":true}]', await ev(`JSON.stringify(__np.configure)`));
await ev(`(window.__ttsLen = 70, true)`); // clips of about 3.5 s
await tapEl("#transport .tp-play");
await sounding();
await sleep2(300);
let u = await last();
check("playing: the card says playing, with the agent's name", u?.state === "playing" && u.title && u.title !== "Agent Operator", JSON.stringify(u));
const words = await ev(`__np.updates.some((x) => /sentence|history of item/.test(JSON.stringify(x)))`);
check("never the reply's words", !words);

const before = await q();
await remote("toggle", "pause");
await sleep2(300);
let a = await q();
u = await last();
check("remote pause (AirPods press): the reply pauses, bar shows Play, card paused", a.paused && a.bar === "false" && u.state === "paused", JSON.stringify({ a, u }));
const t1 = a.t;
await sleep2(800);
a = await q();
check("paused: the position holds", Math.abs(a.t - t1) < 0.05 && a.item === before.item, JSON.stringify({ t1, a }));
await remote("play", "resume");
await sleep2(600);
a = await q();
u = await last();
check("remote play: the same sentence goes on, card playing", !a.paused && a.item === before.item && a.t > t1 && u.state === "playing", JSON.stringify({ a, u }));
// The Maps pause (NavPause.swift, by "nav"): its resume starts the interrupted sentence again
// (Casey, 2026-12-01); his own resume above went on from the spot.
await sleep2(400);
await remote("pause", "pause", "nav");
await sleep2(300);
a = await q();
const t2 = a.t;
await remote("play", "resume", "nav");
await sleep2(200);
a = await q();
check("nav resume: the same sentence again from its start", !a.paused && a.item === before.item && t2 > 0.8 && a.t < t2 - 0.4, JSON.stringify({ t2, a }));
const rw = await ev(`JSON.stringify((window.__clogData || []).filter((x) => x.ev === "nav-pause").pop() || null)`);
check("nav resume: one line logged, how far back", /"act":"rewind".*"owner":"page".*"ms":\d+/.test(rw || "") && JSON.parse(rw).ms >= 600, rw);
const idxNow = () => ev(`[...document.querySelectorAll('#transcript .msg.assistant')].findIndex((x) => x.classList.contains('playing'))`);
const i0 = await idxNow();
await remote("previousTrack", "previous");
await sounding();
await sleep2(500);
check("remote previous: the bar's Previous (restart or the bubble before)", (await idxNow()) <= i0 && (await idxNow()) >= 0, `${i0} -> ${await idxNow()}`);
await remote("stop", "stop");
await sleep2(500);
a = await q();
u = await last();
check("remote stop: nothing plays, card none", !a.active && u.state === "none", JSON.stringify({ a, u }));
const n0 = await ev(`__np.updates.length`);
await sleep2(1500);
check("idle: no update storm (deduplicated)", (await ev(`__np.updates.length`)) === n0);

await ev(`(localStorage.setItem("fleetvoice.nowPlaying", "off"), true)`);
await open();
await tapEl("#transport .tp-play");
await sounding();
await sleep2(300);
check("switch off: configure off, no updates", (await ev(`JSON.stringify(__np.configure)`)) === '[{"on":false}]' && (await ev(`__np.updates.length`)) === 0, await ev(`JSON.stringify(__np)`));
await remote("toggle", "pause");
await sleep2(200);
check("switch off: a remote event does nothing", !(await q()).paused);
await ev(`(localStorage.removeItem("fleetvoice.nowPlaying"), true)`);

console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
cleanup();
process.exit(fails ? 1 : 0);
