// Headless check: three state sounds, one at a time (statesound.js; Casey, 2026-11-11: [the owner's words, omitted]
//
// ). The real app.js against the mock bridge; every
// loop start and stop and every cue is recorded in the page (Chrome is muted, nothing is heard):
//  1  thinking plays; press and hold: thinking stops within 150 ms, listening starts only once
//     the hold's capture is live
//  2  release, the terminal holds it 10 s: the sending ting-ting at 0.4 s and 4.9 s (the
//     sendcues schedule), thinking stays off meanwhile
//  3  delivered while the agent is still thinking: no chime after it, thinking comes back
//  4  a spoken reply: no loop while it plays
//  5  hands-free: listening from the start of an utterance to its end, none before it
//  6  listening sound off (fleetvoice.listenSound): a hold is silent, thinking still stops
//  7  across the whole scripted run (60 s or more): never two loops at once
// Closes what it starts.   node web/tests/threesounds.check.mjs   (needs Chrome and node 22)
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

setTimeout(() => { console.log(`FAIL timed out (${fails} failed before)`); process.exit(2); }, 300000); // never hang
const profile = checkTemp("s3");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
  "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch {} }, 0);
};
process.on("exit", () => { mock.kill(); chrome.kill(); try { rmSync(profile, { recursive: true, force: true }); } catch {} });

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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 600));
  return r.result?.result?.value;
};
const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) if (await ev(expr)) return true;
  return false;
};
const micPoint = () => ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const press = async () => { const p = await micPoint(); await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] }); };
const lift = () => cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
const sttSays = (text) => mockPost("/mock/stt", { text });
/** The mock agent's reply arrives a sentence at a time: wait for 3 s with nothing spoken. */
const replyDone = async (ms = 30000) => {
  const t0 = Date.now();
  for (let idle = 0; idle < 30 && Date.now() - t0 < ms; await sleep(100)) idle = (await ev("__fv.queue.isActive")) ? 0 : idle + 1;
};

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0 });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
const A = await ev("__fv.state.sessions.find((s) => s.attachable !== false && s.mode !== 'relay')?.session_id || __fv.state.sessions[0].session_id");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
check("a session is open", await waitFor("!!__fv.state.activeId && !!__fv.state.stream", 8000));
await sleep(1500);
await ev("(__fv.queue.flush(), true)");

// The recorder: every loop start/stop and cue, with what was true at that moment, and a 5 ms
// sampler of what is sounding (a stopped loop sounds until its fade ends; a ting-ting 230 ms).
await ev(`(() => {
  const c = __fv.cues, st = __fv.state;
  const R = (window.__s3 = { calls: [], on: { listening: false, thinking: false }, fadeEnd: {}, tickAt: -1, chimes: [], samples: 0, two: [], overSpeech: [], audibleSince: 0, pressAt: 0 });
  const now = () => performance.now();
  const wrap = (name, loop, onOff) => {
    const f = c[name].bind(c);
    c[name] = (...a) => {
      const h = st.hold;
      R.calls.push({ t: now(), call: name, arg: a[0], holdLive: Boolean(h && (h.viaVad || h.live)), confirmed: Boolean(h?.confirmed), micLive: Boolean(st.micOn && __fv.vad.running), cued: Boolean(st.seg?.cued), audible: __fv.queue.audible });
      if (onOff === "on") R.on[loop] = true;
      if (onOff === "off" && R.on[loop]) { R.on[loop] = false; R.fadeEnd[loop] = now() + (a[0] ?? (loop === "thinking" ? 300 : 80)); }
      return f(...a);
    };
  };
  wrap("startAmbient", "thinking", "on");
  wrap("stopAmbient", "thinking", "off");
  wrap("startListen", "listening", "on");
  wrap("stopListen", "listening", "off");
  const chime = c.chime.bind(c);
  c.chime = (n, o) => { R.calls.push({ t: now(), call: "chime", arg: n }); if (n === "sending") (R.tickAt = now()), R.chimes.push(Date.now()); return chime(n, o); };
  document.addEventListener("pointerdown", () => (R.pressAt = now()), true);
  R.sounding = () => {
    const t = now(), out = [];
    for (const k of ["listening", "thinking"]) if (R.on[k] || (R.fadeEnd[k] || -1) > t) out.push(k);
    if (t - R.tickAt < 230) out.push("sending");
    return out;
  };
  R.timer = setInterval(() => {
    R.samples++;
    const s = R.sounding();
    if (s.length > 1) R.two.push({ t: Math.round(now()), s });
    const aud = __fv.queue.audible;
    if (aud && !R.audibleSince) R.audibleSince = now();
    if (!aud) R.audibleSince = 0;
    const loops = Object.keys(R.on).filter((k) => R.on[k]).concat(now() - R.tickAt < 230 ? ["sending"] : []);
    if (aud && now() - R.audibleSince > 150 && loops.length) R.overSpeech.push({ t: Math.round(now()), loops });
  }, 5);
  return true; })()`);
