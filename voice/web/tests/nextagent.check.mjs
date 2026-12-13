// Headless check: Lightning round's next-agent button shows whenever the round is on, and its press
// goes where the bolt's number points (Casey, Dec 6, 2026, 6:25 PM: [the owner's words, omitted]
// ). His log: the bolt said 15 (agents
// with open loops on him), the round's queue held 0 (every loop held back by the flood guard, its
// batch done), so the button hid (tpFacts agentWaiting: on && queue.length) and his presses got
// "nobody waiting". The real app.js against the mock bridge:
//   round on, 0 replies waiting, 3 loop agents (no due date, the batch done):
//  1. the bolt counts 3
//  2. the next-agent button is visible
//  3. a press goes to the first loop agent (the oldest loop, the round's order)
//   node web/tests/nextagent.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("na")}`,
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

const A = "11111111-aaaa-4bbb-8ccc-000000000001";
const L = ["L1", "L2", "L3"].map((n, i) => ({ sid: `99999999-aaaa-4bbb-8ccc-00000000000${i + 1}`, name: `LoopBot${i + 1}` }));
for (const l of L) await mockPost("/mock/session", { session_id: l.sid, name: l.name, machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam" });
// One loop each, no due date; LoopBot2's is the oldest, so it is first in the round's order.
const since = ["2026-11-20", "2026-11-10", "2026-11-25"];
await mockPost("/mock/loops", { on: true, excluded: {}, by_agent: {}, items: L.map((l, i) => (
  { ref: `${l.name}@redmac/L-${i + 1}`, id: `L-${i + 1}`, agent: l.name, machine: "redmac", sid: l.sid, line: `Loop ${i + 1} of ${l.name}. Closes when he says so.`, source: "title", sig: `s${i + 1}`, due: "", since: since[i] })) });
const FIRST = L[1].sid;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor(`!!window.__fv && !!__fv.rapidSet && !!__fv.loops && ${JSON.stringify(L.map((l) => l.sid))}.every((s) => __fv.state.sessions.some((x) => x.session_id === s))`, 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
await ev(`(document.body.click(), true)`);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(1200);
// The loops are read (the bolt counts them with the round off too).
check("the loops are read", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "rapid-count").slice(-1).some((e) => e.loops === 3)`, 15000), JSON.stringify((await clogs("rapid-count")).slice(-2)));
// No replies waiting: everything else already waiting is put aside.
await ev(`(__fv.rapidNow().done = __fv.rapidQueue().flatMap((c) => c.keys || [c.key]), true)`);

// On, and the flood guard's batch already done (his log: every loop "held"): the round's queue is empty.
await ev(`(__fv.rapidSet(true, "tap"), __fv.loops().state.batch = { refs: [], done: true }, true)`);
await sleep(1500);
check("he stays where he is (nothing in the round's queue)", (await ev("__fv.state.activeId")) === A);
check("the round's queue holds no reply and no loop (the incident's state)", (await ev("__fv.rapidQueue().length")) === 0, JSON.stringify(await ev(`__fv.rapidQueue().map((c) => c.sid + ":" + c.kind)`)));

// 1.
check("1: the bolt counts 3", await waitFor(`document.getElementById("rapidCount").textContent === "3"`, 6000), await ev(`document.getElementById("rapidCount").textContent`));
// 2.
await ev(`(__fv.renderTransport(), true)`);
const btn = `document.querySelector("#transport .tp-agent")`;
check("2: the next-agent button is visible", await waitFor(`!document.getElementById("transport").hidden && !${btn}.hidden && !${btn}.disabled`, 5000),
  await ev(`JSON.stringify({ bar: document.getElementById("transport").hidden, hidden: ${btn}.hidden, dis: ${btn}.disabled })`));
// 3.
await ev(`(${btn}.click(), true)`);
check("3: next goes to the first loop agent", await waitFor(`__fv.state.activeId === ${JSON.stringify(FIRST)}`, 10000),
  JSON.stringify({ active: await ev("__fv.state.activeId"), skip: (await clogs("rapid-skip")).slice(-1) }));
check("3: logged as the next-agent press", (await clogs("rapid-skip")).some((e) => e.how === "next" && e.to === FIRST), JSON.stringify(await clogs("rapid-skip")));
check("3: the button stays while the round is on", await waitFor(`!${btn}.hidden`, 3000));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(fails ? `${fails} FAILED` : "nextagent ok");
process.exit(fails ? 1 : 0);
