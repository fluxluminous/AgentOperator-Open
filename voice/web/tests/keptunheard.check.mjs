// Headless check: a reply that came during his hold is not closed by his send (Casey, Dec 6, 2:07
// AM: [the owner's words, omitted]
// ). The Dec 6 case (study weird-things-study-2026-12-06.md,
// finding 3), replayed on the real app.js against the mock bridge:
//   a hold opens in session A; a news reply (4 sentences) and then a [needs you] reply (the loops
//   feed, 3 sentences) arrive under it; he sends; "From earlier" begins; after its first sentence he
//   taps another session.
//  1. his send keeps both unheard (reply-kept-unheard; no "reply-read ... replied" for the question)
//     and does not tell the bridge the question was seen
//  2. Fix 2: the question plays first, led by "From earlier:", the older news after it
//  3. after he leaves, A's notice shows the question (needs), the bolt counts it
//  4. a tap on the notice plays it from its first sentence; heard to the end it closes
//     (reply-marked heard) and the notice goes
//   node web/tests/keptunheard.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("ku")}`,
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
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
const A = "11111111-aaaa-4bbb-8ccc-000000000001";
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await waitFor("!!__fv.state.stream", 5000);
await sleep(800);
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
// He is here (not away): a touch.
const tb = await ev(`(() => { const b = document.getElementById("transcript").getBoundingClientRect(); return { x: b.left + 20, y: b.top + 20 }; })()`);
await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: tb.x, y: tb.y, button: "left", clickCount: 1 });
await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: tb.x, y: tb.y, button: "left", clickCount: 1 });
await sleep(300);

const NEWS = ["The study of tonight is written up in the handoff folder.", "Nine findings are in it, ranked by how much they got in your way.", "The worst one is the late transcript that ended a reply.", "It is fixed on the branch and waits for a merge."];
const LOOPS = ["The loops feed is ready to try in the Lightning round.", "It reads every agent's open loops and offers the dated ones first.", "Should I turn it on for you now?"];
const extTurn = (turn, texts, declared = null) => `(() => {
  const s = __fv.state.stream;
  const full = ${JSON.stringify(texts)}.join(" ");
  s.onEvent({ external: true, type: "turn_start", turn_id: ${JSON.stringify(turn)}, origin: "agent", source: "terminal" });
  s.onEvent({ external: true, type: "delta", turn_id: ${JSON.stringify(turn)}, text: full });
  ${JSON.stringify(texts)}.forEach((text, index) => s.onEvent({ external: true, type: "sentence", turn_id: ${JSON.stringify(turn)}, index, text }));
  s.onEvent({ external: true, type: "turn_end", turn_id: ${JSON.stringify(turn)}, text: full, declared: ${JSON.stringify(declared)} });
  return true;
})()`;

// His hold opens (the app's talk), and the two replies land under it.
await ev(`(__fv.nativeTalks.event({ type: "begin", uid: "hold-1" }), true)`);
check("the hold is open", await ev("__fv.talkOpen()"));
await ev(extTurn("ext-news1", NEWS));
await sleep(200);
await ev(extTurn("ext-loops1", LOOPS, "needs"));
await sleep(300);
check("nothing is said over his hold", !(await ttsLog()).some((t) => LOOPS.some((l) => t.includes(l)) || NEWS.some((l) => t.includes(l))));
const n0 = (await ttsLog()).length;
// Released: transcribed and sent (the pipeline holds the release until the send is made).
await ev(`(__fv.state.utterancePipeline = (__fv.state.utterancePipeline || 0) + 1, __fv.nativeTalks.event({ type: "end", uid: "hold-1" }), true)`);
// His bubble is drawn at the release (app.js handleUtterance): the caught-up marker moves then.
await ev(`(() => { const t = "Here is what I think about the routing plan for the board."; const b = __fv.addMessage("user", t); return __fv.sendText(t, { bubble: b }).then(() => true); })()`);
await ev(`(__fv.state.utterancePipeline--, __fv.releaseHeld?.(), true)`);

