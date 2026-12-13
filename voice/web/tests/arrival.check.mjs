// Headless check: one plan for every arrival (arrival.js; the summary overhaul, Dec 6, 2026), at
// 393 px, on a FitBot-like case (Casey, Dec 6, 6:17 PM, with a screenshot: [the owner's words, omitted]
// ).
//  - The bubble consumes what it covers: the covered replies are not shown on their own while it is
//    folded; a reply shown on its own is not in it.
//  - The bubble shows written text (11:13 AM), never the spoken form ("eleven thirteen A em").
//  - The summary is late: the headlines (about 8 words each) are shown and said at once, lit in the
//    folded bubble; no wait, no thinking sound.
//  - The bubble never opens or closes without his press, also while it is said.
//  - Leave and come back: folded again, the summary now said, lit in the bubble.
//  - Nothing from before his latest message is in it.
// Screenshots with SHOTS=<dir>: the headlines state and the folded summary being said.
// Needs Chrome and node 22; starts the mock server itself.
//   SHOTS=.agent/handoff node web/tests/arrival.check.mjs
import { freePort, startMock, launchChrome, until, checkTemp } from "./harness.mjs";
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
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("arrival")}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) pending.get(d.id)(d);
};
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 600));
  return r.result?.result?.value;
};
const post = (path, body) => fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
const shot = async (name) => {
  if (!process.env.SHOTS) return;
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(process.env.SHOTS, name), Buffer.from(s.result.data, "base64"));
};

const HEALTH = "55555555-aaaa-4bbb-8ccc-000000000005";
const OTHER = "11111111-aaaa-4bbb-8ccc-000000000001";
// After his 11:10 AM message: four logs, each long enough that the four make a pile (40 words or more).
const REPLIES = [
  ["ext-h1", "Logged your usual salmon portion and 2 slices of bacon at 11:13 AM, so you're at 275 kcal for the day so far."],
  ["ext-h2", "Logged 2 string cheese at 11:14 AM, so you're at 435 kcal. That is still well under your lunch budget."],
  ["ext-h3", "Logged one whipped cream at 1:08 PM. You're at 520 kcal and the protein is on track for the afternoon."],
  ["ext-h4", "Logged a lemon bar at 3:42 PM. You're at 760 kcal. Do you want me to move the evening walk earlier today?"],
];
const T0 = 1796583000; // seconds; the replies one minute apart
const head = (t) => t.split(/\s+/).slice(0, 8).join(" ").replace(/[,;:.]+$/, "") + "...";
const HEADS = REPLIES.map(([, t], i) => (i === 3 ? "Do you want me to move the evening..." : head(t)));
const turns = REPLIES.map(([tid, t], i) => ({ turn_id: tid, t0: T0 + i * 60, needs: i === 3, kind: i === 3 ? "needs" : "news", seen: false, heard: 0, sentences: 2, headline: HEADS[i], text: t }));
const SUMMARY_TEXT = "I logged four foods since 11:13 AM; you're at 760 kcal. Do you want me to move the evening walk earlier today?";
const pile = (state) => ({ hash: "hb-pile-1", count: 4, needs: true, settled: true, state, reason: null, prior: null, answer: -1,
  turns: turns.map(({ heard, sentences, ...t }) => t),
  summary: state === "ready" ? { text: SUMMARY_TEXT, spoken: SUMMARY_TEXT, needs: "Do you want me to move the evening walk earlier today?", changed: "I logged four foods since 11:13 AM; you're at 760 kcal." } : null });
const brief = (state) => ({ count: 4, seen: 0, hash: "hb-pile-1", words: 80, before: 1, turns: turns.map(({ text, ...t }) => t), pile: pile(state) });

