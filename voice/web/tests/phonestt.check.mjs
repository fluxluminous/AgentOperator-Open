// Headless check: transcription on the phone (Settings > Transcription, phonestt.js). The real
// app.js in mock mode, the iPhone shell faked with AgentAudio and AgentSTT (as
// NativeTranscriber.swift): it "transcribes" every clip to the words the check sets.
//  1. settings: the section exists only with AgentSTT; default "On the Mac"; three choices
//  2. On the Mac: a hold uploads audio, AgentSTT is never asked
//  3. choosing Parakeet downloads it (only then), with progress, then Ready
//  4. Parakeet: a hold sends the phone's words; no audio is uploaded; the pending bubble is
//     filled and delivered once
//  5. hands-free: live partials from the phone, never as audio; the phone's words are sent;
//     an end phrase ends the clip early (phone partial)
//  6. "Hey <name>" from the phone wakes; Apple's "Play <name>" too
//  7. not ready (downloading): the clip goes to the Mac as audio, the note is said once
//  8. the phone engine fails: the Mac, words not lost
//  9. an older bridge without the text path: audio, words not lost
// 10. compare mode: also uploads the audio once and logs match and timings, no words
// 11. a shell without AgentSTT: no setting, audio as before
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/phonestt.check.mjs        (needs Chrome and node 22)
import { spawn } from "node:child_process";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("phonestt")}`,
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

// The fake shell: AgentAudio (as in pendingvoice.check) and AgentSTT (NativeTranscriber.swift).
// ?nostt: a shell without AgentSTT (the build on his phone before this change).
const FAKE = `(() => {
  try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}
  const L = {}, calls = [];
  const F = (window.__fake = { calls, frames: false, wanted: false, amp: 2000, fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  let seq = 0;
  const pcm = () => { const b = new Uint8Array(1024); for (let i = 0; i < 512; i++) { const v = Math.round((Math.random() - 0.5) * F.amp); b[2*i] = v & 255; b[2*i+1] = (v >> 8) & 255; } let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  setInterval(() => { if (F.frames) for (let k = 0; k < 3; k++) F.fire("frames", { pcm: pcm(), seq: ++seq, t: Date.now(), n: 512 }); }, 96);
  const ok = (v = {}) => Promise.resolve(v);
  const P = { AgentAudio: {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    captureStart: () => (calls.push("captureStart"), new Promise((r) => setTimeout(() => { F.frames = F.wanted = true; r({ sampleRate: 16000, input: "MicrophoneBuiltIn" }); }, 50))),
    captureStop: () => (F.frames = F.wanted = false, ok()),
    restart: () => (F.frames = true, ok({ running: true })), resume: () => ok({ rebuilt: [] }), status: () => ok({ running: F.frames }),
    setOwner: () => ok(), load: () => ok({ duration: 1 }), play: () => ok({ duration: 1 }), pause: () => ok({ time: 0 }), stop: () => ok(),
    seek: () => ok(), setRate: () => ok(), setVolume: () => ok(), position: () => ok({ time: 0 }),
  } };
  const noStt = location.search.includes("nostt");
  if (!noStt) {
    const SL = {};
    const S = (window.__stt = { engines: { parakeet: { state: "absent", progress: 0 }, apple: { state: "ready", progress: 0 } },
      calls: [], text: "words from the phone", partialText: "words from", fail: null, delayMs: 60,
      fire: (n, d) => (SL[n] || []).forEach((f) => f(d)) });
    const engineEv = (e) => S.fire("engine", { engine: e, ...S.engines[e] });
    P.AgentSTT = {
      addListener: (n, f) => ((SL[n] ||= []).push(f), ok()),
      status: () => ok({ engines: JSON.parse(JSON.stringify(S.engines)) }),
      prepare: ({ engine, download }) => {
        S.calls.push({ op: "prepare", engine, download });
        const e = S.engines[engine];
        if (engine === "parakeet" && e.state === "absent" && download) {
          e.state = "downloading"; e.progress = 0; engineEv(engine);
          let k = 0;
          const t = setInterval(() => {
            k++;
            if (S.holdDownload && k > 2) return;
            if (k <= 4) { e.progress = k / 4; engineEv(engine); return; }
            clearInterval(t); e.state = "loading"; engineEv(engine);
            setTimeout(() => { e.state = "ready"; engineEv(engine); }, 100);
          }, 150);
        }
        return ok({ engines: JSON.parse(JSON.stringify(S.engines)) });
      },
      transcribe: ({ uid, engine, pcm, partial, context }) => {
        S.calls.push({ op: "transcribe", uid, engine, partial, samples: atob(pcm).length / 2, context: (context || []).length });
        if (S.fail && !partial) return Promise.reject(Object.assign(new Error(S.failMsg || "engine failed"), { code: S.fail }));
        const text = partial ? S.partialText : S.text;
        // S.lateMs: the engine answers only after that long (past the page's 8 s limit), with S.lateText.
        if (S.lateMs && !partial) return new Promise((r) => setTimeout(() => r({ uid, text: S.lateText, engine, ms: S.lateMs, clipSec: 1, final: true }), S.lateMs));
        return new Promise((r) => setTimeout(() => r({ uid, text, engine, ms: 40, clipSec: 1, final: !partial }), S.delayMs));
      },
      unload: () => ok({}), remove: () => ok({}),
    };
  }
  window.Capacitor = { Plugins: P };
  window.fvNative = { capture: { native: true }, ...(noStt ? {} : { stt: { version: 1, engines: ["parakeet", "apple"] } }) };
  // A device that ran the app before (a fresh install would start on the phone, firstrun.js).
  try { if (!localStorage.getItem("fleetvoice.deviceId")) localStorage.setItem("fleetvoice.deviceId", "dev-check"); } catch {}
})();`;

const mockStt = (d) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify(d) });
const sttLog = async () => (await fetch(`${BASE}/mock/stt-log`)).json();
const said = async (sid, needle) => (await (await fetch(`${BASE}/api/sessions/${sid}/transcript`)).json()).filter((m) => m.role === "user" && String(m.text).includes(needle)).map((m) => m.text);
// The same, over every session: "sent once" means once anywhere, whichever session is open.
const saidAnywhere = async (needle) => {
  const ids = await ev("__fv.state.sessions.map((s) => s.session_id)");
  return (await Promise.all(ids.map((sid) => said(sid, needle).catch(() => [])))).flat();
};
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const sttCalls = (op = "transcribe") => ev(`__stt.calls.filter((c) => c.op === ${JSON.stringify(op)})`);
const micPoint = () => ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
// 2 s: a clip over 2 s (sttguard.js: a shorter one is checked on the Mac too, step 12).
// during(): runs while the finger is down, after the wait (step 12 feeds voiced frames).
const hold = async (ms = 2000, during = null) => {
  const p = await micPoint();
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
  await waitFor("__fv.state.hold?.confirmed", 3000);
  await sleep(ms);
  if (during) await during();
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
};
const bubbleDelivered = (needle) => `[...document.querySelectorAll("#transcript .msg.user")].some((b) => b.textContent.includes(${JSON.stringify(needle)}) && b.dataset.delivery === "delivered")`;
const setMode = (m) => ev(`(() => { const s = document.getElementById("sttMode"); s.value = ${JSON.stringify(m)}; s.dispatchEvent(new Event("change")); return true; })()`);

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
const boot = async (q = "") => {
  await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1${q}` });
  check(`page loads with the fake shell${q}`, await waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000));
  check("the warm mic captures", await waitFor("__fake.frames && __fv.vad.running", 20000));
  await ev("(window.__fvNoVad = true, true)");
};
await boot();
const [A] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 1).map((s) => s.session_id)");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);

