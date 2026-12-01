// Headless check: Bluetooth push-to-talk buttons on the page (buttonmap.js + app.js), with a
// fake ButtonLink plugin and the fake iPhone shell. The real app.js in mock mode:
//  1. Settings shows "Bluetooth buttons" with the device and its three buttons
//  2. the main button held: recorded, sent to the session on screen as a normal message
//  3. a quick press of it: nothing sent, no cancel cue
//  4. silent send on a hold: sent confirm only
//  5. "Next agent" on a press switches the session on screen
//  6. talk target "the operator": the hold goes to the operator session
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/buttons.check.mjs        (needs Chrome and node 22)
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
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const PROFILE = mkdtempSync(join(tmpdir(), "buttons-"));
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${PROFILE}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
  // A fake native ButtonLink: one Pryme-like device with three buttons (buttonmap.js).
  const BL = {}, maps = [];
  window.__btn = { maps, fire: (button, phase) => (BL.button || []).forEach((f) => f({ device: "dev1", button, phase, t: Date.now() })) };
  window.Capacitor.Plugins.ButtonLink = {
    addListener: (n, f) => ((BL[n] ||= []).push(f), ok()),
    status: () => ok({ supported: true, devices: [{ id: "dev1", name: "PTT-M-Zello", connected: true, confidence: "guessed",
      buttons: [{ key: "ptt", label: "Talk", main: true }, { key: "ch_up", label: "Channel up" }, { key: "ch_down", label: "Channel down" }] }] }),
    setMap: (m) => (maps.push(m), ok()),
    use: () => ok({ ok: true }), find: () => ok(), forget: () => ok(),
  };
  // The network as the phone sees it: hold the transcription, fail some uploads or sends.
  const N = (window.__net = { sttHold: false, sttFail: 0, sendFail: 0, block: false, waiters: [], stt: 0, sends: [] });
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
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });

check("page loads with the fake shell", await waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000));
check("the warm mic captures", await waitFor("__fake.frames && __fv.vad.running", 20000));
const [A] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 1).map((s) => s.session_id)");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
// Silence from the fake mic, the real detector muted: the check is the only speech.
await ev("(__fake.amp = 0, window.__fvNoVad = true, true)");
const sttSays = (text) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) });



await ev(`(() => {
  window.__chimes = [];
  const c = __fv.cues.chime.bind(__fv.cues);
  __fv.cues.chime = (n, o) => (__chimes.push(n), c(n, o));
  return true;
})()`);
const sendsTo = (sid) => ev(`__net.sends.filter((u) => u.includes(${JSON.stringify(sid)})).length`);
const setMap = (m) => ev(`(localStorage.setItem("fleetvoice.buttonMap", ${JSON.stringify(JSON.stringify(m))}), true)`);
async function holdButton(button, ms, words) {
  if (words) await sttSays(words);
  await ev("(__fake.amp = 2000, true)");
  await ev(`(__btn.fire(${JSON.stringify(button)}, "down"), true)`);
  await sleep(ms);
  await ev(`(__btn.fire(${JSON.stringify(button)}, "up"), true)`);
  await sleep(200);
  await ev("(__fake.amp = 0, true)");
}

// 1. Settings
await ev("(document.querySelector('#settingsSheet').hidden = false, true)");
// The grid: an older shell (no multi-press): Talk has its press and hold; Left and
// Right single, double, triple and hold (4 and more folded into one line).
check("1: Settings has the Bluetooth buttons section", await waitFor("!!document.querySelector('#buttonsSection') && document.querySelectorAll('#buttonsSection select[data-btn]').length === 10", 5000),
  String(await ev("document.querySelectorAll('#buttonsSection select[data-btn]').length")));
check("1: Connect a button sits under the Buttons grid, outside the Developer box", await waitFor("(() => { const c = document.getElementById('buttonConnectSection'); return !!c && !c.closest('#devSection') && /Connect a button/.test(c.querySelector('h3').textContent) && !!c.querySelector('#btnLab') && [...c.querySelectorAll('button')].some((b) => /Find my button/.test(b.textContent)); })()", 5000));
check("1: the main button holds to talk by default", await ev("document.querySelector('#buttonsSection select[data-btn=\"dev1|ptt\"][data-slot=hold]').value === 'talk'"));
check("1: the app got the map with the talk target", await ev(`__btn.maps.length > 0 && __btn.maps.at(-1).talkTo.sid === ${JSON.stringify(A)}`), JSON.stringify(await ev("__btn.maps.at(-1)")));
await ev("(document.querySelector('#settingsSheet').hidden = true, true)");

