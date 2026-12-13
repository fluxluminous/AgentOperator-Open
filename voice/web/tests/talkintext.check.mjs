// Headless check: a talk press while typing (Casey 2026-11-18: [the owner's words, omitted]
//
//
// And: [the owner's words, omitted]
//
// ). The real app.js in mock mode, phone-sized, with the iPhone shell faked
// (VoiceCore with AgentAudio.typing, a ButtonLink Bluetooth button), real touch and key events:
//  1. a photo picked into the tray, a tap into the field, words typed, the caret moved back
//  2. the Bluetooth talk button held: the keyboard goes (field blurred), the mic is back, and
//     (V-057, reversed 2026-12-05) the draft and the photo go WITH the spoken words, one message
//  2b. a draft again, the caret moved back, a hold swiped up: the draft comes back untouched
//  3. a tap back into the field: the same draft, the caret where it was, typing again
//  4. a hands-free message begun on this session joins the draft and the photo too
//  5. swipe down into the text field with a draft there: appended after a space, not replaced
//  6. Send: the typed words and the photo go together, the field and tray empty
//  7. a press let go before the shell's input is back (a slow start after typing): it says so
//  8. a reload keeps a draft left by a talk press
// Muted, no real microphone, closes what it starts.
//   node web/tests/talkintext.check.mjs        (needs Chrome and node 22)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { rmSync, writeFileSync } from "node:fs";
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
const PROFILE = checkTemp("talkintext");
const FILES = checkTemp("talkintext-files");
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