// 1. Settings
check("1: a Transcription section in Settings", await waitFor(`!!document.querySelector("#sttSection #sttMode")`, 5000));
const opts = await ev(`[...document.querySelectorAll("#sttMode option")].map((o) => o.value + "=" + o.textContent)`);
check("1: three choices with plain labels", JSON.stringify(opts) === JSON.stringify(["mac=On the Mac", "parakeet=On this phone (Parakeet)", "apple=On this phone (Apple)"]), JSON.stringify(opts));
check("1: a device that ran the app before: On the Mac, one help line", (await ev(`document.getElementById("sttMode").value`)) === "mac" && /Mac/.test(await ev(`document.getElementById("sttHelp").textContent`)));
check("1: placed right after Listening", await ev(`document.getElementById("sttSection").previousElementSibling?.querySelector("h3")?.textContent === "Listening"`));
check("1: nothing prepared or downloaded at launch in Mac mode", (await sttCalls("prepare")).length === 0, JSON.stringify(await sttCalls("prepare")));

// 2. On the Mac
await mockStt({ text: "mac words two", resetLog: true });
await hold();
check("2: sent", await waitFor(bubbleDelivered("mac words two"), 8000));
check("2: audio was uploaded, AgentSTT not asked", (await sttLog()).some((e) => e.kind === "audio") && (await sttCalls()).length === 0, JSON.stringify(await sttLog()));
await sleep(1500);

