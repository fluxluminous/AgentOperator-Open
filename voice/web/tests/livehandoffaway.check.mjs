// Headless check: a live handoff while the app is in the background (handoffs that
// ended no_answer must not happen). The page was hidden with
// its turn handed to the shell's background voice (BgVoice, faked here) for the operator's
// session; the handoff switched the page, but the opening, the guard's lines and the agent's
// reply all waited for the owner's return. Now the shell follows them (app.js bgFollow):
//  1. the page reports its handoff protocol (api/handoff?device=&proto=2)
//  2. a handoff switch while away: the shell is disarmed and armed again for the agent, the
//     opening its first sentence, the agent's replies spoken too (speakExternal), no thinking
//     sound; heard is posted at once (the bridge then never says it again)
//  3. a cold agent while away: armed with the thinking sound; its reply, reaching the page, is
//     the shell's to say (heard), nothing spoken by the page while away
//  4. dead air while away with the agent blocked on a permission prompt: the shell says
//     "<name> is waiting on a permission prompt."; at the end, the line goes with the shell as
//     it follows the owner back to the operator
// Real app.js in mock mode, muted.   node web/tests/livehandoffaway.check.mjs   (Chrome, node 22)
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

const PROFILE = mkdtempSync(join(tmpdir(), "handoffaway-"));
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

// The VoiceCore shell and BgVoice (as bgvoice.check.mjs), plus the bridge's handoff endpoints.
const FAKE = `(() => {
  try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}
  let vis = "visible";
  Object.defineProperty(Document.prototype, "visibilityState", { get: () => vis, configurable: true });
  Object.defineProperty(Document.prototype, "hidden", { get: () => vis !== "visible", configurable: true });
  window.__setVis = (v) => { vis = v; document.dispatchEvent(new Event("visibilitychange")); };
  const L = {}, calls = [];
  const F = (window.__fake = { calls, frames: false, fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  const ok = (v = {}) => Promise.resolve(v);
  const status = () => ({ running: F.frames, live: true, liveMinutes: 10, core: "voicecore" });
  window.Capacitor = { Plugins: { AgentAudio: {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    configure: () => ok({ core: "voicecore", idle: "pause", headset: "hfp", headsetActive: "hfp", hold: 0, guard: true, live: 10 }),
    conversation: () => ok(status()),
    captureStart: () => (F.frames = true, ok({ sampleRate: 16000, input: "MicrophoneBuiltIn" })),
    captureStop: () => (F.frames = false, ok()),
    restart: () => ok({ running: true }), resume: () => ok({ rebuilt: [] }), status: () => ok(status()),
    background: ({ keep }) => ok({ keep }), backlog: () => ok({ frames: [], more: false, dropped: 0 }),
    setOwner: () => ok(),
    load: () => ok({ duration: 1 }), play: () => ok({ duration: 1 }), pause: () => ok({ time: 0 }), stop: () => ok(),
    seek: () => ok(), setRate: () => ok(), setVolume: () => ok(), position: () => ok({ time: 0 }),
  } } };
  const B = (window.__bg = { arms: [], disarms: [], fwd: [] });
  window.Capacitor.Plugins.BgVoice = {
    arm: (p) => { B.arms.push(p); return ok({ armed: true }); },
    sentence: (e) => { B.fwd.push(e); return ok(); },
    disarm: (o) => { B.disarms.push(o); return ok({ spoken: [], finished: "page back" }); },
    status: () => ok({ armed: false, speakExternal: true, statusCues: true }),
  };
  window.fvNative = { capture: { native: true, version: 3, background: true, core: true } };
  const of = window.fetch.bind(window);
  const hc = (window.__hcalls = []);
  const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
  window.fetch = async (url, init) => {
    const u = String(url).replace(/^.*?(api\\/)/, "$1");
    const body = init?.body ? (() => { try { return JSON.parse(init.body); } catch { return null; } })() : null;
    if (/^api\\/(handoff|switch)/.test(u)) hc.push({ u, method: init?.method || "GET", body });
    if (u.split("?")[0] === "api/handoff") return json({ ok: true, on: true, proto: 2, active: window.__fv?.liveHandoffNow?.() || null });
    if (/^api\\/handoff\\//.test(u)) return json({ ok: true });
    if (/^api\\/switch\\/claim\\//.test(u)) return json({ ok: true });
    if (/^api\\/switch\\/pending/.test(u)) return json({ command: null });
    return of(url, init);
  };
})();`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads with the shell and BgVoice", await waitFor("!!window.__fv && __fv.vad.native === true && __fv.state.sessions.length > 3", 20000));
const ids = await ev("__fv.state.sessions.filter((s) => s.attachable !== false && (s.name || s.summary)).map((s) => s.session_id)");
const [A, B] = ids;
const nameOf = (sid) => ev(`(() => { const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(sid)}); return s.name || s.summary || ""; })()`);
const NA = await nameOf(A), NB = await nameOf(B);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(1500);
await ev("(__fv.state.quiet = false, true)");
const DEV = await ev("__fv.deviceId");
const inject = (e) => ev(`(__fv.onStreamEvent(${JSON.stringify(e)}, __fv.state.stream), true)`);
const calls = (re) => ev(`__hcalls.filter((c) => ${re}.test(c.u))`);
const SPY = `(() => { window.__enq = []; const q = __fv.queue; const o = q.enqueue.bind(q); q.enqueue = (t, opts, m) => (window.__enq.push({ t, vis: document.visibilityState }), o(t, opts, m)); return true; })()`;
await ev(SPY);

