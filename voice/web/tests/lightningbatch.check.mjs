// Headless check: the second batch of Lightning round fixes he approved (Dec 6, 2026), on the real
// app.js against the mock bridge.
//  A4 (the design he approved Dec 5: "That sounds perfect."): no move at app open or on return from
//     the background until his first action (a press, a tap, a sent message); arrivals are listed
//     and counted meanwhile.
//     1. reloaded with the mode on and an agent waiting: he stays, logged first-action; the bolt counts it
//     2. his first tap: he is moved
//     3. back from the background with an agent waiting: he stays; his tap: moved
//   node web/tests/lightningbatch.check.mjs        (needs Chrome and node 22)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ONLY = (process.env.PARTS || "a4,a3,a6,owed,mac").split(",");
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("lb")}`,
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
const logs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const active = () => ev("__fv.state.activeId");
const tap = async () => {
  const p = await ev(`(() => { const b = document.getElementById("transcript").getBoundingClientRect(); return { x: b.left + 20, y: b.top + 20 }; })()`);
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", clickCount: 1 });
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button: "left", clickCount: 1 });
};
// The page in the background and back (the phone app's visibility), as the page reads it.
const setVisible = (on) => ev(`(() => {
  window.__vis = ${on ? '"visible"' : '"hidden"'};
  if (!window.__visHooked) {
    window.__visHooked = true;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => window.__vis });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => window.__vis === "hidden" });
  }
  document.dispatchEvent(new Event("visibilitychange"));
  return true;
})()`);
const OP = "44444444-aaaa-4bbb-8ccc-000000000004"; // the operator
const HB = "55555555-aaaa-4bbb-8ccc-000000000005"; // FitBot
const X3 = "f9f9f9f9-aaaa-4bbb-8ccc-0000000000a3"; // GammaBot (added by part A3)
const D6 = "d6d6d6d6-aaaa-4bbb-8ccc-0000000000a6"; // DeltaBot
const M7 = "e7e7e7e7-aaaa-4bbb-8ccc-0000000000e7"; // MacBot
const V2 = "22222222-aaaa-4bbb-8ccc-000000000002"; // Sketch2CNC: the mock's blocked verdict

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0 });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor("!!window.__fv && !!__fv.rapidSet && __fv.state.sessions.length > 3", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);

if (ONLY.includes("a4")) {
  // 1. The mode on, the operator on screen, then the app opens again (a reload): Sketch2CNC's verdict waits.
  await tap();
  await ev(`__fv.selectSession(${JSON.stringify(OP)}).then(() => true)`);
  await ev(`(__fv.rapidSet(true, "tap"), true)`);
  await sleep(1500);
  await ev(`(__fv.rapidSet(false, "tap"), __fv.selectSession(${JSON.stringify(OP)}).then(() => true))`);
  await ev(`(localStorage.setItem("fleetvoice.rapidFire", "true"), localStorage.setItem("fleetvoice.rapidDone", "[]"), localStorage.setItem("fleetvoice.verdictRetired", "[]"), localStorage.setItem("fleetvoice.activeId", JSON.stringify(${JSON.stringify(OP)})), true)`);
  await sleep(600); // the settings sync settles
  await ev(`(localStorage.setItem("fleetvoice.rapidFire", "true"), true)`);
  await cdp("Page.reload", { ignoreCache: false });
  await sleep(500);
  check("A4 1: reloaded", await waitFor("!!window.__fv && !!__fv.rapidSet && __fv.state.sessions.length > 3 && __fv.state.activeId", 20000), JSON.stringify(errors.slice(0, 3)));
  const on1 = await ev("__fv.rapidNow().on");
  check("A4 1: the mode is on after the reload", on1 === true, String(on1));
  check("A4 1: an agent waits (the bolt counts it)", await waitFor(`__fv.rapidQueue().some((c) => c.sid === ${JSON.stringify(V2)})`, 10000), JSON.stringify(await ev("__fv.rapidQueue().map((c) => c.sid + ':' + c.kind)")));
  const from1 = await active();
  await sleep(4000);
  check("A4 1: at open he is not moved before his first action", (await active()) === from1 && (await logs("rapid-moved")).length === 0, JSON.stringify({ from1, now: await active(), moved: await logs("rapid-moved") }));
  check("A4 1: logged why (rapid-held first-action, rapid-first-wait open)", (await logs("rapid-held")).some((e) => e.why === "first-action") && (await logs("rapid-first-wait")).length + (await ev("__fv.rapidNow().firstAction?.why || ''") === "open" ? 1 : 0) >= 1, JSON.stringify({ held: await logs("rapid-held"), wait: await logs("rapid-first-wait") }));
  check("A4 1: the count shows meanwhile", await waitFor(`document.getElementById("rapidCount")?.textContent !== ""`, 3000), await ev(`document.getElementById("rapidCount")?.outerHTML`));
  // 2. His first tap.
  await tap();
  check("A4 2: his first tap: moved", await waitFor(`__fv.state.activeId === ${JSON.stringify(V2)}`, 8000), JSON.stringify(await ev("__fv.rapidNow().last")));
  check("A4 2: logged rapid-first-action", (await logs("rapid-first-action")).some((e) => e.after === "open"), JSON.stringify(await logs("rapid-first-action")));
  // 3. Back from the background: he is on the operator; FitBot's question arrives while he is away.
  await setVisible(false);
  await ev(`(__fv.rapidSet(false, "tap"), true)`);
  await ev(`__fv.selectSession(${JSON.stringify(OP)}).then(() => true)`);
  await ev(`(__fv.rapidSet(true, "tap"), true)`);
  await ev(`(["Your run is in.", "Should I log it as cardio?"].forEach((t, i) => __fv.holdForSession(${JSON.stringify(HB)}, t, { turn_id: "a4-q", index: i, at: Date.now() })), true)`);
  await sleep(1500);
  check("A4 3: hidden: not moved", (await active()) === OP, String(await active()));
  await setVisible(true);
  await sleep(4000);
  check("A4 3: back from the background, not moved before his first action", (await active()) === OP && (await ev(`__fv.rapidQueue().some((c) => c.sid === ${JSON.stringify(HB)})`)), JSON.stringify({ last: await ev("__fv.rapidNow().last"), q: await ev("__fv.rapidQueue().map((c) => c.sid.slice(0, 8) + ':' + c.kind)") }));
  check("A4 3: rapid-first-wait return logged", (await logs("rapid-first-wait")).some((e) => e.why === "return"), JSON.stringify(await logs("rapid-first-wait")));
  await tap();
  check("A4 3: his tap: moved", await waitFor(`__fv.state.activeId === ${JSON.stringify(HB)}`, 8000), JSON.stringify(await ev("__fv.rapidNow().last")));
  await ev(`(__fv.rapidSet(false, "tap"), true)`);
}

if (ONLY.includes("a3")) {
  // A3: on FitBot for its question, the operator's question waiting next.
  await tap();
  await ev(`(delete __fv.state.sessionHeld[${JSON.stringify(HB)}], delete __fv.state.sessionHeld[${JSON.stringify(OP)}], true)`); // what part A4 left
  await ev(`__fv.selectSession(${JSON.stringify(OP)}).then(() => true)`);
  await ev(`(__fv.rapidSet(true, "tap"), __fv.rapidNow().done = __fv.rapidQueue().flatMap((c) => c.keys), true)`);
  await ev(`(["Your swim is in.", "Should I log it as cardio too?"].forEach((t, i) => __fv.holdForSession(${JSON.stringify(HB)}, t, { turn_id: "a3-q1", index: i, at: Date.now() })), true)`);
  check("A3: brought to FitBot", await waitFor(`__fv.state.activeId === ${JSON.stringify(HB)} && __fv.rapidNow().visit?.said === true`, 15000), JSON.stringify(await ev("__fv.rapidNow().last")) +
    (process.env.DEBUG ? " " + JSON.stringify(await ev(`(window.__clogData || []).slice(-60).filter((e) => /^(rapid|speak|round|arrival|autoplay|kept)/.test(e.ev)).map((e) => JSON.stringify(e).slice(0, 220))`)) : ""));
  await ev(`(["The deploy is ready.", "Do you want it tonight?"].forEach((t, i) => __fv.holdForSession(${JSON.stringify(OP)}, t, { turn_id: "a3-q2", index: i, at: Date.now() })), true)`);
  check("A3: the operator waits next", await waitFor(`__fv.rapidQueue().some((c) => c.sid === ${JSON.stringify(OP)})`, 8000));
  await waitFor(`!__fv.queue.isActive`, 15000);
  await sleep(2800);
  const hold = (text, live) => ev(`(() => {
    document.getElementById("partialLine")?.remove();
    ${live ? `const d = document.createElement("div"); d.id = "partialLine"; d.className = "msg user partial"; d.textContent = ${JSON.stringify(live)}; document.getElementById("transcript").append(d);` : ""}
    __fv.handleUtterance(new Float32Array(16000 * 1.2).map(() => (Math.random() - 0.5) * 0.2), { uid: crypto.randomUUID(), token: __fv.state.utterToken });
    return true;
  })()`);
  const outcomeOf = async (n) => { await waitFor(`(window.__clogData || []).filter((e) => e.ev === "utterance-outcome").length >= ${n}`, 10000); return (await logs("utterance-outcome")).slice(-1)[0]?.outcome; };
  let nOut = (await logs("utterance-outcome")).length;
  // 1. A command with no live words yet ("Hey Command, mute."): the transcript decides; nothing moves him.
  await mockPost("/mock/stt", { text: "Hey Command, mute.", wakeDelayMs: 1500 });
  await hold("Hey Command, mute.", null);
  await sleep(500);
  check("A3 1: no live words: not moved at release", (await active()) === HB, String(await active()));
  const o1 = await outcomeOf(++nOut);
  await sleep(2500);
  check("A3 1: a command: still with FitBot (outcome " + o1 + ")", (await active()) === HB, JSON.stringify({ active: await active(), o1, last: await ev("__fv.rapidNow().last"), sends: (await (await fetch(`${BASE}/mock/sends`)).json()).slice(-2) }));
  check("A3 1: logged rapid-release-wait no-words, and what it became (moves false)", (await logs("rapid-release-wait")).some((e) => e.why === "no-words") && (await logs("rapid-release-outcome")).some((e) => e.outcome === o1 && e.moves === false && e.command === true), JSON.stringify({ w: await logs("rapid-release-wait"), o: await logs("rapid-release-outcome") }));
  // 2. A real message with no live words yet: the move waits for its words (committed after the
  // outcome "sent", not at release), then goes.
  await mockPost("/mock/stt", { text: "Yes, log it as cardio.", wakeDelayMs: 1500 });
  await hold("Yes, log it as cardio.", null);
  check("A3 2: a real message: moved once its words are in", await waitFor(`__fv.state.activeId === ${JSON.stringify(OP)}`, 8000), JSON.stringify(await ev("__fv.rapidNow().last")));
  const order = await ev(`(() => { const l = window.__clogData || []; const sent = l.findLastIndex((e) => e.ev === "utterance-outcome" && e.outcome === "sent"); const rs = l.findLastIndex((e) => e.ev === "rapid-sent"); return { sent, rs, how: l[rs]?.how }; })()`);
  check("A3 2: committed only after its words were in (rapid-sent after utterance-outcome sent)", order.sent >= 0 && order.rs > order.sent, JSON.stringify(order));
  check("A3 2: logged (rapid-release-outcome sent, moves true)", (await logs("rapid-release-outcome")).some((e) => e.outcome === "sent" && e.moves === true), JSON.stringify(await logs("rapid-release-outcome")));
  await waitFor(`fetch("/mock/sends").then((r) => r.json()).then((l) => l.some((x) => x.text === "Yes, log it as cardio."))`, 8000);
  check("A3 2: the words went to FitBot", (await (await fetch(`${BASE}/mock/sends`)).json()).some((x) => x.text === "Yes, log it as cardio." && x.sid === HB));
  // 3. With the operator now, a third agent waiting: "Hey operator." with its live words on screen
  // is a wake, never the round's move.
  await mockPost("/mock/session", { session_id: X3, name: "GammaBot", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam" });
  await ev(`__fv.loadSessions().then(() => true)`);
  await ev(`(["The venue wrote back.", "Can I book it for Friday?"].forEach((t, i) => __fv.holdForSession(${JSON.stringify(X3)}, t, { turn_id: "a3-q3", index: i, at: Date.now() })), true)`);
  check("A3 3: GammaBot waits next", await waitFor(`__fv.rapidQueue().some((c) => c.sid === ${JSON.stringify(X3)})`, 8000), JSON.stringify(await ev("__fv.rapidQueue().map((c) => c.sid.slice(0, 8) + ':' + c.kind)")));
  await waitFor(`__fv.rapidNow().visit?.said === true`, 10000);
  await waitFor(`!__fv.queue.isActive`, 15000);
  await sleep(2800);
  nOut = (await logs("utterance-outcome")).length;
  await mockPost("/mock/stt", { text: "Hey operator.", wakeDelayMs: 1500 });
  await hold("Hey operator.", "Hey oper");
  await sleep(500);
  check("A3 3: \"Hey <agent>\": not moved at release", (await active()) === OP, String(await active()));
  check("A3 3: logged rapid-release-wait why wake", (await logs("rapid-release-wait")).some((e) => e.why === "wake"), JSON.stringify(await logs("rapid-release-wait")));
  const o3 = await outcomeOf(++nOut);
  await sleep(2500);
  check("A3 3: still with the operator after the words (outcome " + o3 + ")", (await active()) === OP && o3 !== "sent", JSON.stringify({ active: await active(), o3, last: await ev("__fv.rapidNow().last") }));
  check("A3 3: logged what it became (moves false)", (await logs("rapid-release-outcome")).some((e) => e.waited === "wake" && e.moves === false), JSON.stringify(await logs("rapid-release-outcome")));
  await mockPost("/mock/stt", { text: null, wakeDelayMs: 0 });
  await ev(`(document.getElementById("partialLine")?.remove(), __fv.rapidSet(false, "tap"), true)`);
}

if (ONLY.includes("a6")) {
  // Its own agent (DeltaBot): what the parts before left on the others does not count here.
  await mockPost("/mock/session", { session_id: D6, name: "DeltaBot", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 30000, voice: "am_adam" });
  await ev(`__fv.loadSessions().then(() => true)`);
  // A6 (Dec 5, 11:49 PM: [the owner's words, omitted]; Dec 6, 12:46 AM
  // the bolt said 2 just after a reload, then 1): a reply kept on this page before the reload that
  // the bridge already knows was heard. The receipts come late after the reload (a slow link).
  await tap();
  await ev(`(__fv.rapidSet(false, "tap"), true)`);
  await ev(`__fv.selectSession(${JSON.stringify(OP)}).then(() => true)`);
  const now6 = Date.now();
  const H6 = ["Your ride is logged.", "Should I add it to the weekly total?"];
  await ev(`(${JSON.stringify(H6)}.forEach((t, i) => __fv.holdForSession(${JSON.stringify(D6)}, t, { turn_id: "a6-h1", index: i, at: ${now6} })), true)`);
  await mockPost("/mock/session", { session_id: D6, last_active: now6 }); // active lately: its receipts are read
  await mockPost("/mock/receipts", { sid: D6, rows: [{ turn_id: "a6-h1", texts: H6, sentences: 2, heard: 2, seen: true, ended: true, t0: now6 / 1000, ts: now6 / 1000 + 2 }] });
  await ev(`(localStorage.setItem("fleetvoice.rapidFire", "false"), localStorage.setItem("fleetvoice.verdictRetired", "[]"), localStorage.setItem("fleetvoice.rapidDone", "[]"), true)`);
  await sleep(800);
  await mockPost("/mock/receipts-delay", { ms: 5000 });
  const nav6 = Date.now();
  await cdp("Page.reload", { ignoreCache: false });
  await sleep(300);
  await waitFor("!!window.__fv && !!__fv.rapidNow", 20000);
  // Sample the bolt until the receipts are in.
  const seen6 = [];
  for (let i = 0; i < 40; i++) {
    const s = await ev(`(() => { const el = document.getElementById("rapidCount"); return { t: el && !el.hidden ? el.textContent : "", rec: Boolean(__fv.rapidNow().recReadAt || __fv.rapidNow().recAllAt) }; })()`).catch(() => null);
    if (s) seen6.push({ ...s, ms: Date.now() - nav6 });
    if (s?.rec) break;
    await sleep(200);
  }
  const before = seen6.filter((x) => !x.rec && x.t);
  check("A6: before the receipts are read after the reload, no number on the bolt", seen6.some((x) => !x.rec) && before.length === 0, JSON.stringify(seen6.slice(-6)));
  check("A6: logged rapid-count-wait (missing receipts)", (await logs("rapid-count-wait")).some((e) => (e.missing || []).includes("receipts")), JSON.stringify(await logs("rapid-count-wait")));
  await mockPost("/mock/receipts-delay", { ms: 0 });
  check("A6: then shown, from the one list (logged rapid-count-ready)", await waitFor(`(window.__clogData || []).some((e) => e.ev === "rapid-count-ready") && !document.getElementById("rapidCount").hidden`, 10000), JSON.stringify(await logs("rapid-count-wait")));
  await sleep(800);
  const agree = await ev(`(() => { const needs = new Set(__fv.noticeItems().filter((c) => c.needs).map((c) => c.sid)); return { bolt: document.getElementById("rapidCount").textContent, notices: needs.size, hb: [...needs].includes(${JSON.stringify(D6)}) }; })()`);
  check("A6: the bolt agrees with the needs notices (the heard reply counted nowhere)", agree.bolt === String(agree.notices) && !agree.hb, JSON.stringify(agree));
}

if (ONLY.includes("owed")) {
  // Owed rows (approved Dec 6): an answer to his message he has not heard is a row of the open loops
  // list (the bolt held): the agent's name and the reply's first line, selectable like the others.
  await tap();
  await ev(`(__fv.rapidSet(false, "tap"), true)`);
  await ev(`__fv.selectSession(${JSON.stringify(OP)}).then(() => true)`);
  await ev(`(__fv.kept.expect(${JSON.stringify(HB)}, "ow-1", Date.now() - 60000), __fv.kept.update(${JSON.stringify(HB)}, "ow-1", { texts: ["Your swim is logged.", "Want the weekly summary?"], ended: true }), true)`);
  check("owed: FitBot's answer is owed", await waitFor(`__fv.noticeItems().some((c) => c.sid === ${JSON.stringify(HB)} && c.kinds.includes("answer"))`, 8000), JSON.stringify(await ev("__fv.noticeItems().map((c) => c.sid.slice(0, 8) + ':' + c.kinds)")));
  await ev(`(__fv.openLoopsList("test"), true)`);
  check("owed: the list opens", await waitFor(`!!document.getElementById("loopsSheet") && !!__fv.state && (window.__clogData || []).some((e) => e.ev === "loops-list-open")`, 8000));
  const rowsO = await ev(`[...document.querySelectorAll("#loopsSheet .loops-list")][0] ? [...[...document.querySelectorAll("#loopsSheet .loops-list")][0].querySelectorAll(".loops-row")].map((e) => e.textContent) : []`);
  const ix = rowsO.findIndex((t) => t.includes("Your swim is logged.") && t.includes("FitBot"));
  check("owed: a row with the agent's name and the reply's first line", ix >= 0 && !rowsO[ix].includes("weekly summary"), JSON.stringify(rowsO));
  check("owed: logged loops-list-owed", (await logs("loops-list-owed")).some((e) => e.n >= 1), JSON.stringify(await logs("loops-list-owed")));
  await ev(`(() => { const el = [...[...document.querySelectorAll("#loopsSheet .loops-list")][0].querySelectorAll(".loops-row")][${ix < 0 ? 0 : ix}]; el.click(); return true; })()`);
  check("owed: picking it takes him to FitBot", await waitFor(`__fv.state.activeId === ${JSON.stringify(HB)}`, 8000), String(await active()));
  check("owed: logged loops-list-pick kind answer", (await logs("loops-list-pick")).some((e) => e.kind === "answer"), JSON.stringify(await logs("loops-list-pick")));
}

if (ONLY.includes("mac")) {
  // Its own agent (MacBot): what the parts before left on the others does not count here.
  await mockPost("/mock/session", { session_id: M7, name: "MacBot", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 30000, voice: "am_adam" });
  await ev(`__fv.loadSessions().then(() => true)`);
  // Mac-typed (approved Dec 6): he typed to FitBot at the Mac; its reply ended 4 minutes ago and was
  // never seen or heard on a device of his: owed like a phone send. A fleet message's reply is not.
  await tap();
  await ev(`(__fv.rapidSet(false, "tap"), true)`);
  await ev(`__fv.selectSession(${JSON.stringify(OP)}).then(() => true)`);
  await ev(`(localStorage.setItem("fleetvoice.owedMacSince", JSON.stringify(Date.now() - 3600000)), true)`);
  const endM = Date.now() - 4 * 60000;
  const MT = ["[news] Pushed the swim export.", "It is in the weekly sheet now."];
  await mockPost("/mock/session", { session_id: M7, last_active: Date.now() - 30000 });
  await mockPost("/mock/receipts", { sid: M7, rows: [
    { turn_id: "ext-mac0001", origin: "him", texts: MT, sentences: 2, heard: 0, seen: null, ended: true, declared: "news", t0: (endM - 30000) / 1000, ts: endM / 1000 },
    { turn_id: "ext-flt0002", origin: "agent", texts: ["[news] Fleet note handled."], sentences: 1, heard: 0, seen: null, ended: true, declared: "news", t0: (endM - 20000) / 1000, ts: (endM - 10000) / 1000 },
  ] });
  check("mac: the Mac-typed reply is owed (answer-expected mac)", await waitFor(`(window.__clogData || []).some((e) => e.ev === "answer-expected" && e.mac && e.turn === "ext-mac0001")`, 45000), JSON.stringify(await logs("answer-mac")));
  check("mac: a fleet message's reply is not owed", !(await ev(`__fv.kept.owed(${JSON.stringify(M7)}).some((e) => e.turn === "ext-flt0002")`)));
  check("mac: an answer that needs him (notice and bolt)", await waitFor(`__fv.noticeItems().some((c) => c.sid === ${JSON.stringify(M7)} && c.needs && c.kinds.includes("answer"))`, 8000), JSON.stringify(await ev("__fv.noticeItems().map((c) => c.sid.slice(0, 8) + ':' + c.kinds + ':' + c.needs)")));
  check("mac: logged answer-mac owe", (await logs("answer-mac")).some((e) => e.turn === "ext-mac0001" && e.why === "owe"), JSON.stringify(await logs("answer-mac")));
  // He saw it on a device of his: closed (elsewhere, seen).
  await mockPost("/mock/receipts", { sid: M7, rows: [
    { turn_id: "ext-mac0001", origin: "him", texts: MT, sentences: 2, heard: 0, seen: true, ended: true, declared: "news", t0: (endM - 30000) / 1000, ts: endM / 1000 },
  ] });
  check("mac: seen: closed (answer-closed elsewhere)", await waitFor(`(window.__clogData || []).some((e) => e.ev === "answer-closed" && e.how === "elsewhere" && e.turn === "ext-mac0001" && e.why === "seen")`, 45000), JSON.stringify(await logs("answer-closed")));
  check("mac: no longer owed", !(await ev(`__fv.kept.owed(${JSON.stringify(M7)}).some((e) => e.turn === "ext-mac0001")`)));
}

// The forward-only gate (forwardgate.js) with the round: nothing the round says is held back as backward.
const backward = await logs("speech-backward-blocked");
check("no reply blocked as backward", backward.length === 0, JSON.stringify(backward.slice(0, 3)));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} FAILED` : "lightningbatch ok");
process.exit(fails ? 1 : 0);
