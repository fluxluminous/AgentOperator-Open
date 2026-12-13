// Headless check: Lightning round, first called rapid fire mode (H-023, 2026-12-05; rapidfire.js, app.js rapidTick).
//  1. the lightning bolt in the header: off, then on (aria-pressed), with screenshots of both
//  2. on: he is taken to the agent whose last reply asks him something; its name is said first,
//     then its question (in that order, in the tts log)
//  3. while he is there and has not answered, a question elsewhere does not move him
//  4. his answer delivered (the agent starts working): he goes to the next one waiting
//  5. nobody waiting: he stays where he is (no move to the operator); a new question takes him
//  6. unsent text in the field holds him; cleared, he goes
//  7. his own switch is his choice: not taken away before he answers there
//  8. a reply he already heard never moves him; off: nothing moves him
//  9. the backlog: turned on with agents he never wrote to waiting (receipts only, one on another
//     Mac), he goes to the first at once (a question before unseen news), hears its name and then
//     its reply; his answer takes him to the next, name then reply
// 10. skip (right edge dragged left): the agent he is on goes to the bottom, he goes to the next,
//     name first; back (left edge dragged right): the agent he was with before, his choice
// 11. A separate next-agent button (amber, a small bolt) with an agent waiting skips to it; Next stays normal
// 12. reply kinds: news alone never enters the rotation; an [ack] on screen is not spoken; news
//     here is heard; the news of an agent he was moved from waits there; an ack there is shown
//     only; a [needs you] there takes him back in turn
//   node web/tests/rapidfire.check.mjs        (needs Chrome and node 22)
//   SHOTS=<dir> to save the two header screenshots there.
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync } from "node:fs";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("rf")}`,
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
const waitFor = async (expr, ms = 20000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(150)) if (await ev(expr)) return true;
  return false;
};
const shot = async (name) => {
  const dir = process.env.SHOTS;
  if (!dir) return;
  const r = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 390, height: 300, scale: 2 } });
  writeFileSync(join(dir, name), Buffer.from(r.result.data, "base64"));
  console.log(`     saved ${join(dir, name)}`);
};

const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const ttsLog = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
const logs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const active = () => ev("__fv.state.activeId");
const OP = "44444444-aaaa-4bbb-8ccc-000000000004"; // the operator
const HB = "55555555-aaaa-4bbb-8ccc-000000000005"; // FitBot
const ask = (sid, turn, texts) => ev(`(${JSON.stringify(texts)}.forEach((t, i) => __fv.holdForSession(${JSON.stringify(sid)}, t, { turn_id: ${JSON.stringify(turn)}, index: i, at: Date.now() })), true)`);

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0 });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor("!!window.__fv && !!__fv.rapidSet && __fv.state.sessions.length > 3", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
await ev(`(document.body.click(), true)`); // a touch: replies speak (not quiet after load)
await ev(`__fv.selectSession(${JSON.stringify(OP)}).then(() => true)`);
await sleep(1200);

// 1. The bolt: off.
check("1: the bolt is in the header, off", await ev(`document.querySelector(".topbar #rapidFireBtn")?.getAttribute("aria-pressed") === "false"`));
check("1: its label says what it is", /Lightning round: off/.test(await ev(`document.getElementById("rapidFireBtn").title`)));
await shot("lightning-round-off.png");

// 8. Off: a question does not move him. A status update with the mode on never does either.
await ask(HB, "q-off", ["Should I log the run as cardio?"]);
await sleep(1500);
check("8: off, nothing moves him", (await active()) === OP);
await ev(`(__fv.state.sessionHeld = {}, __fv.renderHeldChips(), true)`);
// The mock's Sketch2CNC is "blocked" (the fleet's turn-end verdict): a real candidate, already
// offered here so the check follows its own questions only.
const pre = await ev(`__fv.rapidQueue().map((c) => c.sid + ":" + c.kind)`);
check("the fleet's blocked verdict counts as a question", pre.includes("22222222-aaaa-4bbb-8ccc-000000000002:verdict"), JSON.stringify(pre));
await ev(`(__fv.rapidNow().done = __fv.rapidQueue().flatMap((c) => c.keys), true)`);
await ev(`document.getElementById("rapidFireBtn").click(), true`);
check("1: on after a tap", await ev(`document.getElementById("rapidFireBtn").getAttribute("aria-pressed") === "true"`));
check("1: the setting is kept", await ev(`localStorage.getItem("fleetvoice.rapidFire") === "true"`));
await shot("lightning-round-on.png");
await ev(`(["Logged your weight.", "All done for today."].forEach((t, i) => __fv.holdForSession(${JSON.stringify(HB)}, t, { turn_id: "s1", index: i, at: Date.now() }, { heard: true })), true)`);
await sleep(4000);
check("8: a reply he already heard never moves him", (await active()) === OP, String(await active()));
check("5: the empty queue is logged", (await logs("rapid-queue-empty")).length >= 1, JSON.stringify(await ev("__fv.rapidNow().last")));

// 2. A question: he is taken there; the name first, then the question.
const n0 = (await ttsLog()).length;
await ask(HB, "q1", ["Your run is in.", "Should I log it as cardio?"]);
check("2: taken to FitBot", await waitFor(`__fv.state.activeId === ${JSON.stringify(HB)}`, 10000), JSON.stringify(await ev("__fv.rapidNow().last")));
check("2: logged as a move", (await logs("rapid-moved")).some((e) => e.to === HB && e.kind === "reply"));
await sleep(2500);
const said = (await ttsLog()).slice(n0);
const iName = said.findIndex((t) => /^FitBot\.$/.test(t));
const iQ = said.findIndex((t) => /Should I log it as cardio/.test(t));
check("2: its name is said, then its question", iName >= 0 && iQ > iName, JSON.stringify(said));

// 3. Not answered yet: a question elsewhere does not move him.
await ask(OP, "q2", ["Do you want the deploy tonight?"]);
await sleep(5000);
check("3: he stays until he answers", (await active()) === HB, JSON.stringify(await ev("__fv.rapidNow().last")));
check("3: held for his answer", (await ev("__fv.rapidNow().last?.why")) === "waiting-answer");

// 4. He answers; the agent starts working: he goes to the next.
await ev(`__fv.sendText("Yes, cardio.").then(() => true)`);
check("4: his answer counted", await waitFor(`(window.__clogData || []).some((e) => e.ev === "rapid-answered")`, 8000));
check("4: taken to the operator's question", await waitFor(`__fv.state.activeId === ${JSON.stringify(OP)}`, 12000), JSON.stringify(await ev("__fv.rapidNow().last")));

// 5. Answer it; nobody waiting: he stays with the operator.
await ev(`__fv.sendText("Not tonight.").then(() => true)`);
await sleep(5000);
check("5: nobody waiting, he stays where he is", (await active()) === OP, JSON.stringify(await logs("rapid-moved")) + JSON.stringify(await logs("rapid-bottom")));
check("5: mode still on", await ev("__fv.rapidNow().on === true"));

// 6. Unsent text holds him; cleared, he goes.
await ev(`(document.getElementById("typeInput").value = "half a thought", true)`);
await ask(HB, "q3", ["One more: did you sleep well?"]);
await sleep(4000);
check("6: unsent text holds him", (await active()) === OP && (await ev("__fv.rapidNow().last?.why")) === "unsent", JSON.stringify(await ev("__fv.rapidNow().last")));
await ev(`(document.getElementById("typeInput").value = "", true)`);
check("6: cleared, he goes", await waitFor(`__fv.state.activeId === ${JSON.stringify(HB)}`, 10000));

// 7. His own switch: not taken away before he answers there.
await ev(`__fv.selectSession(${JSON.stringify(OP)}, { by: "tap" }).then(() => true)`);
await ask(HB, "q4", ["And did you drink water?"]);
await sleep(4500);
check("7: his own switch holds him", (await active()) === OP && (await ev("__fv.rapidNow().last?.why")) === "his-choice", JSON.stringify(await ev("__fv.rapidNow().last")));
// The question he walked away from (q3) is not offered again; q4 is new, it waits for him.
check("7: the queue holds only the new question", JSON.stringify(await ev("__fv.rapidQueue().map((c) => c.key)")) === JSON.stringify([`reply:${HB}:q4`]), JSON.stringify(await ev("__fv.rapidQueue().map((c) => c.key)")));

// Off. Since Dec 8 (H-048) the bolt steps on, the selected agents, off: the round is set off as its third press does (roundpick.check.mjs presses all three).
await ev(`(__fv.rapidSet(false, "tap"), true)`);
check("off after a tap", await ev(`document.getElementById("rapidFireBtn").getAttribute("aria-pressed") === "false" && !__fv.rapidNow().on`));
check("entered and left are logged", (await logs("rapid-entered")).length === 1 && (await logs("rapid-left")).length === 1);

// 9. The backlog (Casey, Dec 5: [the owner's words, omitted]
// ). Three agents he
// never wrote to, known only by their receipts (one on another Mac): nothing held on the page.
await ev(`(__fv.state.sessionHeld = {}, __fv.renderHeldChips(), __fv.rapidNow().done = [...__fv.rapidNow().done, ...__fv.rapidQueue().flatMap((c) => c.keys)], true)`);
const PB = "66666666-aaaa-4bbb-8ccc-000000000006", CB = "77777777-aaaa-4bbb-8ccc-000000000007", GB = "88888888-aaaa-4bbb-8ccc-000000000008", MB = "99999999-aaaa-4bbb-8ccc-000000000009";
const NEWS = "The newsletter went out to all four thousand subscribers this morning, open rate is at thirty one percent so far, and the two broken links from last week are fixed in the archive copy.";
const now = Date.now();
const row = (sid, name, machine) => mockPost("/mock/session", { session_id: sid, name, machine, attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: now - 60000, voice: "am_adam" });
const rcpt = (turn, texts, minsAgo) => ({ turn_id: turn, texts, sentences: texts.length, heard: 0, seen: null, ended: true, t0: (now - minsAgo * 60000) / 1000, ts: (now - minsAgo * 60000) / 1000 });
await row(PB, "CoinBot", "redmac");
await row(CB, "DemoBot", "bluemac");
await row(GB, "SproutBot", "greenmac");
await row(MB, "PromoBot", "redmac");
await mockPost("/mock/receipts", { sid: PB, rows: [rcpt("pb1", ["Your bakery order export is in.", "Which of these were wholesale orders?"], 120)] });
await mockPost("/mock/receipts", { sid: CB, rows: [rcpt("cb1", ["Owen's plan for the weekend is in.", "Should I keep Saturday free?"], 90)] });
await mockPost("/mock/receipts", { sid: GB, rows: [rcpt("gb1", ["The ledger is rebuilt.", "Want the summary now?"], 40)] });
// News (reply kinds, Dec 5, 9:40 PM): never in the rotation by itself.
await mockPost("/mock/receipts", { sid: MB, rows: [rcpt("mb1", [NEWS], 200)] });
await ev(`__fv.loadSessions().then(() => true)`);
check("9: the new agents are listed", await waitFor(`[${JSON.stringify(PB)}, ${JSON.stringify(CB)}, ${JSON.stringify(GB)}, ${JSON.stringify(MB)}].every((id) => __fv.state.sessions.some((s) => s.session_id === id))`, 8000));
await ev(`__fv.selectSession(${JSON.stringify(OP)}, { by: "tap" }).then(() => true)`);
await sleep(1500);
const n9 = (await ttsLog()).length;
await ev(`document.getElementById("rapidFireBtn").click(), true`);
check("9: on with a backlog, taken to the question first", await waitFor(`__fv.state.activeId === ${JSON.stringify(PB)}`, 12000), JSON.stringify(await ev("__fv.rapidQueue().map((c) => c.sid + ':' + c.kind)")));
check("9: the backlog is logged", (await logs("rapid-backlog")).length >= 1, JSON.stringify(await logs("rapid-backlog")));
await sleep(3000);
let said9 = (await ttsLog()).slice(n9);
let iN = said9.findIndex((t) => /^CoinBot\.$/.test(t));
let iR = said9.findIndex((t) => /business income/.test(t));
check("9: its name, then its reply (never a silent arrival)", iN >= 0 && iR > iN, JSON.stringify(said9));
check("9: the arrival is logged as the receipts' reply", (await logs("rapid-question")).some((e) => e.sid === PB && e.how === "receipt"));
check("9: the count on the bolt shows who else waits", (await ev(`document.getElementById("rapidCount").hidden === false && document.getElementById("rapidCount").textContent`)) === "2", await ev(`document.getElementById("rapidCount").outerHTML`));
check("9: news alone is not in the rotation (PromoBot waits in its session)", !(await ev(`__fv.rapidQueue().some((c) => c.sid === ${JSON.stringify(MB)})`)), JSON.stringify(await ev("__fv.rapidQueue().map((c) => c.sid + ':' + c.kind)")));
await shot("lightning-round-count.png");
const n9b = (await ttsLog()).length;
await ev(`__fv.sendText("Only the Jedi dance money.").then(() => true)`);
check("9: his answer takes him to the next (a question, the one waiting longest)", await waitFor(`__fv.state.activeId === ${JSON.stringify(CB)}`, 15000), JSON.stringify(await ev("__fv.rapidNow().last")));
await sleep(3000);
said9 = (await ttsLog()).slice(n9b);
iN = said9.findIndex((t) => /^DemoBot\.$/.test(t));
iR = said9.findIndex((t) => /Owen.s plan for the weekend/.test(t));
check("9: name, then the reply", iN >= 0 && iR > iN, JSON.stringify(said9));

// 10. Skip and back, with the real edge swipes.
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
const touch = (type, pts) => cdp("Input.dispatchTouchEvent", { type, touchPoints: pts.map(([x, y]) => ({ x, y, id: 1, radiusX: 2, radiusY: 2, force: 1 })) });
async function edgeSwipe(fromRight) {
  const W = 390, y = 420;
  const xs = fromRight ? [386, 370, 340, 300, 250, 200] : [4, 20, 50, 90, 140, 190];
  await touch("touchStart", [[xs[0], y]]);
  for (const x of xs.slice(1)) { await sleep(16); await touch("touchMove", [[x, y]]); }
  await touch("touchEnd", []);
  void W;
}
const n10 = (await ttsLog()).length;
await edgeSwipe(true);
check("10: skip takes him to the next one waiting", await waitFor(`__fv.state.activeId === ${JSON.stringify(GB)}`, 10000), JSON.stringify(await logs("rapid-skip")));
check("10: the skip is logged", (await logs("rapid-skip")).some((e) => e.sid === CB && e.to === GB));
await sleep(2500);
const said10 = (await ttsLog()).slice(n10);
check("10: the next one's name is said", said10.some((t) => /^SproutBot\.$/.test(t)), JSON.stringify(said10));
check("10: the skipped one waits at the bottom, not dropped", JSON.stringify(await ev("__fv.rapidQueue().map((c) => c.sid)")) === JSON.stringify([CB]), JSON.stringify(await ev("__fv.rapidQueue().map((c) => c.sid)")));
await edgeSwipe(false);
check("10: back takes him to the agent he was with before", await waitFor(`__fv.state.activeId === ${JSON.stringify(CB)}`, 10000), JSON.stringify(await logs("rapid-back")));
check("10: the back is logged", (await logs("rapid-back")).some((e) => e.to === CB));
await sleep(1500);
check("10: back is his choice: not taken away at once", (await active()) === CB && (await ev("__fv.rapidNow().visit?.by")) === "manual", JSON.stringify(await ev("__fv.rapidNow().last")));

// 11. The next-agent button (Casey, Dec 5, 11:55 PM: [the owner's words, omitted]
// ): shown in amber with another agent waiting, a press
// takes him there; Next keeps its normal look and meaning (grey: no further reply here).
check("11: SproutBot waits (at the bottom after the back swipe)", JSON.stringify(await ev("__fv.rapidQueue().map((c) => c.sid)")) === JSON.stringify([GB]), JSON.stringify(await ev("__fv.rapidQueue().map((c) => c.sid)")));
await ev(`(__fv.renderTransport(), true)`);
const nextBtn = `document.querySelector("#transport .tp-agent")`;
const plainNext = `document.querySelector("#transport .tp-next")`;
check("11: the next-agent button is shown, amber and on", await waitFor(`!${nextBtn}.hidden && !${nextBtn}.disabled && ${nextBtn}.getAttribute("aria-label") === "Next agent" && getComputedStyle(${nextBtn}).color !== getComputedStyle(document.querySelector("#transport .tp-stop")).color`, 5000),
  await ev(`JSON.stringify({ hidden: document.getElementById("transport").hidden, cls: ${nextBtn}.className, dis: ${nextBtn}.disabled, label: ${nextBtn}.title })`));
check("11: Next keeps its normal look and meaning", await ev(`${plainNext}.disabled && ${plainNext}.getAttribute("aria-label") === "Next message" && getComputedStyle(${plainNext}).color === getComputedStyle(document.querySelector("#transport .tp-stop")).color`));
// The pill clear of every control (Dec 6: in either handedness, on its own line when it cannot sit beside them uncut).
const fits = await ev(`(() => { const b = ${nextBtn}.getBoundingClientRect(), p = document.querySelector(".status-row .status")?.getBoundingClientRect(); const over = p ? [...document.querySelectorAll("#transport .tp-btn, #transport .tp-speed")].filter((x) => !x.hidden).some((x) => { const r = x.getBoundingClientRect(); return r.left < p.right - 1 && r.right > p.left + 1 && r.top < p.bottom - 1 && r.bottom > p.top + 1; }) : false; return JSON.stringify({ w: b.width, left: b.left, right: b.right, vw: innerWidth, over }); })()`);
const F = JSON.parse(fits);
check("11: it fits at phone width: full-size target, inside the screen, the pill clear of the bar", F.w >= 40 && F.left >= 0 && F.right <= F.vw && !F.over, fits);
if (process.env.SHOTS) {
  const r = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 390, height: 844, scale: 2 } });
  writeFileSync(join(process.env.SHOTS, "lightning-round-next-agent-on.png"), Buffer.from(r.result.data, "base64"));
  console.log(`     saved ${join(process.env.SHOTS, "lightning-round-next-agent-on.png")}`);
}
await ev(`(${nextBtn}.click(), true)`);
check("11: a press takes him to the next agent", await waitFor(`__fv.state.activeId === ${JSON.stringify(GB)}`, 10000), JSON.stringify(await logs("rapid-skip")));
check("11: logged as a skip by Next", (await logs("rapid-skip")).some((e) => e.how === "next" && e.to === GB));
await sleep(2500);
check("11: the one he left waits at the bottom (not dropped)", JSON.stringify(await ev("__fv.rapidQueue().map((c) => c.sid)")) === JSON.stringify([CB]), await ev(`JSON.stringify(__fv.rapidQueue().map((c) => c.sid))`));
// Off: Next is grey as today (no further reply here).
await ev(`(__fv.rapidSet(false, "tap"), __fv.renderTransport(), true)`);
check("11: mode off: no next-agent button; Next is grey as today", await ev(`${nextBtn}.hidden && ${plainNext}.disabled`));
if (process.env.SHOTS) {
  const r = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 390, height: 844, scale: 2 } });
  writeFileSync(join(process.env.SHOTS, "lightning-round-next-agent-off.png"), Buffer.from(r.result.data, "base64"));
  console.log(`     saved ${join(process.env.SHOTS, "lightning-round-next-agent-off.png")}`);
}
await ev(`(__fv.rapidSet(true, "tap"), true)`);

// 12. Reply kinds (Casey, Dec 5, 9:40 PM: [the owner's words, omitted]
// ). Nobody waiting to start.
await ev(`(__fv.rapidNow().done = [...__fv.rapidNow().done, ...__fv.rapidQueue().flatMap((c) => c.keys)], __fv.rapidNow().skipped = [], true)`);
const here = await active();
const other = here === CB ? GB : CB;
const streamEv = (e) => ev(`(__fv.onStreamEvent(${JSON.stringify(e)}, __fv.state.stream), true)`);
let n12 = (await ttsLog()).length;
await streamEv({ type: "turn_start", turn_id: "k-ack" });
await streamEv({ type: "delta", turn_id: "k-ack", text: "Got it, deferred to Monday.", declared: "ack" });
await streamEv({ type: "sentence", turn_id: "k-ack", index: 0, text: "Got it, deferred to Monday.", declared: "ack" });
await streamEv({ type: "turn_end", turn_id: "k-ack", text: "Got it, deferred to Monday.", declared: "ack" });
await sleep(2500);
check("12: an [ack] in the session on screen is shown, never spoken in Lightning round", !(await ttsLog()).slice(n12).some((t) => /deferred to Monday/.test(t)), JSON.stringify((await ttsLog()).slice(n12)));
check("12: the silenced ack is logged", (await logs("ack-silent")).some((e) => e.turn === "k-ack" && e.how === "declared" && e.silent));
check("12: its kind is logged (reply-kind)", (await logs("reply-kind")).some((e) => e.turn === "k-ack" && e.kind === "ack" && e.declared === "ack" && e.where === "here"), JSON.stringify(await logs("reply-kind")));
n12 = (await ttsLog()).length;
await streamEv({ type: "turn_start", turn_id: "k-news" });
await streamEv({ type: "delta", turn_id: "k-news", text: NEWS, declared: "news" });
await streamEv({ type: "sentence", turn_id: "k-news", index: 0, text: NEWS, declared: "news" });
await streamEv({ type: "turn_end", turn_id: "k-news", text: NEWS, declared: "news" });
check("12: news in the session he is in is heard as normal", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n12}).some((x) => /newsletter went out/.test(x.text)))`, 8000));
check("12: logged as news", (await logs("reply-kind")).some((e) => e.turn === "k-news" && e.kind === "news"));
await sleep(1500);
// The reply to what he said in an agent he was moved away from (the away watch holds it there).
const holdIn = (sid, turn, text, declared) => ev(`(__fv.holdForSession(${JSON.stringify(sid)}, ${JSON.stringify(text)}, { turn_id: ${JSON.stringify(turn)}, index: 0, at: Date.now(), ${declared ? `declared: ${JSON.stringify(declared)}` : ""} }), true)`);
await holdIn(other, "k-away-news", NEWS, "news");
await sleep(3000);
check("12: its news does not cut in while he is here", (await active()) === here, String(await active()));
check("12: it waits in that session's notice, unheard", await ev(`(__fv.state.sessionHeld[${JSON.stringify(other)}] || []).some((x) => x.meta.turn_id === "k-away-news" && !x.heard)`));
// Dec 6, 12:10 AM: [the owner's words, omitted]
check("12: and is in the rotation as news, last, not counted on the bolt", await ev(`(() => { const q = __fv.rapidQueue(); const i = q.findIndex((c) => c.sid === ${JSON.stringify(other)}); return i >= 0 && q[i].kind === "unseen" && q.slice(i).every((c) => c.kind === "unseen") && !q.filter((c) => c.kind !== "unseen").some((c) => c.sid === ${JSON.stringify(other)}); })()`), JSON.stringify(await ev("__fv.rapidQueue().map((c) => c.sid + ':' + c.kind)")));
await holdIn(other, "k-away-ack", "Noted, will do.", null);
await ev(`(__fv.rapidAckHeld(${JSON.stringify(other)}, "k-away-ack"), true)`);
check("12: an unlabeled short reply there is shown only (held as heard)", await ev(`(__fv.state.sessionHeld[${JSON.stringify(other)}] || []).filter((x) => x.meta.turn_id === "k-away-ack").every((x) => x.heard)`));
check("12: and never a reason to bring him back", (await active()) === here && !(await ev(`__fv.rapidQueue().some((c) => c.sid === ${JSON.stringify(other)} && (c.turn === "k-away-ack" || c.kind !== "unseen"))`)));
await holdIn(other, "k-away-needs", "Blocked on the bank login until you sign in.", "needs");
check("12: a [needs you] reply there takes him back in turn", await waitFor(`__fv.state.activeId === ${JSON.stringify(other)}`, 10000), JSON.stringify(await ev("__fv.rapidNow().last")));
await ev(`(__fv.rapidSet(false, "tap"), true)`); // off (the bolt's third press since Dec 8, H-048)

