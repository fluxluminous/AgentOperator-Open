// Headless check: the two automatic-speech branches merged on Dec 6 (87d63827: summaries spoken on
// entry, the summary bubble, unheard replies kept for the pile; 37ae30a3: the forward-only gate,
// forwardgate.js) work together on the real app.js against the mock bridge. Each part is a fresh
// session, entered from A by a row tap, as Casey enters one.
//  a. three unheard replies and a ready summary: the summary is said (the gate lets it through), none
//     of the covered replies plays raw afterwards (a reconnect's catch-up included), a later reply plays
//  b. the summary bubble opened to its full replies, its play button: the replies oldest to newest, as
//     his press (nothing blocked as backward)
//  c. the summary not ready within the late look (12 s): only the newest is said, the older ones stay
//     unheard and are not said after it; at the next entry their summary is said (not blocked)
//  d. two unheard replies on entry: oldest, then newest; with an owed answer among them (newest)
//  f. his press on an old reply's play button and on Previous plays it; afterwards the mark is not
//     moved by that press, so the owed answer cut by it is still offered on his return
//  g. a late-delivered message of his (dated by the bridge) neither reorders the replies nor moves the
//     mark; a reply after it still plays
//  (e, the rounds, is checked in agentround.check.mjs and lightningbatch.check.mjs.)
//   node web/tests/playbackcombined.check.mjs        (needs Chrome and node 22)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ONLY = process.env.ONLY ? new Set(process.env.ONLY.split(",")) : null;
const runs = (p) => !ONLY || ONLY.has(p);
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("pbc")}`,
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
const post = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const ttsLog = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
const logs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const blockedIn = async (sid) => (await logs("speech-backward-blocked")).filter((e) => e.sid === sid.slice(0, 8));
const markOf = (sid) => ev(`(JSON.parse(localStorage.getItem("fleetvoice.forwardMarks") || "{}"))[${JSON.stringify(sid)}] || null`);
const idle = (ms = 30000) => waitFor("!__fv.queue.isActive && !(__fv.queue.items || []).length", ms);
const saidSince = async (n) => (await ttsLog()).slice(n);
const trail = () => ev(`(window.__clogData || []).filter((e) => /unheard|pile|autoplay|speak-|backward|landing|owed|kept/.test(e.ev)).slice(-25)`);
const idx = (said, text) => said.findIndex((t) => t.includes(text));

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

const A = "11111111-aaaa-4bbb-8ccc-000000000001";
const nowS = () => Date.now() / 1000;
let nSess = 0;
/** A fresh session with these receipts rows (oldest first) and pile. */
async function session(name, rows = [], pile = null, history = []) {
  const sid = `9${String(++nSess).padStart(7, "0")}-aaaa-4bbb-8ccc-0000000000c${nSess}`;
  await post("/mock/session", { session_id: sid, name, machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam" });
  if (history.length) await post("/mock/transcript-add", { sid, items: history });
  await post("/mock/receipts", { sid, rows });
  await post("/mock/pile", { sid, pile });
  return sid;
}
/** A receipts row of a spoken reply he never heard (news, declared, long enough not to be an ack). */
const row = (turn, texts, t0, extra = {}) => ({ turn_id: turn, texts, sentences: texts.length, heard: 0, seen: false, ended: true, declared: "news", origin: "agent", t0, ts: t0, ...extra });
/** Replies that arrive while he is elsewhere: held for sid (its notice), as the bridge's feed holds them. */
const hold = (sid, rows) => ev(`(${JSON.stringify(rows)}.forEach((r) => r.texts.forEach((t, index) => __fv.holdForSession(${JSON.stringify(sid)}, t, { turn_id: r.turn_id, index, at: Math.round(r.t0 * 1000), declared: r.declared }))), __fv.renderHeldChips(), true)`);
const enter = async (sid) => {
  await ev(`__fv.selectSession(${JSON.stringify(sid)}, { by: "row" }).then(() => true)`);
  await waitFor(`__fv.state.activeId === ${JSON.stringify(sid)} && !!__fv.state.stream`, 8000);
};
const touch = async () => {
  const tb = await ev(`(() => { const b = document.getElementById("transcript").getBoundingClientRect(); return { x: b.left + 20, y: b.top + 20 }; })()`);
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: tb.x, y: tb.y, button: "left", clickCount: 1 });
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: tb.x, y: tb.y, button: "left", clickCount: 1 });
  await sleep(200);
};
const live = (turn, texts, { declared = "news", end = true, from = 0 } = {}) => `(() => {
  const s = __fv.state.stream;
  if (${from} === 0) s.onEvent({ external: true, type: "turn_start", turn_id: ${JSON.stringify(turn)}, origin: "agent", source: "terminal" });
  ${JSON.stringify(texts)}.forEach((text, k) => s.onEvent({ external: true, type: "sentence", turn_id: ${JSON.stringify(turn)}, index: ${from} + k, text }));
  if (${end}) s.onEvent({ external: true, type: "turn_end", turn_id: ${JSON.stringify(turn)}, text: ${JSON.stringify(texts.join(" "))}, declared: ${JSON.stringify(declared)} });
  return true;
})()`;

// The catch-up summaries are off by default since Dec 10, 2026 (replysummaries_off_1210.test.mjs): on here.
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("fleetvoice.replySummaries", "true")` });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && !!__fv.rapidSet && !!window.__fvPile && __fv.state.sessions.length > 1", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await waitFor("!!__fv.state.stream", 5000);
await sleep(800);
await touch();
await ev(`(__fv.rapidSet(false), __fv.rapidNow().done = __fv.rapidQueue().flatMap((c) => c.keys), true)`);
await idle(20000);

