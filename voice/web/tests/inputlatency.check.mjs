// Headless check: input latency of the mic button, measured in the page itself (2026-11-10,
// input-latency-2026-11-10.md). Timestamps (performance.now) are taken by capture listeners
// and hooks installed before app.js runs:
//   pointerdown, first change of the button (class or data-*), first frame painted after it,
//   haptic call, first hold frame captured, pointerup, first change after release, first
//   sound cue after release, the final speech-to-text upload (the request carrying `meta`),
//   and the send POST.
// Two paths: the iPhone shell faked (fvNative + a Capacitor AgentAudio plugin delivering
// 16 kHz frames every 96 ms, warm), and the browser (getUserMedia on Chrome's fake device).
// Bounds are generous (150 ms) so the check is not flaky; the numbers are printed.
// Muted, fake media devices only (no real microphone), mock server, closes what it starts.
//   node web/tests/inputlatency.check.mjs [native|browser]    (default: both; needs Chrome, node 22)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const ONLY = process.argv[2] || "";
const BOUND = 150; // ms: feedback and a hold's send request must come within this
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

// Hooks, installed before app.js runs. All times are performance.now().
const HOOKS = `(() => {
  const L = (window.__lat = { marks: [], first: {} });
  const mark = (name) => { const t = performance.now(); L.marks.push({ name, t }); if (!(name in L.first)) L.first[name] = t; };
  L.mark = mark;
  L.reset = () => { L.marks.length = 0; L.first = {}; };
  addEventListener("pointerdown", (e) => e.target.closest?.("#micBtn") && mark("down"), true);
  addEventListener("pointerup", (e) => mark("up"), true);
  addEventListener("pointerdown", () => mark("down-done"));
  addEventListener("pointerup", () => mark("up-done"));
  try { new PerformanceObserver((l) => l.getEntries().forEach((e) => L.marks.push({ name: "longtask", t: e.startTime, ms: Math.round(e.duration) }))).observe({ entryTypes: ["longtask"] }); } catch {}
  const H = { impact: () => mark("haptic"), selectionChanged: () => mark("haptic"), notification: () => mark("haptic") };
  window.__hapticHook = H;
  const of = window.fetch.bind(window);
  window.fetch = (url, opts = {}) => {
    const u = String(url);
    if (/api\\/stt/.test(u) && opts.body instanceof FormData && opts.body.has("meta")) mark("stt-final");
    else if (/api\\/stt/.test(u)) mark("stt-other");
    if (/\\/send$/.test(u)) { mark("send-post"); try { L.sendText = JSON.parse(opts.body).text; } catch {} }
    return of(url, opts);
  };
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () { mark("media-play"); return play.call(this); };
  const watch = () => {
    const b = document.getElementById("micBtn");
    if (!b) return setTimeout(watch, 50);
    new MutationObserver((ms) => {
      for (const m of ms) {
        if (m.attributeName === "class" && !b.classList.contains("pressed") && !/pressed/.test(m.oldValue || "")) continue;
        mark("btn-change");
        requestAnimationFrame(() => mark("btn-paint"));
        return;
      }
    }).observe(b, { attributes: true, attributeOldValue: true, attributeFilter: ["class", "data-held", "data-on", "data-standby", "data-dictating", "data-sending", "data-gesture"] });
  };
  watch();
  const poll = () => { const h = window.__fv?.state?.hold, p = window.__fv?.ptt; if (h && (h.frames?.length || (p?.recording && p.chunks?.length))) mark("hold-frame"); if (window.__fv?.state?.lastRawFrameAt > (L.first.down || Infinity)) mark("frame"); };
  setInterval(poll, 4);
})();`;