// 13. The receipts reads (Dec 5, 10 PM: 34 a minute in bursts of six): one batched request per
// roster round, never two at once, a 304 when nothing changed, the away sweep uses the same read.
const reads = async () => (await fetch(`${BASE}/mock/receipt-reads`)).json();
await ev(`(__fv.rapidSet(true, "tap"), true)`);
await sleep(1500);
await mockPost("/mock/receipt-reads");
for (let i = 0; i < 3; i++) await ev(`__fv.loadSessions().then(() => new Promise((r) => setTimeout(r, 300))).then(() => true)`);
let rd = await reads();
check("13: one batched read per roster round, no per-session reads", rd.latest === 3 && rd.per_session === 0, JSON.stringify(rd));
check("13: unchanged: answered 304", rd.latest_304 >= 2, JSON.stringify(rd));
await mockPost("/mock/receipt-reads");
await ev(`Promise.all([__fv.rapidScan("roster"), __fv.rapidScan("roster"), __fv.rapidScan("roster")]).then(() => true)`);
rd = await reads();
check("13: never in parallel with itself", rd.latest === 1 && rd.max_open === 1, JSON.stringify(rd));
await ev(`(__fv.rapidSet(false, "tap"), true)`);
await mockPost("/mock/receipt-reads");
await ev(`__fv.loadSessions().then(() => new Promise((r) => setTimeout(r, 300))).then(() => true)`);
rd = await reads();
check("13: off: still one batched read per round (the bolt's count), no per-session reads", rd.latest === 1 && rd.per_session === 0, JSON.stringify(rd));

