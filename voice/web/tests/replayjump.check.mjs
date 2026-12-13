// Headless check: a reply that is playing, or was played to its end, never starts again by itself
// (Casey, Dec 6, about 11:40 AM: [the owner's words, omitted]
// ).
// Today's 11:22 AM sequence (OperatorLab 5f690d79, turn e9a00e34744f) replayed on the real app.js
// against the mock bridge:
//   he sends a message (owed: answer-expected); its headline streams as sentences 0 to 2 and plays;
//   once sentence 0 has been said, the final reply streams as 3 to 5 and the turn ends; the
//   once-a-second safety net (releaseHeld) offers the owed answer from its first sentence.
//  1. sentence 0 is queued once only (the old code queued it again, behind sentence 5)
//  2. speech-restart-blocked is logged for it, why "playing"
//  3. every sentence is said once, in order, and the answer closes as heard
//  4. offered again after it was heard to its end (the 10:08 case after the queue drained): nothing
//     is queued, speech-restart-blocked why "heard-to-end"
//   node web/tests/replayjump.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("rj")}`,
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
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
  return false;
};
const logs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && !!__fv.rapidSet && __fv.state.sessions.length > 1", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
const A = "11111111-aaaa-4bbb-8ccc-000000000001";
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await waitFor("!!__fv.state.stream", 5000);
await sleep(800);
// A tap (the page is not "quiet" any more) and Lightning round off.
const tb = await ev(`(() => { const b = document.getElementById("transcript").getBoundingClientRect(); return { x: b.left + 20, y: b.top + 20 }; })()`);
await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: tb.x, y: tb.y, button: "left", clickCount: 1 });
await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: tb.x, y: tb.y, button: "left", clickCount: 1 });
await sleep(300);
await ev(`(__fv.rapidSet(false), true)`);

// Every sentence queued, by turn and index (the page's one queue).
await ev(`(() => {
  window.__enq = [];
  const q = __fv.queue, orig = q.enqueue.bind(q);
  q.enqueue = (text, opts, meta) => (window.__enq.push({ turn: meta?.turn_id ?? null, index: meta?.index ?? null, text }), orig(text, opts, meta));
  return true;
})()`);

// His message: "meanwhile" makes the mock write no reply of its own; the turn is ours to stream.
const before = (await logs("answer-expected")).length;
await ev(`__fv.sendText("meanwhile, make the lightning sounds again").then(() => true)`);
await waitFor(`(window.__clogData || []).filter((e) => e.ev === "answer-expected").length > ${before}`, 8000);
const TURN = (await logs("answer-expected")).slice(-1)[0]?.turn;
check("his message is owed an answer", Boolean(TURN));

const HEAD = ["Fair.", "I steered them too soft.", "Making new ones that actually sound like lightning."];
const FINAL = ["Fair, and that was my mistake: I told the first agent to avoid zaps and thunder, so you got bells and sparkles.",
  "Four new ones are being made that read as lightning on first hearing.", "I'll put them in the same drafts folder when they're rendered."];
const sentences = (list, from) => `(() => {
  const s = __fv.state.stream;
  ${JSON.stringify(list)}.forEach((text, k) => s.onEvent({ type: "sentence", turn_id: ${JSON.stringify(TURN)}, index: ${from} + k, text }));
  return true;
})()`;
await ev(`(__fv.state.stream.onEvent({ type: "turn_start", turn_id: ${JSON.stringify(TURN)} }), true)`);
await ev(sentences(HEAD, 0));
// 11:22:00 to 11:22:02: sentence 0 said, 1 playing.
const said0 = await waitFor(`__fv.spokenKeys.has(${JSON.stringify(`${TURN}:0`)}) && (__fv.queue.playing?.meta?.index ?? -1) >= 1`, 15000);
check("the headline's first sentence is said, the next one is playing", said0, JSON.stringify(await ev("__fv.queue.playing?.meta || null")));
// 11:22:02: the final reply and the turn's end, then the safety net.
await ev(sentences(FINAL, 3));
await ev(`(__fv.state.stream.onEvent({ type: "turn_end", turn_id: ${JSON.stringify(TURN)}, text: ${JSON.stringify([...HEAD, ...FINAL].join(" "))}, declared: "news" }), true)`);
await sleep(300);
await ev(`(__fv.releaseHeld(), true)`);
await sleep(1500); // the page's own safety net runs too

const enq0 = async () => (await ev("window.__enq")).filter((x) => x.turn === TURN && x.index === 0).length;
check("1: sentence 0 is queued once only", (await enq0()) === 1, JSON.stringify((await ev("window.__enq")).filter((x) => x.turn === TURN).map((x) => x.index)));
// Since a17b4df8 (Dec 10, the one choke point in speakRun) a sentence heard to its end in this visit
// is refused first, as speak-heard-refused heard "visit"; one not yet heard is still
// speech-restart-blocked why "playing". Either way it is refused and logged.
const refusedLogs = async () => [...(await logs("speech-restart-blocked")), ...(await logs("speak-heard-refused"))].filter((e) => e.turn === TURN);
const blocked = await refusedLogs();
check("2: the offer of sentence 0 is refused (speech-restart-blocked playing, or speak-heard-refused visit)",
  blocked.some((e) => e.index === 0 && (e.why === "playing" || e.heard === "visit")), JSON.stringify(blocked));

check("3: heard to its end, it closes", await waitFor(`(window.__clogData || []).some((e) => e.ev === "answer-closed" && e.turn === ${JSON.stringify(TURN)} && e.how === "heard")`, 40000), JSON.stringify(await logs("answer-closed")));
await waitFor("!__fv.queue.isActive", 15000);
const order = (await ev("window.__enq")).filter((x) => x.turn === TURN).map((x) => x.index);
check("3: every sentence once, in order", JSON.stringify(order) === JSON.stringify([0, 1, 2, 3, 4, 5]), JSON.stringify(order));

// 4. Offered again from its first sentence after it was played to its end.
const n4 = (await ev("window.__enq")).length;
const c4 = await ev("(window.__clogData || []).length");
await ev(`(${JSON.stringify([...HEAD, ...FINAL])}.forEach((t, index) => __fv.speak(t, ${JSON.stringify(A)}, { turn_id: ${JSON.stringify(TURN)}, index, fromStart: true, heldNeverHeard: true })), true)`);
await sleep(500);
check("4: played to its end, nothing is queued again", (await ev("window.__enq")).length === n4, JSON.stringify((await ev("window.__enq")).slice(n4)));
const b4n = new Set((await ev(`(window.__clogData || []).slice(${c4})`)).filter((e) => e.turn === TURN &&
  ((e.ev === "speech-restart-blocked" && e.why === "heard-to-end") || (e.ev === "speak-heard-refused" && e.heard === "visit"))).map((e) => e.index));
check("4: each of the 6 sentences is refused (heard-to-end, or speak-heard-refused visit)", b4n.size === 6, JSON.stringify([...b4n]));
// His own press still plays it (force).
await ev(`(__fv.speak(${JSON.stringify(HEAD[0])}, ${JSON.stringify(A)}, { turn_id: ${JSON.stringify(TURN)}, index: 0, fromStart: true, force: true }), true)`);
await sleep(300);
check("4: his own press still plays it", (await ev("window.__enq")).length === n4 + 1);
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(fails ? `${fails} FAILED` : "replayjump ok");
process.exit(fails ? 1 : 0);