// ---------- a. three or more unheard, summary ready on entry ----------
if (runs("a")) {
  const R = [["ext-a1", ["The nightly build of the voice app failed on its lint step in two files today."]],
    ["ext-a2", ["Both lint errors are fixed and the change is pushed to the main branch now."]],
    ["ext-a3", ["The rerun passed and the test Mac is deployed with a green health check."]]];
  const t = nowS() - 900;
  const SUM = "The build failed on lint, both fixes are pushed, and the rerun deployed cleanly to the test Mac.";
  const turns = R.map(([turn, texts], i) => ({ turn_id: turn, t0: t + i * 60, quiet: false, headline: texts[0], needs: false, text: texts.join(" ") }));
  const S = await session("SummaryBot", R.map(([turn, texts], i) => row(turn, texts, t + i * 60)),
    { hash: "pile-a", count: 3, needs: false, settled: true, turns, state: "ready", reason: null, summary: { text: SUM, spoken: SUM, needs: null, changed: SUM }, model: "m" });
  await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
  const n0 = (await ttsLog()).length;
  await enter(S);
  check("a: the summary is said on entry", await waitFor(`(window.__clogData || []).some((e) => e.ev === "summary-spoken" && e.pile === "pile-a")`, 12000), JSON.stringify(await logs("pile-summary")));
  await waitFor(`(window.__clogData || []).some((e) => e.ev === "pile-finish" && e.pile === "pile-a")`, 30000);
  await idle();
  let said = await saidSince(n0);
  check("a: its words are heard", idx(said, "The build failed on lint") >= 0, JSON.stringify(said));
  check("a: no covered reply plays raw", R.every(([, tx]) => idx(said, tx[0]) < 0), JSON.stringify(said));
  check("a: nothing blocked as backward", (await blockedIn(S)).length === 0, JSON.stringify(await blockedIn(S)));
  const markA = await markOf(S);
  console.log(`     a: mark after the summary: ${JSON.stringify(markA)}`);
  // A reconnect's catch-up finds the same rows still unheard (the bridge's record lags): not said raw.
  const n1 = (await ttsLog()).length;
  await ev(`__fv.checkUnheard("reconnect").then(() => true)`);
  await sleep(2500);
  await idle();
  said = await saidSince(n1);
  check("a: a reconnect's catch-up does not play the covered replies", R.every(([, tx]) => idx(said, tx[0]) < 0), JSON.stringify(said));
  // A reply that arrives later still plays.
  const NEW = ["One more thing: the release notes for the build are written and in the drafts folder."];
  await ev(live("ext-a4", NEW));
  check("a: a later reply still plays", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n1}).some((x) => x.text.includes("release notes for the build")))`, 15000), JSON.stringify(await saidSince(n1)));
  await idle();
  check("a: still nothing blocked", (await blockedIn(S)).length === 0, JSON.stringify(await blockedIn(S)));
  console.log(`     a: mark after the later reply: ${JSON.stringify(await markOf(S))}`);
  await ev(`__fv.selectSession(${JSON.stringify(A)}, { by: "row" }).then(() => true)`);
  await idle();
}

// ---------- b. the expanded summary bubble's play button ----------
if (runs("b")) {
  const R = [["ext-b1", "The inventory sheet is updated with the November counts for every bin."],
    ["ext-b2", "Three bins were short and I opened a reorder for each of them this morning."],
    ["ext-b3", "The reorders ship Tuesday and the sheet now flags short bins in red."]];
  const t = nowS() - 1200;
  const SUM = "The inventory is counted, three short bins are reordered for Tuesday, and the sheet flags short bins.";
  const turns = R.map(([turn, text], i) => ({ turn_id: turn, t0: t + i * 60, quiet: false, headline: text, needs: false, text }));
  const hist = [{ role: "user", text: "Please count the inventory and reorder what is short.", ts: new Date((t - 60) * 1000).toISOString() },
    ...R.map(([, text], i) => ({ role: "assistant", text, ts: new Date((t + i * 60) * 1000).toISOString() }))];
  const S = await session("StockBot", R.map(([turn, text], i) => row(turn, [text], t + i * 60)),
    { hash: "pile-b", count: 3, needs: false, settled: true, turns, state: "ready", reason: null, summary: { text: SUM, spoken: SUM, needs: null, changed: SUM }, model: "m" }, hist);
  await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
  await enter(S);
  await waitFor(`(window.__clogData || []).some((e) => e.ev === "pile-finish" && e.pile === "pile-b")`, 30000);
  await idle();
  check("b: the bubble is drawn", await waitFor(`!!document.querySelector('#transcript .pile-bubble[data-hash="pile-b"]')`, 5000));
  await ev(`(document.querySelector('#transcript .pile-bubble .pile-toggle').click(), true)`);
  check("b: opened to the full replies", await waitFor(`__fvPile.isOpen(document.querySelector('#transcript .pile-bubble'))`, 3000));
  const n0 = (await ttsLog()).length;
  await ev(`(document.querySelector('#transcript .pile-bubble > .replay-rail > .replay-btn').click(), true)`);
  check("b: pile-play-open", await waitFor(`(window.__clogData || []).some((e) => e.ev === "pile-play-open" && e.pile === "pile-b")`, 5000));
  await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n0}).some((x) => x.text.includes("reorders ship Tuesday")))`, 30000);
  await idle();
  const said = await saidSince(n0);
  const order = R.map(([, text]) => idx(said, text.slice(0, 30)));
  check("b: the full replies, oldest to newest", order.every((i) => i >= 0) && order[0] < order[1] && order[1] < order[2], JSON.stringify(said));
  check("b: not the summary", idx(said, "three short bins are reordered") < 0, JSON.stringify(said));
  check("b: nothing blocked as backward", (await blockedIn(S)).length === 0, JSON.stringify(await blockedIn(S)));
  await ev(`__fv.selectSession(${JSON.stringify(A)}, { by: "row" }).then(() => true)`);
  await idle();
}