// 14. FitBot, Dec 5, 9:58 PM: the arrival plays the newest reply for him; an older unheard reply
// of the same agent is not played after it (it stays unread, reachable), whichever check runs first.
const XB = "abababab-aaaa-4bbb-8ccc-00000000000a", YB = "cdcdcdcd-aaaa-4bbb-8ccc-00000000000b";
const now14 = Date.now();
const rc14 = (turn, texts, minsAgo) => ({ turn_id: turn, texts, sentences: texts.length, heard: 0, seen: null, ended: true, t0: (now14 - minsAgo * 60000) / 1000, ts: (now14 - minsAgo * 60000) / 1000 });
for (const [sid, name] of [[XB, "NutriBot"], [YB, "SleepBot"]]) {
  await mockPost("/mock/session", { session_id: sid, name, machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: now14 - 30000, voice: "af_nicole" });
}
await mockPost("/mock/receipts", { sid: XB, rows: [rc14("x-old", ["I've started a sub-agent on the bookkeeper site."], 25), rc14("x-new", ["The bookkeeper site is built but not live yet.", "Shall I publish it?"], 16)] });
await ev(`__fv.loadSessions().then(() => true)`);
await ev(`__fv.selectSession(${JSON.stringify(OP)}, { by: "tap" }).then(() => true)`);
await sleep(1200);
await ev(`(__fv.rapidNow().done = [], __fv.rapidSet(true, "tap"), __fv.rapidNow().done = __fv.rapidQueue().filter((c) => c.sid !== ${JSON.stringify(XB)} && c.sid !== ${JSON.stringify(YB)}).flatMap((c) => c.keys), true)`);
let n14 = (await ttsLog()).length;
check("14: taken to the agent", await waitFor(`__fv.state.activeId === ${JSON.stringify(XB)}`, 15000), JSON.stringify(await ev("__fv.rapidQueue().map((c) => c.sid + ':' + c.kind)")));
check("14: its newest reply is heard", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n14}).some((x) => /Shall I publish it/.test(x.text)))`, 10000));
await ev(`__fv.checkUnheard("load").then(() => true)`);
await sleep(3000);
let said14 = (await ttsLog()).slice(n14);
check("14: the older reply is not played after it", !said14.some((t) => /started a sub-agent/.test(t)), JSON.stringify(said14));
check("14: the newest is said once", said14.filter((t) => /Shall I publish it/.test(t)).length === 1, JSON.stringify(said14));
check("14: logged as left", (await logs("rapid-older-left")).some((e) => e.sid === XB && e.turn === "x-new"), JSON.stringify(await logs("rapid-older-left")));
// The other order: the unheard check runs while the arrival is on its way.
await mockPost("/mock/receipts", { sid: YB, rows: [rc14("y-old", ["Your sleep log from Tuesday is filed."], 25), rc14("y-new", ["Last night was five hours.", "Want me to move the early call?"], 16)] });
await ev(`__fv.loadSessions().then(() => true)`);
await ev(`(__fv.state.sessionHeld = {}, true)`);
await ev(`__fv.sendText("Thanks, that's all.").then(() => true)`); // answered here: he goes on
n14 = (await ttsLog()).length;
check("14b: taken to the next agent", await waitFor(`__fv.state.activeId === ${JSON.stringify(YB)}`, 15000), JSON.stringify(await ev("__fv.rapidNow().last")));
await ev(`__fv.checkUnheard("load").then(() => true)`); // right away: before or after the arrival's own read
await sleep(5000);
said14 = (await ttsLog()).slice(n14);
check("14b: the newest is heard once", said14.filter((t) => /move the early call/.test(t)).length === 1, JSON.stringify(said14));
check("14b: the older reply is never played", !said14.some((t) => /sleep log from Tuesday/.test(t)), JSON.stringify(said14));
await ev(`(__fv.rapidSet(false, "tap"), true)`);

// 15. Back in a session (Casey, Dec 5): a reply he had begun to hear and that was cut does not play
// ahead of a newer one on a press; alone it plays, from its first sentence (15b).
await ev(`__fv.selectSession(${JSON.stringify(OP)}, { by: "tap" }).then(() => true)`);
await sleep(1500);
await ev(`(__fv.queue.flush(), true)`);
const R1 = ["Here is the first part of the plan.", "It has three steps in it.", "The last step is the deploy."];
for (const [i, t] of R1.entries()) {
  if (i === 0) await streamEv({ type: "turn_start", turn_id: "cut-r1" });
  await streamEv({ type: "sentence", turn_id: "cut-r1", index: i, text: t });
}
await streamEv({ type: "turn_end", turn_id: "cut-r1", text: R1.join(" ") });
check("15: R1 begins to play", await waitFor(`document.querySelector('#transcript .msg.assistant[data-turn-id="cut-r1"]')?.dataset.started === "1"`, 8000));
await ev(`(__fv.queue.flush(), true)`); // cut
await sleep(500);
const r1cls = await ev(`document.querySelector('#transcript .msg.assistant[data-turn-id="cut-r1"]').className`);
check("15: R1 was cut (not heard to its end)", /\bunheard\b/.test(r1cls), r1cls);
const plan15a = await ev(`(() => { const p = __fv.latestPlan(); return p ? p.kind + ":" + p.els.map((e) => e.dataset.turnId).join(",") : null; })()`);
check("15: cut R1 alone: a press plays it", plan15a === "unheard:cut-r1", String(plan15a));
// 15b. Casey, Dec 5, 10:45 PM: [the owner's words, omitted]
// Cut R1 alone, set aside with its place (a switch away: sentences 1 and 2 kept),
// plays from its FIRST sentence on his return, the one said before included; never mid-reply.
await ev(`(__fv.state.sessionHeld[${JSON.stringify(OP)}] = [1, 2].map((i) => ({ text: ${JSON.stringify(R1)}[i], sid: ${JSON.stringify(OP)}, heard: false, meta: { turn_id: "cut-r1", index: i, sid: ${JSON.stringify(OP)}, at: Date.now() } })), true)`);
let n15 = (await ttsLog()).length;
check("15b: the press goes on with the set-aside reply", (await ev(`__fv.playParked("test")`)) === true);
await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n15}).some((x) => x.text === ${JSON.stringify(R1[2])}))`, 8000);
const said15 = (await ttsLog()).slice(n15);
check("15b: cut R1 alone restarts from the beginning on return", said15[0] === R1[0] && said15.indexOf(R1[2]) > said15.indexOf(R1[1]) && said15.indexOf(R1[1]) > 0, JSON.stringify(said15));
check("15b: logged with where it was cut", (await logs("play-parked")).some((e) => e.turn === "cut-r1" && e.from === 0 && e.cutAt === 1), JSON.stringify(await logs("play-parked")));
await ev(`(__fv.queue.flush(), true)`);
await sleep(300);
await ev(`(__fv.state.extSpeak["cut-r2"] = false, true)`); // R2 shown, not spoken (as a reply he was away for)
const R2T = "The deploy is done and the page is live.";
await streamEv({ type: "turn_start", turn_id: "cut-r2" });
await streamEv({ type: "delta", turn_id: "cut-r2", text: R2T });
await streamEv({ type: "sentence", turn_id: "cut-r2", index: 0, text: R2T });
await streamEv({ type: "turn_end", turn_id: "cut-r2", text: R2T });
await sleep(800);
await ev(`(__fv.queue.flush(), true)`);
const plan15 = await ev(`(() => { const p = __fv.latestPlan(); return p ? p.kind + ":" + p.els.map((e) => e.dataset.turnId).join(",") : null; })()`);
check("15: cut R1 and new R2: a press plays R2 only", plan15 === "unheard:cut-r2", String(plan15) + " " + await ev(`document.querySelector('#transcript .msg.assistant[data-turn-id="cut-r2"]')?.className`) + " " + JSON.stringify((await ttsLog()).slice(-4)));
check("15: R1 keeps its unheard outline", await ev(`document.querySelector('#transcript .msg.assistant[data-turn-id="cut-r1"]').classList.contains("unheard")`));