// 1. The page says which handoff protocol it speaks.
await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); // a visible page re-reads the handoff
check("1: reports proto 2 with its device", await waitFor(`__hcalls.some((c) => c.u.startsWith("api/handoff?") && c.u.includes("proto=2") && c.u.includes("device=" + encodeURIComponent(${JSON.stringify(DEV)})))`, 5000),
  JSON.stringify(await calls("/^api\\/handoff/")));

/** Away with a turn in flight for A: the shell is armed for A (as in the reported case). */
async function awayOnA() {
  await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
  await sleep(600);
  // the operator thinking about a reply (no mock reply: nothing else ever plays meanwhile)
  await ev(`(__fv.queue.flush?.(), __fv.startThinking(Date.now(), ${JSON.stringify(A)}), true)`);
  await waitFor("__fv.thinking.since > 0", 8000);
  await ev("(__bg.arms.length = 0, __bg.disarms.length = 0, __bg.fwd.length = 0, __setVis('hidden'), true)");
  return waitFor(`__bg.arms.length === 1 && __bg.arms[0].sid === ${JSON.stringify(A)}`, 4000);
}

// 2. The DesignBot case: a ready opening, the app in the background.
const OPENING = "DesignBot here. The poster drafts are ready. Which two posters go on the trail report page?";
check("2: away, the shell is armed for the operator", await awayOnA(), JSON.stringify(await ev("__bg.arms.map((a) => a.sid)")));
await ev("(__enq.length = 0, true)");
await inject({ type: "handoff", active: { id: "h1", to: { session_id: B, name: NB }, ret: { session_id: A, name: NA }, topic: "the posters", opening: OPENING } });
await inject({ type: "switch_session", id: "c1", session_id: B, device: DEV, by: "agent:operator", name: NB, machine: "", handoff: "h1", ttl_ms: 60000 });
check("2: switched while away", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 20000));
check("2: the shell follows him: disarmed, armed for the agent", await waitFor(`__bg.arms.length === 2 && __bg.arms[1].sid === ${JSON.stringify(B)}`, 5000),
  JSON.stringify({ arms: await ev("__bg.arms.map((a) => a.sid)"), d: await ev("__bg.disarms") }));
const arm = (await ev("__bg.arms[1]")) || {};
check("2: the opening is its first sentence", arm.items?.[0]?.text === OPENING && arm.items[0].turn === "handoff-h1", JSON.stringify(arm.items));
check("2: the agent's replies are spoken too (its fleet turns)", arm.speakExternal === true, JSON.stringify(arm));
check("2: no thinking sound over the opening", !arm.thinking && arm.awaiting === false);
check("2: in the agent's voice", arm.voice === (await ev(`__fv.voiceFor(${JSON.stringify(B)}).voice`)));
check("2: disarmed once, for the handoff", (await ev("__bg.disarms.map((d) => d.why)")).join() === "handoff");
check("2: heard posted at once", await waitFor(`__hcalls.some((c) => c.u === "api/handoff/heard" && c.body?.id === "h1" && c.body?.what === "opening")`, 3000));
check("2: no guard left running", (await ev("__fv.handoffArrivalNow()")) === null);
check("2: the page says nothing while away", (await ev("__enq.filter((x) => x.vis === 'hidden').length")) === 0, JSON.stringify(await ev("__enq")));
await ev("(__setVis('visible'), true)");
await sleep(1200);

