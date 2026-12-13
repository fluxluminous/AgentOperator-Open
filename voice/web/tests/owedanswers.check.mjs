// Headless check: the answer to his own message is owed to his ears (Casey, Dec 6, about 3:10 AM:
// [the owner's words, omitted]).
// The 3:02 AM case from his phone's client.log, replayed on the real app.js against the mock bridge:
//   he sends OperatorLab (A) a message; its headline plays; the Lightning round moves him to another
//   agent (B) while A works; A's answer arrives there; a newer self-started turn of A (a task
//   notification that needs him) arrives after it; he answers B and the round takes him on.
//  1. watch-away carries pending: 1 (his answer owed), the answer is logged answer-owed
//  2. A's notice needs him and the bolt counts it: kind "answer" (it was news, last, not counted)
//  3. back in A the answer plays from its first sentence, before the newer turn (the old code played
//     only the newer one: "rapid-older-left"); every sentence, once
//  4. heard to its end, it closes (answer-closed how heard) and is not owed any more
//   node web/tests/owedanswers.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("oa")}`,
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
const ttsLog = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
const logs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);

const B = "77777777-aaaa-4bbb-8ccc-0000000000b2";
await mockPost("/mock/session", { session_id: B, name: "PromoBot", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam" });

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && !!__fv.rapidMove && __fv.state.sessions.length > 1", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
const A = "11111111-aaaa-4bbb-8ccc-000000000001";
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await waitFor("!!__fv.state.stream", 5000);
await sleep(800);
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
const tb = await ev(`(() => { const b = document.getElementById("transcript").getBoundingClientRect(); return { x: b.left + 20, y: b.top + 20 }; })()`);
await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: tb.x, y: tb.y, button: "left", clickCount: 1 });
await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: tb.x, y: tb.y, button: "left", clickCount: 1 });
await sleep(300);
// Lightning round on, nothing else waiting (the mock's own verdicts are already offered).
await ev(`(__fv.rapidSet(true), __fv.rapidNow().done = __fv.rapidQueue().flatMap((c) => c.keys), true)`);

// 3:01:22 his message to A. The mock answers it slowly: a headline, a tool call, then the answer.
const HEAD = "Sure, I can help with that.";
const REST = ["Let me check the project files first.", "Okay, everything looks fine from here."];
await ev(`(() => { const t = "slow reply about the unheard answer, please"; const b = __fv.addMessage("user", t); return __fv.sendText(t, { bubble: b }).then(() => true); })()`);
check("his message is owed an answer (answer-expected)", await waitFor(`(window.__clogData || []).some((e) => e.ev === "answer-expected")`, 8000));
const turn = (await logs("answer-expected"))[0]?.turn;
// Its headline plays here.
const said0 = async () => {
  for (let i = 0; i < 80; i++) {
    if ((await ttsLog()).some((t) => t.includes(HEAD))) return true;
    await sleep(150);
  }
  return false;
};
check("the headline plays here", await said0());
await sleep(400);

// 3:02:29 the round moves him to B while A works.
await ev(`__fv.rapidMove({ sid: ${JSON.stringify(B)}, kind: "reply", key: "reply:b:q", keys: ["reply:b:q"], kinds: ["reply"], turn: null, texts: [], text: "The newsletter draft is ready for a look." }).then(() => true)`);
check("moved to B", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 5000));
const wa = (await logs("watch-away")).filter((e) => e.sid === A);
check("1: watch-away carries pending 1 (his answer owed)", wa.some((e) => e.pending === 1), JSON.stringify(wa));
check("1: the answer arrives there and is owed (answer-owed away)", await waitFor(`(window.__clogData || []).some((e) => e.ev === "answer-owed" && e.where === "away")`, 15000), JSON.stringify(await logs("answer-owed")));

// 3:03:42 a newer self-started turn of A that needs him (a task notification, found by the sweep).
const LATER = ["The task you asked about finished.", "Should I deploy it now?"];
await ev(`(${JSON.stringify(LATER)}.forEach((t, i) => __fv.holdForSession(${JSON.stringify(A)}, t, { turn_id: "ext-ead7faf34e", index: i, at: Date.now(), declared: "needs" })), true)`);
await ev(`(__fv.renderHeldChips(), true)`);

