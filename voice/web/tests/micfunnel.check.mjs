// Headless check: the page never rebuilds a native engine that is not proven dead
// (mic step 1). The iPhone shell is faked (fvNative + a Capacitor AgentAudio
// plugin that records every call and can take 4.2 s to start capture, as a Bluetooth
// headset did). Checks, on the real app.js in mock mode:
//  1. a tap while the slow start runs: no rebuild, no stop, no second start; "Starting..."
//  2. frames stop: no rebuild while raw frames are under 10 s old; then exactly one
//     rebuild; then none for the 15 s spacing, however often the watchdog asks
//  3. frames return: one mic-outage event is logged
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/micfunnel.check.mjs        (needs Chrome and node 22)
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "mf-"))}`,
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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};
const waitFor = async (expr, ms = 20000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
  return false;
};

// The fake shell, installed before app.js runs.
const FAKE = `(() => {
  // A phone that has used the mic before (a first launch starts in Mic off and asks
  // for no mic until a touch; these checks are about the warm mic of a phone in use).
  try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}
  const L = {}, calls = [];
  const F = (window.__fake = { calls, startMs: 4200, frames: false, waiting: [],
    count: (m) => calls.filter((c) => c === m).length,
    fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  let seq = 0;
  const pcm = () => { const b = new Uint8Array(1024); for (let i = 0; i < 512; i++) { const v = Math.round((Math.random() - 0.5) * 2000); b[2*i] = v & 255; b[2*i+1] = (v >> 8) & 255; } let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  setInterval(() => { if (F.frames) for (let k = 0; k < 3; k++) F.fire("frames", { pcm: pcm(), seq: ++seq, t: Date.now() }); }, 96);
  const ok = (v = {}) => Promise.resolve(v);
  window.Capacitor = { Plugins: { AgentAudio: {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    captureStart: () => (calls.push("captureStart"), new Promise((r) => setTimeout(() => { F.frames = true; r({ sampleRate: 16000, input: "BluetoothHFP" }); }, F.startMs))),
    captureStop: () => (calls.push("captureStop"), F.frames = false, ok()),
    restart: () => (calls.push("restart"), new Promise((r) => setTimeout(() => { F.frames = true; r({ running: true }); }, 300))),
    resume: () => (calls.push("resume"), ok({ rebuilt: ["engine"] })),
    status: () => (calls.push("status"), ok({ running: F.frames })),
    setOwner: () => (calls.push("setOwner"), ok()),
    load: () => ok({ duration: 1 }), play: () => ok({ duration: 1 }), pause: () => ok({ time: 0 }), stop: () => ok(),
    seek: () => ok(), setRate: () => ok(), setVolume: () => ok(), position: () => ok({ time: 0 }),
  } } };
  window.fvNative = { capture: { native: true } };
})();`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });

check("page loads with the fake shell", await waitFor("!!window.__fv && __fv.vad.native === true", 15000));
// The warm-up asks for capture; the fake takes 4.2 s to answer (a Bluetooth headset start).
check("warm-up issues one capture start", await waitFor("__fake.count('captureStart') === 1", 30000));

// 1. A tap while that slow start runs.
const tap = async () => {
  const p = await ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
  await sleep(60);
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
};
await tap();
await sleep(1300); // past the 1 s tap watchdog
const during = await ev(`({ starts: __fake.count("captureStart"), stops: __fake.count("captureStop"), restarts: __fake.count("restart"), label: document.getElementById("micLabel").textContent, sub: document.getElementById("micSub").textContent, clog: (window.__clog || []).slice() })`);
check("tap during a slow start: no rebuild", during.restarts === 0, JSON.stringify(during.restarts));
check("tap during a slow start: no stop, no second start", during.stops === 0 && during.starts === 1, `starts=${during.starts} stops=${during.stops}`);
check("tap during a slow start: not reported as ignored", !during.clog.includes("tap-no-reaction"));
check("tap during a slow start: says it is starting", /Starting/i.test(during.label + " " + during.sub), `"${during.label}" / "${during.sub}"`);

// The start lands; frames flow; listening comes on.
check("frames flow after the slow start", await waitFor("__fake.frames && __fv.state.micOn && __fv.state.micHealth === 'ok'", 15000));
// The launch restore (Waiting for Hey comes back by itself) checks for audio
// 2 s after its start; let it finish before frames are cut, or it takes the recovery itself.
await waitFor("(window.__clog || []).includes('update-restored')", 10000);

// 2. Frames stop. The watchdog stalls at 1.5 s and asks for a rearm from 5 s on, every second.
await ev("(__fake.frames = false, true)");
await sleep(8000);
const early = await ev(`({ restarts: __fake.count("restart"), stops: __fake.count("captureStop"), health: __fv.state.micHealth })`);
check("no frames for 8 s: no rebuild yet (raw frames under 10 s old)", early.restarts === 0 && early.stops === 0, JSON.stringify(early));
check("exactly one rebuild once frames are 10 s gone", await waitFor("__fake.count('restart') === 1", 6000), String(await ev("__fake.count('restart')")));
// The fake restart brings frames back after 300 ms; stop them again at once: dead again,
// but the next rebuild must wait for the 15 s spacing.
await sleep(400);
await ev("(__fake.frames = false, true)");
await sleep(12000);
check("no second rebuild inside the spacing", (await ev("__fake.count('restart')")) === 1, String(await ev("__fake.count('restart')")));
check("never a stop and start from the page", (await ev("__fake.count('captureStop')")) === 0 && (await ev("__fake.count('captureStart')")) === 1);

// 3. Frames return: the outage is logged once.
await ev("(__fake.frames = true, true)");
check("an outage is logged when audio returns", await waitFor("(window.__clog || []).includes('mic-outage')", 8000));

// 4. Listening, the shell stops capture (an interruption), the page asks for it again and
// the shell is slow (11 s); the mic shows as stalled; the user taps. Before: rearmMic("tap")
// rebuilt the engine under the start. Now: the tap waits for the start and says so.
check("listening again", await waitFor("__fv.state.micOn && __fv.state.micHealth === 'ok'", 8000));
await ev("(__fake.startMs = 11000, true)");
const c0 = await ev(`({ starts: __fake.count("captureStart"), stops: __fake.count("captureStop"), restarts: __fake.count("restart") })`);
await ev("(__fake.frames = false, __fake.fire('state', { type: 'captureStopped', why: 'test' }), true)");
check("the page asks for capture again (one start)", await waitFor(`__fake.count("captureStart") === ${c0.starts + 1}`, 5000));
check("the mic shows as stalled", await waitFor("__fv.state.micHealth === 'recovering'", 12000));
await tap();
await sleep(1300);
const c1 = await ev(`({ starts: __fake.count("captureStart"), stops: __fake.count("captureStop"), restarts: __fake.count("restart"), label: document.getElementById("micLabel").textContent, sub: document.getElementById("micSub").textContent })`);
check("tap while a slow start is in flight: no rebuild, no stop, no second start", c1.restarts === c0.restarts && c1.stops === c0.stops && c1.starts === c0.starts + 1, JSON.stringify({ c0, c1 }));
check("tap while a slow start is in flight: says it is starting", /Starting/i.test(c1.label + " " + c1.sub), `"${c1.label}" / "${c1.sub}"`);
check("frames back once the slow start lands", await waitFor("__fake.frames === true", 12000));

// 5. An outage that began while the page was hidden counts only from when it is seen
// (seen once: an update reload in the background, a mic start refused there, logged
// as a 313 s visible failure; the app had been in front for under 2 s of it). A page frozen
// in the background runs its timers before its visibilitychange event, so the watchdog sees
// "visible" first.
await waitFor("__fv.state.micOn && __fv.state.micHealth === 'ok'", 15000);
await ev(`(() => { __fake.startMs = 300; window.__vis = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => window.__vis });
  Object.defineProperty(document, "hidden", { configurable: true, get: () => window.__vis !== "visible" });
  return true; })()`);
const n5 = await ev("(window.__clogData || []).filter((e) => e.ev === 'mic-outage').length");
await ev(`(__fake.frames = false, window.__vis = "hidden", document.dispatchEvent(new Event("visibilitychange")), true)`);
await sleep(6000);
await ev(`(window.__vis = "visible", true)`); // seen again; its event comes late
check("hidden then seen: the watchdog opens an outage", await waitFor("__fv.state.micHealth === 'recovering'", 6000), await ev("__fv.state.micHealth"));
await sleep(500);
await ev(`(document.dispatchEvent(new Event("visibilitychange")), __fake.frames = true, true)`);
check("hidden then seen: the outage ends when audio returns", await waitFor(`(window.__clogData || []).filter((e) => e.ev === 'mic-outage').length > ${n5}`, 10000));
const o5 = (await ev("(window.__clogData || []).filter((e) => e.ev === 'mic-outage')")).at(-1);
check("hidden then seen: only the visible part is counted (under 3 s, not the 6 s hidden)", o5 && o5.ms < 3000, JSON.stringify(o5));
check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));

ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
