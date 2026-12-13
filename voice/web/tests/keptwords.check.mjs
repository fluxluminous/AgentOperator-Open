// Headless check: a dictated (or typed) message is never lost (Casey, 2026-11-12: [the owner's words, omitted]
// ). The real app.js in mock mode, the iPhone shell faked
// (AgentAudio, AgentSTT as NativeTranscriber.swift), the network and IndexedDB faked per test:
//  1. the 13:25 incident: his message accepted, the Mac stalls, the page reconnects in the
//     background and redraws the history (fetched before the terminal had the message), the
//     message is delivered during that fetch: his bubble must still be there, once
//  2. words from the phone, the Mac not taking messages, the app sent to the background (iOS
//     aborts IndexedDB writes then), then killed: the words come back and go once
//  3. the Mac out of reach for transcription too (words only in the audio), app hidden, then
//     reloaded: the recording comes back and goes once the Mac is back
//  4. typed words, IndexedDB refusing writes, the Mac away, reload: back, sent once
//  5. a short outage (a bridge restart): no "not sent" line at all, delivered once
//  6. a long one: "Not sent yet: can't reach the Mac. Kept, will send by itself." with Put back
//     and Discard; Discard drops it for good, Put back fills the text field (never sent)
//  7. a recording waiting for transcription can be discarded too
//  8. a "Hey" message killed half way: the part heard so far goes, marked as cut, once
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/keptwords.check.mjs        (needs Chrome and node 22)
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
const only = (process.env.ONLY || "").split(",").filter(Boolean);
const run = (n) => !only.length || only.includes(String(n));

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("kw")}`,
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
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(150)) if (await ev(expr)) return true;
  return false;
};

// The fake shell, visibility, network and IndexedDB, installed before app.js runs (and on a reload).
const FAKE = `(() => {
  // The page only: injected scripts run in every frame, and the usage sheet's sandboxed frame
  // (index.html tokenPageFrame since Dec 9, no allow-same-origin) throws on sessionStorage.
  if (window !== window.top) return;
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
  const F = (window.__fake = { calls, frames: false, wanted: false, amp: 2000, fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  let seq = 0;
  const pcm = () => { const b = new Uint8Array(1024); for (let i = 0; i < 512; i++) { const v = Math.round((Math.random() - 0.5) * F.amp); b[2*i] = v & 255; b[2*i+1] = (v >> 8) & 255; } let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  setInterval(() => { if (F.frames) for (let k = 0; k < 3; k++) F.fire("frames", { pcm: pcm(), seq: ++seq, t: Date.now(), n: 512 }); }, 96);
  const ok = (v = {}) => Promise.resolve(v);
  const SL = {};
  const S = (window.__stt = { engines: { parakeet: { state: "absent", progress: 0 }, apple: { state: "ready", progress: 0 } },
    text: "words from the phone", delayMs: 60, fire: (n, d) => (SL[n] || []).forEach((f) => f(d)) });
  window.Capacitor = { Plugins: {
    AgentAudio: {
      addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
      captureStart: () => (calls.push("captureStart"), new Promise((r) => setTimeout(() => { F.frames = F.wanted = true; r({ sampleRate: 16000, input: "MicrophoneBuiltIn" }); }, 50))),
      captureStop: () => (F.frames = F.wanted = false, ok()),
      restart: () => (F.frames = true, ok({ running: true })), resume: () => ok({ rebuilt: [] }), status: () => ok({ running: F.frames }),
      // the shell keeps the engine in the background here (nativeKeepsCapture): nothing is cut
      setOwner: () => ok(), load: () => ok({ duration: 1 }), play: () => ok({ duration: 1 }), pause: () => ok({ time: 0 }), stop: () => ok(),
      seek: () => ok(), setRate: () => ok(), setVolume: () => ok(), position: () => ok({ time: 0 }),
    },
    AgentSTT: {
      addListener: (n, f) => ((SL[n] ||= []).push(f), ok()),
      status: () => ok({ engines: JSON.parse(JSON.stringify(S.engines)) }),
      prepare: () => ok({ engines: JSON.parse(JSON.stringify(S.engines)) }),
      transcribe: ({ uid, engine, partial }) => new Promise((r) => setTimeout(() => r({ uid, text: partial ? "" : S.text, engine, ms: 40, clipSec: 1, final: !partial }), partial ? 30 : S.delayMs)),
      unload: () => ok({}), remove: () => ok({}),
    },
  } };
  window.fvNative = { capture: { native: true }, stt: { version: 1, engines: ["parakeet", "apple"] } };
  // The network: down (no transcription, no sends) or sendDown (sends only), kept across a
  // reload (sessionStorage), as a Mac out of reach stays out of reach; the history can be held.
  const N = (window.__net = { down: sessionStorage.getItem("kw.down") === "1", sendDown: sessionStorage.getItem("kw.sendDown") === "1", holdT: false, tWait: [], seenLine: false });
  N.set = (k, v) => { N[k] = v; sessionStorage.setItem("kw." + k, v ? "1" : "0"); if (!v) window.dispatchEvent(new Event("online")); };
  N.releaseT = () => { N.holdT = false; N.tWait.splice(0).forEach((f) => f()); };
  const of = window.fetch.bind(window);
  window.fetch = async (url, init) => {
    const u = String(url);
    const stt = /api\\/stt/.test(u);
    const send = /api\\/sessions\\/[^/]+\\/send/.test(u);
    if ((stt && N.down) || (send && (N.down || N.sendDown))) throw new TypeError("Load failed");
    if (N.holdT && /api\\/sessions\\/[^/]+\\/transcript/.test(u)) {
      const r = await of(url, init); // the history as it is now...
      const body = await r.text();
      await new Promise((w) => N.tWait.push(w)); // ...arrives only later
      return new Response(body, { status: r.status, headers: { "content-type": "application/json" } });
    }
    return of(url, init);
  };
  // iOS aborts IndexedDB writes of a page in the background (client.log outbox-error, hidden).
  window.__idbFail = false;
  const tx = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (store, mode, ...rest) {
    const t = tx.call(this, store, mode, ...rest);
    if (mode === "readwrite" && window.__idbFail) queueMicrotask(() => { try { t.abort(); } catch {} });
    return t;
  };
})();`;

const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const sends = async () => (await fetch(`${BASE}/mock/sends`)).json();
const said = async (sid, needle) => (await (await fetch(`${BASE}/api/sessions/${sid}/transcript`)).json()).filter((m) => m.role === "user" && String(m.text).includes(needle)).map((m) => m.text);
const sttSays = (text) => mockPost("/mock/stt", { text });
const micPoint = () => ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const hold = async (ms = 1300) => {
  const p = await micPoint();
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
  await waitFor("__fv.state.hold?.confirmed", 3000);
  await sleep(ms);
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
};
const typeSend = (text) => ev(`(() => { document.getElementById("typeInput").value = ${JSON.stringify(text)}; document.getElementById("typeForm").requestSubmit(); return true; })()`);
const bubbles = (needle) => ev(`[...document.querySelectorAll("#transcript .msg.user")].filter((b) => b.textContent.includes(${JSON.stringify(needle)})).map((b) => ({ state: b.dataset.delivery || null, pending: b.classList.contains("pending"), line: b.querySelector(".dlv")?.textContent || "", put: !!b.querySelector(".dlv-put"), discard: !!b.querySelector(".dlv-discard") }))`);
const nBubbles = async (needle) => (await bubbles(needle)).length;
const delivered = (needle) => `[...document.querySelectorAll("#transcript .msg.user")].some((b) => b.textContent.includes(${JSON.stringify(needle)}) && b.dataset.delivery === "delivered")`;
const once = async (sid, needle) => {
  const s = (await sends()).filter((x) => String(x.text || "").includes(needle));
  return { typed: (await said(sid, needle)).length, posts: s.filter((x) => !x.duplicate && !x.refused).length, s };
};
const setMode = (m) => ev(`(() => { const s = document.getElementById("sttMode"); s.value = ${JSON.stringify(m)}; s.dispatchEvent(new Event("change")); return true; })()`);
const KEPT = "Not sent yet: can't reach the Mac. Kept, will send by itself.";

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0 });
let A, B;
const boot = async (first = false) => {
  if (first) await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
  check("page loads with the fake shell", await waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 1", 15000));
  check("the warm mic captures", await waitFor("__fake.frames && __fv.vad.running", 20000));
  await ev("(window.__fvNoVad = true, true)");
  if (A) await waitFor(`__fv.state.activeId === ${JSON.stringify(A)}`, 8000);
};
const reload = async () => {
  await cdp("Page.reload", { ignoreCache: false });
  await sleep(600);
  await boot();
};
await boot(true);
[A, B] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 2).map((s) => s.session_id)");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(500);

// 1. The 13:25 incident.
if (run(1)) {
  const W = "the words that vanished on reconnect";
  await mockPost("/mock/delivery", { deliver_ms: 600000 }); // accepted, not typed yet (the Mac stalled)
  await sttSays(W);
  await hold();
  check("1: accepted and waiting on the terminal", await waitFor(`(() => { const it = [...__fv.deliveries.items.values()].find((x) => (x.text || "").includes(${JSON.stringify(W)})); return it && it.posted && it.state === "queued"; })()`, 8000));
  await ev(`(__setVis("hidden"), __net.holdT = true, true)`);
  await ev(`(__fv.onStreamStatus("closed", { code: 1006, reason: "", wasClean: false }), __fv.onStreamStatus("open"), true)`);
  check("1: the reconnect asks for the history", await waitFor("__net.tWait.length > 0", 8000));
  await mockPost("/mock/delivery", { deliver_ms: 0 }); // the terminal takes it while the history is on its way
  check("1: delivered during the history load", await waitFor(`[...__fv.deliveries.items.values()].some((x) => (x.text || "").includes(${JSON.stringify(W)}) && x.state === "delivered")`, 8000));
  await ev("(__net.releaseT(), true)"); // the history from before: without the message
  await sleep(800);
  await ev(`(__setVis("visible"), true)`);
  await sleep(600);
  const b1 = await bubbles(W);
  check("1: his message is still on screen after the return, once", b1.length === 1, JSON.stringify(b1));
  check("1: with its delivered tick", b1[0]?.state === "delivered", JSON.stringify(b1));
  await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => __fv.selectSession(${JSON.stringify(A)})).then(() => true)`);
  await sleep(800);
  check("1: once the history has it: still one bubble", (await nBubbles(W)) === 1, JSON.stringify(await bubbles(W)));
  const o1 = await once(A, W);
  check("1: typed once", o1.typed === 1 && o1.posts === 1, JSON.stringify(o1));
  await sleep(2500);
}

// 2. Words from the phone, sends failing, hidden (IndexedDB refuses), killed.
if (run(2)) {
  const W = "phone words that must survive the background";
  await sttSays(W); // the Mac agrees if the guard asks it (sttguard.js macCheck)
  await setMode("apple");
  await ev(`(__stt.text = ${JSON.stringify(W)}, __stt.delayMs = 1500, __net.set("sendDown", true), true)`);
  await hold();
  await sleep(300);
  await ev(`(__idbFail = true, __setVis("hidden"), true)`); // he leaves the app while it is transcribed
  await sleep(4500); // transcribed, handed to the outbox, the send failing
  check("2: the send was tried and failed meanwhile", (await ev(`[...__fv.deliveries.items.values()].some((x) => (x.text || "").includes(${JSON.stringify(W)}) && x.state === "posting")`)) === true);
  await reload(); // iOS ends the app; the Mac is still not taking messages
  check("2: after the kill his words are back on screen", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].some((b) => b.textContent.includes(${JSON.stringify(W)}))`, 8000), JSON.stringify(await bubbles(W)));
  await ev(`(__net.set("sendDown", false), true)`);
  check("2: sent when the Mac is back", await waitFor(delivered(W), 25000), JSON.stringify(await bubbles(W)));
  await sleep(1500);
  const o2 = await once(A, W);
  check("2: typed once, one bubble", o2.typed === 1 && (await nBubbles(W)) === 1, JSON.stringify([o2, await bubbles(W)]));
  await ev(`(__stt.delayMs = 60, true)`);
  await setMode("mac");
  await sleep(2500);
}

// 3. The Mac out of reach for transcription too: only the audio, hidden, reloaded.
if (run(3)) {
  const W = "audio kept until the mac answers";
  await sttSays(W);
  await ev(`(__net.set("down", true), true)`);
  await hold();
  await sleep(1200);
  await ev(`(__setVis("hidden"), true)`);
  await sleep(1500);
  await reload();
  check("3: the recording is back after the reload", await waitFor(`!!document.querySelector("#transcript .msg.user.transcribing")`, 8000));
  await ev(`(__net.set("down", false), true)`);
  check("3: sent when the Mac is back", await waitFor(delivered(W), 30000), JSON.stringify(await bubbles(W)));
  await sleep(1500);
  const o3 = await once(A, W);
  check("3: typed once, one bubble", o3.typed === 1 && (await nBubbles(W)) === 1, JSON.stringify([o3, await bubbles(W)]));
  await sleep(2500);
}

// 4. Typed words, IndexedDB refusing, the Mac away, a reload.
if (run(4)) {
  const W = "typed words while the phone hid";
  await ev(`(__net.set("sendDown", true), __idbFail = true, true)`);
  await typeSend(W);
  await sleep(1500);
  await reload();
  check("4: the typed words are back after the reload", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].some((b) => b.textContent.includes(${JSON.stringify(W)}))`, 8000), JSON.stringify(await bubbles(W)));
  await ev(`(__net.set("sendDown", false), true)`);
  check("4: sent when the Mac is back", await waitFor(delivered(W), 25000), JSON.stringify(await bubbles(W)));
  await sleep(1500);
  const o4 = await once(A, W);
  check("4: typed once, one bubble", o4.typed === 1 && (await nBubbles(W)) === 1, JSON.stringify([o4, await bubbles(W)]));
  await sleep(2000);
}