// 3. A cold agent while away: thinking sound in the shell; its reply is the shell's to say.
await inject({ type: "handoff", active: null });
check("3: away again on the operator", await awayOnA());
await ev("(__enq.length = 0, true)");
await inject({ type: "handoff", active: { id: "h2", to: { session_id: B, name: NB }, ret: { session_id: A, name: NA }, topic: "the posters" } });
await inject({ type: "switch_session", id: "c2", session_id: B, device: DEV, by: "agent:operator", name: NB, machine: "", handoff: "h2", ttl_ms: 60000 });
check("3: the shell follows to the cold agent", await waitFor(`__bg.arms.length === 2 && __bg.arms[1].sid === ${JSON.stringify(B)}`, 20000));
const cold = (await ev("__bg.arms[1]")) || {};
check("3: waiting for it, with the thinking sound", cold.awaiting === true && typeof cold.thinking === "string" && cold.thinking.length > 1000 && cold.items.length === 0);
const REPLY = "DesignBot here. Which two posters go on the trail report page?";
await inject({ type: "turn_start", turn_id: "ext-r1", external: true, followup: true });
await inject({ type: "sentence", turn_id: "ext-r1", index: 0, text: REPLY, external: true });
check("3: its reply counts as heard (the shell, armed for it, says it)", await waitFor(`__hcalls.some((c) => c.u === "api/handoff/heard" && c.body?.id === "h2" && c.body?.what === "reply")`, 3000));
check("3: nothing spoken by the page while away", (await ev("__enq.filter((x) => x.vis === 'hidden').length")) === 0, JSON.stringify(await ev("__enq")));
await ev("(__setVis('visible'), true)");
await sleep(1200);

// 4. Dead air while away, the agent blocked on a permission prompt: the shell says so, and the
//    last line goes with the shell as it follows the owner back to the operator.
await inject({ type: "handoff", active: null });
check("4: away again on the operator", await awayOnA());
await ev(`(Object.assign(__fv.handoffGuard(), { nudge: 1500, giveUp: 4000 }), true)`);
// its roster row says it waits on a permission prompt (kept so across the list's reloads)
await ev(`(window.__blk = setInterval(() => { const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(B)}); if (s) s.state = "needs_attention"; }, 50), true)`);
await inject({ type: "handoff", active: { id: "h3", to: { session_id: B, name: NB }, ret: { session_id: A, name: NA }, topic: "the oven schedule" } });
await inject({ type: "switch_session", id: "c3", session_id: B, device: DEV, by: "agent:operator", name: NB, machine: "", handoff: "h3", ttl_ms: 60000 });
check("4: the shell follows to the blocked agent", await waitFor(`__bg.arms.length === 2 && __bg.arms[1].sid === ${JSON.stringify(B)}`, 20000));
const WAIT = `${NB} is waiting on a permission prompt.`;
check("4: the shell says it is waiting on a permission prompt", await waitFor(`__bg.arms.some((a) => a.sid === ${JSON.stringify(B)} && a.items[0]?.text === ${JSON.stringify(WAIT)})`, 6000),
  JSON.stringify(await ev("__bg.arms.map((a) => [a.sid.slice(0, 6), a.items.map((x) => x.text)])")));
const na = async () => calls("/^api\\/handoff\\/noanswer/");
check("4: then the bridge is asked to bring him back", await waitFor(`__hcalls.some((c) => c.u === "api/handoff/noanswer" && c.body?.id === "h3")`, 8000), JSON.stringify(await na()));
await inject({ type: "handoff", active: null });
await inject({ type: "switch_session", id: "c4", session_id: A, device: DEV, by: "agent:live-handoff", name: NA, machine: "", handoff: "h3", ttl_ms: 60000 });
const BACK = `${NB} is waiting on a permission prompt. Answer its card first.`;
check("4: the shell follows him back with that line first", await waitFor(`__bg.arms.at(-1).sid === ${JSON.stringify(A)} && __bg.arms.at(-1).items[0]?.text === ${JSON.stringify(BACK)}`, 8000),
  JSON.stringify(await ev("__bg.arms.map((a) => [a.sid.slice(0, 6), a.items.map((x) => x.text)])")));
check("4: the page said nothing while away", (await ev("__enq.filter((x) => x.vis === 'hidden').length")) === 0, JSON.stringify(await ev("__enq")));
await ev("(__setVis('visible'), true)");
await sleep(800);
check("4: back in front: disarmed", (await ev("__fv.state.bgArmed")) === false);

check("no page errors", errors.length === 0, errors.join(" | ").slice(0, 400));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
