// Headless check: a talk replaces the selected text, or goes in at the caret (V-163, Casey
// 2026-12-10 about 2:50 PM: [the owner's words, omitted]
// ).
// The real app.js in mock mode at 390 px, the iPhone shell faked (as typedjoin.check.mjs), real
// touch events on the talk button:
//  1. a selection at the end, a finger hold, release: ONE message with the selection replaced
//  2. a selection in the middle, a hold, drag down: the words in its place in the field, the caret
//     after them, and Undo brings back the replaced words
//  3. the caret inside the text, a Bluetooth button hold: the words go in at the caret
//  4. a selection, a hold, swipe up: the text and the selection back as they were
//  5. a selection kept when the field lost focus, then a hold: replaced
//  6. a selection at the start, a hold that hears nothing: nothing replaced, nothing sent
//  7. no selection (caret at the end): appended, as before
// Muted, no real microphone.
//   node web/tests/talkinsert.check.mjs        (needs Chrome and node 22)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHOTS = join(root, "..", "..", ".agent", "handoff");
mkdirSync(SHOTS, { recursive: true });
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
const PROFILE = checkTemp("talkinsert");
const FILES = checkTemp("talkinsert-files");
const PHOTO = join(FILES, "photo.png");
// A 1x1 PNG.
writeFileSync(PHOTO, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${PROFILE}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  for (const d of [PROFILE, FILES]) try { rmSync(d, { recursive: true, force: true }); } catch {}
};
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
const shot = async (name) => {
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  if (r.result?.data) writeFileSync(join(SHOTS, `talkinsert-${name}.png`), Buffer.from(r.result.data, "base64"));
};

