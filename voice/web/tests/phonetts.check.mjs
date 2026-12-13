// Headless check: speech made on the phone (Settings > Voice, phonetts.js). The real app.js in
// mock mode with a faked AgentTTS (as NativeSpeaker.swift): it "synthesizes" every sentence to
// a short WAV and records what it was asked for. Playback is the page's own queue and audio
// element, so the one playback path is what is tested.
//  1. settings: the section exists only with AgentTTS; default "On the Mac"; two choices
//  2. On the Mac: sentences go to the bridge's /api/tts, AgentTTS is never asked
//  3. choosing "On this phone" downloads (only then), with progress, then Ready
//  4. On this phone: the same sentence strings, voice and speed go to the phone; nothing to
//     /api/tts; they play in order to the end; telemetry has no words
//  5. the clip cache: saying the same sentences again asks the phone for nothing; previous
//     sentence (scrub back) replays from the cache
//  6. pause holds mid-clip and resume goes on
//  7. speed: the session's speed reaches the phone's synthesis (as it reaches the bridge's)
//  8. a blended voice: the Mac, one plain line; a plain voice after it: the phone again
//  9. engine not ready: the Mac, one plain line, once
// 10. the engine fails on a sentence: the Mac speaks it, nothing is lost
// 11. reload in phone mode: loads without downloading
// 12. a shell without AgentTTS: no setting, the Mac as before
// Muted, no microphone, closes what it starts.
//   node web/tests/phonetts.check.mjs        (needs Chrome and node 22)
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { checkTemp, launchChrome } from "./harness.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 8660 + Math.floor(Math.random() * 50);
const DBG = 9910 + Math.floor(Math.random() * 50);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const profile = checkTemp("phonetts");
const mock = spawn("python3", [join(root, "dev/mock_server.py"), "--port", String(PORT)], { stdio: "ignore" });
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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

// The fake shell: AgentTTS only (the page's own <audio> plays the clips). ?notts: a shell
// without it (the build on his phone before this change).
const FAKE = `(() => {
  // The page only: injected scripts run in every frame, and the usage sheet's sandboxed frame
  // (index.html tokenPageFrame since Dec 9, no allow-same-origin) throws on sessionStorage.
  if (window !== window.top) return;
  if (location.search.includes("notts")) return;
  const L = {};
  const ok = (v = {}) => Promise.resolve(v);
  // A 24 kHz mono 16-bit WAV tone of sec seconds, base64 (what NativeSpeaker returns).
  const wav = (sec) => {
    const n = Math.round(24000 * sec), b = new Uint8Array(44 + 2 * n), v = new DataView(b.buffer);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i); };
    str(0, "RIFF"); v.setUint32(4, 36 + 2 * n, true); str(8, "WAVE"); str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
    v.setUint16(22, 1, true); v.setUint32(24, 24000, true); v.setUint32(28, 48000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, "data"); v.setUint32(40, 2 * n, true);
    for (let i = 0; i < n; i++) v.setInt16(44 + 2 * i, Math.round(Math.sin(i / 12) * 3000), true);
    let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const saved = (() => { try { return JSON.parse(sessionStorage.getItem("__ttsEngine") || "null"); } catch { return null; } })();
  const S = (window.__tts2 = { engine: saved || { state: "absent", progress: 0, sizeMB: 108, caution: false }, calls: [], fail: null, delayMs: 40, sec: 0.7, crashed: false,
    fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  const say = () => { try { sessionStorage.setItem("__ttsEngine", JSON.stringify(S.engine)); } catch {} S.fire("engine", { ...S.engine }); };
  S.set = (st) => { S.engine.state = st; say(); };
  window.Capacitor = { Plugins: { AgentTTS: {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    status: () => ok({ engine: { ...S.engine }, crashed: S.crashed, mode: "mac" }),
    configure: (o) => (S.calls.push({ op: "configure", ...o }), ok()),
    voices: (o) => (S.calls.push({ op: "voices", ...o }), ok()),
    prepare: ({ download, voices }) => {
      S.calls.push({ op: "prepare", download, voices });
      const e = S.engine;
      if (e.state === "absent" && download) {
        e.state = "downloading"; e.progress = 0; say();
        let k = 0;
        const t = setInterval(() => {
          k++; e.progress = k / 5; if (k >= 5) { clearInterval(t); e.state = "loading"; say(); setTimeout(() => { e.state = "ready"; say(); }, 150); } else say();
        }, 120);
      } else if (e.state === "downloaded") { e.state = "loading"; say(); setTimeout(() => { e.state = "ready"; say(); }, 150); }
      return ok({ engine: { ...e } });
    },
    synthesize: ({ text, voice, speed }) => {
      S.calls.push({ op: "synthesize", text, voice, speed, at: performance.now() });
      if (S.fail) return Promise.reject(Object.assign(new Error("engine failed"), { code: S.fail }));
      return new Promise((r) => setTimeout(() => r({ wav: wav(S.sec), ms: S.delayMs, sec: S.sec, voice }), S.delayMs));
    },
    unload: () => (S.calls.push({ op: "unload" }), ok()), remove: () => (S.engine.state = "absent", say(), ok()),
  } } };
  window.fvNative = { tts: { version: 1, engine: "kokoro" } };
  // A device that ran the app before (a fresh install would start on the phone, firstrun.js).
  try { if (!localStorage.getItem("fleetvoice.deviceId")) localStorage.setItem("fleetvoice.deviceId", "dev-check"); } catch {}
})();`;