// The fake shell: VoiceCore with typing (a capture start ends typing, as AgentAudio does;
// startMs after typing models the input rebuild) and one Bluetooth talk button.
const FAKE = `(() => {
  try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}
  const mm = window.matchMedia.bind(window);
  window.matchMedia = (q) => (/hover: hover/.test(q) ? { matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} } : mm(q));
  const L = {}, calls = [];
  const F = (window.__fake = { calls, frames: false, typing: false, amp: 0, startMs: 40, typedStartMs: 40,
    count: (m) => calls.filter((c) => c === m || c.startsWith(m + ":")).length,
    fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  let seq = 0;
  const pcm = () => { const b = new Uint8Array(1024); for (let i = 0; i < 512; i++) { const v = Math.round((Math.random() - 0.5) * F.amp); b[2*i] = v & 255; b[2*i+1] = (v >> 8) & 255; } let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  setInterval(() => { if (F.frames) for (let k = 0; k < 3; k++) F.fire("frames", { pcm: pcm(), seq: ++seq, t: Date.now(), n: 512 }); }, 96);
  const ok = (v = {}) => Promise.resolve(v);
  let inputOff = false; // typing tore the input down: the next start rebuilds it
  const P = {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    configure: () => ok({ core: "voicecore", idle: "pause", headset: "hfp", live: 10 }),
    conversation: ({ live, why }) => (calls.push("conversation:" + live + ":" + why), ok({ live })),
    captureStart: () => {
      calls.push("captureStart");
      if (F.typing) { F.typing = false; setTimeout(() => F.fire("state", { type: "typing", on: false, why: "capture start" }), 0); }
      const ms = inputOff ? F.typedStartMs : F.startMs;
      inputOff = false;
      return new Promise((r) => setTimeout(() => { F.frames = true; r({ sampleRate: 16000, input: "BluetoothHFP" }); }, ms));
    },
    captureStop: ({ why } = {}) => (calls.push("captureStop:" + why), F.frames = false, ok()),
    restart: () => (calls.push("restart"), ok({ running: true })),
    resume: () => ok({ rebuilt: [] }),
    status: () => ok({ running: F.frames }),
    background: ({ keep }) => ok({ keep }), backlog: () => ok({ frames: [], more: false, dropped: 0 }),
    setOwner: () => ok(),
    typing: ({ on, why }) => { calls.push("typing:" + on + ":" + why); F.typing = on; if (on) inputOff = true; return ok({ typing: on, engine: on ? "output" : "duplex", live: true }); },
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

const sttSays = (text) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) });
const sends = async () => (await (await fetch(`${BASE}/mock/sends`)).json());
const field = () => ev(`document.getElementById("typeInput").value`);
const focused = () => ev(`document.activeElement === document.getElementById("typeInput")`);
const caret = () => ev(`document.getElementById("typeInput").selectionStart`);
const tray = () => ev(`({ n: __fv.attachments.count, shown: !document.getElementById("attachTray").hidden })`);
const centerOf = (sel, dx = 0) => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2 + ${dx}, y: r.top + r.height / 2 }; })()`);
const tapAt = async (p) => {
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [p] });
  await sleep(60);
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(150);
};
const key = async (k, code, vk) => {
  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, code, windowsVirtualKeyCode: vk });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk });
};
async function holdButton(ms, words) {
  if (words) await sttSays(words);
  await ev("(__fake.amp = 3000, true)");
  await ev(`(__btn.fire("ptt", "down"), true)`);
  await sleep(ms);
  await ev(`(__btn.fire("ptt", "up"), true)`);
  await sleep(250);
  await ev("(__fake.amp = 0, true)");
}
async function boot() {
  await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
  const up = await waitFor("!!window.__fv && !!window.__fvTyping && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000);
  await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
  await ev("(window.__fvNoVad = true, true)");
  await ev("__fv.enterStandby('test').then(() => true, () => true)");
  return up && (await waitFor("__fv.state.micOn && __fv.state.standby && __fake.frames && __fv.vad.running", 15000));
}
const A = "11111111-aaaa-4bbb-8ccc-000000000001";

check("Waiting for Hey with the fake shell", await boot());

// 1. A photo in the tray, then a tap into the field, typed words, the caret moved back.
const doc = await cdp("DOM.getDocument", { depth: -1 });
const pick = await cdp("DOM.querySelector", { nodeId: doc.result.root.nodeId, selector: "#pickLibrary" });
await cdp("DOM.setFileInputFiles", { nodeId: pick.result.nodeId, files: [PHOTO] });
check("1: the photo waits in the tray", await waitFor("__fv.attachments.count === 1 && !document.getElementById('attachTray').hidden && __fv.attachments.items.every((i) => i.status !== 'uploading')", 8000), JSON.stringify(await tray()));
await tapAt(await centerOf("#typeInput"));
check("1: a tap focuses the field", await focused());
await cdp("Input.insertText", { text: "my typed draft" });
for (let i = 0; i < 6; i++) await key("ArrowLeft", "ArrowLeft", 37);
const DRAFT = "my typed draft";
// V-163 (Casey, Dec 10, 1c3ed409): with the caret placed inside the draft, a talk goes in at the caret
// ("my typed| draft"), not after the draft as before.
const AT_CARET = (w) => `my typed ${w} draft`;
check("1: the words are in the field, caret moved back", (await field()) === DRAFT && (await caret()) === DRAFT.length - 6, `${await field()} @ ${await caret()}`);
check("1: typing let go of the mic", await waitFor("!!__fvTyping.active && __fake.count('typing:true') >= 1 && !__fake.frames", 4000));

// 2. The Bluetooth talk button: listening, and the draft and photo go with the spoken words.
const before = (await sends()).length;
await sttSays("spoken by the button");
await ev("(__fake.amp = 3000, true)");
await ev(`(__btn.fire("ptt", "down"), true)`);
await sleep(700);
check("2: the press ends typing", (await ev("!__fvTyping.active")) === true);
check("2: the keyboard goes (the field lets go of focus)", !(await focused()));
check("2: the mic is back for the talk", await waitFor("__fake.frames && !!__fv.state.hold && !__fv.state.hold.released", 3000));
await sleep(900);
await ev(`(__btn.fire("ptt", "up"), true)`);
await sleep(250);
await ev("(__fake.amp = 0, true)");
check("2: the spoken words were sent", await waitFor(`fetch("/mock/sends").then((r) => r.json()).then((l) => l.slice(${before}).some((s) => /spoken by the button/.test(s.text)))`, 12000));
const voice = (await sends()).slice(before).find((s) => /spoken by the button/.test(s.text));
check("2: one message, the spoken words at the caret in the draft (V-163)", voice && voice.text === AT_CARET("spoken by the button"), voice?.text);
check("2: with the photo", voice && voice.attachments.length === 1, JSON.stringify(voice));
check("2: the field, the draft and the tray are empty", (await field()) === "" && (await ev(`__fv.drafts.get(${JSON.stringify(A)})`)) === "" && (await tray()).n === 0, JSON.stringify(await tray()));

// 2b. A draft and a photo again, the caret moved back; a hold swiped up gives the draft back untouched.
await sleep(800);
await cdp("DOM.setFileInputFiles", { nodeId: pick.result.nodeId, files: [PHOTO] });
await waitFor("__fv.attachments.count === 1 && __fv.attachments.items.every((i) => i.status !== 'uploading')", 8000);
await tapAt(await centerOf("#typeInput"));
await cdp("Input.insertText", { text: DRAFT });
for (let i = 0; i < 6; i++) await key("ArrowLeft", "ArrowLeft", 37);
await sleep(300);
{
  const m = await centerOf("#micBtn");
  await ev("(__fake.amp = 3000, true)");
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [m] });
  await sleep(900);
  check("2b: the hold takes the draft up into its bubble", (await field()) === "", await field());
  for (let dy = -20; dy >= -160; dy -= 20) {
    await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: m.x, y: m.y + dy }] });
    await sleep(30);
  }
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await ev("(__fake.amp = 0, true)");
}
check("2b: swiped up: the draft is back, untouched", await waitFor(`document.getElementById("typeInput").value === ${JSON.stringify(DRAFT)}`, 4000), await field());
check("2b: and saved as the session's draft", (await ev(`__fv.drafts.get(${JSON.stringify(A)})`)) === DRAFT);
check("2b: the photo still waits in the tray", JSON.stringify(await tray()) === JSON.stringify({ n: 1, shown: true }), JSON.stringify(await tray()));

