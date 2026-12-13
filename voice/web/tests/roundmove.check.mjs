// Headless check: after his response at a stop, Lightning round's own move goes where his next goes:
// the round's queue, else the loops the bolt counts (Casey, Dec 6, 2026, 10:25 PM: [the owner's words, omitted]
// ).
// His log: the bolt said 15 (agents with open loops on him), the round's queue held 0 (every loop
// held by the flood guard), so after his send and the agent's answer the move said "empty" and he
// pressed next himself; e8bbf5fb had fixed only the button and his own next (rapidNextQueue).
// The real app.js against the mock bridge, round on, 0 replies waiting, 3 loop agents (no due date,
// the flood guard's batch done):
//  1. on his own visit with nothing sent: he stays (his choice, until he responds)
//  2. his log's path: he sends there (his commit window from an earlier send spent), the agent's
//     answer arrives and is heard to its end, then the round moves him to the first loop agent
//  3. he answers that loop: his committed send moves him on to the next loop agent
//   node web/tests/roundmove.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("rm")}`,
  "--mute-audio", "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => { mock.kill(); chrome.kill(); });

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
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(150)) if (await ev(expr)) return true;
  return false;
};
const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const ttsLog = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
const active = () => ev("__fv.state.activeId");
const last = () => ev("JSON.stringify(__fv.rapidNow().last)");

const A = "11111111-aaaa-4bbb-8ccc-000000000001";
const L = ["L1", "L2", "L3"].map((n, i) => ({ sid: `99999999-aaaa-4bbb-8ccc-00000000000${i + 1}`, name: `LoopBot${i + 1}` }));
for (const l of L) await mockPost("/mock/session", { session_id: l.sid, name: l.name, machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam" });
// One loop each, no due date; LoopBot2's is the oldest, then LoopBot1's: the round's order.
const since = ["2026-11-20", "2026-11-10", "2026-11-25"];
await mockPost("/mock/loops", { on: true, excluded: {}, by_agent: {}, items: L.map((l, i) => (
  { ref: `${l.name}@redmac/L-${i + 1}`, id: `L-${i + 1}`, agent: l.name, machine: "redmac", sid: l.sid, line: `Loop ${i + 1} of ${l.name}. Closes when he says so.`, source: "title", sig: `s${i + 1}`, due: "", since: since[i] })) });
const FIRST = L[1].sid;
const SECOND = L[0].sid;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor(`!!window.__fv && !!__fv.rapidSet && !!__fv.loops && ${JSON.stringify(L.map((l) => l.sid))}.every((s) => __fv.state.sessions.some((x) => x.session_id === s))`, 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
await ev(`(document.body.click(), true)`);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(1200);
check("the loops are read", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "rapid-count").slice(-1).some((e) => e.loops === 3)`, 15000), JSON.stringify((await clogs("rapid-count")).slice(-2)));
await ev(`(__fv.rapidNow().done = __fv.rapidQueue().flatMap((c) => c.keys || [c.key]), true)`);

// On, the flood guard's batch done, and he is on A by his own choice (a chip, as in his log).
await ev(`(__fv.rapidSet(true, "tap"), __fv.loops().state.batch = { refs: [], done: true }, __fv.rapidNow().firstAction = null,
  __fv.rapidNow().visit = { sid: ${JSON.stringify(A)}, by: "manual", at: Date.now(), answeredAt: 0 }, true)`);
check("the round's queue holds no reply and no loop (the incident's state)", (await ev("__fv.rapidQueue().length")) === 0, JSON.stringify(await ev(`__fv.rapidQueue().map((c) => c.sid + ":" + c.kind)`)));

// 1.
await sleep(3500);
check("1: nothing sent there: he stays (his choice)", (await active()) === A && JSON.parse(await last())?.why === "his-choice", await last());

// 2. His log: a send there 35 s before (its commit window spent), then this one.
await ev(`(__fv.rapidNow().visit.sentAt = Date.now() - 35000, true)`);
await ev(`__fv.sendText("Share the plan with the team.").then(() => true)`);
check("2: his answer is delivered", await waitFor(`(window.__clogData || []).some((e) => e.ev === "rapid-answered")`, 8000));
const n2 = (await ttsLog()).length;
const streamEv = (e) => ev(`(__fv.onStreamEvent(${JSON.stringify(e)}, __fv.state.stream), true)`);
const REPLY = "I shared the plan with the team and put the review on Thursday morning.";
await streamEv({ type: "turn_start", turn_id: "rm-r1" });
await streamEv({ type: "delta", turn_id: "rm-r1", text: REPLY });
await streamEv({ type: "sentence", turn_id: "rm-r1", index: 0, text: REPLY });
await streamEv({ type: "turn_end", turn_id: "rm-r1", text: REPLY });
check("2: the agent's answer is spoken there", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n2}).some((x) => /Thursday morning/.test(x.text)))`, 8000), JSON.stringify((await ttsLog()).slice(n2)));
check("2: after it, the round moves him to the first loop agent", await waitFor(`__fv.state.activeId === ${JSON.stringify(FIRST)}`, 15000),
  JSON.stringify({ active: await active(), last: await last(), empty: (await clogs("rapid-queue-empty")).length }));
const said2 = (await ttsLog()).slice(n2);
const iR = said2.findIndex((t) => /Thursday morning/.test(t));
const iN = said2.findIndex((t) => /LoopBot2/.test(t));
check("2: the answer was heard before the move (its name after it)", iR >= 0 && (iN < 0 || iN > iR), JSON.stringify(said2));
check("2: logged as the round's own move to a loop", (await clogs("rapid-moved")).some((e) => e.to === FIRST && e.kind === "loop" && !e.by), JSON.stringify((await clogs("rapid-moved")).slice(-2)));
check("2: no round-complete while loops wait", !(await clogs("rapid-complete")).length, JSON.stringify(await clogs("rapid-complete")));

// 3. He answers that loop: on to the next loop agent by itself.
await sleep(2500);
await ev(`__fv.sendText("Yes, close it.").then(() => true)`);
check("3: his answer to the loop moves him to the next loop agent", await waitFor(`__fv.state.activeId === ${JSON.stringify(SECOND)}`, 15000),
  JSON.stringify({ active: await active(), last: await last() }));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(fails ? `${fails} FAILED` : "roundmove ok");
process.exit(fails ? 1 : 0);
