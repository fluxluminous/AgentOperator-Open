// Headless check: a round stop he left is settled (Casey, Dec 6, 2026, 10:36 PM: [the owner's words, omitted]
//
// ; 10:40 PM: [the owner's words, omitted]
// ). His phone (be0b4b8822, OperatorLab 5f690d79): an answer
// skipped part way came back from its first sentence, twice, for two answers; every stop there listed
// three owed answers older than his latest message (never closed: the before-send rule only held them).
// The real app.js against the mock bridge:
//  1. his newer send supersedes an owed answer from before it: closed (stop-settled superseded), no stop
//  2. round on, two agents with a question each: he is taken to the first, its reply plays part way,
//     he presses next: stop-settled (next) with its turn; the round's choices (its queue and his next)
//     never include that agent again
//  3. a new reply from that agent makes it a stop again
//   node web/tests/roundsettle.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("rs")}`,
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
const X = "77777777-aaaa-4bbb-8ccc-000000000001";
const Y = "77777777-aaaa-4bbb-8ccc-000000000002";
for (const [sid, name] of [[X, "XBot"], [Y, "YBot"]]) await mockPost("/mock/session", { session_id: sid, name, machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam" });
const LONG = (who) => ["One", "Two", "Three", "Four", "Five", "Six"].map((n) => `${n}: ${who} has a long point to make about the plan here.`).concat([`${who} asks: which layout do you want?`]);

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor(`!!window.__fv && !!__fv.rapidSet && [${JSON.stringify(X)}, ${JSON.stringify(Y)}].every((s) => __fv.state.sessions.some((x) => x.session_id === s))`, 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
await ev(`(document.body.click(), true)`);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(1200);

// 1. An owed answer from an hour ago in A, then his newer send there.
await ev(`(__fv.kept.expect(${JSON.stringify(A)}, "old-owed-1", Date.now() - 3600000), __fv.kept.update(${JSON.stringify(A)}, "old-owed-1", { texts: ["An old answer.", "Still not heard."], ended: true }), true)`);
check("1: the old answer is owed before his send", await ev(`__fv.kept.owed(${JSON.stringify(A)}).some((e) => e.turn === "old-owed-1")`));
await ev(`(__fv.noteSent(${JSON.stringify(A)}), __fv.sendText("A newer message of his.")).then(() => true)`); // his message (the caught-up marker, as on the phone)
await sleep(1500);
await ev(`(__fv.rapidQueue(), true)`);
check("1: closed by his newer send (failed on the old code)", !(await ev(`__fv.kept.owed(${JSON.stringify(A)}).some((e) => e.turn === "old-owed-1")`)), JSON.stringify(await ev(`__fv.kept.owed(${JSON.stringify(A)})`)));
check("1: logged stop-settled superseded", (await clogs("stop-settled")).some((e) => e.how === "superseded" && e.turns.includes("old-owed-1")), JSON.stringify(await clogs("stop-settled")));

// 2. Two agents with a question each; everything else put aside.
await ev(`(__fv.rapidNow().done = __fv.rapidQueue().flatMap((c) => c.keys || [c.key]), true)`);
await ev(`(${JSON.stringify(LONG("XBot"))}.forEach((t, i) => __fv.holdForSession(${JSON.stringify(X)}, t, { turn_id: "x-q1", index: i, at: Date.now(), declared: "needs" })), true)`);
await ev(`(${JSON.stringify(LONG("YBot"))}.forEach((t, i) => __fv.holdForSession(${JSON.stringify(Y)}, t, { turn_id: "y-q1", index: i, at: Date.now() + 1, declared: "needs" })), true)`);
await ev(`(__fv.renderHeldChips(), __fv.rapidSet(true, "tap"), __fv.rapidNow().firstAction = null, true)`);
check("2: taken to the first agent", await waitFor(`[${JSON.stringify(X)}, ${JSON.stringify(Y)}].includes(__fv.state.activeId)`, 12000), await ev("JSON.stringify(__fv.rapidNow().last)"));
const first = await ev("__fv.state.activeId");
const other = first === X ? Y : X;
const firstTurn = first === X ? "x-q1" : "y-q1";
await sleep(2500); // part way through its reply
await ev(`(__fv.rapidSkip(null, "button"), true)`);
check("2: his next takes him to the other agent", await waitFor(`__fv.state.activeId === ${JSON.stringify(other)}`, 8000), await ev("__fv.state.activeId"));
check("2: stop-settled (next) with its turn", (await clogs("stop-settled")).some((e) => e.how === "next" && e.sid === first.slice(0, 8) && e.turns.includes(firstTurn)), JSON.stringify(await clogs("stop-settled")));
await sleep(3000);
const inChoices = () => ev(`[...__fv.rapidQueue(), ...__fv.rapidNextQueue()].some((c) => c.sid === ${JSON.stringify(first)})`);
check("2: the round's choices never include it again", !(await inChoices()), JSON.stringify(await ev(`__fv.rapidQueue().map((c) => c.sid.slice(0, 8) + ":" + c.kind + ":" + c.turn)`)));
await ev(`(__fv.rapidSkip(null, "button"), true)`);
await sleep(2500);
check("2: his next on the other agent does not take him back to it", (await ev("__fv.state.activeId")) !== first, await ev("__fv.state.activeId"));

// 3. A new reply from it.
await ev(`(["A new question: shall I ship the second layout?"].forEach((t, i) => __fv.holdForSession(${JSON.stringify(first)}, t, { turn_id: "new-q2", index: i, at: Date.now(), declared: "needs" })), true)`);
check("3: a new reply from that agent makes it a stop again", await waitFor(`__fv.rapidQueue().some((c) => c.sid === ${JSON.stringify(first)} && c.turn === "new-q2") || __fv.state.activeId === ${JSON.stringify(first)}`, 8000),
  JSON.stringify(await ev(`__fv.rapidQueue().map((c) => c.sid.slice(0, 8) + ":" + c.turn)`)));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(fails ? `${fails} FAILED` : "roundsettle ok");
process.exit(fails ? 1 : 0);