const ttsLog = async () => (await fetch(`${BASE}/mock/tts-log`)).json();
const macTexts = async () => (await ttsLog()).map((x) => x.text);
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const calls = (op = "synthesize") => ev(`__tts2.calls.filter((c) => c.op === ${JSON.stringify(op)})`);
const flashText = () => ev(`document.getElementById("statusFlash")?.hidden ? "" : document.getElementById("statusFlash")?.textContent || ""`);
const setMode = (m) => ev(`(() => { const s = document.getElementById("ttsMode"); s.value = ${JSON.stringify(m)}; s.dispatchEvent(new Event("change")); return true; })()`);
const idle = (ms = 20000) => waitFor(`!__fv.queue.isActive`, ms);
let turnN = 0;
/** Speak sentences as one reply turn of the open session; resolves when the queue is idle again. */
const speak = async (texts, { wait = true } = {}) => {
  const turn = `turn-tts-${++turnN}`;
  await ev(`(${JSON.stringify(texts)}.forEach((t, k) => __fv.speak(t, __fv.state.activeId, { turn_id: ${JSON.stringify(turn)}, index: k, at: Date.now(), live: true })), true)`);
  if (wait) await idle();
  return turn;
};

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
const boot = async (q = "") => {
  await cdp("Page.navigate", { url: `${BASE}/?mock=1&ttscache=1${q}` });
  check(`page loads${q ? " (" + q.slice(1) + ")" : ""}`, await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 20000));
  await sleep(400);
  await ev("(__fv.state.quiet = false, __fv.state.talkMuted = false, true)");
  const [A] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 1).map((s) => s.session_id)");
  await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
  await sleep(600);
  await ev("(__fv.queue.flush(), true)");
  return A;
};
const A = await boot();
await ev(`(__fv.state.voiceBy[${JSON.stringify(A)}] = { voice: "af_heart", speed: 1 }, true)`);

// 1. Settings
check("1: a Voice section in Settings", await waitFor(`!!document.querySelector("#ttsSection #ttsMode")`, 5000));
const opts = await ev(`[...document.querySelectorAll("#ttsMode option")].map((o) => o.value + "=" + o.textContent)`);
check("1: two choices with plain labels", JSON.stringify(opts) === JSON.stringify(["mac=On the Mac", "phone=On this phone"]), JSON.stringify(opts));
check("1: a device that ran the app before: On the Mac, one help line", (await ev(`document.getElementById("ttsMode").value`)) === "mac" && /Mac/.test(await ev(`document.getElementById("ttsHelp").textContent`)));
check("1: heading says Voice", (await ev(`document.querySelector("#ttsSection h3").textContent`)) === "Voice");
check("1: placed in Hearing replies, after the System voice (Dec 12 regrouping)", await waitFor(`document.getElementById("ttsSection").parentNode?.id === "sgHearing" && document.getElementById("ttsSection").previousElementSibling?.id === "sysVoiceSection"`, 2000));
check("1: nothing prepared or downloaded at launch in Mac mode", (await calls("prepare")).length === 0);

// 2. On the Mac
await speak(["Mac sentence one is here.", "Mac sentence two is here."]);
const mac2 = await macTexts();
check("2: On the Mac: both sentences went to /api/tts", mac2.includes("Mac sentence one is here.") && mac2.includes("Mac sentence two is here."), JSON.stringify(mac2.slice(-4)));
check("2: the phone was never asked", (await calls()).length === 0);