// ---------- c. the summary not ready within the late look ----------
if (runs("c")) {
  const R = [["ext-c1", "The supplier sent the new quote for the aluminum frames this afternoon."],
    ["ext-c2", "It is eight percent higher than last time because of the anodizing step."],
    ["ext-c3", "A second supplier can do the same frames for the old price in three weeks."],
    ["ext-c4", "The frames from the second supplier are ordered as a sample, arriving Friday."]];
  const t = nowS() - 1500;
  const turns = R.map(([turn, text], i) => ({ turn_id: turn, t0: t + i * 60, quiet: false, headline: text, needs: false, text }));
  const making = { hash: "pile-c", count: 4, needs: false, settled: true, turns, state: "making", reason: null, summary: null, model: null };
  const S = await session("FrameBot", R.map(([turn, text], i) => row(turn, [text], t + i * 60)), making);
  await hold(S, R.map(([turn, text], i) => row(turn, [text], t + i * 60)));
  await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
  const n0 = (await ttsLog()).length;
  await enter(S);
  check("c: the fallback (summary not ready)", await waitFor(`(window.__clogData || []).some((e) => e.ev === "pile-fallback")`, 10000), JSON.stringify(await logs("pile-summary")));
  check("c: the late look gives up", await waitFor(`(window.__clogData || []).some((e) => e.ev === "summary-late-skip" && e.reason === "timeout")`, 20000), JSON.stringify(await logs("summary-late-skip")));
  await idle();
  await sleep(1500);
  let said = await saidSince(n0);
  check("c: the newest is said", idx(said, R[3][1].slice(0, 30)) >= 0, JSON.stringify(said) + JSON.stringify(await trail()));
  check("c: the older ones are not said", R.slice(0, 3).every(([, tx]) => idx(said, tx.slice(0, 30)) < 0), JSON.stringify(said));
  const mark = await markOf(S);
  check("c: the mark is the newest", mark?.turn === "ext-c4", JSON.stringify(mark));
  // Next entry: the newest heard; the three older still unheard, their summary ready.
  await ev(`__fv.selectSession(${JSON.stringify(A)}, { by: "row" }).then(() => true)`);
  await idle();
  const SUM = "The new frame quote is eight percent higher, so a sample from a second supplier at the old price arrives Friday.";
  await post("/mock/receipts", { sid: S, rows: R.map(([turn, text], i) => row(turn, [text], t + i * 60, i === 3 ? { heard: 1 } : {})) });
  await post("/mock/pile", { sid: S, pile: { hash: "pile-c2", count: 3, needs: false, settled: true, turns: turns.slice(0, 3), state: "ready", reason: null, summary: { text: SUM, spoken: SUM, needs: null, changed: SUM }, model: "m" } });
  const n1 = (await ttsLog()).length;
  await enter(S);
  check("c: next entry, their summary is said", await waitFor(`(window.__clogData || []).some((e) => e.ev === "summary-spoken" && e.pile === "pile-c2")`, 12000), JSON.stringify(await logs("pile-summary")));
  await waitFor(`(window.__clogData || []).some((e) => e.ev === "pile-finish" && e.pile === "pile-c2")`, 30000);
  await idle();
  said = await saidSince(n1);
  check("c: its words are heard", idx(said, "eight percent higher, so a sample") >= 0, JSON.stringify(said));
  check("c: no older reply raw", R.slice(0, 3).every(([, tx]) => idx(said, tx.slice(0, 30)) < 0), JSON.stringify(said));
  await ev(`__fv.selectSession(${JSON.stringify(A)}, { by: "row" }).then(() => true)`);
  await idle();
}