// 5. A short outage (a bridge restart): quiet, then delivered.
if (run(5)) {
  const W = "through a short restart";
  await ev(`(__net.set("sendDown", true), true)`);
  await typeSend(W);
  let line = "";
  for (let t0 = Date.now(); Date.now() - t0 < 6000; await sleep(200)) line ||= (await bubbles(W))[0]?.line || "";
  await ev(`(__net.set("sendDown", false), true)`);
  check("5: no 'not sent' line during a short restart", line === "", line);
  check("5: delivered after it", await waitFor(delivered(W), 20000), JSON.stringify(await bubbles(W)));
  const o5 = await once(A, W);
  check("5: typed once", o5.typed === 1, JSON.stringify(o5));
  await sleep(2000);
}

// 6. A long outage: kept, said so, his choice to take it back or throw it away.
if (run(6)) {
  const W = "kept while the mac is away";
  await ev(`(__net.set("sendDown", true), true)`);
  await typeSend(W);
  check("6: says it is kept, with Put back and Discard", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].some((b) => b.textContent.includes(${JSON.stringify(W)}) && (b.querySelector(".dlv")?.textContent || "").startsWith(${JSON.stringify(KEPT)}) && b.querySelector(".dlv-put") && b.querySelector(".dlv-discard"))`, 25000), JSON.stringify(await bubbles(W)));
  await ev(`[...document.querySelectorAll("#transcript .msg.user")].find((b) => b.textContent.includes(${JSON.stringify(W)})).querySelector(".dlv-discard").click()`);
  await sleep(300);
  check("6: Discard: gone from the screen", (await nBubbles(W)) === 0, JSON.stringify(await bubbles(W)));
  const W2 = "put me back in the field";
  await typeSend(W2);
  check("6: the second one kept too", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].some((b) => b.textContent.includes(${JSON.stringify(W2)}) && b.querySelector(".dlv-put"))`, 25000), JSON.stringify(await bubbles(W2)));
  await ev(`[...document.querySelectorAll("#transcript .msg.user")].find((b) => b.textContent.includes(${JSON.stringify(W2)})).querySelector(".dlv-put").click()`);
  await sleep(300);
  check("6: Put back: in the text field, off the screen", (await ev(`document.getElementById("typeInput").value`)).includes(W2) && (await nBubbles(W2)) === 0, JSON.stringify([await ev(`document.getElementById("typeInput").value`), await bubbles(W2)]));
  await ev(`(document.getElementById("typeInput").value = "", true)`);
  await ev(`(__net.set("sendDown", false), true)`);
  await sleep(5000);
  check("6: neither is ever sent", (await once(A, W)).posts === 0 && (await once(A, W2)).posts === 0 && !(await said(A, W)).length && !(await said(A, W2)).length, JSON.stringify([await once(A, W), await once(A, W2)]));
  check("6: nothing left in the outbox for them", !(await ev(`__fv.outbox.all().then((r) => r.some((x) => /kept while the mac|put me back/.test(x.text || x.shown || "")))`)));
  await reload();
  await sleep(1500);
  check("6: and not back after a reload", (await nBubbles(W)) === 0 && (await nBubbles(W2)) === 0);
}