// 3. Choose Parakeet: download with progress, then ready.
await setMode("parakeet");
check("3: prepare asked to download (his choice)", await waitFor(`__stt.calls.some((c) => c.op === "prepare" && c.engine === "parakeet" && c.download === true)`, 2000));
check("3: progress shown", await waitFor(`/Downloading (25|50|75)%/.test(document.getElementById("sttState").textContent)`, 3000), await ev(`document.getElementById("sttState").textContent`));
check("3: ready", await waitFor(`/Ready/.test(document.getElementById("sttState").textContent)`, 5000), await ev(`document.getElementById("sttState").textContent`));
check("3: Parakeet help line", /460 MB/.test(await ev(`document.getElementById("sttHelp").textContent`)));

// 4. A hold in Parakeet mode.
await mockStt({ text: "THE MAC SHOULD NOT HEAR THIS", resetLog: true });
await ev(`(__stt.text = "phone words four", __stt.partialText = "phone words", __stt.calls.length = 0, true)`);
await hold(3200); // long enough for live partials
check("4: sent with the phone's words", await waitFor(bubbleDelivered("phone words four"), 8000));
await sleep(800);
check("4: sent once", (await said(A, "phone words four")).length === 1 && (await said(A, "THE MAC")).length === 0);
const log4 = await sttLog();
check("4: no audio uploaded, only text (engine parakeet)", log4.length >= 1 && log4.every((e) => e.kind === "text" && e.engine === "parakeet"), JSON.stringify(log4));
const c4 = await sttCalls();
check("4: one final transcription with the whole clip and context words", c4.filter((c) => !c.partial).length === 1 && c4.find((c) => !c.partial).samples > 16000 * 2 && c4.find((c) => !c.partial).context > 5, JSON.stringify(c4));
const tel = (await clogs("stt-local")).at(-1);
check("4: stt-local telemetry without words", tel && tel.engine === "parakeet" && typeof tel.ms === "number" && tel.chars === "phone words four".length && !JSON.stringify(tel).includes("phone words"), JSON.stringify(tel));
await sleep(1500);

// 5. Hands-free, then an end phrase.
await ev("__fv.enterHandsFree('test').then(() => true, () => true)");
check("5: hands-free on", await waitFor("__fv.state.micOn && !__fv.state.standby", 8000));
await waitFor("!__fv.queue.isActive", 6000);
await mockStt({ resetLog: true });
await ev(`(__stt.text = "hands free phone words", __stt.partialText = "hands free", true)`);
await ev("(__stt.calls.length = 0, __fv.openSeg(), true)");
for (let i = 0; i < 12; i++) { await ev("__fv.segFrames(250, 0.95)"); await sleep(250); } // 3 s of speech, live
const partials5 = (await sttCalls()).filter((c) => c.partial).length;
check("5: live partials came from the phone (no audio)", partials5 >= 1 && (await sttLog()).every((e) => e.kind === "text"), JSON.stringify([partials5, await sttLog()]));
check("5: the live line shows the phone's partial", await ev(`/hands free/.test(document.getElementById("partialLine")?.textContent || "")`));
await ev("__fv.closeSeg()");
check("5: hands-free sent with the phone's words", await waitFor(bubbleDelivered("hands free phone words"), 8000));
check("5: no audio uploaded", (await sttLog()).every((e) => e.kind === "text"), JSON.stringify(await sttLog()));
await sleep(1500);
await ev(`(__stt.text = "Check the deploy, send it.", __stt.partialText = "Check the deploy, send it.", true)`);
const n5 = (await clogs("end-phrase-early")).length;
await ev("(__fv.openSeg(), __fv.segFrames(1500, 0.95), true)");
check("5: the end phrase (heard on the phone) ends the clip early", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "end-phrase-early").length > ${n5}`, 2500));
check("5: sent without the phrase", await waitFor(bubbleDelivered("Check the deploy"), 8000));
await sleep(500);
check("5: still no audio", (await sttLog()).every((e) => e.kind === "text"), JSON.stringify(await sttLog()));
await ev("__fv.leaveHandsFree ? __fv.leaveHandsFree('test') : true");
await sleep(1500);

// 6. Wake phrases from the phone.
const [tB] = await ev(`__fv.currentWakeTargets().filter((t) => t.id !== ${JSON.stringify(A)}).slice(0, 1)`);
await ev(`(__stt.text = ${JSON.stringify(`Hey ${tB.label}, how is it going`)}, true)`);
const w0 = (await clogs("wake")).length;
await hold();
check("6: \"Hey <name>\" from the phone wakes", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "wake").length > ${w0}`, 6000), JSON.stringify((await ev("(window.__clogData || []).slice(-8)")).map((e) => e.ev)));
await sleep(2500);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await setMode("apple");
await sleep(300);
// Apple writes his "Hey" as "Play": in Waiting for Hey that still wakes (bridge test_phone_stt);
// in a held press only a literal "Hey" switches (2026-12-05, b05bde13), so a held "Play <name>"
// is his words to the agent he is on. (This step expected a wake until 2026-12-08.)
await ev(`(__stt.text = ${JSON.stringify(`Play ${tB.label}, are you there`)}, true)`);
const w1 = (await clogs("wake")).length;
await hold();
check("6: a held \"Play <name>\" (Apple's) goes to the agent he is on", await waitFor(bubbleDelivered(`Play ${tB.label}, are you there`), 6000) && (await clogs("wake")).length === w1,
  JSON.stringify([(await clogs("wake")).length, w1, await ev("__fv.state.activeId")]));