const NATIVE = `(() => {
  // The page only: injected scripts run in every frame, and the usage sheet's sandboxed frame
  // (index.html tokenPageFrame since Dec 9, no allow-same-origin) throws on sessionStorage.
  if (window !== window.top) return;
  // A phone that has used the mic before (2026-11-11: a first launch starts in Mic off and asks
  // for no mic until a touch; these checks are about the warm mic of a phone in use).
  try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}
  const L = {};
  const F = (window.__fake = { frames: false, startMs: Number(sessionStorage.getItem("fakeStartMs") || 300), fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  let seq = 0;
  const pcm = () => { const b = new Uint8Array(1024); for (let i = 0; i < 512; i++) { const v = Math.round((Math.random() - 0.5) * 6000); b[2*i] = v & 255; b[2*i+1] = (v >> 8) & 255; } let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  setInterval(() => { if (F.frames) for (let k = 0; k < 3; k++) F.fire("frames", { pcm: pcm(), seq: ++seq, t: Date.now() }); }, 96);
  const ok = (v = {}) => Promise.resolve(v);
  window.Capacitor = { Plugins: { Haptics: window.__hapticHook, AgentAudio: {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    captureStart: () => (window.__lat?.mark("capture-request"), new Promise((r) => setTimeout(() => { F.frames = true; r({ sampleRate: 16000, input: "MicrophoneBuiltIn" }); }, F.startMs || 300))),
    captureStop: () => ((F.frames = false), ok()),
    restart: () => ok({ running: true }), resume: () => ok({}), status: () => ok({ running: F.frames }), setOwner: () => ok(),
    load: () => ok({ duration: 1 }), play: () => (window.__lat?.mark("media-play"), ok({ duration: 1 })), pause: () => ok({ time: 0 }), stop: () => ok(),
    seek: () => ok(), setRate: () => ok(), setVolume: () => ok(), position: () => ok({ time: 0 }),
  } } };
  window.fvNative = { capture: { native: true } };
})();`;

const BROWSER = `(() => { window.Capacitor = { Plugins: { Haptics: window.__hapticHook } }; try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {} })();`;