// 16. Off, the bolt still counts the agents that need him (Casey, Dec 5, 10:50 PM: [the owner's words, omitted]
// ): grey bolt, the
// count, nobody moved, nothing said.
await ev(`(__fv.rapidSet(false, "tap"), __fv.rapidNow().done = [...__fv.rapidNow().done, ...__fv.rapidQueue().flatMap((c) => c.keys)], true)`);
const now16 = Date.now();
const need16 = [["e1e1e1e1-aaaa-4bbb-8ccc-00000000000c", "TaxBot", "Which account should the refund go to?"], ["e2e2e2e2-aaaa-4bbb-8ccc-00000000000d", "GardenBot", "Shall I order the seeds now?"], ["e3e3e3e3-aaaa-4bbb-8ccc-00000000000e", "MusicBot", "Do you want the mix louder?"]];
for (const [sid, name, q] of need16) {
  await mockPost("/mock/session", { session_id: sid, name, machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: now16 - 20000, voice: "am_adam" });
  await mockPost("/mock/receipts", { sid, rows: [{ turn_id: `${name}-1`, texts: ["Here is where it stands.", q], sentences: 2, heard: 0, seen: null, ended: true, t0: (now16 - 300000) / 1000, ts: (now16 - 300000) / 1000 }] });
}
// And one with news only: not counted.
await mockPost("/mock/session", { session_id: "e4e4e4e4-aaaa-4bbb-8ccc-00000000000f", name: "NewsBot", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: now16 - 20000, voice: "am_adam" });
await mockPost("/mock/receipts", { sid: "e4e4e4e4-aaaa-4bbb-8ccc-00000000000f", rows: [{ turn_id: "news-1", texts: [NEWS], sentences: 1, heard: 0, seen: null, ended: true, t0: (now16 - 300000) / 1000, ts: (now16 - 300000) / 1000 }] });
const here16 = await active();
const n16 = (await ttsLog()).length;
const moves16 = (await logs("rapid-moved")).length;
await ev(`__fv.loadSessions().then(() => true)`);
check("16: off with three needing him: the bolt shows 3", await waitFor(`document.getElementById("rapidCount").hidden === false && document.getElementById("rapidCount").textContent === "3"`, 8000), await ev(`document.getElementById("rapidCount").outerHTML + JSON.stringify(__fv.rapidQueue().map((c) => c.sid + ":" + c.kind))`));
check("16: the bolt stays off (grey)", await ev(`document.getElementById("rapidFireBtn").getAttribute("aria-pressed") === "false"`));
check("16: its label says how many need him", /3 need you/.test(await ev(`document.getElementById("rapidFireBtn").title`)), await ev(`document.getElementById("rapidFireBtn").title`));
await sleep(5000);
check("16: nobody is moved", (await active()) === here16 && (await logs("rapid-moved")).length === moves16, String(await active()));
check("16: nothing is said", (await ttsLog()).length === n16, JSON.stringify((await ttsLog()).slice(n16)));
await shot("lightning-round-off-count.png");
await mockPost("/mock/receipts", { sid: need16[0][0], rows: [] });
await mockPost("/mock/receipts", { sid: need16[1][0], rows: [] });
await mockPost("/mock/receipts", { sid: need16[2][0], rows: [] });
await ev(`__fv.loadSessions().then(() => true)`);
check("16: none: no count", await waitFor(`document.getElementById("rapidCount").hidden === true`, 8000), await ev(`document.getElementById("rapidCount").outerHTML + JSON.stringify(__fv.rapidQueue().map((c) => c.sid + ":" + c.kind))`));