const T0 = Date.now();
const calls = (since = 0) => ev(`__s3.calls.filter((x) => x.t >= ${since})`);
const pnow = () => ev("performance.now()");

// 1) thinking, then press and hold
await ev("(__fv.startThinking(), true)");
check("1: thinking plays", await waitFor("__s3.on.thinking", 3000));
// 2026-11-11: thinking is the listening pad pulsing ("tone"), listening the same pad steady
const r0 = await ev(`(async () => { const c = __fv.cues; await c._loadOne("listening"); await c._loadOne("tone");
  const pk = (x) => 20 * Math.log10(x.reduce((m, v) => Math.max(m, Math.abs(v)), 0));
  await new Promise((res) => setTimeout(res, 300));
  return { sound: c.sound, padSrc: c.pad?.src || "", toneBlob: c.blobs["tone@" + c.levelDb] || "", lenL: c.raw.listening.samples.length / c.raw.listening.rate, lenT: c.raw.tone.samples.length / c.raw.tone.rate, peakL: pk(c.raw.listening.samples) + 20 * Math.log10(c.gain("chime", "listening")), peakT: pk(c.raw.tone.samples) + 20 * Math.log10(c.gain("ambient")) }; })()`);
check("1: the thinking loop is the pulsing pad", r0.sound === "tone" && r0.toneBlob && r0.padSrc === r0.toneBlob, JSON.stringify(r0));
check("1: listening is the 24 s pad at -44 dBFS peak, thinking the same 24 s pad pulsing at -45", Math.abs(r0.lenL - 24) < 0.01 && Math.abs(r0.lenT - 24) < 0.01 && Math.abs(r0.peakL + 44) < 0.3 && Math.abs(r0.peakT + 45) < 0.3, JSON.stringify(r0));
await sleep(2000);
// A wait that is not a prompt (his unsent text in the terminal): since F-080 (fd9f683d, Dec 6) a
// "menu" hold is a prompt in his way, announced with the needs knock instead of the ting-ting.
await mockPost("/mock/delivery", { hold: "unsent_text", deliver_ms: 0 });
await sttSays("first message from a hold");
await press();
check("1: the press stops thinking", await waitFor("!__s3.on.thinking", 1000));
let r = await ev("({ press: __s3.pressAt, stop: __s3.calls.find((x) => x.call === 'stopAmbient' && x.t >= __s3.pressAt) })");
check("1: thinking stops within 150 ms of the press", r.stop && r.stop.t - r.press < 150 && r.stop.arg <= 150, JSON.stringify(r));
check("1: listening starts", await waitFor("__s3.on.listening", 4000));
r = await ev("__s3.calls.find((x) => x.call === 'startListen' && x.t >= __s3.pressAt)");
check("1: ...only with the hold confirmed and its capture live", r && r.holdLive && r.confirmed, JSON.stringify(r));
check("1: ...not before 250 ms (a tap never sounds like listening)", r && r.t - (await ev("__s3.pressAt")) >= 240, JSON.stringify(r));
await sleep(2000);
check("1: still listening, thinking still off", await ev("__s3.on.listening && !__s3.on.thinking"));
r = await ev(`({ src: __fv.cues.listen?.src || "", blob: __fv.cues.blobs["listening@" + __fv.cues.levelDb] || "", paused: __fv.cues.listen?.paused })`);
check("1: the listening loop plays the pad blob", r.blob && r.src === r.blob, JSON.stringify(r));

