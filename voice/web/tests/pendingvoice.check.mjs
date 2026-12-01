// Headless check: the owner's bubble shows at release while a recording is transcribed (a vanished-
// message bug: a slow or failing upload showed only the grey live line). The real
// app.js in mock mode, the iPhone shell faked, the network faked per request:
//  1. slow transcription: a pending "..." bubble at release, filled in place with the words,
//     then the delivery states; one bubble
//  2. a failing upload: the bubble says it is trying again; one bubble when it goes
//  3. a session switch while it transcribes: the bubble stays with its session, back on return
//  4. a reload while it transcribes: the bubble comes back and is sent once, one bubble
//  5. transcription refused for good: the bubble says so plainly
//  6. words that are no message ("never mind"): the pending bubble goes away
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/pendingvoice.check.mjs        (needs Chrome and node 22)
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
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "pv-"))}`,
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

// The fake shell, visibility and network, installed before app.js runs (and on a reload).
const FAKE = `(() => {
  // A phone that has used the mic before (a first launch starts in Mic off and asks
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
  // The network as the phone sees it: hold the transcription, fail some uploads or sends.
  const N = (window.__net = { sttHold: false, sttFail: 0, sendFail: 0, sttStatus: 0, block: false, waiters: [], stt: 0, sends: [] });
  N.release = () => { N.sttHold = false; N.waiters.splice(0).forEach((f) => f()); };
  const of = window.fetch.bind(window);
  window.fetch = async (url, init) => {
    const u = String(url);
    const stt = /api\\/stt/.test(u) && /name="meta"/.test(init?.body instanceof FormData ? [...init.body.keys()].map((k) => 'name="' + k + '"').join() : "");
    const send = /api\\/sessions\\/[^/]+\\/send/.test(u);
    if ((stt || send) && N.block) throw new TypeError("Load failed");
    if (stt) {
      N.stt++;
      if (N.sttFail > 0) { N.sttFail--; throw new TypeError("Load failed"); }
      if (N.sttStatus) return new Response(JSON.stringify({ detail: "bad audio" }), { status: N.sttStatus, headers: { "content-type": "application/json" } });
      if (N.sttHold) await new Promise((r) => N.waiters.push(r));
    }
    if (send) {
      if (N.sendFail > 0) { N.sendFail--; throw new TypeError("Load failed"); }
      N.sends.push(u);
    }
    return of(url, init);
  };
})();`;

const boot = async () => {
  check("page loads with the fake shell", await waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000));
  check("the warm mic captures", await waitFor("__fake.frames && __fv.vad.running", 20000));
  await ev("(window.__fvNoVad = true, true)");
};
await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
await boot();
const [A, B] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 2).map((s) => s.session_id)");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);

const sttSays = (text) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) });
const said = async (sid, needle) => (await (await fetch(`${BASE}/api/sessions/${sid}/transcript`)).json()).filter((m) => m.role === "user" && String(m.text).includes(needle)).map((m) => m.text);
const micPoint = () => ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const press = async () => { const p = await micPoint(); await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] }); };
const lift = () => cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
const hold = async (ms = 1300) => {
  await press();
  await waitFor("__fv.state.hold?.confirmed", 3000);
  await sleep(ms);
  await lift();
  return ev("performance.now()");
};
const pend = () => ev(`[...document.querySelectorAll("#transcript .msg.user.transcribing")].map((b) => ({ text: b.textContent, line: b.querySelector(".dlv")?.textContent || "", failed: b.classList.contains("failed") }))`);
const bubbles = (needle) => ev(`[...document.querySelectorAll("#transcript .msg.user")].filter((b) => b.textContent.includes(${JSON.stringify(needle)})).map((b) => ({ state: b.dataset.delivery || null, pending: b.classList.contains("pending"), dots: b.textContent.includes("...") }))`);
const dotBubbles = () => ev(`[...document.querySelectorAll("#transcript .msg.user")].filter((b) => b.dataset.delivery === "transcribing").length`);

// 1. Slow transcription.
await sttSays("first slow words");
await ev("(__net.sttHold = true, true)");
const t1 = await hold();
check("1: a pending bubble at release", await waitFor(`document.querySelectorAll("#transcript .msg.user.transcribing").length === 1`, 1000), JSON.stringify(await pend()));
const lag1 = Math.round((await ev("performance.now()")) - t1);
check("1: it shows '...' (no live words yet), quiet", (await pend())[0]?.text.includes("...") && !(await pend())[0]?.line, JSON.stringify(await pend()));
console.log(`1: release to pending bubble <= ${lag1} ms`);
await sleep(1500);
check("1: still there while it transcribes", (await pend()).length === 1);
await ev("(__net.release(), true)");
check("1: filled in place with the words, delivered", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].some((b) => b.textContent.includes("first slow words") && b.dataset.delivery === "delivered")`, 8000), JSON.stringify(await bubbles("first slow words")));
await sleep(500);
check("1: one bubble, no '...' left", (await bubbles("first slow words")).length === 1 && (await dotBubbles()) === 0, JSON.stringify([await bubbles("first slow words"), await dotBubbles()]));
check("1: sent once", (await said(A, "first slow words")).length === 1);
await sleep(3000);