// The fake shell (as talkintext.check.mjs): VoiceCore with typing, one Bluetooth talk button.
const FAKE = `(() => {
  try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}
  const mm = window.matchMedia.bind(window);
  window.matchMedia = (q) => (/hover: hover/.test(q) ? { matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} } : mm(q));
  const L = {}, calls = [];
  const F = (window.__fake = { calls, frames: false, typing: false, amp: 0, startMs: 40,
    count: (m) => calls.filter((c) => c === m || c.startsWith(m + ":")).length,
    fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  let seq = 0;
  const pcm = () => { const b = new Uint8Array(1024); for (let i = 0; i < 512; i++) { const v = Math.round((Math.random() - 0.5) * F.amp); b[2*i] = v & 255; b[2*i+1] = (v >> 8) & 255; } let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  setInterval(() => { if (F.frames) for (let k = 0; k < 3; k++) F.fire("frames", { pcm: pcm(), seq: ++seq, t: Date.now(), n: 512 }); }, 96);
  const ok = (v = {}) => Promise.resolve(v);
  const P = {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    configure: () => ok({ core: "voicecore", idle: "pause", headset: "hfp", live: 10 }),
    conversation: ({ live }) => ok({ live }),
    captureStart: () => {
      calls.push("captureStart");
      if (F.typing) { F.typing = false; setTimeout(() => F.fire("state", { type: "typing", on: false, why: "capture start" }), 0); }
      return new Promise((r) => setTimeout(() => { F.frames = true; r({ sampleRate: 16000, input: "BluetoothHFP" }); }, F.startMs));
    },
    captureStop: ({ why } = {}) => (calls.push("captureStop:" + why), F.frames = false, ok()),
    restart: () => ok({ running: true }),
    resume: () => ok({ rebuilt: [] }),
    status: () => ok({ running: F.frames }),
    background: ({ keep }) => ok({ keep }), backlog: () => ok({ frames: [], more: false, dropped: 0 }),
    setOwner: () => ok(),
    typing: ({ on }) => { F.typing = on; return ok({ typing: on, engine: on ? "output" : "duplex", live: true }); },
    load: () => ok({ duration: 1 }), play: () => ok({ duration: 1 }), pause: () => ok({ time: 0 }), stop: () => ok(),
    seek: () => ok(), setRate: () => ok(), setVolume: () => ok(), position: () => ok({ time: 0 }),
  };
  window.Capacitor = { Plugins: { AgentAudio: P } };
  window.fvNative = { capture: { native: true, version: 3, background: true, core: true, typing: true, frameSamples: 512, sampleRate: 16000 } };
  const BL = {};
  window.__btn = { fire: (button, phase) => (BL.button || []).forEach((f) => f({ device: "dev1", button, phase, t: Date.now() })) };
  window.Capacitor.Plugins.ButtonLink = {
    addListener: (n, f) => ((BL[n] ||= []).push(f), ok()),
    status: () => ok({ supported: true, devices: [{ id: "dev1", name: "PTT-M-Zello", connected: true, confidence: "guessed",
      buttons: [{ key: "ptt", label: "Talk", main: true }] }] }),
    setMap: () => ok(),
  };
})();`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("DOM.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });

const mockPost = (path, body) => fetch(`${BASE}${path}`, { method: "POST", body: JSON.stringify(body) });
const sttSays = (text) => mockPost("/mock/stt", { text });
const sends = async () => (await (await fetch(`${BASE}/mock/sends`)).json());
const field = () => ev(`document.getElementById("typeInput").value`);
const trayN = () => ev(`__fv.attachments.count`);
const draftOf = (sid) => ev(`__fv.drafts.get(${JSON.stringify(sid)})`);
const card = () => ev(`(() => { const c = document.getElementById("micCard"); return { show: c.classList.contains("show"), words: c.textContent }; })()`);
const centerOf = (sel) => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const tapAt = async (p) => {
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [p] });
  await sleep(60);
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(150);
};
const clog = (evName) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(evName)})`);
const A = "11111111-aaaa-4bbb-8ccc-000000000001";

async function boot() {
  await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
  const up = await waitFor("!!window.__fv && !!window.__fvTyping && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000);
  await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
  await ev("(window.__fvNoVad = true, true)");
  await ev("__fv.enterStandby('test').then(() => true, () => true)");
  return up && (await waitFor("__fv.state.micOn && __fv.state.standby && __fake.frames && __fv.vad.running", 15000));
}
async function pickPhoto() {
  const doc = await cdp("DOM.getDocument", { depth: -1 });
  const pick = await cdp("DOM.querySelector", { nodeId: doc.result.root.nodeId, selector: "#pickLibrary" });
  await cdp("DOM.setFileInputFiles", { nodeId: pick.result.nodeId, files: [PHOTO] });
  return waitFor("__fv.attachments.count >= 1 && __fv.attachments.items.every((i) => i.status !== 'uploading')", 8000);
}
async function typeWords(text) {
  await tapAt(await centerOf("#typeInput"));
  await cdp("Input.insertText", { text });
  await sleep(200);
}
/** A finger on the talk button: down, held (voiced, so the live words come), then moved by dy. */
async function fingerHold(ms, { dy = 0, liveEvery = true } = {}) {
  const mic = await centerOf("#micBtn");
  await ev("(__fake.amp = 3000, window.__voiced = setInterval(() => (__fv.state.lastVoicedAt = performance.now() - 700), 100), true)");
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [mic] });
  await sleep(ms);
  return {
    mic,
    move: async (to) => {
      for (let d = 20; Math.abs(d) <= Math.abs(to); d += Math.sign(to) * 20) {
        await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: mic.x, y: mic.y + d }] });
        await sleep(30);
      }
    },
    lift: async () => {
      await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await ev("(clearInterval(window.__voiced), __fake.amp = 0, true)");
    },
  };
}
const sentSince = async (n, re) => (await sends()).slice(n).filter((s) => re.test(s.text || ""));

const selectIn = (text, part) => ev(`(() => { const f = document.getElementById("typeInput"); const i = f.value.indexOf(${JSON.stringify(part)}); f.focus(); f.setSelectionRange(i, i + ${JSON.stringify(part)}.length); return document.activeElement === f && f.selectionEnd > f.selectionStart; })()`);
const caretAt = (pos) => ev(`(() => { const f = document.getElementById("typeInput"); f.focus(); f.setSelectionRange(${pos}, ${pos}); return document.activeElement === f; })()`);
const setField = (v) => ev(`(() => { const f = document.getElementById("typeInput"); f.value = ${JSON.stringify(v)}; f.dispatchEvent(new Event("input")); return true; })()`);
const sentText = (n0, text) => waitFor(`fetch("/mock/sends").then((r) => r.json()).then((l) => l.slice(${n0}).some((s) => s.text === ${JSON.stringify(text)}))`, 12000);

check("boot: Waiting for Hey with the fake shell", await boot());
await ev("(window.__clogData && (window.__clogData.length = 0), true)");

// 1. A selection at the end; a finger hold; release sends ONE message with it replaced.
await typeWords("Send the report to Bob tomorrow");
check("1: selected at the end", await selectIn("", "tomorrow"));
let n0 = (await sends()).length;
await sttSays("on Friday");
let f = await fingerHold(900);
check("1: the hold claims the words", (await field()) === "", await field());
check("1: the bubble shows the words in place of the selection", await waitFor(`document.getElementById("micCard").textContent === "Send the report to Bob on Friday"`, 9000), JSON.stringify(await card()));
await shot("1-hold");
await f.lift();
check("1: one message, the selection replaced", await sentText(n0, "Send the report to Bob on Friday"), JSON.stringify((await sends()).slice(n0)));
check("1: exactly one send", (await sends()).length === n0 + 1);
check("1: the field is empty", (await field()) === "");
const r1 = await clog("dictation-replace");
check("1: logged with lengths, never the words", r1.some((e) => e.at === "end" && e.selected === 8 && e.inserted === 9) && !JSON.stringify(r1).includes("Friday"), JSON.stringify(r1));

// 2. A selection in the middle; drag down: in its place in the field, caret after, Undo restores.
await sleep(800);
await typeWords("Send it to Bob now");
check("2: selected in the middle", await selectIn("", "Bob"));
n0 = (await sends()).length;
await sttSays("Alice");
f = await fingerHold(900);
check("2: the bubble shows the words in place", await waitFor(`document.getElementById("micCard").textContent === "Send it to Alice now"`, 9000), JSON.stringify(await card()));
await f.move(160);
await sleep(200);
await f.lift();
check("2: the field has the words in place of the selection", await waitFor(`document.getElementById("typeInput").value === "Send it to Alice now"`, 8000), await field());
await sleep(1500);
check("2: nothing sent", (await sends()).length === n0);
check("2: the caret sits after the inserted words", await ev(`(() => { const f = document.getElementById("typeInput"); return f.selectionStart === "Send it to Alice".length && f.selectionEnd === f.selectionStart; })()`), JSON.stringify(await ev(`[document.getElementById("typeInput").selectionStart, document.getElementById("typeInput").selectionEnd]`)));
await shot("2-in-field");
await ev(`(document.getElementById("typeInput").focus(), document.execCommand("undo"), true)`);
check("2: Undo brings back the replaced words", (await field()) === "Send it to Bob now", await field());
await setField("");

// 3. The caret inside the text; a Bluetooth button hold: the words go in at the caret.
await sleep(800);
await typeWords("Check the logs and report");
check("3: caret placed inside", await caretAt("Check the logs".length));
n0 = (await sends()).length;
await sttSays("on redmac");
await ev("(__fake.amp = 3000, true)");
await ev(`(__btn.fire("ptt", "down"), true)`);
await sleep(900);
check("3: the button hold claims them", (await field()) === "", await field());
await sleep(600);
await ev(`(__btn.fire("ptt", "up"), true)`);
await sleep(250);
await ev("(__fake.amp = 0, true)");
check("3: inserted at the caret", await sentText(n0, "Check the logs on redmac and report"), JSON.stringify((await sends()).slice(n0)));

// 4. A selection; a hold; swipe up: the text and the selection back as they were.
await sleep(800);
await typeWords("keep every word here");
check("4: selected", await selectIn("", "every"));
n0 = (await sends()).length;
await sttSays("never used");
f = await fingerHold(900);
check("4: claimed", (await field()) === "", await field());
await f.move(-160);
await f.lift();
check("4: the words are back, untouched", await waitFor(`document.getElementById("typeInput").value === "keep every word here"`, 4000), await field());
check("4: the selection is back too", await ev(`(() => { const f = document.getElementById("typeInput"); return f.selectionStart === 5 && f.selectionEnd === 10; })()`), JSON.stringify(await ev(`[document.getElementById("typeInput").selectionStart, document.getElementById("typeInput").selectionEnd]`)));
await sleep(1500);
check("4: nothing sent", (await sends()).length === n0);

// 5. The same selection kept when the field lost focus; a hold: replaced.
await ev(`(document.getElementById("typeInput").blur(), true)`);
await sleep(800);
await sttSays("each");
f = await fingerHold(900);
await waitFor(`document.getElementById("micCard").textContent === "keep each word here"`, 9000);
await f.lift();
check("5: the kept selection replaced", await sentText(n0, "keep each word here"), JSON.stringify((await sends()).slice(n0)));

// 6. A selection at the start; a hold that hears nothing: nothing replaced, nothing sent.
await sleep(800);
await typeWords("first words stay");
check("6: selected at the start", await selectIn("", "first"));
n0 = (await sends()).length;
await sttSays("");
f = await fingerHold(900);
await f.lift();
check("6: the words are back, untouched", await waitFor(`document.getElementById("typeInput").value === "first words stay"`, 6000), await field());
await sleep(1500);
check("6: nothing sent", (await sends()).length === n0, JSON.stringify((await sends()).slice(n0)));
await setField("");

// 7. No selection, the caret at the end: appended, as before.
await sleep(800);
await typeWords("plain typed");
n0 = (await sends()).length;
await sttSays("and appended");
f = await fingerHold(900);
await waitFor(`document.getElementById("micCard").textContent === "plain typed and appended"`, 9000);
await f.lift();
check("7: appended as before", await sentText(n0, "plain typed and appended"), JSON.stringify((await sends()).slice(n0)));

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
console.log(fails ? `${fails} failed` : "all passed");
chrome.kill();
mock.kill();
await sleep(800);
process.exit(fails ? 1 : 0);