// 2. Hold to talk
const s0 = await sendsTo(A);
await holdButton("ptt", 1500, "hello from the button");
check("2: a hold sends to the session on screen", await waitFor(`__net.sends.filter((u) => u.includes(${JSON.stringify(A)})).length > ${s0}`, 10000));
check("2: the hold is finished", await ev("!__fv.state.hold || __fv.state.hold.released"));

// 3. Quick press
await sleep(800);
const n3 = await ev("__net.sends.length");
await ev("(__chimes.length = 0, true)");
await holdButton("ptt", 120, "should not be sent");
await sleep(2500);
check("3: a quick press sends nothing", (await ev("__net.sends.length")) === n3);
check("3: and plays no cancel cue", !(await ev("__chimes.includes('cancel')")), JSON.stringify(await ev("__chimes")));
check("3: and leaves no hold behind", await ev("!__fv.state.hold || __fv.state.hold.released"));

// 4. Silent send on channel down (hold)
const OP = await ev("__fv.state.sessions.find((s) => (s.aliases || []).includes('operator')).session_id");
await setMap({ target: "screen", devices: { dev1: { name: "PTT-M-Zello", buttons: { ptt: { press: null, hold: "talk" }, ch_up: { press: "next", hold: null }, ch_down: { press: null, hold: "quiet" } } } } });
await cdp("Page.reload");
check("4: reloaded", await waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000));
await waitFor("__fake.frames && __fv.vad.running", 20000);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await ev("(__fake.amp = 0, window.__fvNoVad = true, true)");
await sleep(500);
const s4 = await sendsTo(A);
await holdButton("ch_down", 1500, "quiet words");
check("4: silent send went out", await waitFor(`__net.sends.filter((u) => u.includes(${JSON.stringify(A)})).length > ${s4}`, 10000));
check("4: as confirm only", await waitFor("[...__fv.deliveries.items.values()].some((x) => x.confirmOnly && /quiet words/i.test(x.text || ''))", 5000),
  JSON.stringify(await ev("[...__fv.deliveries.items.values()].map((x) => ({ t: x.text, c: !!x.confirmOnly }))")));

// 5. Next agent
await sleep(800);
const before = await ev("__fv.state.activeId");
await holdButton("ch_up", 100);
check("5: a press of channel up switches to the next agent", await waitFor(`__fv.state.activeId && __fv.state.activeId !== ${JSON.stringify(before)}`, 5000));

// 6. Talk goes to the operator
await setMap({ target: "operator", devices: { dev1: { name: "PTT-M-Zello", buttons: { ptt: { press: null, hold: "talk" } } } } });
await cdp("Page.reload");
await waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000);
await waitFor("__fake.frames && __fv.vad.running", 20000);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await ev("(__fake.amp = 0, window.__fvNoVad = true, true)");
await sleep(500);
const s6 = await sendsTo(OP);
await holdButton("ptt", 1500, "for the operator");
check("6: the hold went to the operator", await waitFor(`__net.sends.filter((u) => u.includes(${JSON.stringify(OP)})).length > ${s6}`, 12000));

// 7. The shared catalogue: defaults like the swipes, Press and Hold pickers, one button cancels or
//    sends silently what another button (or the on-screen mic) started.
await ev(`(localStorage.removeItem("fleetvoice.buttonMap"), true)`);
await cdp("Page.reload");
await waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000);
await waitFor("__fake.frames && __fv.vad.running", 20000);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await ev("(__fake.amp = 0, window.__fvNoVad = true, true)");
await ev(`(() => { window.__chimes = []; const c = __fv.cues.chime.bind(__fv.cues); __fv.cues.chime = (n, o) => (__chimes.push(n), c(n, o)); return true; })()`);
await ev("(document.querySelector('#settingsSheet').hidden = false, true)");
await waitFor("document.querySelectorAll('#buttonsSection select[data-btn]').length === 10", 5000);
await ev("(document.getElementById('buttonsGrid').open = true, true)");
const sel = (b, s) => `document.querySelector('#buttonsSection select[data-btn="dev1|${b}"][data-slot=${s}]')`;
check("7: defaults: talk holds, Left goes back (hold slower), Right skips forward (hold faster) (2026-11-19)",
  await ev(`${sel("ptt", "hold")}.value === 'talk' && ${sel("ch_up", "press")}.value === 'playPrev' && ${sel("ch_down", "press")}.value === 'playNext' && ${sel("ch_down", "hold")}.value === 'speedUp' && ${sel("ch_up", "hold")}.value === 'speedDown'`),
  JSON.stringify(await ev("[...document.querySelectorAll('#buttonsSection select[data-btn]')].map((s) => s.dataset.btn + ':' + s.dataset.slot + '=' + s.value)")));