// ---------- d. two unheard replies on entry ----------
if (runs("d")) {
  const OLD = "The garden lights on the north fence are rewired and all twelve work again.";
  const NEW = "The timer for the garden lights is set to turn them off at eleven at night.";
  const t = nowS() - 600;
  const S = await session("GardenBot", [row("ext-d1", [OLD], t), row("ext-d2", [NEW], t + 120)], null);
  await hold(S, [row("ext-d1", [OLD], t), row("ext-d2", [NEW], t + 120)]);
  await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
  let n0 = (await ttsLog()).length;
  await enter(S);
  await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n0}).some((x) => x.text.includes("turn them off at eleven")))`, 20000);
  await idle();
  let said = await saidSince(n0);
  check("d: oldest, then newest", idx(said, OLD.slice(0, 30)) >= 0 && idx(said, OLD.slice(0, 30)) < idx(said, NEW.slice(0, 30)), JSON.stringify(said) + JSON.stringify(await trail()));
  check("d: nothing blocked as backward", (await blockedIn(S)).length === 0, JSON.stringify(await blockedIn(S)));
  await ev(`__fv.selectSession(${JSON.stringify(A)}, { by: "row" }).then(() => true)`);
  await idle();

  // An owed answer among them: the newer one answers his message (kept owed while he was away).
  const OLD2 = "The porch camera is back online after the router restart this afternoon.";
  const OWED = ["Yes, the side gate camera can record at night too.", "I turned on its infrared mode and it saves clips for seven days."];
  const t2 = nowS() - 500;
  const S2 = await session("CameraBot", [row("ext-d3", [OLD2], t2), row("ext-d4", OWED, t2 + 120)], null);
  await hold(S2, [row("ext-d3", [OLD2], t2), row("ext-d4", OWED, t2 + 120)]);
  await ev(`(__fv.kept.expect(${JSON.stringify(S2)}, "ext-d4", ${Math.round((t2 + 120) * 1000)}),
    __fv.kept.update(${JSON.stringify(S2)}, "ext-d4", { texts: ${JSON.stringify(OWED)}, ended: true, at: ${Math.round((t2 + 120) * 1000)}, declared: "news" }), true)`);
  await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
  n0 = (await ttsLog()).length;
  await enter(S2);
  await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n0}).some((x) => x.text.includes("saves clips for seven days")))`, 20000);
  await sleep(1500);
  await idle();
  said = await saidSince(n0);
  const iOwed = idx(said, OWED[0].slice(0, 30));
  const played = async (k) => ev(`__fv.spokenKeys.has(${JSON.stringify(k)})`);
  check("d: with an owed answer: the owed answer is said", iOwed >= 0 && (await played("ext-d4:0")), JSON.stringify(said));
  // As built (forward-only handoff, Dec 6): the owed answer goes first on entry (sayKeptFirst "enter");
  // an unheard reply older than it is then held back by the gate (it stays unheard and outlined)
  // rather than said after it. Never a jump back.
  const oldPlayed = await played("ext-d3:0");
  const bl = await blockedIn(S2);
  check("d: with an owed answer: the older reply never plays after it (no jump back)", !oldPlayed, JSON.stringify({ said, bl }));
  console.log(`     d: older reply before the owed answer: ${oldPlayed ? "played" : "not played, held back by the gate"} (${bl.length} blocked)`);
  await ev(`__fv.selectSession(${JSON.stringify(A)}, { by: "row" }).then(() => true)`);
  await idle();
}

