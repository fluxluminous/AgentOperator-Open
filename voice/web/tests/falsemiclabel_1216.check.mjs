// Headless check (2026-12-16, L-312): the mic label tells the truth. During a presentation with
// a wired display the iPhone shell ran a second page; the shell sent the mic frames to that page,
// and the page on the phone said "Reconnecting the microphone" while every press of the button
// was recorded and sent. The shell is faked (fvNative + a Capacitor AgentAudio plugin) on the
// real app.js in mock mode. Checks:
//  1. frames go to another page (none reach this one) while the shell's mic hears: no trouble
//     label at any moment, no rebuild, no stop, and one mic-frames-elsewhere event
//  2. a stale state ("lost", a failure noted) while the shell hears: the label clears at once
//  3. a route change (the HDMI adapter) and a reopen (app active) in that state: still no
//     trouble label, still no rebuild
//  4. a real outage (no frames here, the shell hears nothing): the trouble label still shows
//  5. a hold that recorded sound clears a noted failure at once
//   node web/tests/falsemiclabel_1216.check.mjs        (needs Chrome and node 22)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("fml")}`,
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

const FAKE = `(() => {
  try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}
  const L = {}, calls = [];
  const F = (window.__fake = { calls, frames: false, shellHears: false, restartBrings: true,
    count: (m) => calls.filter((c) => c === m).length,
    fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  let seq = 0;
  const pcm = () => { const b = new Uint8Array(1024); for (let i = 0; i < 512; i++) { const v = Math.round((Math.random() - 0.5) * 2000); b[2*i] = v & 255; b[2*i+1] = (v >> 8) & 255; } let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  setInterval(() => { if (F.frames) for (let k = 0; k < 3; k++) F.fire("frames", { pcm: pcm(), seq: ++seq, t: Date.now() }); }, 96);
  const ok = (v = {}) => Promise.resolve(v);
  window.Capacitor = { Plugins: { AgentAudio: {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    captureStart: () => (calls.push("captureStart"), new Promise((r) => setTimeout(() => { F.frames = true; r({ sampleRate: 16000, input: "MicrophoneBuiltIn" }); }, 300))),
    captureStop: () => (calls.push("captureStop"), F.frames = false, ok()),
    restart: () => (calls.push("restart"), new Promise((r) => setTimeout(() => { if (F.restartBrings) F.frames = true; r({ running: true }); }, 300))),
    resume: () => (calls.push("resume"), ok({ rebuilt: ["engine"] })),
    status: () => ok(F.shellHears ? { running: true, inputAgeMs: 40, micOutage: false, interrupted: false } : { running: F.frames, inputAgeMs: F.frames ? 40 : -1 }),
    setOwner: () => ok(),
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

const TROUBLE = /^(Reconnecting the microphone|Mic paused|Mic failed)/;
const label = () => ev(`document.getElementById("micLabel").textContent`);
const counts = () => ev(`({ restarts: __fake.count("restart"), stops: __fake.count("captureStop"), starts: __fake.count("captureStart") })`);
// Watch the label for ms: every label seen, 10 times a second.
const watch = async (ms) => {
  const seen = new Set();
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) seen.add(await label());
  return [...seen];
};

check("page loads with the fake shell", await waitFor("!!window.__fv && __fv.vad.native === true", 15000));
check("frames flow after the start", await waitFor("__fake.frames && __fv.state.micOn && __fv.state.micHealth === 'ok'", 20000));
await waitFor("(window.__clog || []).includes('update-restored')", 10000);

// 1. The frames go to another page; the shell's mic still hears.
const c0 = await counts();
await ev("(__fake.shellHears = true, __fake.frames = false, true)");
const seen1 = await watch(14000);
const c1 = await counts();
check("frames elsewhere: never a trouble label", !seen1.some((t) => TROUBLE.test(t)), JSON.stringify(seen1));
check("frames elsewhere: no rebuild, no stop, no new start", c1.restarts === c0.restarts && c1.stops === c0.stops && c1.starts === c0.starts, JSON.stringify({ c0, c1 }));
check("frames elsewhere: logged once", (await ev("(window.__clog || []).filter((e) => e === 'mic-frames-elsewhere').length")) === 1);
check("frames elsewhere: health stays ok", (await ev("__fv.state.micHealth")) === "ok");

// 2. A stale state from an earlier moment (the double load): lost, with a failure noted.
await ev(`(__fv.state.micHealth = "lost", __fv.state.micFailed = "no audio frames", __fv.renderMic ? __fv.renderMic() : 0, true)`);
const seen2 = await watch(2500);
check("stale lost state while the shell hears: cleared within 2.5 s", !TROUBLE.test(seen2.at(-1)), JSON.stringify(seen2));
check("stale lost state: health back to ok, failure cleared", await waitFor("__fv.state.micHealth === 'ok' && !__fv.state.micFailed", 3000));

// 3. A route change to the HDMI adapter, then a reopen, in that state.
await ev(`(window.dispatchEvent(new CustomEvent("fvnative", { detail: { type: "audioRoute", outputs: ["HDMIOutput"], inputs: ["MicrophoneBuiltIn"] } })), true)`);
await sleep(400);
await ev(`(window.dispatchEvent(new CustomEvent("fvnative", { detail: { type: "appActive" } })), true)`);
const seen3 = await watch(8000);
const c3 = await counts();
check("route change and reopen: never a trouble label", !seen3.some((t) => TROUBLE.test(t)), JSON.stringify(seen3));
check("route change and reopen: no rebuild, no stop", c3.restarts === c0.restarts && c3.stops === c0.stops, JSON.stringify({ c0, c3 }));

// 4. A real outage: no frames here and the shell hears nothing. The label must still say so.
await ev("(__fake.shellHears = false, __fake.restartBrings = false, true)");
check("real outage: the trouble label still shows", await waitFor(`/^(Reconnecting the microphone|Mic paused|Mic failed)/.test(document.getElementById("micLabel").textContent)`, 20000), await label());

// 5. A recording with sound clears a noted failure at once.
await ev(`(__fv.state.micFailed = "no audio frames", true)`);
await ev(`(() => { const p = new Float32Array(16000); for (let i = 0; i < p.length; i++) p[i] = Math.sin(i / 7) * 0.1; __fv.handleUtterance(p, {}).catch(() => {}); return true; })()`);
check("a recording with sound clears the failure", await waitFor("!__fv.state.micFailed", 2000));
check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));

ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