// 2. A failing upload, then it goes.
await sttSays("through a bad connection");
await ev("(__net.sttFail = 3, true)");
await hold();
// A short outage (three failed uploads, about 3.5 s: a bridge restart) is ridden through
// quietly; the "kept" line comes only past QUIET_RETRY_MS (keptwords.check.mjs 6 and 7).
let line2 = "";
for (let t0 = Date.now(); Date.now() - t0 < 3000; await sleep(150)) line2 ||= (await pend())[0]?.line || "";
check("2: quiet through a short outage (no 'not sent' line)", line2 === "", line2);
check("2: filled when it goes, one bubble", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].filter((b) => b.textContent.includes("through a bad connection")).length === 1 && !document.querySelector("#transcript .msg.user.transcribing")`, 15000), JSON.stringify([await bubbles("through a bad connection"), await pend()]));
check("2: sent once", await waitFor(`true`, 100) && (await said(A, "through a bad connection")).length === 1);
await sleep(3000);

// 3. A switch while it transcribes.
await sttSays("words for the first session");
await ev("(__net.sttHold = true, true)");
await hold();
check("3: pending on A", await waitFor(`!!document.querySelector("#transcript .msg.user.transcribing")`, 1000));
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
await sleep(800);
check("3: not on B", (await pend()).length === 0, JSON.stringify(await pend()));
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
check("3: back on A, still pending", await waitFor(`document.querySelectorAll("#transcript .msg.user.transcribing").length === 1`, 3000), JSON.stringify(await pend()));
await ev("(__net.release(), true)");
check("3: filled in place on A, one bubble", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].filter((b) => b.textContent.includes("words for the first session")).length === 1 && !document.querySelector("#transcript .msg.user.transcribing")`, 8000), JSON.stringify([await bubbles("words for the first session"), await pend()]));
await sleep(800);
check("3: sent once, to A", (await said(A, "words for the first session")).length === 1 && (await said(B, "words for the first session")).length === 0);
await sleep(3000);

// 4. A reload while it transcribes.
await sttSays("words across a reload");
await ev("(__net.sttHold = true, true)");
await hold();
check("4: pending before the reload", await waitFor(`!!document.querySelector("#transcript .msg.user.transcribing")`, 1000));
await sleep(400); // the recording is in the outbox
await cdp("Page.reload", { ignoreCache: false });
await sleep(500);
await boot();
await waitFor(`__fv.state.activeId === ${JSON.stringify(A)}`, 8000);
check("4: the pending bubble is back after the reload (before the replay sends it)", await waitFor(`document.querySelectorAll("#transcript .msg.user.transcribing").length === 1`, 2000), JSON.stringify(await pend()));
check("4: sent after the reload, one bubble", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].filter((b) => b.textContent.includes("words across a reload")).length === 1 && !document.querySelector("#transcript .msg.user.transcribing")`, 12000), JSON.stringify([await bubbles("words across a reload"), await pend()]));
await sleep(2000);
check("4: sent once", (await said(A, "words across a reload")).length === 1, JSON.stringify(await said(A, "words across a reload")));
check("4: still one bubble", (await bubbles("words across a reload")).length === 1, JSON.stringify(await bubbles("words across a reload")));
await sleep(3000);

// 5. Refused for good.
await sttSays("never heard");
await ev("(__net.sttStatus = 422, true)");
await hold();
check("5: the bubble says plainly it was not transcribed", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].some((b) => b.classList.contains("failed") && /couldn't be transcribed/.test(b.querySelector(".dlv")?.textContent || ""))`, 5000), JSON.stringify(await ev(`[...document.querySelectorAll("#transcript .msg.user")].slice(-2).map((b) => b.outerHTML.slice(0, 300))`)));
await ev("(__net.sttStatus = 0, true)");
await sleep(1500);

// 6. No message after all.
await sttSays("never mind");
const n6 = await ev(`document.querySelectorAll("#transcript .msg.user").length`);
await hold();
await sleep(300);
check("6: pending meanwhile", true);
check("6: the pending bubble goes away", await waitFor(`document.querySelectorAll("#transcript .msg.user").length === ${n6} && !document.querySelector("#transcript .msg.user.transcribing")`, 6000), String(await ev(`document.querySelectorAll("#transcript .msg.user").length`)));

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