// Only these sessions in the rotation from here (everything else counts as done).
const only = async (sids) => ev(`(__fv.rapidNow().done = [...__fv.rapidNow().done, ...__fv.rapidQueue().filter((c) => !${JSON.stringify(sids)}.includes(c.sid)).flatMap((c) => c.keys)], __fv.rapidNow().skipped = [], __fv.rapidNow().visited = [], true)`);
const fresh = async (sid, name, extra = {}) => mockPost("/mock/session", { session_id: sid, name, machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 20000, voice: "am_adam", ...extra });
const row18 = (turn, texts, extra = {}) => ({ turn_id: turn, texts, sentences: texts.length, heard: 0, seen: null, ended: true, t0: (Date.now() - 120000) / 1000, ts: (Date.now() - 120000) / 1000, ...extra });

// 17. CoinBot, Dec 5, 10:41 PM: "coin bot just started talking at a random point in its message".
// Brought for the fleet's verdict after a reply he had heard: the arrival said the verdict's triage
// line (the roster's need) in the agent's voice, words from no reply's start. From then to Dec 6 the
// reply the verdict is about played from its first sentence; since Dec 6 a reply heard to its end is
// never replayed, so the verdict's question is said whole (below).
const PB17 = "f1f1f1f1-aaaa-4bbb-8ccc-000000000011";
const PB_TEXTS = ["Nothing to rebuild: the handoff file carried everything over.", "I only need your answer on one thing: should Looked at mark a charge as reviewed?"];
const PB_NEED = "Answer whether Looked at marks a charge reviewed.";
await fresh(PB17, "CoinBot", { state: "blocked", status: "idle", need: PB_NEED, status_at: Date.now() - 60000 });
await mockPost("/mock/receipts", { sid: PB17, rows: [row18("pb-1", PB_TEXTS, { heard: 2, seen: true })] });
// The reply is in its transcript, as on his phone: the verdict lands on it (landing.js) and, being
// the receipts' reply, plays from the receipts (Dec 6: a verdict plays only the reply it is about).
await mockPost("/mock/transcript-add", { sid: PB17, items: [
  { role: "user", text: "Rebuild the charge list from the handoff.", ts: new Date(Date.now() - 180000).toISOString() },
  { role: "assistant", text: PB_TEXTS.join(" "), ts: new Date(Date.now() - 90000).toISOString() },
] });
await ev(`__fv.selectSession(${JSON.stringify(OP)}, { by: "tap" }).then(() => true)`);
await sleep(800);
await ev(`__fv.loadSessions().then(() => true)`);
await ev(`(__fv.rapidSet(true, "tap"), true)`);
await only([PB17]);
let n17 = (await ttsLog()).length;
check("17: brought to CoinBot for its verdict", await waitFor(`__fv.state.activeId === ${JSON.stringify(PB17)}`, 15000), JSON.stringify(await ev("__fv.rapidQueue().map((c) => c.sid + ':' + c.kind)")));
await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n17}).some((x) => /Looked at mark/.test(x.text)))`, 10000);
const said17 = (await ttsLog()).slice(n17);
// Dec 6 (his words win over the Dec 5 wish that the verdict replays its reply): [the owner's words, omitted]
// (6:12 PM); "it thinks that it's playing
// it, but it's not playing it". The reply was heard to its end, so a verdict stop presents its own
// question (the triage line, said whole) and never that reply again (feature V-143, History).
check("17: the verdict's question is said", said17.includes(PB_NEED), JSON.stringify(said17));
check("17: the reply already heard to its end is not replayed", !PB_TEXTS.some((t) => said17.includes(t)), JSON.stringify(said17));
await ev(`(__fv.queue.flush(), true)`);
// 17b. No reply for him at all (a pure verdict): the summary is said as a whole sentence, and the
// status pill keeps its own states (Casey, Dec 5, 10:58 PM: the pill showed DeskBot's line cut short).
const PB2 = "f5f5f5f5-aaaa-4bbb-8ccc-000000000015";
const PB2_NEED = "decide whether shipping weights may be estimated";
await fresh(PB2, "ShipBot", { state: "blocked", status: "idle", need: PB2_NEED, status_at: Date.now() - 60000 });
await mockPost("/mock/receipts", { sid: PB2, rows: [] });
await ev(`__fv.loadSessions().then(() => true)`);
await ev(`(__fv.rapidCommitted(${JSON.stringify(PB17)}, "typed"), true)`); // he answers CoinBot
await only([PB2]);
n17 = (await ttsLog()).length;
check("17b: brought to the verdict-only agent", await waitFor(`__fv.state.activeId === ${JSON.stringify(PB2)}`, 15000), String(await active()));
await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n17}).some((x) => /shipping weights/.test(x.text)))`, 10000);
check("17b: the summary said as a whole sentence", (await ttsLog()).slice(n17).includes("Decide whether shipping weights may be estimated."), JSON.stringify((await ttsLog()).slice(n17)));
check("17b: never in the status pill", !/shipping weights/.test(await ev(`document.getElementById("statusFlash")?.textContent || ""`)), await ev(`document.getElementById("statusFlash")?.textContent || ""`));
await ev(`(__fv.queue.flush(), true)`);