// 3. Back into the field: same draft, caret where it was, typing again.
await sleep(800);
const begins = await ev("__fvTyping.begins");
await tapAt(await centerOf("#typeInput"));
await sleep(200);
check("3: the field has focus again", await focused());
check("3: the draft is untouched", (await field()) === DRAFT, await field());
check("3: the caret is where he left it", (await caret()) === DRAFT.length - 6, String(await caret()));
check("3: typing lets go of the mic again", await waitFor(`__fvTyping.begins > ${begins} && !!__fvTyping.active`, 4000));
await cdp("Input.insertText", { text: "X" });
check("3: typing goes on at the caret", (await field()) === "my typedX draft", await field());
await key("Backspace", "Backspace", 8);
check("3: (put back)", (await field()) === DRAFT, await field());

// 4. A hands-free message begun on this session: the draft and the photo join it too.
const b4 = (await sends()).length;
await ev(`__fv.handleText("hands-free words", { uid: "hf-" + Date.now(), from: ${JSON.stringify(A)}, talk: "hands-free" }).then(() => true)`);
const hf = (await sends()).slice(b4).find((s) => /hands-free words/.test(s.text));
check("4: a hands-free message joins the draft at the caret (V-163)", hf && hf.text === AT_CARET("hands-free words"), JSON.stringify(hf));
check("4: and the photo", hf && hf.attachments.length === 1, JSON.stringify(hf));
// The draft and the photo again, for the steps below.
await ev(`(() => { const f = document.getElementById("typeInput"); f.value = ${JSON.stringify(DRAFT)}; f.dispatchEvent(new Event("input")); f.blur(); return true; })()`);
await cdp("DOM.setFileInputFiles", { nodeId: pick.result.nodeId, files: [PHOTO] });
await waitFor("__fv.attachments.count === 1 && __fv.attachments.items.every((i) => i.status !== 'uploading')", 8000);

// 5. Swipe down into the text field with a draft there: appended, never replaced.
await sleep(600);
await sttSays("swiped words");
const mic = await centerOf("#micBtn");
await ev("(__fake.amp = 3000, true)");
await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [mic] });
await sleep(900);
for (let dy = 20; dy <= 160; dy += 20) {
  await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: mic.x, y: mic.y + dy }] });
  await sleep(30);
}
await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await ev("(__fake.amp = 0, true)");
check("5: the swiped words land at the caret in the draft (V-163)", await waitFor(`document.getElementById("typeInput").value === ${JSON.stringify(AT_CARET("swiped words"))}`, 8000), await field());
await ev(`(() => { const f = document.getElementById("typeInput"); f.value = ${JSON.stringify(DRAFT)}; f.dispatchEvent(new Event("input")); return true; })()`);

// 6. Send: the typed words and the photo together.
await sleep(800);
const b6 = (await sends()).length;
await tapAt(await centerOf("#typeForm button[type=submit]"));
check("6: Send delivers the draft", await waitFor(`fetch("/mock/sends").then((r) => r.json()).then((l) => l.slice(${b6}).some((s) => s.text.includes(${JSON.stringify(DRAFT)})))`, 8000));
const typed = (await sends()).slice(b6).find((s) => s.text.includes(DRAFT));
check("6: with the photo", typed && typed.attachments.length === 1, JSON.stringify(typed));
check("6: the field and the tray are empty", (await field()) === "" && (await tray()).n === 0, JSON.stringify(await tray()));
await ev(`(document.activeElement?.blur?.(), true)`);
await waitFor("__fv.state.micOn && __fake.frames", 8000);

// 7. A press let go before the shell's input is back (typing tore it down; a slow start).
await sleep(800);
await tapAt(await centerOf("#typeInput"));
await cdp("Input.insertText", { text: "second draft" });
await waitFor("!!__fvTyping.active && !__fake.frames", 4000);
await ev("(__fake.typedStartMs = 2500, window.__clogData && (window.__clogData.length = 0), true)");
const b7 = (await sends()).length;
await holdButton(900, "too early");
check("7: a press let go before the mic: it says so", await waitFor(`/still starting/i.test(document.getElementById("statusFlash")?.textContent || "")`, 5000), await ev(`document.getElementById("statusFlash")?.textContent || ""`));
check("7: logged", await waitFor(`(window.__clogData || []).some((e) => e.ev === "hold-before-mic")`, 3000));
await sleep(2500);
check("7: nothing sent", (await sends()).length === b7);
check("7: the draft stays", (await field()) === "second draft", await field());
await ev("(__fake.typedStartMs = 40, true)");

// 8. Reload: the draft left by a talk press is kept.
await boot();
check("8: after a reload the draft is in the field", (await field()) === "second draft", await field());

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
console.log(fails ? `${fails} failed` : "all passed");
chrome.kill();
mock.kill();
await sleep(800);
process.exit(fails ? 1 : 0);
