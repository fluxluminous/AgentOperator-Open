// Headless check (Dec 6, 2026): a new build reaches a page that is Waiting for Hey in the
// Lightning round. His phone stayed on web dd57add352 from 6:52 to past 7:55 PM through four
// deploys: driving, every sound opened a Waiting for Hey clip (road noise, 12 s to 223 s each, back
// to back), and an open clip counted as recording, so the reload waited for ever (update-deferred
// recording / playing / recording ...). The real app.js in mock mode, the iPhone shell faked, the
// real detector muted (__fvNoVad), the clip fed by the check (openSeg / segFrames):
//  1. Lightning round on, Waiting for Hey, a noise clip open past its first seconds: the bridge's
//     reload_now reloads the page (the old page never did while a clip was open)
//  2. after the reload: the round is still on, the mic is back Waiting for Hey, his typed words kept
//  3. a clip in its first seconds (it may be "Hey <name>") holds the reload until those pass
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/updatewake.check.mjs        (needs Chrome and node 22)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("updwake")}`,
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
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) {
    try {
      if (await ev(expr)) return true;
    } catch {}
  }
  return false;
};

// The iPhone shell (as endphrase.check.mjs), installed before app.js runs and on every reload.
const FAKE = `(() => {
  try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}
  const L = {}, calls = [];
  const F = (window.__fake = { calls, frames: false, wanted: false, fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  let seq = 0;
  const pcm = () => btoa(String.fromCharCode(...new Uint8Array(1024)));
  setInterval(() => { if (F.frames) for (let k = 0; k < 3; k++) F.fire("frames", { pcm: pcm(), seq: ++seq, t: Date.now() }); }, 96);
  const ok = (v = {}) => Promise.resolve(v);
  window.Capacitor = { Plugins: { AgentAudio: {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    captureStart: () => (calls.push("captureStart"), new Promise((r) => setTimeout(() => { F.frames = F.wanted = true; r({ sampleRate: 16000, input: "MicrophoneBuiltIn" }); }, 50))),
    captureStop: () => (calls.push("captureStop"), F.frames = F.wanted = false, ok()),
    restart: () => (F.frames = true, ok({ running: true })),
    resume: () => ok({ rebuilt: [] }),
    status: () => ok({ running: F.frames }),
    setOwner: () => ok(),
    load: () => ok({ duration: 1 }), play: () => ok({ duration: 1 }), pause: () => ok({ time: 0 }), stop: () => ok(),
    seek: () => ok(), setRate: () => ok(), setVolume: () => ok(), position: () => ok({ time: 0 }),
  } } };
  window.fvNative = { capture: { native: true } };
})();`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });

check("page loads with the fake shell", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
check("Waiting for Hey", await waitFor("__fake.frames && __fv.state.micOn && __fv.state.standby", 20000));
const [A] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 1).map((s) => s.session_id)");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await ev("(window.__fvNoVad = true, __fv.rapidSet(true, 'test'), true)");
check("Lightning round on", await ev("__fv.state.rapid.on === true"));
await waitFor("!__fv.queue.isActive", 8000);

// 1. A noise clip open past its first seconds, frames of no speech: the reload goes.
await ev("(document.getElementById('typeInput').value = 'half a thought', true)");
check("1: a Waiting for Hey clip is open", await ev("(__fv.openSeg(), __fv.segFrames(600, 0.1), !!(__fv.state.seg && __fv.state.seg.early))"));
await sleep(4500);
await ev("(__fv.segFrames(300, 0.1), true)");
check("1: still open (the road goes on)", await ev("!!__fv.state.seg"));
await ev("(window.__marker = 1, __fv.reloadNow('bridge'), true)");
let reloaded = false;
for (let i = 0; i < 60 && !reloaded; i++) {
  await sleep(150);
  try { reloaded = (await ev("window.__marker === undefined")) === true; } catch {}
}
check("1: reloaded with the clip open (the old page waited for ever)", reloaded);

// 2. What came back.
check("2: page back", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
check("2: Waiting for Hey again", await waitFor("__fv.state.micOn && __fv.state.standby", 20000));
check("2: Lightning round still on", await ev("__fv.state.rapid.on === true"));
check("2: his typed words kept", await waitFor("document.getElementById('typeInput').value.includes('half a thought')", 5000), await ev("document.getElementById('typeInput').value"));
check("2: the same session", await ev(`__fv.state.activeId === ${JSON.stringify(A)}`));
await ev("(window.__fvNoVad = true, true)");
await waitFor("!__fv.queue.isActive", 8000);

// 3. A clip in its first seconds may be "Hey <name>": the reload waits for them to pass.
await ev("(__fv.openSeg(), __fv.segFrames(300, 0.1), window.__marker = 2, __fv.reloadNow('bridge'), true)");
await sleep(1500);
check("3: no reload in the clip's first seconds", (await ev("window.__marker === 2").catch(() => false)) === true);
check("3: logged why", await ev("(window.__clogData || []).some((e) => e.ev === 'update-pending' && e.reason === 'recording')"));
reloaded = false;
for (let i = 0; i < 60 && !reloaded; i++) {
  await sleep(150);
  try { reloaded = (await ev("window.__marker === undefined")) === true; } catch {}
}
check("3: reloads once they pass", reloaded);

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