// 1.
const kept = await logs("reply-kept-unheard");
check("1: his send keeps the question unheard", kept.some((e) => e.turn === "ext-loops1" && e.kind === "needs" && /hold/.test(e.why)), JSON.stringify(kept));
check("1: and the news under the hold too", kept.some((e) => e.turn === "ext-news1" && e.kind === "news"), JSON.stringify(kept));
const replied = (await logs("reply-read")).filter((e) => e.reason === "replied" && e.turn === "ext-loops1");
check("1: the question is not marked read by his send", replied.length === 0, JSON.stringify(replied));

// 2.
check("2: From earlier plays", await waitFor(`(window.__clogData || []).some((e) => e.ev === "held-replies-play")`, 5000));
await waitFor("false", 1500);
const said = (await ttsLog()).slice(n0);
const iQ = said.findIndex((t) => t.includes(LOOPS[0]));
const iN = said.findIndex((t) => t.includes(NEWS[0]));
check("2: the question before the older news", iQ >= 0 && (iN < 0 || iQ < iN), JSON.stringify(said));
check("2: led by From earlier", iQ >= 0 && /^From earlier/.test(said[iQ]), JSON.stringify(said[iQ]));

// He taps another session after the first sentence (2:00:12 AM).
await ev(`__fv.selectSession(${JSON.stringify(B)}, { by: "row" }).then(() => true)`);
await sleep(800);
await ev(`(__fv.renderHeldChips(), true)`);

// 3.
const item = () => ev(`(__fv.noticeItems() || []).filter((c) => c.sid === ${JSON.stringify(A)}).map((c) => ({ needs: c.needs, turn: c.turn, kept: (c.keptNeeds || []).map((k) => k.turn) }))`);
check("3: A has a notice that needs him", await waitFor(`(__fv.noticeItems() || []).some((c) => c.sid === ${JSON.stringify(A)} && c.needs)`, 5000), JSON.stringify(await item()));
check("3: about the question", JSON.stringify(await item()).includes("ext-loops1"), JSON.stringify(await item()));
check("3: drawn", await waitFor(`[...document.querySelectorAll("#heldChips .held-chip-wrap")].some((w) => w.dataset.sid === ${JSON.stringify(A)} && w.dataset.kind === "needs")`, 5000));
check("3: the bolt counts it", await waitFor(`__fv.rapidQueue().some((c) => c.sid === ${JSON.stringify(A)} && c.kind !== "unseen")`, 3000));

// 4.
const n1 = (await ttsLog()).length;
const box = await ev(`(() => { const b = document.querySelector('#heldChips .held-chip-wrap[data-sid="${A}"] .held-chip').getBoundingClientRect(); return { x: b.left + 30, y: b.top + b.height / 2 }; })()`);
await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
check("4: the tap opens A", await waitFor(`__fv.state.activeId === ${JSON.stringify(A)}`));
await waitFor(`(window.__clogData || []).some((e) => e.ev === "reply-marked" && e.turn === "ext-loops1" && e.how === "heard")`, 20000);
const said2 = (await ttsLog()).slice(n1);
const j = said2.findIndex((t) => t.includes(LOOPS[0]));
check("4: the question plays from its first sentence", j >= 0, JSON.stringify(said2));
check("4: all of it", LOOPS.every((l) => said2.some((t) => t.includes(l))), JSON.stringify(said2));
const marked = await logs("reply-marked");
check("4: heard to the end, it closes (reply-marked heard)", marked.some((e) => e.turn === "ext-loops1" && e.how === "heard" && e.kept), JSON.stringify(marked.slice(-4)));
check("4: and is no longer kept", !(await ev(`__fv.kept?.has(${JSON.stringify(A)}, "ext-loops1")`)));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(fails ? `${fails} FAILED` : "keptunheard ok");
process.exit(fails ? 1 : 0);