await sleep(2500);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await setMode("parakeet");
await sleep(500);

// 7. Not ready: the Mac, said once.
await ev(`(__stt.engines.parakeet.state = "downloading", __stt.engines.parakeet.progress = 0.3, __stt.fire("engine", { engine: "parakeet", state: "downloading", progress: 0.3 }), true)`);
await mockStt({ text: "mac while downloading", resetLog: true });
const f0 = (await clogs("stt-local-fallback")).length;
await hold();
check("7: sent from the Mac's words", await waitFor(bubbleDelivered("mac while downloading"), 8000));
check("7: audio uploaded", (await sttLog()).some((e) => e.kind === "audio"));
check("7: the note was shown", /still downloading/.test(await ev(`document.getElementById("statusFlash")?.textContent || ""`)) || (await clogs("stt-local-fallback")).length > f0);
await sleep(4500);
await mockStt({ text: "mac again while downloading" });
await hold();
check("7: second clip also sent", await waitFor(bubbleDelivered("mac again while downloading"), 8000));
const flashes = await ev(`(window.__clogData || []).filter((e) => e.ev === "stt-local-fallback").length`);
check("7: fallback logged per clip", flashes - f0 === 2, String(flashes - f0));
check("7: note not repeated", !/still downloading/.test(await ev(`document.getElementById("statusFlash")?.hidden ? "" : (document.getElementById("statusFlash")?.textContent || "")`)));
await ev(`(__stt.engines.parakeet.state = "ready", __stt.fire("engine", { engine: "parakeet", state: "ready", progress: 1 }), true)`);
await sleep(1500);

// 8. The phone engine fails on a clip (as on his phone Nov 11, twice: Apple's recognizer limit).
await ev(`(__stt.fail = "EFAILED", __stt.failMsg = "Maximum number of recognizers reached", true)`);
await mockStt({ text: "mac after a phone failure", resetLog: true });
await hold();
check("8: words not lost (the Mac)", await waitFor(bubbleDelivered("mac after a phone failure"), 8000));
check("8: logged", (await clogs("stt-local-failed")).length >= 1);
await sleep(1500);
check("8: sent once, its audio uploaded once", (await saidAnywhere("mac after a phone failure")).length === 1 && (await sttLog()).filter((e) => e.kind === "audio" && !e.purpose).length === 1,
  JSON.stringify([await saidAnywhere("mac after a phone failure"), await sttLog()]));
await ev(`(__stt.fail = null, __stt.failMsg = null, true)`);

