// Headless check: typed words and a queued picture join a dictation (V-057, Casey 2026-12-05 and
// 2026-12-06 1:12 AM: "if you already have text in the message that you have manually typed out,
// and then start dictating that it will append it"). The real app.js in mock mode at 390 px, the
// iPhone shell faked (as talkintext.check.mjs), real touch events on the talk button:
//  1. a photo in the tray, words typed; a hold: the field empties, the red bubble shows the typed
//     words then the dictated ones; release: ONE message, typed + dictated, with the photo; the
//     field, the tray and the stored draft are empty
//  2. typed words, a hold, drag down: all of it (typed + dictated) in the field, nothing sent
//  3. words dragged down, a new hold, swipe up: cancelled, the field and the draft empty (Dec 16)
//  4. a Bluetooth button hold joins them the same way
//  5. a hands-free message (begun on this session) joins the field's words and the photo
//  6. a send that is refused: the "Not sent" bubble holds the joined words and the photo; Put
//     back returns both (words to the field, photo to the tray)
//  7. moved on right after the release (Lightning round): the message still goes to its session,
//     joined; a switch mid-hold: the words go to the new session alone, A keeps its typed words
//  8. a reload mid-hold: the typed words are back in the field
// Screenshots: .agent/handoff/typedjoin-*.png (worktree root). Muted, no real microphone.
//   node web/tests/typedjoin.check.mjs        (needs Chrome and node 22)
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
const PROFILE = checkTemp("typedjoin");
const FILES = checkTemp("typedjoin-files");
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
  if (r.result?.data) writeFileSync(join(SHOTS, `typedjoin-${name}.png`), Buffer.from(r.result.data, "base64"));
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

check("boot: Waiting for Hey with the fake shell", await boot());
await ev("(window.__clogData && (window.__clogData.length = 0), true)");

// 1. Typed words and a photo; a hold; release sends one message with both.
check("1: the photo waits in the tray", await pickPhoto());
await typeWords("my typed words");
check("1: the words are in the field", (await field()) === "my typed words", await field());
let n0 = (await sends()).length;
await sttSays("and the dictated ones");
let f = await fingerHold(900);
check("1: the hold claims them: the field is empty", (await field()) === "", await field());
check("1: the stored draft still has them (a reload keeps them)", (await draftOf(A)) === "my typed words", await draftOf(A));
check("1: the red bubble leads with the typed words", await waitFor(`(() => { const c = document.getElementById("micCard"); return c.classList.contains("show") && c.textContent.startsWith("my typed words"); })()`, 3000), JSON.stringify(await card()));
check("1: the live dictated words follow in the bubble", await waitFor(`document.getElementById("micCard").textContent === "my typed words and the dictated ones"`, 9000), JSON.stringify(await card()));
await shot("1-hold");
await f.lift();
check("1: release sends ONE message, typed + dictated", await waitFor(`fetch("/mock/sends").then((r) => r.json()).then((l) => l.slice(${n0}).some((s) => s.text === "my typed words and the dictated ones"))`, 12000), JSON.stringify((await sends()).slice(n0)));
let got = (await sends()).slice(n0);
check("1: exactly one send", got.length === 1, JSON.stringify(got));
check("1: with the photo", got[0]?.attachments?.length === 1, JSON.stringify(got[0]));
check("1: the field, the tray and the stored draft are empty", (await field()) === "" && (await trayN()) === 0 && (await draftOf(A)) === "", `${await field()} ${await trayN()} ${await draftOf(A)}`);
check("1: his bubble shows the joined words and the photo", await waitFor(`(() => { const b = [...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("my typed words and the dictated ones")); return !!b && !!b.querySelector(".att-strip img"); })()`, 4000));
await sleep(600);
await shot("1-sent");
const j1 = await clog("typed-join");
check("1: logged (lengths and files, no words)", j1.some((e) => e.via === "claim" && e.typed === 14 && e.files === 1 && e.joined === 36) && !JSON.stringify(j1).includes("typed words"), JSON.stringify(j1));
check("1: the claim logged with its gesture", (await clog("typed-claim")).some((e) => e.by === "hold" && e.chars === 14 && e.files === 1) && (await clog("typed-claim-end")).some((e) => e.gesture === "release" && e.fate === "join"), JSON.stringify(await clog("typed-claim-end")));