// Mic start (native shell, the start itself takes 1.5 s as a slow engine start does):
//  1. a hold pressed while the warm-up start is still running records from its first frame
//  2. with voice off, the press itself asks for the mic (not the release)
async function coldRun() {
  const PORT = await freePort();
  const DBG = await freePort();
  const mock = await startMock(root, PORT);
  const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("il")}`,
    "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
    "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
  const cleanup = () => { mock.kill(); chrome.kill(); };
  process.on("exit", cleanup);
  let pg = null;
  for (let i = 0; i < 50 && !pg; i++) {
    try { pg = (await (await fetch(`http://127.0.0.1:${DBG}/json`)).json()).find((t) => t.type === "page"); } catch {}
    if (!pg) await sleep(200);
  }
  const ws = new WebSocket(pg.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) pending.get(d.id)(d); };
  const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
  const waitFor = async (expr, ms = 20000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(30)) if (await ev(expr)) return true; return false; };
  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `try { sessionStorage.setItem("fakeStartMs", "1500"); } catch {}` });
  await cdp("Page.addScriptToEvaluateOnNewDocument", { source: HOOKS });
  await cdp("Page.addScriptToEvaluateOnNewDocument", { source: NATIVE });
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await waitFor("!!window.__fv && !!document.getElementById('micBtn')", 20000);
  const center = await ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height * 0.8 }; })()`);
  // 1. Hold while the warm-up start runs.
  await waitFor("'capture-request' in __lat.first", 10000);
  await ev("__lat.reset(), true");
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [center] });
  await sleep(2500);
  const a = await ev("JSON.parse(JSON.stringify(__lat.first))");
  const err = await ev("String(__fv.state.hold?.error?.message || '')");
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  const holdCap = a["hold-frame"] != null ? Math.round(a["hold-frame"] - a.down) : null;
  console.log(`cold: hold pressed during the warm-up start: press to first recorded frame ${holdCap} ms${err ? `, hold error "${err}"` : ""}`);
  check("cold: a hold pressed while the mic starts records once it is up (< 2200 ms with a 1.5 s start)", holdCap != null && holdCap < 2200, String(holdCap));
  await sleep(2000);
  // 2. The mic released (as before a first touch; Mic off is retired), then a press: the mic is asked for on the press.
  await ev("__fv.voiceOff('test').then(() => true)");
  await waitFor("__fv.state.voiceOff && !__fake.frames", 5000);
  await sleep(500);
  await ev("__lat.reset(), true");
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [center] });
  await sleep(200);
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await waitFor("'frame' in __lat.first", 6000);
  const b = await ev("JSON.parse(JSON.stringify(__lat.first))");
  const req = b["capture-request"] != null ? Math.round(b["capture-request"] - b.down) : null;
  const cap = b.frame != null ? Math.round(b.frame - b.down) : null;
  console.log(`cold: voice off, press (200 ms): press to capture request ${req} ms, press to first frame ${cap} ms`);
  check("cold: voice off, the press asks for the mic (< 150 ms, before the release)", req != null && req < 150, String(req));
  ws.close();
  cleanup();
}

async function run(path) {
  const PORT = await freePort();
  const DBG = await freePort();
  const mock = await startMock(root, PORT);
  const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("il")}`,
    "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
    "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
  const cleanup = () => { mock.kill(); chrome.kill(); };
  process.on("exit", cleanup);
  let pg = null;
  for (let i = 0; i < 50 && !pg; i++) {
    try { pg = (await (await fetch(`http://127.0.0.1:${DBG}/json`)).json()).find((t) => t.type === "page"); } catch {}
    if (!pg) await sleep(200);
  }
  const ws = new WebSocket(pg.webSocketDebuggerUrl);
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
  const ev = async (expr) => (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
  const waitFor = async (expr, ms = 20000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) if (await ev(expr)) return true;
    return false;
  };
  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await cdp("Page.addScriptToEvaluateOnNewDocument", { source: HOOKS });
  await cdp("Page.addScriptToEvaluateOnNewDocument", { source: path === "native" ? NATIVE : BROWSER });
  await fetch(`http://127.0.0.1:${PORT}/mock/stt`, { method: "POST", body: JSON.stringify({ text: "Testing the hold latency." }) }).catch(() => {});
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  check(`${path}: page loads`, await waitFor("!!window.__fv && __fv.state.sessions?.length > 0", 20000));
  await ev("(__fv.state.activeId || __fv.selectSession(__fv.state.sessions[0].session_id), true)");
  check(`${path}: a session is selected`, await waitFor("!!__fv.state.activeId", 10000));
  check(`${path}: mic warm`, await waitFor("__fv.vad.running === true", 30000));
  await sleep(1500);
  const center = await ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const touch = (type) => cdp("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: center.x, y: center.y }] });

  // A hold: press, 1.5 s, release.
  const out = {};
  for (let rep = 0; rep < 3; rep++) {
    await ev("__lat.reset(), true");
    await fetch(`http://127.0.0.1:${PORT}/mock/stt`, { method: "POST", body: JSON.stringify({ text: `Testing the hold latency, take ${rep + 1} of three.` }) }).catch(() => {});
    await touch("touchStart");
    await sleep(1500);
    const mid = await ev("JSON.parse(JSON.stringify(__lat))");
    await ev("__lat.marks.length = 0, __lat.first = {}, true");
    await touch("touchEnd");
    await waitFor("'send-post' in __lat.first", 8000);
    await sleep(300);
    const end = await ev("JSON.parse(JSON.stringify(__lat))");
    const d = mid.first.down, u = end.first.up;
    const rel = (m, t0) => (m == null || t0 == null ? null : Math.round(m - t0));
    const r = {
      pressToChange: rel(mid.first["btn-change"], d), pressToPaint: rel(mid.first["btn-paint"], d), pressToHaptic: rel(mid.first.haptic, d),
      pressToCapture: rel(mid.first["hold-frame"], d),
      releaseToChange: rel(end.first["btn-change"], u), releaseToPaint: rel(end.first["btn-paint"], u), releaseToHaptic: rel(end.first.haptic, u),
      releaseToCue: rel(end.first["media-play"], u), releaseToUpload: rel(end.first["stt-final"], u), releaseToSendPost: rel(end.first["send-post"], u),
    };
    r.pressSyncMs = rel(mid.first["down-done"], d);
    r.longtasksAfterPress = mid.marks.filter((x) => x.name === "longtask" && x.t >= d - 5 && x.t < d + 300).map((x) => [Math.round(x.t - d), x.ms]);
    for (const [k, v] of Object.entries(r)) (out[k] ||= []).push(v);
    await sleep(1200);
  }
  const med = (a) => { const v = a.filter((x) => x != null).sort((x, y) => x - y); return v.length ? v[Math.floor(v.length / 2)] : null; };
  const m = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, med(v)]));
  console.log(`${path} hold (median of 3, ms): ${JSON.stringify(m)}`);
  console.log(`${path} hold (all, ms): ${JSON.stringify(out)}`);
  // Idle paint baseline: a frame requested at a random moment, nothing pressed.
  const idle = await ev("new Promise((r) => { const t = performance.now(); requestAnimationFrame(() => r(Math.round(performance.now() - t))); })");
  console.log(`${path} idle frame wait: ${idle} ms`);
  // A tap (the single press: nothing playing, the thud), twice.
  const taps = { releaseToChange: [], releaseToCue: [] };
  for (let rep = 0; rep < 2; rep++) {
    await ev("__lat.reset(), true");
    await touch("touchStart");
    await sleep(60);
    await ev("__lat.marks.length = 0, __lat.first = {}, true");
    await touch("touchEnd");
    await sleep(1200);
    const t = await ev("JSON.parse(JSON.stringify(__lat))");
    taps.releaseToChange.push(t.first["btn-paint"] != null ? Math.round(t.first["btn-paint"] - t.first.up) : null);
    taps.releaseToCue.push(t.first["media-play"] != null ? Math.round(t.first["media-play"] - t.first.up) : null);
    await sleep(800);
  }
  console.log(`${path} two taps (ms after release): ${JSON.stringify(taps)}`);
  // The permanent telemetry: one input-latency event per sent hold, with its segments.
  const latExpr = "(window.__clogData || []).filter((e) => e.ev === 'input-latency')";
  await waitFor(`${latExpr}.length >= 1`, 16000);
  const lat = await ev(`${latExpr}.slice(-1)[0] || null`);
  console.log(`${path} input-latency event: ${JSON.stringify(lat)}`);
  check(`${path}: an input-latency event per sent hold`, lat && lat.mode === "hold" && lat.releaseFbMs != null && lat.endToPostMs != null && lat.sttMs != null, JSON.stringify(lat));
  check(`${path}: press to visible change < ${BOUND} ms`, m.pressToPaint != null && m.pressToPaint < BOUND, String(m.pressToPaint));
  check(`${path}: press to haptic < ${BOUND} ms`, m.pressToHaptic != null && m.pressToHaptic < BOUND, String(m.pressToHaptic));
  check(`${path}: release to visible change < ${BOUND} ms`, m.releaseToPaint != null && m.releaseToPaint < BOUND, String(m.releaseToPaint));
  check(`${path}: release to haptic < ${BOUND} ms`, m.releaseToHaptic != null && m.releaseToHaptic < BOUND, String(m.releaseToHaptic));
  check(`${path}: release to sound cue < ${BOUND} ms`, m.releaseToCue != null && m.releaseToCue < BOUND, String(m.releaseToCue));
  // The upload follows the 300 ms tail kept for the last word, never a pause (2.5 s).
  check(`${path}: hold release to upload request < 1000 ms (no pause wait)`, m.releaseToUpload != null && m.releaseToUpload < 1000, String(m.releaseToUpload));
  if (path === "native") {
    // A hold inside a "Hey" message: a plain release sends the message (its words included)
    // without the message's 2.5 s send pause running again from the release.
    const hear = (text) => fetch(`http://127.0.0.1:${PORT}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) }).catch(() => {});
    // The message's send pause at its longest (6 s) so a loaded machine cannot let it expire
    // before the press; the release must still send at once.
    await ev("window.__fvNoVad = true; __fv.wakeCfg.sendPauseSec = 6; __fv.enterStandby('test'); true");
    await sleep(1500);
    const name = await ev("__fv.currentWakeTargets()[0]?.label");
    await hear(`Hey ${name}, the first part`);
    await ev("__fv.inject(1.2, {}); true");
    check(`${path}: a "Hey" message is open`, await waitFor("!!__fv.state.dict", 8000), String(name));
    await waitFor("!__fv.queue.isActive", 6000); // the greeting has played
    await hear("and the part said while holding."); // the hold starts inside the message's send pause
    await ev("__lat.reset(), true");
    // A point on the mic button that nothing covers (the discard bar sits over its top edge).
    const pt = await ev(`(() => { const b = document.getElementById("micBtn"), r = b.getBoundingClientRect();
      for (let f = 0.5; f < 0.95; f += 0.05) { const x = r.left + r.width / 2, y = r.top + r.height * f; if (b.contains(document.elementFromPoint(x, y))) return { x, y }; }
      return { x: r.left + r.width / 2, y: r.top + r.height * 0.8 }; })()`);
    await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [pt] });
    await sleep(1200);
    await ev("__lat.marks.length = 0, __lat.first = {}, true");
    await touch("touchEnd");
    await waitFor("'send-post' in __lat.first", 8000);
    const msg = await ev("JSON.parse(JSON.stringify(__lat))");
    if (process.env.LAT_DEBUG || !/while holding/.test(msg.sendText || "")) console.log(JSON.stringify(await ev("(window.__clogData||[]).slice(-40).map(e=>JSON.stringify(e).slice(0,160))"), null, 1));
    const ms = msg.first["send-post"] != null ? Math.round(msg.first["send-post"] - msg.first.up) : null;
    console.log(`${path} hold in a message: release to send POST ${ms} ms, sent "${msg.sendText}"`);
    check(`${path}: hold in a message sends on release (< 1500 ms; the pause is 6000)`, ms != null && ms < 1500, String(ms));
    check(`${path}: the message keeps the words said while holding`, /first part/i.test(msg.sendText || "") && /while holding/i.test(msg.sendText || ""), JSON.stringify(msg.sendText));
  }
  check(`${path}: no page errors`, errors.length === 0, errors.slice(0, 3).join(" | "));
  ws.close();
  cleanup();
  return m;
}

for (const p of ["native", "browser"]) if (!ONLY || ONLY === p) await run(p);
if (!ONLY || ONLY === "cold") await coldRun();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
