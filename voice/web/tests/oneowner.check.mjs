// Headless check (one speech owner): with a shell that has the SpeechOwner plugin
// (faked here as the authority), every clip the page plays asks for the floor first; the page
// stays silent while another voice holds it and goes on once it is free; a reply another
// speaker started is never said here; the shell taking the floor stops the page at once; the
// page releases when idle; the lock screen gets "nothing next"; and a talk started outside the
// page (Action button, Lock Screen control) turns hands-free off. Real app.js in mock mode, muted.
//   node web/tests/oneowner.check.mjs        (needs Chrome and node 22)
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const profile = mkdtempSync(join(tmpdir(), "oneowner-"));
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
  for (let i = 0; i < 150; i++) {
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
const history = [];
for (let i = 1; i <= 6; i++) {
  history.push({ role: "user", text: `question ${i}?`, ts: `2026-11-10T08:0${i}:00Z` });
  history.push({ role: "assistant", text: `Reply ${i} sentence one is here. Reply ${i} sentence two is here.`, ts: `2026-11-10T08:0${i}:05Z` });
}

await cdp("Page.enable");
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
  window.Capacitor = window.Capacitor || {};
  window.Capacitor.Plugins = window.Capacitor.Plugins || {};
  // The shell's speech owner (SpeechOwner.swift), faked: it answers as told and records the asks.
  const so = (window.__so = { calls: [], mode: "go", deny: new Set(), token: 0, listener: null });
  window.Capacitor.Plugins.SpeechOwner = {
    claim: (c) => {
      so.calls.push(["claim", c]);
      if (so.deny.has(c.turn)) return Promise.resolve({ answer: "deny", why: "spoken by action" });
      if (so.mode === "wait" && c.kind === "reply") return Promise.resolve({ answer: "wait", why: "busy: action" });
      return Promise.resolve({ answer: "go", token: ++so.token });
    },
    report: (x) => (so.calls.push(["report", x]), Promise.resolve({})),
    release: (x) => (so.calls.push(["release", x]), Promise.resolve()),
    reset: () => (so.calls.push(["reset"]), Promise.resolve({})),
    sound: () => Promise.resolve(),
    status: () => Promise.resolve({}),
    addListener: (ev, fn) => { if (ev === "speech") so.listener = fn; return { remove() {} }; },
  };
  window.__np = { updates: [] };
  window.Capacitor.Plugins.NowPlaying = {
    configure: (x) => Promise.resolve({ enabled: x.on }),
    update: (x) => (window.__np.updates.push(x), Promise.resolve()),
    addListener: () => ({ remove() {} }),
  };
  // The Action button plugin, faked: the test sends its "action" events.
  window.__ab = { listener: null };
  window.Capacitor.Plugins.ActionButton = {
    status: () => Promise.resolve({ supported: true, version: 1, settings: {} }),
    setSettings: (x) => Promise.resolve({ supported: true, settings: x }),
    spoken: () => Promise.resolve({ items: [] }),
    events: () => Promise.resolve({ items: [] }),
    addListener: (ev, fn) => { if (ev === "action") window.__ab.listener = fn; return { remove() {} }; },
  };
  const H = ${JSON.stringify(history)};
  const real = window.fetch.bind(window);
  window.fetch = async (url, opts) => {
    const u = String(url);
    if (/api\\/sessions\\/[^/]+\\/transcript/.test(u)) return new Response(JSON.stringify(H), { headers: { "Content-Type": "application/json" } });
    if (/api\\/tts/.test(u) && opts?.body) {
      const b = JSON.parse(opts.body);
      b.text = String(b.text).slice(0, 40).padEnd(40, ".");
      opts = { ...opts, body: JSON.stringify(b) };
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
const tapEl = async (sel) => {
  const p = await ev(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
};
const claims = () => ev(`__so.calls.filter((c) => c[0] === "claim").map((c) => c[1])`);
const releases = () => ev(`__so.calls.filter((c) => c[0] === "release").length`);

await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&ttscache=1` });
await until(`!!window.__fv && !!document.querySelector('#sessionList')`, 20000);
await sleep(500);
await ev(`(__fv.state.quiet = false, __fv.state.talkMuted = false, true)`);
await ev(`(__fv.selectSession(${JSON.stringify(VOICE)}), true)`);
await until(`document.querySelectorAll('#transcript .msg.assistant').length === 6`, 10000);
await sleep(800);
check("the page told the shell it started (reset)", await ev(`__so.calls.some((c) => c[0] === "reset")`));

// A. Play on the bar: the floor is asked for first, as a replay the owner asked for.
await tapEl("#transport .tp-play");
check("play: sounding", await until(`__fv.queue.audible`, 15000));
let c = await claims();
check("play: the floor was asked for, as a replay", c.length >= 1 && c[0].kind === "replay" && c[0].sid === VOICE, JSON.stringify(c[0]));
let u = await ev(`__np.updates[__np.updates.length - 1]`);
check("the last reply playing: the lock screen gets nothing next", u?.next === false && u?.previous === true, JSON.stringify(u));
await tapEl("#transport .tp-stop");
check("stop: idle, the floor goes back", (await until(`!__fv.queue.isActive`, 5000)) && (await until(`__so.calls.some((c) => c[0] === "release")`, 3000)));

// B. Another voice holds the floor: a live reply waits, silent, then goes on once it is free.
await ev(`(__so.mode = "wait", true)`);
const r0 = await releases();
await ev(`(__fv.speak("Live reply one is waiting for the floor here.", ${JSON.stringify(VOICE)}, { turn_id: "LT1", index: 0 }), true)`);
await sleep(2500);
const w = await ev(`({ active: __fv.queue.isActive, audible: __fv.queue.audible, asks: __so.calls.filter((c) => c[0] === "claim" && c[1].turn === "LT1").length })`);
check("another voice speaks: the page waits silently (asks again, never over it)", w.active && !w.audible && w.asks >= 3, JSON.stringify(w));
await ev(`(__so.mode = "go", true)`);
check("the floor is free: the reply is said", await until(`__fv.queue.audible`, 5000));
await until(`!__fv.queue.isActive`, 15000);
check("said, idle: released again", (await releases()) > r0);

// C. A reply another speaker already said: never here.
await ev(`(__so.deny.add("LT2"), window.__played = 0, true)`);
await ev(`(__fv.speak("Live reply two was said by the app already.", ${JSON.stringify(VOICE)}, { turn_id: "LT2", index: 0 }), true)`);
await sleep(1500);
const d = await ev(`({ active: __fv.queue.isActive, audible: __fv.queue.audible })`);
check("refused (spoken elsewhere): not said, the queue moves on", !d.active && !d.audible, JSON.stringify(d));

// D. The shell gives the floor away (the owner pressed the Action button, a replay natively): the page stops at once.
await tapEl("#transport .tp-play");
check("playing again", await until(`__fv.queue.audible`, 15000));
const t0 = Date.now();
await ev(`(__so.listener({ type: "revoked", by: "action-control" }), true)`);
const stopped = await until(`!__fv.queue.isActive`, 3000);
check("revoked: the page's voice stops", stopped, `${Date.now() - t0} ms`);

// E. A talk started outside the page turns hands-free off (push to talk and hands-free never together).
await ev(`(__fv.state.micOn = true, __fv.state.standby = false, __fv.state.voiceOff = false, true)`);
check("hands-free before", (await ev(`__fv.micMode()`)) === "handsfree");
await ev(`(__ab.listener({ type: "barge", why: "action-control" }), true)`);
check("an Action button / Lock Screen talk: hands-free off", await until(`__fv.micMode() === "hey"`, 3000), await ev(`__fv.micMode()`));

console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
cleanup();
process.exit(fails ? 1 : 0);