// 3. Choose the phone
await setMode("phone");
check("3: choosing it downloads (download: true)", await waitFor(`__tts2.calls.some((c) => c.op === "prepare" && c.download === true)`, 3000));
check("3: progress is shown", await waitFor(`/Downloading \\d+%/.test(document.getElementById("ttsState").textContent)`, 3000), await ev(`document.getElementById("ttsState").textContent`));
check("3: then Ready", await waitFor(`/^Ready/.test(document.getElementById("ttsState").textContent)`, 5000), await ev(`document.getElementById("ttsState").textContent`));
check("3: the shell was told the mode (for the background voice)", (await calls("configure")).some((c) => c.mode === "phone"));
check("3: help line says what is downloaded and that blends stay on the Mac", /download/.test(await ev(`document.getElementById("ttsHelp").textContent`)) && /Blended voices still come from the Mac/.test(await ev(`document.getElementById("ttsHelp").textContent`)));

// 4. On this phone
const macBefore = (await macTexts()).length;
const S4 = ["Phone sentence one is private.", "Phone sentence two follows it.", "Phone sentence three ends it."];
await ev("(window.__played = [], window.__hl = [], true)");
await ev(`(window.__probe = setInterval(() => { const s = __fv.queue.started; if (s && __fv.queue.audible && __played.at(-1) !== s.text) __played.push(s.text);
  const m = document.querySelector("#transcript mark.speaking"); if (m && __hl.at(-1) !== m.textContent) __hl.push(m.textContent); }, 30), true)`);
await speak(S4);
const c4 = await calls();
check("4: the phone got the same three sentence strings, in order", JSON.stringify(c4.map((c) => c.text)) === JSON.stringify(S4), JSON.stringify(c4.map((c) => c.text)));
check("4: with the session's voice and speed", c4.every((c) => c.voice === "af_heart" && c.speed === 1), JSON.stringify(c4.map((c) => [c.voice, c.speed])));
check("4: nothing went to the Mac's /api/tts", (await macTexts()).length === macBefore, JSON.stringify((await macTexts()).slice(macBefore)));
const played = await ev("__played");
check("4: all three were really sounding, in order (the speaking indicator's signal)", JSON.stringify(played) === JSON.stringify(S4), JSON.stringify(played));
const tl = (await clogs("tts-local")).filter((e) => e.where === "phone");
check("4: tts-local {ms, chars, voice, cached} per sentence", tl.length === 3 && tl.every((e) => e.ms >= 0 && e.chars > 10 && e.voice === "af_heart" && e.cached === false), JSON.stringify(tl));
const fa = await clogs("tts-first-audio");
check("4: tts-first-audio logged for the first clip, from the phone", fa.some((e) => e.where === "phone" && e.ms >= 0), JSON.stringify(fa));
check("4: no words in the telemetry", !/private|follows it|ends it/.test(JSON.stringify(await ev("(window.__clogData || []).filter((e) => /^tts-/.test(e.ev))"))));

// 5. Cache and scrub
const n5 = (await calls()).length;
await speak(S4, { wait: false });
await waitFor(`__fv.queue.started?.text === ${JSON.stringify(S4[1])} && __fv.queue.audible`, 8000);
check("5: previous sentence (scrub back) works while speaking", await ev(`__fv.queue.replayPrevious()`));
check("5: the earlier sentence sounds again", await waitFor(`__fv.queue.started?.text === ${JSON.stringify(S4[0])} && __fv.queue.audible`, 5000));
await idle();
check("5: the clip cache served all of it: the phone was asked for nothing more", (await calls()).length === n5, `${(await calls()).length - n5} more`);
check("5: and the Mac for nothing", (await macTexts()).length === macBefore);

// 6. Pause and resume mid-clip
await ev("(__tts2.sec = 2.5, true)");
await speak(["A longer clip to pause in the middle of."], { wait: false });
await waitFor(`__fv.queue.audible && __fv.queue.audio.currentTime > 0.4`, 8000);
await ev("(__fv.queue.pause(), true)");
await sleep(200);
const t1 = await ev("__fv.queue.audio.currentTime");
await sleep(500);
const t2 = await ev("__fv.queue.audio.currentTime");
check("6: pause holds the position mid-sentence and it is not 'speaking'", Math.abs(t2 - t1) < 0.05 && !(await ev("__fv.queue.audible")), `${t1} ${t2}`);
await ev("(__fv.queue.resume(), true)");
check("6: resume goes on from there", await waitFor(`__fv.queue.audible && __fv.queue.audio.currentTime > ${t2 + 0.2}`, 4000));
await idle();
await ev("(__tts2.sec = 0.7, true)");