// 8b. The phone engine takes too long (Nov 11, once: "phone transcription timed out"). After
// 8 s the clip goes to the Mac; the phone's late answer is never sent too.
await ev(`(__stt.lateMs = 9500, __stt.lateText = "late phone words must not be sent", true)`);
await mockStt({ text: "mac after a phone timeout", resetLog: true });
const t8 = Date.now();
await hold();
check("8b: words not lost (the Mac, after the 8 s limit)", await waitFor(bubbleDelivered("mac after a phone timeout"), 15000));
const took8 = Date.now() - t8;
check("8b: the timeout is logged", (await clogs("stt-local-failed")).some((e) => /timed out/.test(e.err)), JSON.stringify(await clogs("stt-local-failed")));
await sleep(Math.max(0, 9500 + 3000 - took8)); // past the late answer
check("8b: sent once, the late phone words never", (await saidAnywhere("mac after a phone timeout")).length === 1 && (await saidAnywhere("late phone words")).length === 0,
  JSON.stringify([await saidAnywhere("mac after a phone timeout"), await saidAnywhere("late phone words"), await ev("__fv.state.activeId"), A]));
check("8b: its audio uploaded once", (await sttLog()).filter((e) => e.kind === "audio" && !e.purpose).length === 1, JSON.stringify(await sttLog()));
await ev(`(__stt.lateMs = 0, true)`);

// 8c. The phone hears nothing in a wake check (Waiting for Hey, the start of a clip): that
// clip's check goes to the Mac as audio, and the text path stays on for the next clip. Before:
// the empty text went up, the bridge answered 400, and the page sent audio for the rest of
// the day (Nov 11: stt-local-no-text-path 400, three times).
await waitFor("__fv.state.micOn && __fv.state.standby && !__fv.state.dict", 8000);
await ev(`(__stt.text = "", __stt.partialText = "", true)`);
await mockStt({ text: "nothing here", resetLog: true });
const np0 = (await clogs("stt-local-no-text-path")).length;
await ev("(__fv.openSeg(), __fv.segFrames(1500, 0.95), true)");
await sleep(400);
await ev("__fv.closeSeg()");
check("8c: the empty phone text was checked on the Mac (audio, purpose wake)", await waitFor(`(async () => (await (await fetch("/mock/stt-log")).json()).some((e) => e.kind === "audio" && e.purpose === "wake"))()`, 8000), JSON.stringify(await sttLog()));
check("8c: no empty text sent to the bridge", !(await sttLog()).some((e) => e.kind === "text" && e.purpose === "wake"), JSON.stringify(await sttLog()));
check("8c: the text path is not given up", (await clogs("stt-local-no-text-path")).length === np0);
await sleep(1500);
await ev(`(__stt.text = "phone words after an empty check", __stt.partialText = "phone words", true)`);
await mockStt({ text: "THE MAC SHOULD NOT HEAR THIS", resetLog: true });
await hold();
check("8c: the next clip still goes as text only", await waitFor(bubbleDelivered("phone words after an empty check"), 8000) && (await sttLog()).every((e) => e.kind === "text"), JSON.stringify(await sttLog()));
await sleep(1500);

// 8d. A short "Hey <name>" in Waiting for Hey that the detector drops as a misfire (under its
// 400 ms of speech) is still wake-checked. 2026-12-08 12:16 PM: three "Hey FitBot" ended this
// way, never checked and never logged; his working FitBot wakes measured 416 to 544 ms.
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await waitFor("__fv.state.micOn && __fv.state.standby && !__fv.state.dict", 8000);
await ev(`(__stt.text = ${JSON.stringify(`Hey ${tB.label}.`)}, __stt.partialText = "", true)`);
const m0 = (await clogs("wake")).length;
const ms0 = (await clogs("speech-misfire")).length;
await ev("(__fv.openSeg(), __fv.segFrames(352, 0.95), __fv.segFrames(1000, 0.1), true)");
await ev("(window.__fvNoVad = false, __fv.vad.cb.onMisfire(), window.__fvNoVad = true, true)"); // the detector's own misfire callback
check("8d: the misfire is logged and sent to the wake check", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "speech-misfire" && e.check === true && e.standby === true).length > ${ms0}`, 3000), JSON.stringify(await clogs("speech-misfire")));
check("8d: the short \"Hey <name>\" wakes", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "wake").length > ${m0}`, 6000), JSON.stringify((await ev("(window.__clogData || []).slice(-12)")).map((e) => e.ev)));
await sleep(2500);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
if (await ev("!!__fv.state.dict")) await ev("(__fv.tapAction('tap'), true)");
await waitFor("!__fv.state.dict", 8000);
// A click (under misfireMinMs) stays dropped: logged, not checked.
await waitFor("__fv.state.micOn && __fv.state.standby && !__fv.state.dict", 8000);
const ms1 = (await clogs("speech-misfire")).length;
const c1 = (await ev("(window.__clogData || []).filter((e) => e.ev === 'wake-check').length"));
await ev("(__fv.openSeg(), __fv.segFrames(128, 0.95), __fv.segFrames(1000, 0.1), window.__fvNoVad = false, __fv.vad.cb.onMisfire(), window.__fvNoVad = true, true)");
await sleep(1500);
check("8d: a click is logged, never checked", (await clogs("speech-misfire")).slice(ms1).some((e) => e.check === false) && (await ev("(window.__clogData || []).filter((e) => e.ev === 'wake-check').length")) === c1,
  JSON.stringify((await clogs("speech-misfire")).slice(ms1)));