// 18. Casey, Dec 5, 10:55 PM: [the owner's words, omitted]
// The move goes at his send, not after its
// delivery, its transcription or a grace; his words stay with the session he spoke in.
const FA = "f2f2f2f2-aaaa-4bbb-8ccc-000000000012", FB = "f3f3f3f3-aaaa-4bbb-8ccc-000000000013", FC = "f4f4f4f4-aaaa-4bbb-8ccc-000000000014";
for (const [sid, name, q] of [[FA, "AlphaBot", "Shall I merge the branch?"], [FB, "BetaBot", "Which colour for the header?"], [FC, "GammaBot", "Can I book the venue?"]]) {
  await fresh(sid, name);
  await mockPost("/mock/receipts", { sid, rows: [row18(`${name}-q`, ["Here is where it stands.", q])] });
}
await mockPost("/mock/delivery", { mode: "lifecycle", deliver_ms: 4000, reset: true }); // a slow delivery: the move must not wait for it
await ev(`__fv.loadSessions().then(() => true)`);
await waitFor(`__fv.rapidQueue().some((c) => c.sid === ${JSON.stringify(FA)})`, 20000); // the backlog read has them
await only([FA, FB, FC]);
await ev(`(__fv.rapidCommitted(${JSON.stringify(PB2)}, "typed"), true)`); // he answers ShipBot: on to the next at once
check("18: brought to the first", await waitFor(`[${JSON.stringify(FA)}, ${JSON.stringify(FB)}, ${JSON.stringify(FC)}].includes(__fv.state.activeId) && __fv.rapidNow().visit?.said === true`, 15000), String(await active()));
const first18 = await active();
// A draft stored there before he came is not his turn (Dec 5 log: "unsent" held most moves).
await ev(`(document.getElementById("typeInput").value = "", true)`);
await sleep(600);
// A typed answer: Send.
await ev(`(document.getElementById("typeInput").value = "Yes, merge it.", document.getElementById("typeForm").requestSubmit(), true)`);
check("18: moved at Send, before the delivery (4 s)", await waitFor(`__fv.state.activeId !== ${JSON.stringify(first18)}`, 1000), JSON.stringify(await ev("__fv.rapidNow().last")));
const lat18 = await waitFor(`(window.__clogData || []).filter((e) => e.ev === "rapid-latency").length >= 2`, 5000) ? (await logs("rapid-latency")).slice(-1)[0] : null;
check("18: rapid-latency logged, send to move under 300 ms", lat18 && lat18.sendToMoveMs < 300, JSON.stringify(lat18));
check("18: move to first sound logged", lat18 && lat18.moveToAudioMs != null, JSON.stringify(lat18));
console.log("rapid-latency (typed):", JSON.stringify(lat18));
await waitFor(`fetch("/mock/sends").then((r) => r.json()).then((l) => l.some((x) => x.text === "Yes, merge it."))`, 6000);
check("18: the typed words went to the session he typed them in", (await (await fetch(`${BASE}/mock/sends`)).json()).some((x) => x.text === "Yes, merge it." && x.sid === first18));
// A hold, its words still being transcribed (1.5 s) when he is moved: they go to the session he spoke in.
await waitFor(`__fv.rapidNow().visit?.said === true`, 10000);
const second18 = await active();
await mockPost("/mock/stt", { text: "Blue for the header.", wakeDelayMs: 1500 });
// Its live words are on screen (the grey line): surely a message, so the release commits (A3: a hold
// with no live words waits for its transcript; lightningbatch.check.mjs part A3).
await ev(`(() => { const d = document.createElement("div"); d.id = "partialLine"; d.className = "msg user partial"; d.textContent = "Blue for the"; document.getElementById("transcript").append(d); return true; })()`);
await ev(`(__fv.handleUtterance(new Float32Array(16000 * 1.2).map(() => (Math.random() - 0.5) * 0.2), { uid: crypto.randomUUID(), token: __fv.state.utterToken }), true)`);
check("18: a hold moves him at release, while its words are transcribed", await waitFor(`__fv.state.activeId !== ${JSON.stringify(second18)}`, 1000), JSON.stringify(await ev("__fv.rapidNow().last")));
await waitFor(`(window.__clogData || []).filter((e) => e.ev === "rapid-latency").length >= 3`, 5000);
const lat18b = (await logs("rapid-latency")).slice(-1)[0];
console.log("rapid-latency (hold):", JSON.stringify(lat18b));
await waitFor(`fetch("/mock/sends").then((r) => r.json()).then((l) => l.some((x) => x.text === "Blue for the header."))`, 8000);
check("18: the held words went to the session he spoke in (pinned at the press)", (await (await fetch(`${BASE}/mock/sends`)).json()).some((x) => x.text === "Blue for the header." && x.sid === second18), JSON.stringify(await (await fetch(`${BASE}/mock/sends`)).json()));
await mockPost("/mock/stt", { text: null, wakeDelayMs: 0 });
// Back down to zero (Casey, Dec 5, 11:40 PM: [the owner's words, omitted]
// ): after
// the third send he stays where he is and nothing is spoken (Dec 6, about 3:00 AM: "it not playing
// that voice and not leaving the current agent is ideal"; until then the operator and the line).
// The round-complete sound (roundsound.js, setting roundCompleteSound) is off by default ([the owner's words, omitted]
// ); here it is set to a, and it
// waits for the question still being read there to end.
await waitFor(`__fv.rapidNow().visit?.said === true`, 10000);
const third18 = await active();
await only([]);
const COMPLETE = "Lightning round complete.";
const lines = async () => (await ttsLog()).filter((t) => t === COMPLETE).length;
const sounds = async () => (await logs("round-complete-sound")).filter((e) => e.played).length;
const l0 = await lines();
await ev(`(localStorage.setItem("fleetvoice.roundCompleteSound", JSON.stringify("a")), __fv.rapidCommitted(${JSON.stringify(third18)}, "typed"), true)`);
check("18: back to zero: the round-complete sound (set to a), after the speech there", await waitFor(`(window.__clogData || []).some((e) => e.ev === "round-complete-sound" && e.played && e.which === "a")`, 15000), JSON.stringify(await logs("round-complete-sound")));
check("18: and he stays on the session he answered (no move to the operator), logged", (await active()) === third18 && (await logs("rapid-complete"))[0]?.stayed === third18 && (await logs("rapid-complete"))[0]?.spoken === false, JSON.stringify({ active: await active(), complete: await logs("rapid-complete") }));
await sleep(2500);
check("18: once, and logged once (rapid-complete); the old line never spoken; still there", (await active()) === third18 && (await sounds()) === 1 && (await lines()) === l0 && (await logs("rapid-complete")).length === 1, JSON.stringify({ sounds: await logs("round-complete-sound"), tts: (await ttsLog()).slice(-4) }));
check("18: the mode stays on", await ev("__fv.rapidNow().on === true"));
// Switched on with nobody waiting: nothing is played.
await ev(`(__fv.rapidSet(false, "tap"), __fv.rapidSet(true, "tap"), true)`);
await sleep(2500);
check("18: enabling with zero plays nothing", (await sounds()) === 1 && (await logs("rapid-complete")).length === 1);
// A new item: he is moved as usual; emptied again, with the setting on c and talk-back muted:
// he stays there, and the sound is silent (muted), logged why.
await ev(`(localStorage.setItem("fleetvoice.roundCompleteSound", JSON.stringify("c")), true)`);
await mockPost("/mock/receipts", { sid: second18, rows: [row18("again18", ["One more thing came up.", "Should I file it now?"], { t0: Date.now() / 1000 - 5, ts: Date.now() / 1000 - 4 })] });
await ev(`__fv.loadSessions().then(() => true)`);
check("18: a new item elsewhere moves him there", await waitFor(`__fv.state.activeId === ${JSON.stringify(second18)} && __fv.rapidNow().visit?.said === true`, 15000), String(await active()));
await only([]); // the one he stayed with (its question was never really answered here) is dealt with
await ev(`(__fv.state.talkMuted = true, __fv.rapidCommitted(${JSON.stringify(second18)}, "typed"), true)`);
check("18: emptied again: complete again, and he stays", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "rapid-complete").length === 2`, 6000) && (await active()) === second18 && (await logs("rapid-complete"))[1]?.stayed === second18, JSON.stringify({ complete: await logs("rapid-complete"), active: await active(), second18, q: await ev("__fv.rapidQueue().map((c) => c.sid.slice(0, 8) + ':' + c.kind)"), last: await ev("__fv.rapidNow().last"), armed: await ev("__fv.rapidNow().armed"), visit: await ev("__fv.rapidNow().visit") }));
check("18: muted: silent, the setting read (c), logged why", await waitFor(`(window.__clogData || []).some((e) => e.ev === "round-complete-sound" && !e.played && e.why === "muted" && e.which === "c")`, 3000), JSON.stringify(await logs("round-complete-sound")));
await ev(`(localStorage.removeItem("fleetvoice.roundCompleteSound"), __fv.state.talkMuted = false, true)`);
// A send that failed after he was moved on: that session comes first, its failure said on arrival.
await ev(`(__fv.deliveries.items.set("fail-18", { id: "fail-18", sid: ${JSON.stringify(first18)}, state: "failed", text: "Yes, merge it.", shown: "Yes, merge it.", created: Date.now() }), __fv.onFailed(__fv.deliveries.items.get("fail-18"), "sending"), true)`);
check("18: the failed send's session is first in the queue", await ev(`__fv.rapidQueue()[0]?.sid === ${JSON.stringify(first18)} && __fv.rapidQueue()[0]?.kind === "failed"`), JSON.stringify(await ev("__fv.rapidQueue().map((c) => c.sid + ':' + c.kind)")));
await ev(`(__fv.deliveries.items.delete("fail-18"), __fv.rapidNow().failed = [], true)`);
await mockPost("/mock/delivery", { mode: "legacy", deliver_ms: 300, reset: true });
await ev(`(__fv.rapidSet(false, "tap"), true)`);

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(fails ? `${fails} FAILED` : "rapidfire ok");
process.exit(fails ? 1 : 0);
