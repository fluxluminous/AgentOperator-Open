// Headless check: the thinking sound resumes after a headline (Dec 6, 2026; Casey, about 1:20 AM:
// "Yes to both."). After the agent's early line is spoken while its turn still runs, the same
// thinking sound comes back until the real answer is spoken or the turn ends; no change when the
// turn ended with that line. The real app.js against the mock bridge.
// Closes what it starts.   node web/tests/thinkingresume.check.mjs   (needs Chrome and node 22)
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
const profile = checkTemp("tr");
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
await ev("(__fv.queue.flush(), __fv.state.quiet = false, __fv.state.talkMuted = false, true)");

const stream = (o) => ev(`(__fv.state.stream.onEvent(${JSON.stringify(o)}), true)`);
const logs = () => ev("(window.__clogData || []).filter((x) => /^thinking-/.test(x.ev))");
const cur = () => ev("__fv.stateSound.current");

// 1) A headline: the first sentence of his answer plays while its turn still runs. The loop
//    yields to it (never over the speech), comes back after it, and stops for good at the end.
await ev("(window.__clogData = [], __fv.startThinking(Date.now()), true)");
check("1: thinking plays after his send", await waitFor("__fv.stateSound.current === 'thinking'", 3000), String(await cur()));
await stream({ type: "turn_start", turn_id: "h1" });
await stream({ type: "sentence", turn_id: "h1", index: 0, text: "On it, checking the build logs now." });
check("1: the headline plays", await waitFor("!!__fv.queue.audible", 8000));
check("1: the loop yields while it is spoken", (await cur()) !== "thinking", String(await cur()));
let L = await logs();
check("1: logged thinking-yield, not a stop", L.some((x) => x.ev === "thinking-yield" && x.turn === "h1") && !L.some((x) => x.ev === "thinking-stop"), JSON.stringify(L));
check("1: still waiting for the answer", (await ev("__fv.thinking.since")) > 0);
await waitFor("!__fv.queue.isActive", 15000);
check("1: the same thinking sound comes back after the headline", await waitFor("__fv.stateSound.current === 'thinking'", 3000), String(await cur()));
await stream({ type: "tool", turn_id: "h1", name: "Bash" });
await sleep(300);
check("1: it keeps playing while the agent works", (await cur()) === "thinking");
// The real answer: its sentences pause it again; the turn ends while they play.
await stream({ type: "sentence", turn_id: "h1", index: 1, text: "The build failed on one missing import." });
check("1: the answer plays", await waitFor("!!__fv.queue.audible", 8000));
check("1: not over the answer", (await cur()) !== "thinking");
await stream({ type: "sentence", turn_id: "h1", index: 2, text: "I fixed it and the build is green." });
await stream({ type: "turn_end", turn_id: "h1", text: "On it, checking the build logs now.\n\nThe build failed on one missing import. I fixed it and the build is green." });
await waitFor("__fv.thinking.since === 0", 15000);
L = await logs();
check("1: the wait ends at the answer (spoken after the end, or answered)", L.some((x) => x.ev === "thinking-stop" && (x.why === "spoken" || x.why === "answered")), JSON.stringify(L));
await waitFor("!__fv.queue.isActive", 15000);
await sleep(800);
check("1: it never comes back after the final reply", (await cur()) !== "thinking" && (await ev("__fv.thinking.since")) === 0, String(await cur()));

// 2) No change when the turn ends with its one line: the line's start ends the wait, no yield.
await ev("(window.__clogData = [], __fv.startThinking(Date.now()), true)");
check("2: thinking plays", await waitFor("__fv.stateSound.current === 'thinking'", 3000));
await stream({ type: "turn_start", turn_id: "h2" });
await stream({ type: "sentence", turn_id: "h2", index: 0, text: "Yes, it is deployed." });
await stream({ type: "turn_end", turn_id: "h2", text: "Yes, it is deployed." });
await waitFor("__fv.thinking.since === 0", 8000);
L = await logs();
check("2: stopped as before (spoken), never yielded", L.some((x) => x.ev === "thinking-stop" && x.why === "spoken") && !L.some((x) => x.ev === "thinking-yield"), JSON.stringify(L));
await waitFor("!__fv.queue.isActive", 15000);
await sleep(800);
check("2: silent afterwards", (await cur()) !== "thinking");

// 3) The headline ended the turn only after it began playing: the end stops it (answered).
await ev("(window.__clogData = [], __fv.startThinking(Date.now()), true)");
await waitFor("__fv.stateSound.current === 'thinking'", 3000);
await stream({ type: "turn_start", turn_id: "h3" });
await stream({ type: "sentence", turn_id: "h3", index: 0, text: "Done, the report is in your folder now." });
await waitFor("!!__fv.queue.audible", 8000);
await stream({ type: "turn_end", turn_id: "h3", text: "Done, the report is in your folder now." });
L = await logs();
check("3: a late end stops it at once (answered)", L.some((x) => x.ev === "thinking-stop" && x.why === "answered"), JSON.stringify(L));
await waitFor("!__fv.queue.isActive", 15000);
await sleep(800);
check("3: silent after the line", (await cur()) !== "thinking");

// 4) Muted (the reply mute): the loop never plays, as before; the headline does not change that.
await ev("(window.__clogData = [], __fv.state.talkMuted = true, __fv.startThinking(Date.now()), __fv.syncSound(), true)");
await sleep(700);
check("4: muted: no loop", (await cur()) !== "thinking", String(await cur()));
await ev("(__fv.state.talkMuted = false, __fv.stopThinking('dev'), __fv.syncSound(), true)");

// 5) Dec 17, 1:15 PM fault: his answer ended with none of it queued to play (kept for later, or a
//    turn he had cut). The agent is idle: the thinking sound stops at the end, never runs on.
await ev("(window.__clogData = [], __fv.startThinking(Date.now()), true)");
check("5: thinking plays after his send", await waitFor("__fv.stateSound.current === 'thinking'", 3000), String(await cur()));
await stream({ type: "turn_start", turn_id: "h5" });
await ev("(__fv.state.mutedTurns.add('h5'), true)");
await stream({ type: "sentence", turn_id: "h5", index: 0, text: "All three builds are green now." });
await stream({ type: "turn_end", turn_id: "h5", text: "All three builds are green now." });
L = await logs();
check("5: the end of an unplayed answer stops it (ended)", L.some((x) => x.ev === "thinking-stop" && x.why === "ended") && (await ev("__fv.thinking.since")) === 0, JSON.stringify(L));
await sleep(800);
check("5: silent while the agent is idle", (await cur()) !== "thinking", String(await cur()));
await ev("(__fv.state.mutedTurns.delete('h5'), true)");

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `SOME FAILED (${fails})` : "ALL PASS");
cleanup();
setTimeout(() => process.exit(fails ? 1 : 0), 200);