// 2) release: the sending ting-ting while the terminal holds it for 10 s
const tRel = await pnow();
await lift();
check("2: listening stops on release", await waitFor("!__s3.on.listening", 1000));
check("2: the send is in flight", await waitFor("__fv.sendSound.due", 5000));
const sendT0 = await ev("__fv.sendSound.t0");
await waitFor(`Date.now() > ${sendT0} + 10000`, 12000);
r = await calls(tRel);
check("2: thinking stays off while sending", !r.some((x) => x.call === "startAmbient") && !(await ev("__s3.on.thinking")), JSON.stringify(r.filter((x) => x.call !== "chime")));
const at = (await ev(`__s3.chimes.filter((t) => t >= ${sendT0})`)).map((t) => t - sendT0);
check("2: the ting-ting at the schedule: 0.4 s and 4.9 s, nothing else in 10 s", at.length === 2 && at[0] >= 400 && at[0] < 700 && at[1] >= 4900 && at[1] < 5200, JSON.stringify(at));

// 3) delivered while the agent is thinking: thinking comes back (the reply may follow)
const tDlv = await pnow();
await mockPost("/mock/delivery/release");
check("3: delivered", await waitFor("!__fv.sendSound.due", 6000));
check("3: thinking comes back", await waitFor(`__s3.calls.some((x) => x.call === 'startAmbient' && x.t > ${tDlv})`, 3000));
r = await ev(`({ dlv: __s3.calls.find((x) => x.call === 'startAmbient' && x.t > ${tDlv}), ticks: __s3.calls.filter((x) => x.call === 'chime' && x.arg === 'sending' && x.t > ${tDlv} + 100).length })`);
check("3: no tick after it was delivered", r.ticks === 0, JSON.stringify(r));

// 4) the mock agent's reply is spoken: nothing under it
await waitFor("__fv.queue.audible", 10000);
await waitFor("!__fv.queue.isActive", 20000);
check("4: no loop while a reply is spoken", (await ev("__s3.overSpeech.length")) === 0, JSON.stringify(await ev("__s3.overSpeech.slice(0, 3)")));
await ev("(__fv.stopThinking('dev'), __fv.queue.flush(), true)");

// 5) hands-free: listening from the start of an utterance to its end
await ev("__fv.enterHandsFree('test').then(() => true, () => true)");
check("5: hands-free listening", await waitFor("__fv.state.micOn && __fv.vad.running && !__fv.state.standby", 20000));
await waitFor("!__fv.queue.isActive", 10000); // "Hands-free on."
await sleep(500);
await ev("(__fv.startThinking(), true)");
check("5: thinking plays while idle in hands-free", await waitFor("__s3.on.thinking && !__s3.on.listening", 3000));
await sleep(1500);
check("5: an idle hands-free is silent of listening", !(await ev("__s3.on.listening")));
await sttSays("a hands free sentence");
await ev("(__fv.openSeg(), __fv.vad.cb.onSpeechRealStart(), true)");
check("5: utterance: listening starts, thinking stops", await waitFor("__s3.on.listening && !__s3.on.thinking", 1000));
r = await ev("__s3.calls.filter((x) => x.call === 'startListen').pop()");
check("5: ...with the mic live and the utterance begun", r && r.micLive && r.cued, JSON.stringify(r));
await ev("__fv.segFrames(1500)");
const tEnd = await pnow();
await ev("(__fv.closeSeg(), true)");
check("5: the end of the utterance stops listening", await waitFor("!__s3.on.listening", 500));
check("5: thinking comes back afterwards", await waitFor(`__s3.calls.some((x) => x.call === 'startAmbient' && x.t > ${tEnd})`, 6000));
await waitFor("!__fv.queue.isActive && !__fv.sendSound.due", 20000);
await ev("(__fv.queue.flush(), true)");
await ev("__fv.voiceOff ? Promise.resolve(__fv.voiceOff('dev')).then(() => true) : true");
await sleep(1000);

// 6) listening sound off: a hold is silent, thinking still stops
await replyDone(); // the hands-free message's reply
await ev(`(localStorage.setItem("fleetvoice.listenSound", "false"), __fv.stopThinking("dev"), __fv.startThinking(), true)`);
check("6: thinking plays", await waitFor("__s3.on.thinking", 3000), JSON.stringify(await ev("({ in: __fv.stateSound.inputs, cur: __fv.stateSound.current, want: __fv.stateSound.want, hold: !!__fv.state.hold, q: [__fv.queue.playing?.text, ...__fv.queue.items.map((x) => x.text)], meta: __fv.queue.playing?.meta })")));
const t6 = await pnow();
await sttSays("a hold with the listening sound off");
await press();
check("6: the press stops thinking", await waitFor("!__s3.on.thinking", 1000));
check("6: it is a live hold", await waitFor("__fv.state.hold?.confirmed && (__fv.state.hold.viaVad || __fv.state.hold.live)", 4000));
await sleep(1500);
check("6: no listening sound", !(await calls(t6)).some((x) => x.call === "startListen"));
check("6: and nothing else under the hold", (await ev("__s3.sounding().length")) === 0);
await lift();
await ev(`(localStorage.removeItem("fleetvoice.listenSound"), true)`);