// 2. Drag down: all of it (typed + dictated) in the field, nothing sent.
await sleep(800);
await typeWords("second typed");
n0 = (await sends()).length;
await sttSays("spoken to edit");
f = await fingerHold(900);
check("2: the bubble shows typed + dictated", await waitFor(`document.getElementById("micCard").textContent === "second typed spoken to edit"`, 9000), JSON.stringify(await card()));
await f.move(160);
await sleep(200);
await shot("2-drag-down");
await f.lift();
check("2: all of it lands in the field", await waitFor(`document.getElementById("typeInput").value === "second typed spoken to edit"`, 8000), await field());
await sleep(1500);
check("2: nothing sent", (await sends()).length === n0, JSON.stringify((await sends()).slice(n0)));
await shot("2-in-field");
check("2: logged as the text gesture", (await clog("typed-claim-end")).some((e) => e.gesture === "text" && e.fate === "field"));

// 3. Swipe up deletes it all (Dec 16): the words dragged down in 2 are lifted into the bubble by
//    a new hold; swiped up, the bubble goes and the field and the draft are empty, nothing sent.
check("3: the dragged-down words wait in the field", (await field()) === "second typed spoken to edit", await field());
n0 = (await sends()).length;
await sttSays("never sent");
f = await fingerHold(900);
check("3: claimed", (await field()) === "", await field());
check("3: the bubble shows the field's words", await waitFor(`document.getElementById("micCard").textContent.startsWith("second typed spoken to edit")`, 9000), JSON.stringify(await card()));
await f.move(-160);
await f.lift();
await sleep(1500);
check("3: the field stays empty", (await field()) === "", await field());
check("3: nothing sent", (await sends()).length === n0);
check("3: the draft is cleared too", !(await draftOf(A)), await draftOf(A));
check("3: logged as dropped", (await clog("typed-claim-dropped")).some((e) => e.why === "cancel" && e.chars === 27), JSON.stringify(await clog("typed-claim-dropped")));

// 4. A Bluetooth button hold joins the same way.
await sleep(800);
await ev(`(() => { const f = document.getElementById("typeInput"); f.value = "third typed"; f.dispatchEvent(new Event("input")); f.blur(); return true; })()`);
await sleep(800);
await sttSays("from the button");
n0 = (await sends()).length;
await ev("(__fake.amp = 3000, true)");
await ev(`(__btn.fire("ptt", "down"), true)`);
await sleep(900);
check("4: the button hold claims them", (await field()) === "", await field());
await sleep(600);
await ev(`(__btn.fire("ptt", "up"), true)`);
await sleep(250);
await ev("(__fake.amp = 0, true)");
check("4: one message, typed + dictated", await waitFor(`fetch("/mock/sends").then((r) => r.json()).then((l) => l.slice(${n0}).some((s) => s.text === "third typed from the button"))`, 12000), JSON.stringify((await sends()).slice(n0)));
check("4: the field is empty", (await field()) === "");

// 5. Hands-free (a message begun on this session): the field's words and the photo join it.
await sleep(800);
await pickPhoto();
await ev(`(() => { const f = document.getElementById("typeInput"); f.value = "typed before"; f.dispatchEvent(new Event("input")); f.blur(); return true; })()`);
n0 = (await sends()).length;
await ev(`__fv.handleText("hands-free words", { uid: "hf-" + Date.now(), from: ${JSON.stringify(A)}, talk: "hands-free" }).then(() => true)`);
got = await sentSince(n0, /hands-free words/);
check("5: hands-free joins the typed words", got.length === 1 && got[0].text === "typed before hands-free words", JSON.stringify(got));
check("5: and the photo", got[0]?.attachments?.length === 1, JSON.stringify(got[0]));
check("5: field and tray empty", (await field()) === "" && (await trayN()) === 0);
// A Send on a "Not sent" line (no talk of his) never takes the field.
await ev(`(() => { const f = document.getElementById("typeInput"); f.value = "stays put"; f.dispatchEvent(new Event("input")); return true; })()`);
await ev(`__fv.handleText("literal resend", { uid: "lit-" + Date.now(), literal: true }).then(() => true)`);
check("5: a resend with no talk leaves the field alone", (await field()) === "stays put", await field());
await ev(`(() => { const f = document.getElementById("typeInput"); f.value = ""; f.dispatchEvent(new Event("input")); return true; })()`);