// ---------- f. his press on an old reply and on Previous ----------
if (runs("f")) {
  const S = await session("PressBot", [], null);
  await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
  await enter(S);
  await idle();
  const X = ["The old report says the shop roof needs new flashing before winter.", "A roofer can come on the twelfth."];
  const n0 = (await ttsLog()).length;
  await ev(live("ext-fx", X));
  await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n0}).some((x) => x.text.includes("come on the twelfth")))`, 15000);
  await idle();
  await sleep(1000);
  // His message, its answer (owed) begins; he presses the old reply's play button while it plays.
  const before = (await logs("answer-expected")).length;
  await ev(`__fv.sendText("meanwhile, what did the roofer say about the price").then(() => true)`);
  await waitFor(`(window.__clogData || []).filter((e) => e.ev === "answer-expected").length > ${before}`, 8000);
  const T = (await logs("answer-expected")).slice(-1)[0]?.turn;
  const O = ["The roofer quoted nine hundred dollars for the flashing and two hours of work.", "That includes the sealant and the haul-away of the old metal.",
    "He can start at eight in the morning.", "He needs a yes by Thursday to keep the date."];
  await ev(`(__fv.state.stream.onEvent({ type: "turn_start", turn_id: ${JSON.stringify(T)} }), true)`);
  await ev(`(${JSON.stringify(O)}.forEach((text, index) => __fv.state.stream.onEvent({ type: "sentence", turn_id: ${JSON.stringify(T)}, index, text })), true)`);
  await waitFor(`__fv.spokenKeys.has(${JSON.stringify(`${T}:0`)})`, 15000);
  await sleep(2600); // his press comes more than 2 s (FORWARD_SLACK_MS) after the answer began
  const markBefore = await markOf(S);
  const n1 = (await ttsLog()).length;
  await ev(`(() => { const b = document.querySelector('#transcript .msg.assistant[data-turn-id="ext-fx"] > .replay-rail > .replay-btn') || document.querySelector('#transcript .msg.assistant[data-turn-id="ext-fx"] .replay-btn'); b.click(); return true; })()`);
  check("f: his press plays the old reply", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n1}).some((x) => x.text.includes("shop roof needs new flashing")))`, 10000), JSON.stringify(await saidSince(n1)));
  await ev(`(__fv.state.stream.onEvent({ type: "turn_end", turn_id: ${JSON.stringify(T)}, text: ${JSON.stringify(O.join(" "))}, declared: "news" }), true)`);
  await idle();
  const markAfter = await markOf(S);
  console.log(`     f: mark before the press ${JSON.stringify(markBefore)}, after ${JSON.stringify(markAfter)}`);
  check("f: the press on the older reply does not move the mark", markAfter?.turn === markBefore?.turn && markAfter?.at === markBefore?.at, JSON.stringify({ markBefore, markAfter }));
  // He leaves and comes back: the owed answer the press cut is offered from its first sentence.
  await ev(`__fv.selectSession(${JSON.stringify(A)}, { by: "row" }).then(() => true)`);
  await idle();
  const n2 = (await ttsLog()).length;
  await enter(S);
  await sleep(2500);
  await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n2}).some((x) => x.text.includes("yes by Thursday")))`, 15000);
  await idle();
  const said = await saidSince(n2);
  const bl = (await blockedIn(S)).filter((e) => e.id === T);
  check("f: back, the owed answer is not blocked as backward", bl.length === 0, JSON.stringify(bl.slice(0, 2)));
  check("f: back, the owed answer is said", idx(said, "yes by Thursday") >= 0, JSON.stringify({ said, owed: await logs("owed-on-enter") }));
  // Previous: his press plays the sentence before; the mark never goes back.
  const m0 = await markOf(S);
  const n3 = (await ttsLog()).length;
  const NEWER = ["The roofer confirmed the eighth by text.", "He will bring the flashing himself."];
  await ev(live("ext-fy", NEWER));
  await waitFor(`__fv.spokenKeys.has("ext-fy:1") || __fv.queue.playing?.meta?.turn_id === "ext-fy" && __fv.queue.playing?.meta?.index === 1`, 15000);
  await ev(`(__fv.queue.replayPrevious(), true)`);
  await idle();
  const said3 = await saidSince(n3);
  check("f: Previous plays the sentence again", said3.filter((t) => t.includes("confirmed the eighth")).length >= 2 || said3.filter((t) => t.includes("bring the flashing")).length >= 2, JSON.stringify(said3));
  const m1 = await markOf(S);
  check("f: the mark never goes back", m1 && (!m0 || m1.at >= m0.at), JSON.stringify({ m0, m1 }));
  check("f: nothing of his press blocked", (await blockedIn(S)).filter((e) => e.id === "ext-fy").length === 0, JSON.stringify(await blockedIn(S)));
  await ev(`__fv.selectSession(${JSON.stringify(A)}, { by: "row" }).then(() => true)`);
  await idle();
}

// ---------- g. a late-delivered message of his ----------
if (runs("g")) {
  const S = await session("LateBot", [], null);
  await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
  await enter(S);
  await idle();
  const R1 = ["The packing slips for the Etsy orders are printed and on the table."];
  const n0 = (await ttsLog()).length;
  await ev(live("ext-g1", R1));
  await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n0}).some((x) => x.text.includes("packing slips")))`, 15000);
  await idle();
  const m0 = await markOf(S);
  const order0 = await ev(`[...document.querySelectorAll('#transcript .msg.assistant[data-turn-id]')].map((b) => b.dataset.turnId)`);
  // His message said two minutes ago reaches the session now: the transcript row carries the late note.
  const late = new Date(Date.now() - 120000);
  await ev(`(__fv.addMessage("user", "Also print the return labels please [Sent at ${late.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}, arrived 2 min late]", ${JSON.stringify(late.toISOString())}), true)`);
  await sleep(500);
  const m1 = await markOf(S);
  const order1 = await ev(`[...document.querySelectorAll('#transcript .msg.assistant[data-turn-id]')].map((b) => b.dataset.turnId)`);
  check("g: the mark is not moved by it", JSON.stringify(m0) === JSON.stringify(m1), JSON.stringify({ m0, m1 }));
  check("g: the replies keep their order", JSON.stringify(order0) === JSON.stringify(order1), JSON.stringify({ order0, order1 }));
  check("g: the late note is not shown", !(await ev(`[...document.querySelectorAll('#transcript .msg.user')].some((b) => b.textContent.includes("arrived 2 min late"))`)));
  const n1 = (await ttsLog()).length;
  await ev(live("ext-g2", ["The return labels are printed too and stacked with the slips."]));
  check("g: a reply after it still plays", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n1}).some((x) => x.text.includes("return labels are printed")))`, 15000), JSON.stringify(await saidSince(n1)));
  await idle();
  check("g: nothing blocked as backward", (await blockedIn(S)).length === 0, JSON.stringify(await blockedIn(S)));
  check("g: the old reply did not replay", (await saidSince(n1)).filter((t) => t.includes("packing slips")).length === 0, JSON.stringify(await saidSince(n1)));
}

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} FAILED` : "playbackcombined ok");
process.exit(fails ? 1 : 0);