check("7: one Buttons line opens a grid: columns Talk, Left, Right; rows Single to Hold; each picker named", await ev("[...document.querySelectorAll('#buttonsSection .bg-col')].map((c) => c.textContent).join() === 'Talk,Left,Right' && [...document.querySelectorAll('#buttonsSection .bg-row')].map((c) => c.textContent).join() === 'Single,Double,Triple,4 and more,Hold' && [...document.querySelectorAll('#buttonsSection select[data-btn]')].every((s) => s.getAttribute('aria-label') && document.querySelector('label[for=\"' + s.id + '\"]'))"),
  await ev("[...document.querySelectorAll('#buttonsSection .bg-row')].map((c) => c.textContent).join()"));
check("7: speech actions say 'while speaking'", await ev("/speaking: a sentence back/.test(document.querySelector('#buttonsSection').textContent) && /while speaking, \\+0.5x/.test(document.querySelector('#buttonsSection').textContent)"));
check("7: the pickers come from the catalogue, in groups", await ev(`${sel("ch_up", "press")}.querySelectorAll('optgroup').length >= 4 && [...${sel("ch_up", "press")}.options].some((o) => o.textContent === 'Cancel this dictation') && ![...${sel("ch_up", "press")}.options].some((o) => o.value === 'talk') && [...${sel("ptt", "hold")}.options].some((o) => o.value === 'talk')`));
check("7: the app got the defaults at once", await ev("__btn.maps.at(-1).map.devices.dev1.buttons.ch_up.press === 'playPrev'"));
// The owner chooses Cancel on Left and Send silently on Right (still in the catalogue): the rest of 7 uses them.
for (const [b, a] of [["ch_up", "cancel"], ["ch_down", "sendQuiet"]]) {
  await ev(`(() => { const s = ${sel(b, "press")}; s.value = ${JSON.stringify(a)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
}
check("7: Cancel and Send silently chosen on Left and Right", await ev("__btn.maps.at(-1).map.devices.dev1.buttons.ch_up.press === 'cancel' && __btn.maps.at(-1).map.devices.dev1.buttons.ch_down.press === 'sendQuiet'"));
// Changing one: one picker, at once, kept, and the plain-words note when it needs the app open.
await ev(`(() => { const s = ${sel("ch_up", "hold")}; s.value = 'handsfree'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
check("7: a change takes effect at once (the app's copy and storage)", await ev("__btn.maps.at(-1).map.devices.dev1.buttons.ch_up.hold === 'handsfree' && JSON.parse(localStorage.getItem('fleetvoice.buttonMap')).devices.dev1.buttons.ch_up.hold === 'handsfree'"));
await ev("(document.getElementById('buttonsGrid').open = true, true)");
check("7: the section says in plain words what needs the app open", await ev("/Only with the app open: Hands-free on or off/.test(document.querySelector('#buttonsLocked')?.textContent || '')"));
check("7: controls are 44 px and nothing passes the phone's edge", await ev("[...document.querySelectorAll('#buttonsSection select')].every((s) => s.getBoundingClientRect().height >= 43.5 && s.getBoundingClientRect().right <= innerWidth + 0.5) && document.documentElement.scrollWidth <= innerWidth"),
  JSON.stringify(await ev("[...document.querySelectorAll('#buttonsSection select')].map((s) => { const r = s.getBoundingClientRect(); return [s.id, Math.round(r.height), Math.round(r.right)]; })")));
check("7: all text in the section is selectable", await ev("[...document.querySelectorAll('#buttonsSection p, #buttonsSection label, #buttonsSection h3, #buttonsSection .bg-short, #buttonsSection .bg-when')].every((e) => getComputedStyle(e).userSelect !== 'none' && getComputedStyle(e).webkitUserSelect !== 'none')"));
// Screenshot of the pickers at phone width (looked at by eye; path in the handoff).
await ev("(document.querySelector('#buttonsSection').scrollIntoView({ block: 'start' }), true)");
await sleep(300);
const shot = await cdp("Page.captureScreenshot", { format: "png" });
if (process.env.SHOT && shot.result?.data) (await import("node:fs")).writeFileSync(process.env.SHOT, Buffer.from(shot.result.data, "base64"));
await ev("(document.querySelector('#settingsSheet').hidden = true, true)");
await sleep(300);
// The main button talks; Right (channel down) cancels it mid-talk: nothing sent, the falling
// two-note cue (decision 10: while talk is held Right cancels, Left sends silently,
// whatever they are set to).
const n7 = await ev("__net.sends.length");
await sttSays("cancel me please");
await ev("(__fake.amp = 2000, __chimes.length = 0, true)");
await ev(`(__btn.fire("ptt", "down"), true)`);
await sleep(1200);
await ev(`(__btn.fire("ch_down", "down"), true)`);
await sleep(120);
await ev(`(__btn.fire("ch_down", "up"), true)`);
await sleep(400);
await ev(`(__btn.fire("ptt", "up"), true)`);
await ev("(__fake.amp = 0, true)");
await sleep(2500);
check("7: another button cancels the talk: nothing sent", (await ev("__net.sends.length")) === n7);
check("7: with the cancel cue", await ev("__chimes.includes('cancel')"), JSON.stringify(await ev("__chimes")));
check("7: and no hold left behind", await ev("!__fv.state.hold || __fv.state.hold.released"));
// The main button talks; Left (channel up) sends it silently (confirm only), while still held.
await sleep(800);
const s7 = await sendsTo(A);
await sttSays("silent from another button");
await ev("(__fake.amp = 2000, true)");
await ev(`(__btn.fire("ptt", "down"), true)`);
await sleep(1500);
await ev(`(__btn.fire("ch_up", "down"), true)`);
await sleep(120);
await ev(`(__btn.fire("ch_up", "up"), true)`);
await sleep(500);
await ev(`(__btn.fire("ptt", "up"), true)`);
await ev("(__fake.amp = 0, true)");
check("7: another button sends it silently", await waitFor(`__net.sends.filter((u) => u.includes(${JSON.stringify(A)})).length === ${s7} + 1`, 10000));
check("7: as confirm only", await waitFor("[...__fv.deliveries.items.values()].some((x) => x.confirmOnly && /silent from another button/i.test(x.text || ''))", 5000));
await sleep(1500);
check("7: once (the talk button's own release sends nothing more)", (await sendsTo(A)) === s7 + 1);
// The on-screen mic holds; channel up cancels it.
await sleep(800);
const n7b = await ev("__net.sends.length");
await sttSays("mic hold to cancel");
const mic = await ev("(() => { const r = document.querySelector('#micBtn').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
await ev("(__fake.amp = 2000, __chimes.length = 0, true)");
await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: mic.x, y: mic.y }] });
await sleep(1200);
const held = await ev("!!(__fv.state.hold && __fv.state.hold.confirmed && !__fv.state.hold.released)");
await ev(`(__btn.fire("ch_up", "down"), true)`);
await sleep(120);
await ev(`(__btn.fire("ch_up", "up"), true)`);
await sleep(400);
await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await ev("(__fake.amp = 0, true)");
await sleep(2500);
check("7: the on-screen mic's hold was on", held);
check("7: a button cancels the on-screen mic's hold: nothing sent, the cue", (await ev("__net.sends.length")) === n7b && (await ev("__chimes.includes('cancel')")), JSON.stringify(await ev("__chimes")));
// Nothing being dictated: a press of Send silently says so.
await ev("(window.__flashes = [], true)");
await ev(`(__btn.fire("ch_down", "down"), true)`);
await sleep(100);
await ev(`(__btn.fire("ch_down", "up"), true)`);
check("7: with nothing being dictated, it says so", await waitFor("/Nothing is being dictated/.test(document.body.innerText)", 3000));

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `\n${fails} failed` : "\nall passed");
cleanup();
process.exit(fails ? 1 : 0);