// 7. A recording waiting for transcription, discarded.
if (run(7)) {
  const W = "a recording he threw away";
  await sttSays(W);
  await ev(`(__net.set("down", true), true)`);
  await hold();
  check("7: kept, said so, with Discard", await waitFor(`[...document.querySelectorAll("#transcript .msg.user.transcribing")].some((b) => (b.querySelector(".dlv")?.textContent || "").startsWith(${JSON.stringify(KEPT)}) && b.querySelector(".dlv-discard"))`, 25000));
  await ev(`document.querySelector("#transcript .msg.user.transcribing .dlv-discard").click()`);
  await sleep(300);
  check("7: gone from the screen", !(await ev(`!!document.querySelector("#transcript .msg.user.transcribing")`)));
  await ev(`(__net.set("down", false), true)`);
  await sleep(17000); // past the longest retry wait
  check("7: never sent", (await once(A, W)).posts === 0 && !(await said(A, W)).length, JSON.stringify(await once(A, W)));
}

// 8. A "Hey" message killed half way: the part heard so far is sent, marked as cut.
if (run(8)) {
  const W = "the first half of a message";
  await ev("(__fv.wakeCfg.sendPauseSec = 60, __fv.enterStandby('test'), true)");
  await sleep(1200);
  const name = await ev("__fv.currentWakeTargets()[0]?.label");
  const sid8 = await ev("__fv.currentWakeTargets()[0]?.id");
  await sttSays(`Hey ${name}, ${W}`);
  await ev("__fv.inject(1.2, {}); true");
  check(`8: a "Hey" message is open with a part`, await waitFor(`!!__fv.state.dict && __fv.state.dict.parts.length > 0`, 10000), String(name));
  await sleep(500);
  await reload(); // killed before the pause sent it
  check("8: the part heard is sent after the kill, once", await waitFor(`fetch("/api/sessions/${sid8}/transcript").then((r) => r.json()).then((m) => m.filter((x) => x.role === "user" && String(x.text).includes(${JSON.stringify(W)})).length === 1)`, 30000), JSON.stringify(await said(sid8, W)));
  await sleep(2500);
  check("8: still once", (await said(sid8, W)).length === 1, JSON.stringify(await said(sid8, W)));
}

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