// 6b) the route (cueplan.js, 2026-11-30): on the phone's speaker the thinking loop is louder and a
// hold plays no listening loop; on AirPods in driving mode both loops are louder.
await waitFor("!__fv.queue.isActive && !__fv.sendSound.due", 20000);
await replyDone();
await ev(`(__fv.routeWatch.route = { type: "audioRoute", outputs: ["Speaker"] }, __fv.stopThinking("dev"), __fv.startThinking(), true)`);
check("6b: speaker: thinking plays", await waitFor("__s3.on.thinking", 3000));
check("6b: speaker: the thinking loop is the +6 dB blob", await waitFor(`__fv.cues.pad?.src && __fv.cues.pad.src === __fv.cues.blobs["tone@" + __fv.cues.levelDb + "+6"]`, 2000),
  JSON.stringify(await ev(`({ louder: __fv.cues.louder, keys: Object.keys(__fv.cues.blobs) })`)));
const t6b = await pnow();
await sttSays("a hold on the phone speaker");
await press();
check("6b: speaker: it is a live hold", await waitFor("__fv.state.hold?.confirmed && (__fv.state.hold.viaVad || __fv.state.hold.live)", 4000));
await sleep(1500);
check("6b: speaker: no listening sound", !(await calls(t6b)).some((x) => x.call === "startListen"));
check("6b: speaker: nothing else under the hold", (await ev("__s3.sounding().length")) === 0);
await lift();
await waitFor("!__fv.queue.isActive && !__fv.sendSound.due", 20000);
await replyDone();
await ev(`(__fv.routeWatch.route = { type: "audioRoute", outputs: ["BluetoothHFP:AirPods"] }, __fv.state.driving = true, true)`);
const t6c = await pnow();
await sttSays("a hold on AirPods while driving");
await press();
check("6b: AirPods driving: the listening loop plays", await waitFor(`__s3.calls.some((x) => x.call === "startListen" && x.t > ${t6c})`, 4000));
check("6b: AirPods driving: at +6 dB", await waitFor(`__fv.cues.listen?.src && __fv.cues.listen.src === __fv.cues.blobs["listening@" + __fv.cues.levelDb + "+6"]`, 2000),
  JSON.stringify(await ev(`({ louder: __fv.cues.louder, keys: Object.keys(__fv.cues.blobs) })`)));
await lift();
await ev(`(__fv.routeWatch.route = null, __fv.state.driving = false, true)`);
check("6b: no route, not driving: back to the plain level", await waitFor(`__fv.cues.louder.thinking === 0 && __fv.cues.louder.listening === 0`, 2000));

// 7) fill the run to at least 60 s, then the verdict over all of it
await waitFor("!__fv.queue.isActive && !__fv.sendSound.due", 20000);
while (Date.now() - T0 < 60000) {
  await ev("(__fv.startThinking(), true)");
  await sleep(1500);
  await press();
  await sleep(900);
  await lift();
  await sleep(1200);
}
await waitFor("!__fv.queue.isActive", 20000);
r = await ev("({ samples: __s3.samples, two: __s3.two.slice(0, 5), nTwo: __s3.two.length, over: __s3.overSpeech.length, starts: __s3.calls.filter((x) => /^start/.test(x.call)).length })");
check(`7: ${Math.round((Date.now() - T0) / 1000)} s scripted: never two loops at once`, r.nTwo === 0 && r.samples > 2000, JSON.stringify(r));
check("7: no loop over a spoken reply", r.over === 0, JSON.stringify(r));
check("7: the listening pad never overlapped the thinking tone", !(await ev("__s3.two.some((x) => x.s.includes('listening') && x.s.includes('thinking'))")));
check("7: every listening start had its capture live", (await ev("__s3.calls.filter((x) => x.call === 'startListen').every((x) => x.holdLive || (x.micLive && x.cued))")));
await ev("(clearInterval(__s3.timer), __fv.stopThinking('dev'), true)");

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `SOME FAILED (${fails})` : "ALL PASS");
cleanup();
setTimeout(() => process.exit(fails ? 1 : 0), 200);