// 6. A refused send: the "Not sent" bubble has the joined words and the photo; Put back returns both.
await sleep(800);
await pickPhoto();
await typeWords("typed then refused");
await ev(`(document.activeElement?.blur?.(), true)`);
await waitFor("__fv.state.micOn && __fake.frames", 8000);
await mockPost("/mock/delivery", { fail: "404", fail_count: 1 });
await sttSays("dictated part");
f = await fingerHold(1200);
await f.lift();
check("6: the bubble says not sent, with the joined words", await waitFor(`(() => { const b = [...document.querySelectorAll("#transcript .msg.user.failed")].find((x) => x.textContent.includes("typed then refused dictated part")); return !!b && !!b.querySelector(".dlv-put"); })()`, 12000));
check("6: and the photo", await ev(`(() => { const b = [...document.querySelectorAll("#transcript .msg.user.failed")].find((x) => x.textContent.includes("typed then refused dictated part")); return !!b?.querySelector(".att-strip img, .att-strip .att-chip"); })()`));
await shot("6-not-sent");
await ev(`([...document.querySelectorAll("#transcript .msg.user.failed")].find((x) => x.textContent.includes("typed then refused dictated part")).querySelector(".dlv-put").click(), true)`);
check("6: Put back: the joined words in the field", await waitFor(`document.getElementById("typeInput").value === "typed then refused dictated part"`, 3000), await field());
check("6: Put back: the photo in the tray", (await trayN()) === 1, String(await trayN()));
await mockPost("/mock/delivery", { fail: null, fail_count: 0 });
// Sent again by hand: words and photo together.
n0 = (await sends()).length;
await tapAt(await centerOf("#typeForm button[type=submit]"));
check("6: sent again with the photo", await waitFor(`fetch("/mock/sends").then((r) => r.json()).then((l) => l.slice(${n0}).some((s) => s.text === "typed then refused dictated part" && s.attachments.length === 1))`, 8000), JSON.stringify((await sends()).slice(n0)));
await ev(`(document.activeElement?.blur?.(), true)`);
await waitFor("__fv.state.micOn && __fake.frames", 8000);

// 7. Moved on right after the release (Lightning round moves him at release; or he switches
//    while it is transcribed): the message still goes to its session, joined, with its photo.
await sleep(800);
const B = await ev(`__fv.state.sessions.map((s) => s.session_id).find((x) => x !== ${JSON.stringify(A)})`);
await pickPhoto();
await typeWords("typed on A");
await ev(`(document.activeElement?.blur?.(), true)`);
await sleep(700);
n0 = (await sends()).length;
await mockPost("/mock/stt", { text: "said then moved", wakeDelayMs: 1500 });
f = await fingerHold(900);
await f.lift();
await sleep(450);
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
check("7: A's stored draft keeps the typed words while away", (await draftOf(A)) === "typed on A", await draftOf(A));
check("7: the message goes to A, joined", await waitFor(`fetch("/mock/sends").then((r) => r.json()).then((l) => l.slice(${n0}).some((s) => s.text === "typed on A said then moved" && s.sid === ${JSON.stringify(A)}))`, 12000), JSON.stringify((await sends()).slice(n0)));
got = await sentSince(n0, /said then moved/);
check("7: with A's photo", got[0]?.attachments?.length === 1, JSON.stringify(got[0]));
check("7: A's draft is empty now, B's field is B's own", (await draftOf(A)) === "" && (await field()) === (await draftOf(B)), `${await draftOf(A)} | ${await field()}`);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
check("7: back on A: field and tray empty", (await field()) === "" && (await trayN()) === 0, `${await field()} ${await trayN()}`);

// 7b. A switch mid-hold: the words go to the session on screen at the release (as before), alone;
//     A's typed words and photo stay with A, untouched.
await sleep(800);
await pickPhoto();
await typeWords("kept on A");
await ev(`(document.activeElement?.blur?.(), true)`);
await sleep(700);
n0 = (await sends()).length;
await sttSays("said on B");
f = await fingerHold(900);
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
await f.lift();
check("7b: the words go to B alone", await waitFor(`fetch("/mock/sends").then((r) => r.json()).then((l) => l.slice(${n0}).some((s) => s.text === "said on B" && s.sid === ${JSON.stringify(B)} && s.attachments.length === 0))`, 12000), JSON.stringify((await sends()).slice(n0)));
await sleep(2500);
check("7b: A's draft still has the typed words", (await draftOf(A)) === "kept on A", await draftOf(A));
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
check("7b: back on A: the typed words and the photo are there", (await field()) === "kept on A" && (await trayN()) === 1, `${await field()} ${await trayN()}`);
await ev(`(() => { const f = document.getElementById("typeInput"); f.value = ""; f.dispatchEvent(new Event("input")); __fv.attachments.items.splice(0); __fv.attachments.onChange(); return true; })()`);
await mockPost("/mock/stt", { text: "x", wakeDelayMs: 0 });

// 8. A reload mid-hold: the typed words are back.
await sleep(800);
await typeWords("survives a reload");
await ev(`(document.activeElement?.blur?.(), true)`);
await sleep(700);
f = await fingerHold(900);
check("8: claimed", (await field()) === "");
await cdp("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
await boot();
check("8: after a reload the typed words are in the field", (await field()) === "survives a reload", await field());

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
console.log(fails ? `${fails} failed` : "all passed");
chrome.kill();
mock.kill();
await sleep(800);
process.exit(fails ? 1 : 0);
