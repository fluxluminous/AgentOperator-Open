// Headless check: the remote button and the screen's mic button hold ONE talk (holdpointers.js,
// 2026-11-12). The real app.js in mock mode, the iPhone shell and a Pryme-like ButtonLink faked,
// touches emulated at 393x852 with CDP:
//  1. remote down, finger down, remote up, finger up: one recording, one send at the finger's lift;
//     the screen's button looks held during the remote hold, with the take-over hint
//  2. remote down, a plain finger touch and lift: nothing sent; the remote's release sends once
//  3. finger down, remote down, finger up, remote up: the remote carries it, one send
//  4. remote held, the finger slides up / down / sideways and lifts: cancel / text field / silent
//     send at once; the remote's release after it does nothing (no hold-back, no new talk)
//  5. the 1:41 PM defect: a finger on the mic 16 s into a remote hold joins it (no cut, no second talk)
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/remotehold.check.mjs        (needs Chrome and node 22)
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const PROFILE = checkTemp("remotehold");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${PROFILE}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); try { rmSync(PROFILE, { recursive: true, force: true }); } catch {} };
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
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) if (await ev(expr)) return true;
  return false;
};

// The fake shell, visibility and network, installed before app.js runs (and on a reload).
const FAKE = `(() => {
  // A phone that has used the mic before (2026-11-11: a first launch starts in Mic off and asks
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
  // A fake native ButtonLink: one Pryme-like device (buttonmap.js), as buttons.check.mjs.
  const BL = {}, maps = [];
  window.__btn = { maps, fire: (button, phase) => (BL.button || []).forEach((f) => f({ device: "dev1", button, phase, t: Date.now() })) };
  window.Capacitor.Plugins.ButtonLink = {
    addListener: (n, f) => ((BL[n] ||= []).push(f), ok()),
    status: () => ok({ supported: true, devices: [{ id: "dev1", name: "PTT-M-Zello", connected: true, confidence: "guessed",
      buttons: [{ key: "ptt", label: "Talk", main: true }, { key: "ch_up", label: "Channel up" }, { key: "ch_down", label: "Channel down" }] }] }),
    setMap: (m) => (maps.push(m), ok()),
  };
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

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 3, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads with the fake shell", await waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000));
check("the warm mic captures", await waitFor("__fake.frames && __fv.vad.running", 20000));
const [A] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 1).map((s) => s.session_id)");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
// The real detector hears silence; the check's own frames are the speech: every 32 ms one frame,
// speech while __talk is true. Chimes and the listening loop are recorded.
await ev(`(() => {
  __fake.amp = 0;
  window.__fvNoVad = true;
  window.__talk = false;
  setInterval(() => __fv.segFrames(32, window.__talk ? 0.95 : 0.02), 32);
  window.__chimes = [];
  const c = __fv.cues.chime.bind(__fv.cues);
  __fv.cues.chime = (n, o) => (__chimes.push({ n, t: performance.now() }), c(n, o));
  window.__loops = [];
  setInterval(() => { const l = __fv.stateSound?.current ?? null; if (__loops[__loops.length - 1] !== l) __loops.push(l); }, 20);
  return true;
})()`);
await sleep(500);


const sttSays = (text) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) });
const said = async (needle) => (await (await fetch(`${BASE}/api/sessions/${A}/transcript`)).json()).filter((m) => m.role === "user" && String(m.text).includes(needle)).map((m) => m.text);
const micPoint = () => ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const trPoint = () => ev(`(() => { const r = document.getElementById("transcript").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height * 0.3 }; })()`);
// Fingers: the full list of points on the glass after each change (CDP diffs them by id).
const touch = (type, pts) => cdp("Input.dispatchTouchEvent", { type, touchPoints: pts.map((p) => ({ x: p.x, y: p.y, id: p.id })) });
const talk = (on) => ev(`(window.__talk = ${on}, true)`);
const counts = () => ev("({ stt: __net.stt, sends: __net.sends.length })");
const holding = () => ev("Boolean(__fv.state.hold && !__fv.state.hold.released && __fv.state.hold.confirmed)");
const gesture = () => ev("__fv.state.hold?.gesture ?? null");
const scrollTop = () => ev(`document.getElementById("transcript").scrollTop`);
const idle = () => waitFor("!__fv.state.hold && !__fv.state.transcribing && !(__fv.state.utterancePipeline > 0)", 15000);
const clogN = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)}).length`);

// ---- the remote button and the screen's mic: one talk ----
const fire = (button, phase) => ev(`(__btn.fire(${JSON.stringify(button)}, ${JSON.stringify(phase)}), true)`);
const holdUid = () => ev("__fv.state.hold && !__fv.state.hold.released ? __fv.state.hold.uid : null");
const micData = () => ev(`(() => { const b = document.getElementById("micBtn"); return { held: b.dataset.held, gesture: b.dataset.gesture, label: document.getElementById("micLabel").textContent, sub: document.getElementById("micSub")?.textContent || "" }; })()`);
const cutN = () => clogN("cut-kept");
const cutText = async () => (await (await fetch(`${BASE}/api/sessions/${A}/transcript`)).json()).filter((m) => m.role === "user" && String(m.text).includes("[recording cut off]")).length;
const M = await micPoint();
const f = (id, dx = 0, dy = 0) => ({ id, x: M.x + dx, y: M.y + dy });
const cut0 = await cutN();
const cutT0 = await cutText();
const settle = async () => { await idle(); await sleep(1500); };