// 2.
const itemA = () => ev(`(__fv.openNow() || []).filter((c) => c.sid === ${JSON.stringify(A)}).map((c) => ({ kind: c.kind, kinds: c.kinds, needs: c.needs, kept: (c.keptNeeds || []).map((k) => k.turn) }))`);
check("2: A needs him for the answer", await waitFor(`(__fv.openNow() || []).some((c) => c.sid === ${JSON.stringify(A)} && c.needs && c.kinds.includes("answer"))`, 5000), JSON.stringify(await itemA()));
check("2: the answer rides first", JSON.stringify(await itemA()).includes(String(turn)), JSON.stringify(await itemA()));
check("2: the bolt counts it", await ev(`__fv.rapidQueue().some((c) => c.sid === ${JSON.stringify(A)} && c.kinds.includes("answer"))`));
check("2: its notice is a needs notice", await waitFor(`[...document.querySelectorAll("#heldChips .held-chip-wrap")].some((w) => w.dataset.sid === ${JSON.stringify(A)} && w.dataset.kind === "needs")`, 5000));

// 3:03:44 he answers B: the round takes him to A.
const n0 = (await ttsLog()).length;
await ev(`(__fv.rapidCommitted(${JSON.stringify(B)}, "typed"), true)`);
check("3: taken back to A", await waitFor(`__fv.state.activeId === ${JSON.stringify(A)}`, 8000), JSON.stringify(await ev("__fv.rapidNow().last")));
await waitFor(`(window.__clogData || []).some((e) => e.ev === "answer-closed" && e.how === "heard")`, 25000);
await sleep(1500);
const said = (await ttsLog()).slice(n0);
const iHead = said.findIndex((t) => t.includes(HEAD));
const iRest = said.findIndex((t) => t.includes(REST[1]));
const iLater = said.findIndex((t) => t.includes(LATER[0]));
check("3: the answer plays from its first sentence", iHead >= 0, JSON.stringify(said));
check("3: all of it", REST.every((r) => said.some((t) => t.includes(r))), JSON.stringify(said));
check("3: before the newer turn", iLater < 0 || (iRest >= 0 && iRest < iLater), JSON.stringify(said));
check("3: the newer turn is said too", iLater >= 0, JSON.stringify(said));
check("3: once", said.filter((t) => t.includes(REST[0])).length === 1, JSON.stringify(said));

// 4.
const closed = await logs("answer-closed");
check("4: heard to its end, it closes (answer-closed how heard)", closed.some((e) => e.turn === turn && e.how === "heard"), JSON.stringify(closed));
check("4: no longer owed", !(await ev(`__fv.kept.owed(${JSON.stringify(A)}).some((e) => e.turn === ${JSON.stringify(turn)})`)));

