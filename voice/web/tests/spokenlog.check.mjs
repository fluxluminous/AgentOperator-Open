// Headless check: the spoken log in the real app (spokenlog.js; Casey, Dec 10 about 12:30 PM:
// [the owner's words, omitted]). The real
// app.js, mock bridge, phone 390 px; the mock keeps the records on the page (window.__spoken).
//  1. the quick acknowledgement and a reply: queued with the words and the path, started, finished;
//  2. a line of the app's own (system voice): the same, kind system;
//  3. muted: refused, guard muted, with the words;
//  4. another session's reply: held, guard held-other-session;
//  5. a flush while a line sounds: cut, with why and the caller's path.
//   node web/tests/spokenlog.check.mjs   (needs Chrome and node 22)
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
const profile = checkTemp("sl");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
  "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) if (await ev(expr)) return true;
  return false;
};

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
const ids = await ev("__fv.state.sessions.filter((s) => s.attachable !== false && s.mode !== 'relay').map((s) => s.session_id)");
const A = ids[0];
const B = ids.find((x) => x !== A);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
check("a session is open", await waitFor("!!__fv.state.activeId && !!__fv.state.stream", 8000));
await sleep(1500);
await ev("(__fv.queue.flush(), __fv.state.quiet = false, __fv.state.talkMuted = false, window.__spoken = [], true)");

const stream = (o) => ev(`(__fv.onStreamEvent(${JSON.stringify(o)}, __fv.state.stream), true)`);
const recs = (filter) => ev(`(window.__spoken || []).filter(${filter})`);
const has = (filter, ms = 8000) => waitFor(`(window.__spoken || []).some(${filter})`, ms);

// 1) the quick acknowledgement and a reply.
await ev(`(__fv.addMessage("user", "check the vias", Date.now()), true)`);
await stream({ type: "turn_start", turn_id: "sl-1" });
await stream({ type: "fast_ack", text: "On it, checking.", for_turn: "sl-1", ms: 1500 });
await waitFor("!__fv.queue.isActive", 15000);
await stream({ type: "sentence", turn_id: "sl-1", index: 0, text: "The vias pass." });
check("1: the ack queued with its words and a path", await has(`(r) => r.stage === "queued" && r.kind === "ack" && r.text === "On it, checking." && r.path && r.said`));
check("1: the reply queued with its words, turn, index and session", await has(`(r) => r.stage === "queued" && r.kind === "reply" && r.text === "The vias pass." && r.turn === "sl-1" && r.index === 0 && r.sid === ${JSON.stringify(A)} && r.by === "app"`));
check("1: the reply started and finished (same id)", await has(`(r) => r.stage === "finished" && r.turn === "sl-1"`, 15000)
  && (await ev(`(() => { const s = window.__spoken; const q = s.find((r) => r.stage === "queued" && r.turn === "sl-1"); return s.some((r) => r.stage === "started" && r.said === q.said && r.text === "The vias pass.") && s.some((r) => r.stage === "finished" && r.said === q.said); })()`)));

// 2) a line of the app's own.
await ev(`(__fv.speakSystem("Hands-free on.", { force: true, system: true }), true)`);
check("2: a system line: queued, kind system, his action", await has(`(r) => r.stage === "queued" && r.text === "Hands-free on." && r.kind === "system" && r.by === "him"`));
await waitFor("!__fv.queue.isActive", 15000);

// 3) muted.
await ev("(__fv.state.talkMuted = true, true)");
await stream({ type: "sentence", turn_id: "sl-2", index: 0, text: "Muted words." });
check("3: muted: refused with the guard and the words", await has(`(r) => r.stage === "refused" && r.guard === "muted" && r.text === "Muted words."`));
await ev("(__fv.state.talkMuted = false, true)");

// 4) another session's reply.
if (B) {
  await ev(`(__fv.speak("Over there.", ${JSON.stringify(B)}, { turn_id: "sl-3", index: 0 }), true)`);
  check("4: another session's reply: held, guard held-other-session", await has(`(r) => r.stage === "held" && r.guard === "held-other-session" && r.text === "Over there." && r.sid === ${JSON.stringify(B)}`));
}

// 5) a flush while it sounds.
await ev(`(__fv.speak("A long line that gets cut.", ${JSON.stringify(A)}, { turn_id: "sl-4", index: 0, force: true }), true)`);
await waitFor(`(window.__spoken || []).some((r) => r.stage === "started" && r.turn === "sl-4") || __fv.queue.audible`, 15000);
await ev("(__fv.queue.flush('check'), true)");
check("5: cut (with seconds played) or dropped before it sounded, why flush:check", await has(`(r) => ((r.stage === "cut" && typeof r.sec === "number") || r.stage === "dropped") && r.turn === "sl-4" && r.end === "flush:check"`));

const all = await ev("window.__spoken || []");
if (process.env.SHOW) for (const r of all) console.log(JSON.stringify(r)); // SHOW=1: every record
check("no record carries a stack or more than 2000 characters of words", all.every((r) => String(r.text || "").length <= 2000 && !String(r.path || "").includes("@")), JSON.stringify(all.slice(0, 2)));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `SOME FAILED (${fails})` : "ALL PASS");
setTimeout(() => process.exit(fails ? 1 : 0), 200);