// 1. Remote down, finger down, remote up, finger up: one recording, one send at the finger's release.
await sttSays("remote then finger words");
let c0 = await counts();
await fire("ptt", "down");
check("1: the remote's hold records", await waitFor("__fv.state.hold?.confirmed && !__fv.state.hold.released", 3000));
await talk(true);
let d = await micData();
check("1: the screen's button looks held during the remote hold", d.held === "true" && d.label === "Holding", JSON.stringify(d));
check("1: its hint offers the take over", /Touch here to take over/.test(d.sub), d.sub);
const uid1 = await holdUid();
const take0 = await clogN("hold-finger-take");
const press0 = await ev(`(window.__clogData || []).filter((e) => e.ev === "tap").length`);
await touch("touchStart", [f(1)]);
await sleep(200);
check("1: the finger takes the same talk (no new press, no tap)", (await holdUid()) === uid1 && (await clogN("hold-finger-take")) === take0 + 1 && (await ev(`(window.__clogData || []).filter((e) => e.ev === "tap").length`)) === press0);
d = await micData();
check("1: shared hint while both hold", /the button keeps it/.test(d.sub), d.sub);
await fire("ptt", "up");
await sleep(500);
check("1: the remote's release leaves it to the finger", (await holdUid()) === uid1 && (await counts()).sends === c0.sends);
await talk(false);
await sleep(900);
await touch("touchEnd", []);
check("1: one upload, one send at the finger's release", await waitFor(`__net.sends.length === ${c0.sends + 1}`, 5000) && (await counts()).stt === c0.stt + 1, JSON.stringify([c0, await counts()]));
await settle();
check("1: one message", (await said("remote then finger words")).length === 1);

// 2. Remote down, finger down, finger up (a plain touch), remote up: sent once by the remote.
await sttSays("finger touched words");
c0 = await counts();
await fire("ptt", "down");
await waitFor("__fv.state.hold?.confirmed && !__fv.state.hold.released", 3000);
await talk(true);
const uid2 = await holdUid();
await touch("touchStart", [f(2)]);
await sleep(150);
await touch("touchEnd", []);
await sleep(400);
check("2: a plain touch and lift sends nothing, the talk goes on", (await holdUid()) === uid2 && (await counts()).sends === c0.sends && (await counts()).stt === c0.stt);
d = await micData();
check("2: back to the remote's hint", /Touch here to take over/.test(d.sub), d.sub);
await talk(false);
await sleep(900);
await fire("ptt", "up");
check("2: one send at the remote's release", await waitFor(`__net.sends.length === ${c0.sends + 1}`, 6000) && (await counts()).stt === c0.stt + 1, JSON.stringify([c0, await counts()]));
await settle();
check("2: one message", (await said("finger touched words")).length === 1);

// 3. Finger down, remote down, finger up, remote up: the remote carries the finger's talk.
await sttSays("finger then remote words");
c0 = await counts();
await touch("touchStart", [f(3)]);
check("3: the finger's hold records", await waitFor("__fv.state.hold?.confirmed", 3000));
await talk(true);
const uid3 = await holdUid();
await fire("ptt", "down");
await sleep(300);
check("3: the remote joins the same talk", (await holdUid()) === uid3 && (await clogN("hold-remote-join")) >= 1);
await touch("touchEnd", []);
await sleep(400);
check("3: the finger's lift sends nothing, the remote holds it", (await holdUid()) === uid3 && (await counts()).sends === c0.sends);
await talk(false);
await sleep(900);
await fire("ptt", "up");
check("3: one send at the remote's release", await waitFor(`__net.sends.length === ${c0.sends + 1}`, 6000) && (await counts()).stt === c0.stt + 1, JSON.stringify([c0, await counts()]));
await settle();
check("3: one message", (await said("finger then remote words")).length === 1);