// 7. Speed
await ev(`(__fv.state.voiceBy[${JSON.stringify(A)}] = { voice: "am_liam", speed: 1.5 }, true)`);
await speak(["Faster in another voice now."]);
const c7 = (await calls()).at(-1);
// 1.5x is made at 1.25 and played at 1.2 (voicespeed.js: Kokoro blurs words above 1.25).
const r7 = await ev(`__fv.queue.audio ? Math.round(__fv.queue.audio.playbackRate * 100) / 100 : null`);
check("7: the session's voice and speed reach the phone's synthesis", c7.text === "Faster in another voice now." && c7.voice === "am_liam" && c7.speed === 1.25 && r7 === 1.2, JSON.stringify([c7, r7]));

// 8. A blended voice
await ev(`(__fv.state.voiceBy[${JSON.stringify(A)}] = { voice: "mix:af_heart=0.6,am_michael=0.4", speed: 1 }, true)`);
const n8 = (await calls()).length;
await speak(["Blended sentence one.", "Blended sentence two."], { wait: false });
check("8: a blended voice: one plain line", await waitFor(`/Blended voices still come from the Mac/.test(document.getElementById("statusFlash")?.textContent || "")`, 4000), await flashText());
await idle();
const mac8 = await ttsLog();
check("8: both sentences were made by the Mac in the blend", ["Blended sentence one.", "Blended sentence two."].every((t) => mac8.some((x) => x.text === t && String(x.voice).startsWith("mix:"))), JSON.stringify(mac8.slice(-3)));
check("8: the phone was not asked", (await calls()).length === n8);
check("8: logged per sentence, the note said once", (await clogs("tts-local-fallback")).filter((e) => e.why === "blend").length === 2);
await ev(`(__fv.state.voiceBy[${JSON.stringify(A)}] = { voice: "af_heart", speed: 1 }, true)`);
await speak(["Plain voice after the blend."]);
check("8: a plain voice afterwards comes from the phone again", (await calls()).at(-1).text === "Plain voice after the blend.");

// 9. Not ready
await sleep(4200); // the earlier note is gone
await ev(`(__tts2.set("downloading"), true)`);
const n9 = (await calls()).length;
await speak(["Not ready sentence one."], { wait: false });
check("9: not ready: one plain line", await waitFor(`/still downloading. Using the Mac/.test(document.getElementById("statusFlash")?.textContent || "")`, 4000), await flashText());
await idle();
await speak(["Not ready sentence two."]);
const mac9 = await macTexts();
check("9: the Mac made both", ["Not ready sentence one.", "Not ready sentence two."].every((t) => mac9.includes(t)), JSON.stringify(mac9.slice(-3)));
check("9: the phone was not asked", (await calls()).length === n9);
check("9: fallback logged per sentence with the reason", (await clogs("tts-local-fallback")).filter((e) => e.why === "downloading").length === 2);
await ev(`(__tts2.set("ready"), true)`);

// 10. The engine fails
await ev(`(__tts2.fail = "EFAILED", true)`);
await speak(["A sentence the phone fails on."]);
check("10: the Mac spoke the sentence the phone failed on", (await macTexts()).includes("A sentence the phone fails on."));
check("10: logged", (await clogs("tts-local-failed")).length === 1);
await ev(`(__tts2.fail = null, true)`);

// 11. Reload in phone mode (the model is on the phone, not loaded)
await ev(`(__tts2.set("downloaded"), true)`);
await boot();
check("11: after a reload the setting is still On this phone", (await ev(`document.getElementById("ttsMode").value`)) === "phone");
check("11: it loads without downloading", await waitFor(`__tts2.calls.some((c) => c.op === "prepare" && c.download === false)`, 4000) && !(await calls("prepare")).some((c) => c.download));
check("11: Ready again", await waitFor(`/^Ready/.test(document.getElementById("ttsState").textContent)`, 4000));
check("11: the delete button is offered only in Mac mode", await ev(`document.getElementById("ttsRemove").hidden === true`));
await speak(["After the reload it speaks."]);
check("11: speaks from the phone", (await calls()).some((c) => c.text === "After the reload it speaks."));

// 12. A shell without AgentTTS
await boot("&notts=1");
check("12: no Voice setting without the plugin", !(await ev(`!!document.getElementById("ttsSection")`)));
const m12 = (await macTexts()).length;
await speak(["Old shell sentence."]);
check("12: the Mac speaks as before (even with phone mode stored)", (await macTexts()).length === m12 + 1);
check("12: no tts-local lines for shells without it", (await clogs("tts-local")).length === 0);

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
ws.close();
cleanup();
process.exit(fails ? 1 : 0);