await sleep(1000);

// 9. An older bridge without the text path.
await mockStt({ text: "audio for an old bridge", noTextPath: true, resetLog: true });
await ev(`(__stt.text = "phone words for an old bridge", true)`);
await hold();
check("9: words not lost (audio after the 422)", await waitFor(bubbleDelivered("audio for an old bridge"), 8000));
const log9 = await sttLog();
check("9: tried text, then audio", log9.some((e) => e.kind === "text") && log9.some((e) => e.kind === "audio"), JSON.stringify(log9));
await mockStt({ noTextPath: false, resetLog: true });
// The page remembers the old bridge until it reloads: reload for the next steps.
await boot();
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
check("9: after a reload the chosen engine is loaded again (no download)", await waitFor(`__stt.calls.some((c) => c.op === "prepare" && c.engine === "parakeet" && c.download === false)`, 4000), JSON.stringify(await ev("__stt.calls")));
// (the fake shell forgets on reload; it is "ready" in a real shell after a load)
await ev(`(__stt.engines.parakeet.state = "ready", __stt.fire("engine", { engine: "parakeet", state: "ready", progress: 1 }), true)`);

// 10. Compare mode.
await ev(`(localStorage.setItem("fleetvoice.sttCompare", "on"), __stt.text = "compare these words", true)`);
await mockStt({ text: "compare these words", resetLog: true });
await hold();
check("10: sent with the phone's words", await waitFor(bubbleDelivered("compare these words"), 8000));
check("10: compare logged, same, both timings, no words", await waitFor(`(window.__clogData || []).some((e) => e.ev === "stt-compare")`, 5000));
const cmp = (await clogs("stt-compare")).at(-1);
check("10: compare fields", cmp && cmp.same === true && typeof cmp.phoneMs === "number" && typeof cmp.macMs === "number" && !JSON.stringify(cmp).includes("compare these"), JSON.stringify(cmp));
const log10 = await sttLog();
check("10: one audio upload (the comparison) and the text", log10.filter((e) => e.kind === "audio").length === 1 && log10.some((e) => e.kind === "text"), JSON.stringify(log10));
await ev(`(localStorage.removeItem("fleetvoice.sttCompare"), true)`);
check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
await sleep(1500);