// 4. The slides with the remote still down: each acts at the lift; the remote's release is inert.
for (const [name, dx, dy, want] of [["up", 0, -90, "cancel"], ["down", 0, 90, "text"], ["sideways", 110, 0, "quiet"]]) {
  const words = `slide ${name} words`;
  await sttSays(words);
  c0 = await counts();
  await ev(`(document.getElementById("typeInput").value = "", true)`);
  await fire("ptt", "down");
  await waitFor("__fv.state.hold?.confirmed && !__fv.state.hold.released", 3000);
  await talk(true);
  await sleep(600);
  await touch("touchStart", [f(10)]);
  for (let k = 1; k <= 6; k++) { await touch("touchMove", [f(10, (dx * k) / 6, (dy * k) / 6)]); await sleep(20); }
  d = await micData();
  check(`4 ${name}: armed while the remote is down`, d.gesture === want, JSON.stringify(d));
  await talk(false);
  await touch("touchEnd", []);
  await sleep(300);
  check(`4 ${name}: the talk ended at the lift`, !(await holdUid()));
  await sleep(400);
  const hb0 = await clogN("button-holdback");
  await fire("ptt", "up");
  await sleep(2500);
  await idle();
  const n = await counts();
  if (want === "cancel") check(`4 ${name}: nothing sent`, n.sends === c0.sends && (await said(words)).length === 0, JSON.stringify([c0, n]));
  if (want === "text") {
    check(`4 ${name}: nothing sent`, n.sends === c0.sends, JSON.stringify([c0, n]));
    check(`4 ${name}: the words went to the text field`, await waitFor(`/slide down words/.test(document.getElementById("typeInput").value)`, 4000), await ev(`document.getElementById("typeInput").value`));
    await ev(`(document.getElementById("typeInput").value = "", document.getElementById("typeInput").blur(), true)`);
  }
  if (want === "quiet") {
    check(`4 ${name}: one silent send`, n.sends === c0.sends + 1 && (await said(words)).length === 1, JSON.stringify([c0, n]));
    check(`4 ${name}: as confirm only`, await waitFor("[...__fv.deliveries.items.values()].some((x) => x.confirmOnly && /slide sideways words/i.test(x.text || ''))", 4000));
  }
  check(`4 ${name}: the remote's release opened no hold-back, started no talk`, (await clogN("button-holdback")) === hb0 && !(await holdUid()));
  await sleep(1200);
}

// 6. Dec 12, 5:20:54 PM (B-032, deliberatetouch.js): the remote held, a finger brushed the mic, dx 33,
//    dy -69 in about 60 ms. It armed cancel and threw his talk away. Now ignored: logged, the talk goes
//    on, the remote's release sends it once.
{
  await sttSays("brushed hold words");
  c0 = await counts();
  const ign0 = await clogN("hold-touch-ignored");
  await fire("ptt", "down");
  await waitFor("__fv.state.hold?.confirmed && !__fv.state.hold.released", 3000);
  const uid6 = await holdUid();
  await talk(true);
  await sleep(600);
  await touch("touchStart", [f(30)]);
  await touch("touchMove", [f(30, 16, -35)]);
  await touch("touchMove", [f(30, 33, -69)]);
  await touch("touchEnd", []);
  await sleep(300);
  check("6: the brush is ignored and logged", (await clogN("hold-touch-ignored")) === ign0 + 1);
  check("6: the talk goes on", (await holdUid()) === uid6 && (await gesture()) === null);
  await talk(false);
  await sleep(300);
  await fire("ptt", "up");
  check("6: the remote's release sends it once", await waitFor(`__net.sends.length === ${c0.sends + 1}`, 6000));
  await settle();
  check("6: one message", (await said("brushed hold words")).length === 1);
}

// 7. A deliberate slide up during the remote's hold still cancels at once.
{
  await sttSays("deliberate cancel words");
  c0 = await counts();
  const ign0 = await clogN("hold-touch-ignored");
  await fire("ptt", "down");
  await waitFor("__fv.state.hold?.confirmed && !__fv.state.hold.released", 3000);
  await talk(true);
  await sleep(600);
  await touch("touchStart", [f(40)]);
  for (let k = 1; k <= 6; k++) { await touch("touchMove", [f(40, 0, (-150 * k) / 6)]); await sleep(30); }
  await talk(false);
  await touch("touchEnd", []);
  await sleep(300);
  check("7: the deliberate slide cancels at the lift", !(await holdUid()) && (await clogN("hold-touch-ignored")) === ign0);
  await fire("ptt", "up");
  await sleep(2500);
  await idle();
  check("7: nothing sent", (await counts()).sends === c0.sends && (await said("deliberate cancel words")).length === 0);
  await sleep(1200);
}

// 5. The defect of 2026-11-12 1:41 PM: a remote hold past 15 s, then a finger on the mic. It used
//    to cut the remote's recording ("[recording cut off]") and start a second talk.
await sttSays("long remote hold words");
c0 = await counts();
await fire("ptt", "down");
await waitFor("__fv.state.hold?.confirmed && !__fv.state.hold.released", 3000);
const uid5 = await holdUid();
await talk(true);
await sleep(16500);
await touch("touchStart", [f(20)]);
await sleep(300);
check("5: a finger after 16 s joins the same talk", (await holdUid()) === uid5 && (await cutN()) === cut0, JSON.stringify({ cut: await cutN(), cut0 }));
await talk(false);
await fire("ptt", "up");
await sleep(400);
await touch("touchEnd", []);
check("5: one send, not cut", await waitFor(`__net.sends.length === ${c0.sends + 1}`, 6000) && (await cutN()) === cut0);
await settle();
check("5: one message, no cut-off mark anywhere", (await said("long remote hold words")).length === 1 && (await cutText()) === cutT0);

check("no page errors", errors.length === 0, errors.join(" | "));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