// 5. A declared [ack] that is the whole answer: silent only when short (at most 12 words, no question).
await ev(`(__fv.rapidSet(false), true)`);
const sendFor = async (text) => {
  const before = (await logs("answer-expected")).length;
  await ev(`__fv.sendText(${JSON.stringify(text)}).then(() => true)`); // "meanwhile": the mock writes no reply of its own
  await waitFor(`(window.__clogData || []).filter((e) => e.ev === "answer-expected").length > ${before}`, 8000);
  return (await logs("answer-expected")).slice(-1)[0]?.turn;
};
const hisTurn = (t, parts) => `(() => {
  const s = __fv.state.stream;
  s.onEvent({ type: "turn_start", turn_id: ${JSON.stringify(t)} });
  ${JSON.stringify(parts)}.forEach(([text, declared], index) => s.onEvent({ type: "sentence", turn_id: ${JSON.stringify(t)}, index, text, ...(declared ? { declared } : {}) }));
  s.onEvent({ type: "turn_end", turn_id: ${JSON.stringify(t)}, text: ${JSON.stringify(parts.map((p) => p[0]).join(" "))}, declared: "ack" });
  return true;
})()`;
const SHORT = "Got it, it is deployed.";
const LONG = "Done, I moved the three files and updated the readme and the tests too.";
const t5a = await sendFor("meanwhile, deploy it");
const n5 = (await ttsLog()).length;
await ev(hisTurn(t5a, [["On it.", null], [SHORT, "ack"]]));
await sleep(2500);
check("5: a short [ack] answer is not spoken", !(await ttsLog()).slice(n5).some((t) => t.includes(SHORT)), JSON.stringify((await ttsLog()).slice(n5)));
check("5: and closes (answer-closed how ack)", (await logs("answer-closed")).some((e) => e.turn === t5a && e.how === "ack"), JSON.stringify(await logs("answer-closed")));
const t5b = await sendFor("meanwhile, tidy the files");
const n5b = (await ttsLog()).length;
await ev(hisTurn(t5b, [[LONG, "ack"]]));
check("5: a longer one is an answer: spoken", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n5b}).some((x) => x.text.includes(${JSON.stringify(LONG.slice(0, 20))})))`, 8000), JSON.stringify((await ttsLog()).slice(n5b)));
check("5: logged ack-overridden", (await logs("ack-overridden")).some((e) => e.turn === t5b && e.words > 12), JSON.stringify(await logs("ack-overridden")));
check("5: heard, it closes", await waitFor(`(window.__clogData || []).some((e) => e.ev === "answer-closed" && e.turn === ${JSON.stringify(t5b)} && e.how === "heard")`, 10000), JSON.stringify(await logs("answer-closed")));

// 6. Casey, Dec 6, 10:45 PM: [the owner's words, omitted]
// His log 10:15 to 10:33 PM: 9 stops came for an [ack] answer (15 to 50
// words) that arrived after the round had moved him on. Away, an acknowledgement answering his send
// is never owed and never a stop; an unmarked one that only confirms is a guess (ack-guessed); a
// real answer is still owed. The away watch's stream gets the agent's events (the mock writes none).
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(600);
const awayTurn = async (text, parts, declared) => {
  const t = await sendFor(text);
  await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
  await waitFor(`!!__fv.watchers.get(${JSON.stringify(A)})`, 5000);
  await ev(`(() => {
    const w = __fv.watchers.get(${JSON.stringify(A)});
    const on = (e) => w.stream.onEvent(e);
    on({ type: "turn_start", turn_id: ${JSON.stringify(t)} });
    ${JSON.stringify(parts)}.forEach((text, index) => on({ type: "sentence", turn_id: ${JSON.stringify(t)}, index, text, ...(${JSON.stringify(declared)} ? { declared: ${JSON.stringify(declared)} } : {}) }));
    on({ type: "turn_end", turn_id: ${JSON.stringify(t)}, text: ${JSON.stringify(parts.join(" "))}, ...(${JSON.stringify(declared)} ? { declared: ${JSON.stringify(declared)} } : {}) });
    return true;
  })()`);
  await sleep(800);
  await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
  await sleep(400);
  return t;
};
const ACK24 = ["Got it, I have noted your answer on the loop and will carry it forward with the rest of the plan.", "Nothing else is needed from you."];
const isOpen = (t) => ev(`(__fv.kept.owed(${JSON.stringify(A)}) || []).some((e) => e.turn === ${JSON.stringify(t)})`);
const t6a = await awayTurn("meanwhile, note my answer", ACK24, "ack");
check("6: an [ack] answer of 24 words away is not owed (failed on the old code)", !(await isOpen(t6a)), JSON.stringify(await logs("answer-owed")));
check("6: closed as ack, never ack-overridden", (await logs("answer-closed")).some((e) => e.turn === t6a && e.how === "ack") && !(await logs("ack-overridden")).some((e) => e.turn === t6a),
  JSON.stringify({ closed: await logs("answer-closed"), over: await logs("ack-overridden") }));
const t6b = await awayTurn("meanwhile, keep it as is", ["Got it, will do."], null);
check("6: an unmarked one that only confirms: not owed, logged ack-guessed", !(await isOpen(t6b)) && (await logs("ack-guessed")).some((e) => e.turn === t6b && e.why === "confirm"), JSON.stringify(await logs("ack-guessed")));
const t6c = await awayTurn("meanwhile, how did it go", ["The deploy finished and the site is live on the new domain now."], null);
check("6: a real answer away is still owed", await isOpen(t6c), JSON.stringify(await logs("answer-owed")));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(fails ? `${fails} FAILED` : "owedanswers ok");
process.exit(fails ? 1 : 0);