// 12. Guards (sttguard.js, Nov 12: "go ahead" arrived as [the owner's words, omitted]).
const dbgLog = async () => (await fetch(`${BASE}/mock/stt-debug-log`)).json();
const guards = () => clogs("stt-guard");
// 12a. The go-ahead hold: 1.5 s before he speaks, then 0.6 s of speech. The head goes (less
// 800 ms); six words from 0.6 s of speech is not plausible: the Mac's words are sent.
await ev(`(__stt.text = "We don't want to go ahead.", __stt.calls.length = 0, true)`);
await mockStt({ text: "Go ahead twelve.", resetLog: true });
const g0 = (await guards()).length;
await hold(1500, () => ev("__fv.segFrames(600, 0.95)"));
check("12a: the Mac's words are sent", await waitFor(bubbleDelivered("Go ahead twelve."), 8000));
await sleep(800);
check("12a: the phone's words never", (await saidAnywhere("We don't want")).length === 0);
const trim12 = (await clogs("head-trim")).at(-1);
check("12a: the head was trimmed, logged without words", trim12 && trim12.ms >= 500 && trim12.ms <= 2000, JSON.stringify(trim12));
const fin12 = (await sttCalls()).filter((c) => !c.partial).at(-1);
check("12a: the phone got the trimmed clip", fin12 && fin12.samples < 16000 * 2.2, JSON.stringify(fin12));
const g12 = (await guards()).slice(g0);
check("12a: stt-guard implausible, Mac used, its wait logged, no words", g12.length === 1 && g12[0].why === "implausible" && g12[0].used === "mac" && typeof g12[0].macMs === "number" && !JSON.stringify(g12[0]).includes("ahead"), JSON.stringify(g12));
check("12a: audio went to the Mac once, no phone text", (await sttLog()).filter((e) => e.kind === "audio").length === 1 && !(await sttLog()).some((e) => e.kind === "text" && !e.purpose), JSON.stringify(await sttLog()));
check("12a: the clip was kept with the phone's words, then the Mac's", await waitFor(`(async () => { const l = await (await fetch("/mock/stt-debug-log")).json(); return l.some((e) => e.file && e.meta.phone_text) && l.some((e) => !e.file && e.meta.mac_text === "Go ahead twelve."); })()`, 8000), JSON.stringify(await dbgLog()));
const kept12 = (await dbgLog()).find((e) => e.file);
check("12a: kept clip meta: engine, clip, voiced, trim, guard", kept12 && kept12.meta.engine === "parakeet" && kept12.meta.voiced_sec > 0 && kept12.meta.trim_ms > 0 && kept12.meta.guard === "implausible", JSON.stringify(kept12));
await sleep(1500);

// 12b. A short clip (under 2 s): the Mac checks it, its words win.
await ev(`(__stt.text = "phone short words", true)`);
await mockStt({ text: "mac short words", resetLog: true });
await hold(600);
check("12b: a short clip sends the Mac's words", await waitFor(bubbleDelivered("mac short words"), 8000));
check("12b: guard short", (await guards()).at(-1)?.why === "short", JSON.stringify((await guards()).at(-1)));
await sleep(1500);

// 12c. The Mac does not answer: the phone's words go (never lost).
await ev(`(__stt.text = "phone words while the mac is down", true)`);
await mockStt({ text: "unused", audioDown: true, resetLog: true });
const gf = (await clogs("stt-guard-failed")).length;
await hold(600);
check("12c: Mac down: the phone's words are sent", await waitFor(bubbleDelivered("phone words while the mac is down"), 10000));
check("12c: the failed check is logged", (await clogs("stt-guard-failed")).length === gf + 1);
await mockStt({ audioDown: false, resetLog: true });
await sleep(1500);

// 12d. A normal clip: no Mac check, only text; kept unless turned off in Settings.
await ev(`(__stt.text = "a normal phone message here", true)`);
const gn = (await guards()).length;
await hold();
check("12d: a normal clip goes as text only", await waitFor(bubbleDelivered("a normal phone message here"), 8000) && (await sttLog()).every((e) => e.kind === "text"), JSON.stringify(await sttLog()));
check("12d: no Mac check", (await guards()).length === gn);
check("12d: kept (on by default)", await waitFor(`(async () => (await (await fetch("/mock/stt-debug-log")).json()).some((e) => e.file && e.meta.phone_text === "a normal phone message here"))()`, 5000));
check("12d: the keep box is in Settings, on", await ev(`!document.getElementById("sttKeepRow").hidden && document.getElementById("sttKeep").checked`));
await ev(`(() => { const b = document.getElementById("sttKeep"); b.checked = false; b.dispatchEvent(new Event("change")); return true; })()`);
await mockStt({ resetLog: true });
await ev(`(__stt.text = "a message not kept", true)`);
await hold();
check("12d: sent", await waitFor(bubbleDelivered("a message not kept"), 8000));
await sleep(2500);
check("12d: turned off: nothing kept", !(await dbgLog()).some((e) => e.meta.phone_text === "a message not kept"), JSON.stringify(await dbgLog()));
await ev(`(localStorage.removeItem("fleetvoice.sttKeep"), true)`);
check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));

// 11. A shell without AgentSTT (the build on his phone today), with the setting saved.
await boot("&nostt=1");
check("11: no Transcription section", !(await ev(`!!document.getElementById("sttSection")`)));
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await mockStt({ text: "old shell words", resetLog: true });
await hold();
check("11: sent as before, audio", await waitFor(bubbleDelivered("old shell words"), 8000) && (await sttLog()).some((e) => e.kind === "audio"));

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