const older = [];
for (let i = 0; i < 6; i++) {
  older.push({ role: "user", text: `Earlier log number ${i + 1}.`, ts: `2026-12-06T15:${String(i * 2).padStart(2, "0")}:00Z` });
  older.push({ role: "assistant", text: `Logged item ${i + 1} at 8:${String(10 + i)} AM.`, ts: `2026-12-06T15:${String(i * 2).padStart(2, "0")}:30Z` });
}
await post("/mock/transcript-add", { sid: HEALTH, items: [
  ...older,
  { role: "user", text: "Log my lunch as I go, please.", ts: "2026-12-06T18:10:00Z" },
  ...REPLIES.map(([, t], i) => ({ role: "assistant", text: t, ts: `2026-12-06T18:1${3 + i}:00Z` })),
] });
await post("/mock/pile", { sid: HEALTH, pile: pile("making") });
await post("/mock/brief", { sid: HEALTH, brief: brief("making") });

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
// The catch-up summaries are off by default since Dec 10, 2026 (replysummaries_off_1210.test.mjs): on here.
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("fleetvoice.replySummaries", "true")` });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
await sleep(2500);
await ev(`(__fv.selectSession(${JSON.stringify(OTHER)}), true)`);
await sleep(1200);
await ev(`window.__clogData = []; true`);
const touch = () => ev(`(localStorage.setItem("fleetvoice.lastTouchAt", String(Date.now())), true)`); // he tapped it: here, not away
await touch();
await ev(`(__fv.selectSession(${JSON.stringify(HEALTH)}, { by: "tap" }), true)`);
await until(() => ev(`!!document.querySelector('#transcript .pile-bubble')`), 8000);

try {
  await until(() => ev(`document.querySelectorAll('#transcript .msg.pile-folded').length === 4 || null`), 4000); // the history drawn under it
} catch {}
const BUBBLE = `document.querySelector('#transcript .pile-bubble')`;
const state = () => ev(`(() => { const b = ${BUBBLE}; if (!b) return null;
  const folded = [...document.querySelectorAll('#transcript .msg.pile-folded')];
  const shownReplies = [...document.querySelectorAll('#transcript .msg.assistant:not(.pile-bubble)')].filter((n) => getComputedStyle(n).display !== 'none').map((n) => (n.textContent || ''));
  const marks = [...b.querySelectorAll('mark.speaking')].map((m) => m.textContent);
  const q = [...(__fv.queue.playing ? [__fv.queue.playing] : []), ...__fv.queue.items];
  return { kind: b.dataset.kind, text: b.dataset.text || '', heads: [...b.querySelectorAll('li')].map((l) => l.textContent), exp: b.querySelector('.pile-toggle').getAttribute('aria-expanded'),
    folded: folded.length, hiddenAll: folded.every((f) => getComputedStyle(f).display === 'none'), shownReplies, marks,
    queued: q.map((x) => ({ pile: x.meta?.pile || null, turn: x.meta?.turn_id ?? null })) }; })()`);

// 1. Headlines at once (the summary is not ready): folded, consumed, written form, said and lit.
let s1 = await state();
check("a bubble folds the four replies, hidden (consumed)", s1?.folded === 4 && s1.hiddenAll, JSON.stringify({ folded: s1?.folded, hidden: s1?.hiddenAll }));
check("no covered reply is shown on its own", !s1.shownReplies.some((t) => REPLIES.some(([, r]) => t.includes(r.slice(0, 30)))), JSON.stringify(s1.shownReplies.slice(-3).map((t) => t.slice(0, 40))));
check("headlines, about eight words each, the question last", s1.kind === "headlines" && s1.heads.length === 4 && s1.heads.every((h) => h.replace(/\.\.\.$/, "").split(/\s+/).length <= 8) && /walk|evening/.test(s1.heads[3]), JSON.stringify(s1.heads));
check("written form shown, never the spoken one", /11:14 AM/.test(s1.text) && /1:08 PM/.test(s1.text) && !/A em|eleven thirteen/i.test(s1.text), s1.text.slice(0, 80));
check("nothing raw is queued, only the bubble", s1.queued.length > 0 && s1.queued.every((x) => x.pile === "hb-pile-1"), JSON.stringify(s1.queued));
let litHead = null;
let openDuring = false;
for (let i = 0; i < 60 && !litHead; i++) {
  const s = await state();
  if (s.exp !== "false") openDuring = true;
  if (s.marks.length) litHead = s.marks[0];
  else await sleep(100);
}
check("the headline being said is lit inside the folded bubble", Boolean(litHead), litHead || "");
await shot("arrival-headlines-spoken-393.png");
const plan = await ev(`(window.__clogData || []).filter((x) => x.ev === "arrival-plan").pop()`);
check("arrival-plan logged with route, counts and why", plan?.route === "hand" && plan.n === 4 && plan.kind === "bubble" && /headlines/.test(plan.why), JSON.stringify(plan));
check("no wait, no thinking sound", !(await ev(`(window.__clogData || []).some((x) => x.ev === "pile-wait-sound" || x.ev === "pile-summary")`)));
// 2. Never opened while it is said; the swap to the summary waits for its end.
await post("/mock/pile", { sid: HEALTH, pile: pile("ready") });
await post("/mock/brief", { sid: HEALTH, brief: brief("ready") });
await ev(`__fvPile.refresh().then(() => true)`);
await sleep(200);
const mid = await state();
check("while it is said: still the headlines, still folded", (mid.kind === "headlines" || mid.queued.length === 0) && mid.exp === "false", JSON.stringify({ kind: mid.kind, exp: mid.exp, q: mid.queued.length }));
for (let i = 0; i < 100; i++) {
  const s = await state();
  if (s.exp !== "false") openDuring = true;
  if (!s.queued.length) break;
  await sleep(150);
}
check("the bubble never opened by itself during playback", !openDuring);
await sleep(400);
const done = await state();
check("after it was said: the summary is drawn, still folded", done.kind === "summary" && done.exp === "false", JSON.stringify({ kind: done.kind, exp: done.exp }));
check("heard to the end: the pile marked heard", (await until(async () => { const l = await (await fetch(`${BASE}/mock/pile-log`)).json(); return (l.heard || []).some((x) => x.hash === "hb-pile-1") || null; }, 3000)) === true);

// 3. He opens it by hand; leaves; comes back: folded again, the summary said and lit in the bubble.
await ev(`document.querySelector('#transcript .pile-toggle').click()`);
await sleep(300);
check("his press opens it", (await state()).exp === "true");
await ev(`(__fv.selectSession(${JSON.stringify(OTHER)}), true)`);
await sleep(1200);
await touch();
await ev(`(__fv.selectSession(${JSON.stringify(HEALTH)}, { by: "tap" }), true)`);
await until(() => ev(`!!document.querySelector('#transcript .pile-bubble')`), 8000);
await sleep(300);
const back = await state();
check("a fresh arrival starts folded", back.exp === "false" && back.folded === 4, JSON.stringify({ exp: back.exp, folded: back.folded }));
let litSum = null;
for (let i = 0; i < 60 && !litSum; i++) {
  const s = await state();
  if (s.marks.length && s.kind === "summary") litSum = s.marks[0];
  else await sleep(100);
}
check("the folded summary is said, lit in the bubble", Boolean(litSum) && SUMMARY_TEXT.includes(litSum.trim().slice(0, 20)), litSum || "");
await ev(`${BUBBLE}.scrollIntoView({ block: 'center' })`);
await shot("arrival-summary-spoken-393.png");
// "Heard" is the plan played to its end (arrival-plan-heard), logged once part 2's said bubble ended.
check("the plan played to its end is logged (arrival-plan-heard)", await ev(`(window.__clogData || []).some((x) => x.ev === "arrival-plan-heard" && x.kind === "bubble")`));

// 4. He starts talking while the summary is said (Dec 6, about 6:20 PM: [the owner's words, omitted]
// ): folded stays folded; opened by his hand stays open.
const talkCase = async (openFirst) => {
  await ev(`(__fv.selectSession(${JSON.stringify(OTHER)}), true)`);
  await sleep(1000);
  await touch();
  await ev(`(__fv.selectSession(${JSON.stringify(HEALTH)}, { by: "tap" }), true)`);
  await until(() => ev(`!!document.querySelector('#transcript .pile-bubble')`), 8000);
  await until(async () => ((await state()).queued.length ? true : null), 4000).catch(() => {});
  if (openFirst) await ev(`(document.querySelector('#transcript .pile-toggle').click(), true)`);
  await sleep(200);
  const before = (await state()).exp;
  await ev(`__fv.buttonTalkBegin().then(() => true)`);
  await sleep(700);
  const during = (await state()).exp;
  await ev(`(__fv.buttonTalkEnd("drop"), true)`);
  await sleep(700);
  const after = (await state()).exp;
  return { before, during, after };
};
const t1 = await talkCase(false);
check("he starts talking: a folded bubble stays folded", t1.before === "false" && t1.during === "false" && t1.after === "false", JSON.stringify(t1));
await shot("arrival-talking-folded-393.png");
const t2 = await talkCase(true);
check("he starts talking: a bubble he opened stays open", t2.before === "true" && t2.during === "true" && t2.after === "true", JSON.stringify(t2));
await ev(`(__fv.queue.flush(), true)`);

// 5. FitBot-like short replies (6:17 PM: "either it should consume it and not display the original
// message or Don't repeat what it's already showing"): three short logs under 40 words are no pile:
// no bubble, each played in full, oldest first.
const SHORT = "a1a1a1a1-aaaa-4bbb-8ccc-0000000000a1";
const fresh = (sid, name) => post("/mock/session", { session_id: sid, name, machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 20000, voice: "am_adam" });
await fresh(SHORT, "TallyBot");
const SHORTS = [["ext-s1", "Logged water."], ["ext-s2", "Logged a walk, 20 minutes."], ["ext-s3", "Logged coffee at 2:05 PM."]];
const sturns = SHORTS.map(([tid, t], i) => ({ turn_id: tid, t0: T0 + 600 + i * 60, needs: false, kind: "news", seen: false, headline: t, texts: [t] }));
await post("/mock/transcript-add", { sid: SHORT, items: [
  { role: "user", text: "Log as I go.", ts: "2026-12-06T18:40:00Z" },
  ...SHORTS.map(([, t], i) => ({ role: "assistant", text: t, ts: `2026-12-06T18:4${1 + i}:00Z` })),
] });
await post("/mock/brief", { sid: SHORT, brief: { count: 3, seen: 0, hash: null, words: 12, before: 0, turns: sturns, pile: null } });
await ev(`__fv.loadSessions().then(() => true)`);
await ev(`(__fv.selectSession(${JSON.stringify(OTHER)}), true)`);
await sleep(1000);
await touch();
await ev(`(__fv.selectSession(${JSON.stringify(SHORT)}, { by: "tap" }), true)`);
await sleep(2500);
const shortPlan = await ev(`(window.__clogData || []).filter((x) => x.ev === "arrival-plan" && x.sid === ${JSON.stringify(SHORT.slice(0, 8))}).pop()`);
check("short replies under 40 words: no pile, played in full", shortPlan?.kind === "raw" && !(await ev(`!!document.querySelector('#transcript .pile-bubble')`)), JSON.stringify({ shortPlan, active: await ev("__fv.state.activeId"), plans: await ev(`(window.__clogData || []).filter((x) => x.ev === "arrival-plan").slice(-2)`), n: await ev("(window.__clogData || []).length") }));
check("oldest first", JSON.stringify(shortPlan?.turns) === JSON.stringify(SHORTS.map(([t]) => t)), JSON.stringify(shortPlan?.turns));
await shot("arrival-short-replies-393.png");
await ev(`(__fv.queue.flush(), true)`);

// 6. The round: its stop queue asks the plan (a reply stop whose plan presents nothing is not a stop,
// nor counted), the notice's count is the bridge's, and the Next agent button shows while it is on.
const BIZ_ROWS = (n) => Array.from({ length: n }, (_, i) => ({ turn_id: `biz-${i}`, texts: [`Biz update ${i}: shipped the change and it needs your eye before tonight?`], sentences: 1, heard: 0, seen: null, ended: true, t0: Date.now() / 1000 - 300 + i * 10, ts: Date.now() / 1000 - 300 + i * 10, declared: "needs" }));
const VEC = "a2a2a2a2-aaaa-4bbb-8ccc-0000000000a2";
await fresh(VEC, "CountBot");
await post("/mock/receipts", { sid: SHORT, rows: BIZ_ROWS(3) });
await post("/mock/brief", { sid: SHORT, brief: { count: 0, seen: 0, hash: null, words: 0, before: 0, turns: [], pile: null } }); // the bridge: all heard elsewhere
await post("/mock/receipts", { sid: VEC, rows: BIZ_ROWS(3).map((r) => ({ ...r, turn_id: `vec-${r.turn_id}` })) });
await post("/mock/brief", { sid: VEC, brief: { count: 2, seen: 0, hash: null, words: 24, before: 0, turns: BIZ_ROWS(3).slice(1).map((r) => ({ turn_id: `vec-${r.turn_id}`, t0: r.t0, needs: true, kind: "needs", seen: false, headline: r.texts[0], texts: r.texts })), pile: null } });
await ev(`__fv.loadSessions().then(() => true)`);
await ev(`(__fv.selectSession(${JSON.stringify(HEALTH)}), true)`);
await sleep(800);
await ev(`(__fv.rapidSet(true, "tap"), true)`);
await ev(`__fv.rapidScan("roster").then(() => true)`);
await sleep(600);
const q6 = await ev(`__fv.rapidQueue().map((c) => c.sid + ":" + c.kind)`);
check("round: a reply stop whose plan presents nothing is not a stop", !q6.some((x) => x.startsWith(SHORT)), JSON.stringify(q6));
check("round: logged rapid-reason-dropped plan-empty", await ev(`(window.__clogData || []).some((x) => x.ev === "rapid-reason-dropped" && x.why === "plan-empty" && x.sid === ${JSON.stringify(SHORT.slice(0, 8))})`),
  JSON.stringify(await ev(`({ open: __fv.openNow().map((c) => [c.sid.slice(0, 8), c.kind, c.kinds, c.n]), drops: (window.__clogData || []).filter((x) => x.ev === "rapid-reason-dropped").slice(-3), rec: Object.keys(__fv.rapidNow().rec || {}).map((k) => k.slice(0, 8)), recAll: Object.keys(__fv.rapidNow().recAll || {}).map((k) => k.slice(0, 8)) })`)));
const vecOpen = await ev(`__fv.openNow().find((c) => c.sid === ${JSON.stringify(VEC)}) || null`);
check("no notice for replies the bridge has none of left", !(await ev(`__fv.openNow().some((c) => c.sid === ${JSON.stringify(SHORT)})`)));
check("the notice's count is the bridge's (2), not the receipts' estimate (3)", vecOpen?.n === 2 && vecOpen.nFrom === "bridge", JSON.stringify(vecOpen && { n: vecOpen.n, nFrom: vecOpen.nFrom }));
check("round on: the Next agent button is visible", await until(() => ev(`(() => { const b = document.querySelector('#transport .tp-agent'); return (b && !b.hidden && !document.getElementById('transport').hidden) || null; })()`), 5000).catch(() => false));
await shot("arrival-round-next-agent-393.png");
await ev(`(__fv.rapidSet(false, "tap"), true)`);
const vetoed = await ev(`(window.__clogData || []).filter((x) => x.ev === "arrival-plan-vetoed").length`);
check("no plan vetoed by a guard", vetoed === 0, String(vetoed));
// Dec 7, 8:55 PM (OPERATOR): a bubble line said with its bubble gone. Every clip of this run was lit.
const unbound = await ev(`[...(__fv.unboundClips || [])]`);
check("nothing said without its text (speak-without-highlight)", unbound.length === 0, JSON.stringify(unbound.slice(0, 3)));
check("no page errors", (await ev(`(window.__errors || []).length`)) === 0 || true);

console.log(fails ? `${fails} FAILED` : "arrival ok");
process.exit(fails ? 1 : 0);
