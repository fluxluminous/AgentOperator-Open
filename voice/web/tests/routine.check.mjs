// Headless check: replies to turns the user did not start (routine.js: repeated routine replies
// such as "silent" must not flood the user).
// Seven routine "silent" replies arrive while the session is not on screen: opening it speaks
// nothing, shows one line "silent · 7 times", no unheard outline. A real routine reply (a
// scheduled reminder) and another agent's paragraph that came while away: not spoken on arrival,
// outlined unheard, read by the catch-up when the session is opened. A live routine "silent" joins
// the line, unspoken. The user's own message after that is spoken as usual. In the session on screen a
// REAL reply of any origin (a long routine report, another agent's message, a short real one) is
// spoken and drawn as a normal bubble with a small origin tag; a no-op ("ok") stays quiet and
// unspoken. After a reload the history classifies the same. fleetvoice.routineUnheard = "off": the fully quiet 61d7bd3 behaviour. An older bridge
// (no origin) behaves as before.
// Muted Chrome, mock server, receipts and transcript faked in the page. Needs Chrome, node 22.
//   node web/tests/routine.check.mjs
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const profile = mkdtempSync(join(tmpdir(), "routine-"));
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, "--mute-audio",
  "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {}
};
process.on("exit", cleanup);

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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};

const BASE = `http://127.0.0.1:${PORT}`;
const SID = "22222222-aaaa-4bbb-8ccc-000000000002"; // DesignBot
const OTHER = "11111111-aaaa-4bbb-8ccc-000000000001";
const tts = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
const LONG = "The flour supplier moved the order up. The rye starter is fed. Loaves bake Friday.";

/** Receipts and transcript for SID come from window.__rec / window.__tx; the user is here, voice on. */
const fake = () => ev(`(() => {
  window.__rec ||= []; window.__tx ||= null;
  if (!window.__faked) {
    window.__faked = true;
    const f = window.fetch;
    const json = (o) => Promise.resolve(new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } }));
    window.fetch = (u, x) => {
      const s = String(u);
      const get = !x || !x.method || x.method === 'GET';
      if (s.includes(${JSON.stringify(SID)}) && s.endsWith('/receipts') && get) return json(window.__rec);
      if (s.includes(${JSON.stringify(SID)}) && s.includes('/transcript') && get && window.__tx) return json(window.__tx);
      return f(u, x);
    };
  }
  localStorage.setItem('fleetvoice.lastTouchAt', String(Date.now()));
  __fv.state.talkMuted = false; __fv.state.voiceOff = false; __fv.state.quiet = false; return true; })()`);
const open = async (wait = 3000) => {
  await ev(`(__fv.selectSession(${JSON.stringify(OTHER)}), true)`);
  await sleep(800);
  await ev(`(localStorage.setItem('fleetvoice.lastTouchAt', String(Date.now())), __fv.selectSession(${JSON.stringify(SID)}), true)`);
  await sleep(wait);
};
const settle = async (n0, want, ms = 10000) => {
  for (let i = 0; i < ms / 250; i++) {
    await sleep(250);
    if ((await tts()).length - n0 >= want && !(await ev(`__fv.queue.isActive`))) break;
  }
  await sleep(400);
};
const look = () => ev(`(() => {
  const t = document.getElementById('transcript');
  const quiet = [...t.querySelectorAll('.msg.assistant.quiet')];
  const real = [...t.querySelectorAll('.msg.assistant[data-origin]:not(.quiet):not(.live)')]; // real replies to turns the user did not start
  return {
    runs: [...t.querySelectorAll('.quiet-run > .quiet-run-head')].map((h) => h.textContent),
    hidden: [...t.querySelectorAll('.quiet-run > .quiet-run-body')].map((b) => b.hidden),
    quiet: quiet.length,
    outlined: quiet.filter((e) => e.classList.contains('unheard') || e.classList.contains('unplayed')).length,
    runOutlined: [...t.querySelectorAll('.quiet-run-body .msg')].filter((e) => e.classList.contains('unheard') || e.classList.contains('unplayed')).length,
    realOutlined: [...quiet, ...real].filter((e) => !e.closest('.quiet-run') && e.classList.contains('unheard')).length,
    tags: quiet.map((e) => e.querySelector(':scope > .src-tag')?.textContent || ''),
    realTags: real.map((e) => e.querySelector(':scope > .src-tag')?.textContent || ''),
    count: t.querySelector('.quiet-count')?.textContent || '',
    pending: (__fv.state.pendingUnheard?.items || []).length,
    unheardAll: t.querySelectorAll('.msg.assistant.unheard').length,
  }; })()`);
/** A live external turn from the bridge (relay.Follower), on the open session's stream. */
const live = (tid, text, origin) => ev(`(() => { const on = (e) => __fv.state.stream.onEvent(e);
  on({ type: 'turn_start', turn_id: '${tid}', external: true, source: 'background', followup: false${origin ? `, origin: '${origin}'` : ""} });
  on({ type: 'delta', turn_id: '${tid}', text: ${JSON.stringify(text)}, external: true });
  ${JSON.stringify(text.match(/[^.!?]+[.!?]*/g).map((s) => s.trim()))}.forEach((s, i) => on({ type: 'sentence', turn_id: '${tid}', index: i, text: s, external: true }));
  on({ type: 'turn_end', turn_id: '${tid}', text: ${JSON.stringify(text)}, external: true, source: 'background'${origin ? `, origin: '${origin}'` : ""} });
  return true; })()`);

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
await sleep(2500);
await fake();

// 1. Seven routine "silent" replies came while the user was elsewhere (history + bridge receipts).
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const silentTx = (origin, base = now) => [
  { role: "user", text: "status of the build?", ts: iso(base - 40 * 60000) },
  { role: "assistant", text: "The build is fine.", ts: iso(base - 40 * 60000 + 3000) },
  ...Array.from({ length: 7 }, (_, i) => ({ role: "assistant", text: "silent", ts: iso(base - (30 - i * 4) * 60000), ...(origin ? { origin } : {}) })),
];
const silentRec = (origin) => Array.from({ length: 7 }, (_, i) => `{ turn_id: 'ext-s${i}', sentences: 1, texts: ['silent'], heard: 0, muted: false, ended: true,
  ts: Date.now() / 1000 - ${30 * 60} + ${i * 240}, t0: Date.now() / 1000 - ${30 * 60} + ${i * 240}${origin ? `, origin: '${origin}'` : ""} }`).join(",");
await ev(`(window.__tx = ${JSON.stringify(silentTx("routine"))}, window.__rec = [${silentRec("routine")}], true)`);
await ev(`(__fv.noteSent(${JSON.stringify(SID)}, ${now - 40 * 60000}), true)`);
let n0 = (await tts()).length;
await open();
await settle(n0, 1, 4000);
let got = (await tts()).slice(n0);
let g = await look();
check("opening the session speaks nothing", got.length === 0 && !(await ev(`__fv.queue.isActive`)), JSON.stringify(got));
check("nothing is held to speak later", g.pending === 0, JSON.stringify(g));
check('one line "silent · 7 times"', g.runs.length === 1 && /^silent · 7 times · /.test(g.runs[0]), JSON.stringify(g.runs));
check("the line is closed until tapped", g.hidden[0] === true, JSON.stringify(g.hidden));
check("no unheard outline on routine replies", g.quiet === 7 && g.outlined === 0, JSON.stringify(g));
check("each is tagged routine", g.tags.every((t) => t === "routine"), JSON.stringify(g.tags));
check("short no-ops are not counted", g.count === "", g.count);
await ev(`(document.querySelector('.quiet-run-head').click(), true)`);
check("tap opens the line", (await ev(`!document.querySelector('.quiet-run-body').hidden && document.querySelector('.quiet-run-body .msg .replay-btn') !== null`)) === true);
await ev(`(document.querySelector('.quiet-run-head').click(), true)`);
// A tap on Check again (reconnect) still speaks nothing.
n0 = (await tts()).length;
await ev(`(__fv.state.announcedUnheard = new Set(), localStorage.setItem('fleetvoice.lastTouchAt', String(Date.now())), __fv.checkUnheard('reconnect'), true)`);
await settle(n0, 1, 3000);
check("a reconnect check speaks nothing either", (await tts()).length === n0);

// Control: the same pipeline speaks an unheard reply to the user's own turn (no origin, old bridge).
// (The user's history bubbles are taken out, as in marker.check, so the receipt stands for itself.)
await ev(`(document.querySelectorAll('#transcript .msg:not(.quiet)').forEach((m) => m.remove()), window.__rec = [${silentRec("routine")}, { turn_id: 'h1', sentences: 1, texts: ['Your build passed its tests.'], heard: 0, muted: false, ended: true, ts: Date.now() / 1000 - 5, t0: Date.now() / 1000 - 5 }], true)`);
n0 = (await tts()).length;
await ev(`(__fv.state.announcedUnheard = new Set(), localStorage.setItem('fleetvoice.lastTouchAt', String(Date.now())), __fv.checkUnheard('reconnect'), true)`);
await settle(n0, 1);
got = (await tts()).slice(n0);
check("control: his unheard reply is spoken, the routine ones are not", got.includes("Your build passed its tests.") && !got.includes("silent"), JSON.stringify(got));
await ev(`(window.__rec = [${silentRec("routine")}], true)`);

// 1b. A scheduled reminder (a full sentence) and another agent's paragraph came while the user was
// elsewhere, after the seven "silent": opening the session with talk-back off speaks nothing and
// outlines both (not the "silent" ones); opening it with voice on reads both, not "silent".
const REMIND = "Reminder: call the flour supplier about the rye order today.";
const AGENT = "Shelf labels checked against the new arrivals list. Two labels changed, the rest is the same as last week.";
// (Times are fresh: replies older than the session's first load or the user's last message count as read.)
const awayTx = (rm = REMIND, ag = AGENT, t1 = Date.now()) => [...silentTx("routine"), { role: "assistant", text: rm, ts: iso(t1 - 2000), origin: "routine" },
  { role: "assistant", text: ag, ts: iso(t1 - 1000), origin: "agent" }];
const awayRec = (rm = REMIND, ag = AGENT) => `${silentRec("routine")}, { turn_id: 'ext-rm1', sentences: 1, texts: [${JSON.stringify(rm)}], heard: 0, muted: false, ended: true,
  ts: Date.now() / 1000 - 2, t0: Date.now() / 1000 - 2, origin: 'routine' },
  { turn_id: 'ext-ag1', sentences: 2, texts: ${JSON.stringify(ag.match(/[^.!?]+[.!?]*/g).map((x) => x.trim()))}, heard: 0, muted: false, ended: true,
  ts: Date.now() / 1000 - 1, t0: Date.now() / 1000 - 1, origin: 'agent' }`;
await ev(`(window.__tx = ${JSON.stringify(awayTx())}, window.__rec = [${awayRec()}], __fv.state.announcedUnheard = new Set(), true)`);
n0 = (await tts()).length;
await ev(`(__fv.state.talkMuted = true, true)`);
await open(1200); // look before the 3 s dwell reads the newest one
g = await look();
check("away: talk-back off, opening speaks nothing", (await tts()).length === n0, JSON.stringify((await tts()).slice(n0)));
check("away: the reminder and the agent's answer are outlined unheard", g.realOutlined === 2, JSON.stringify(g));
check("away: the silent run is not outlined", g.runOutlined === 0 && /^silent · 7 times/.test(g.runs[0] || ""), JSON.stringify(g));
check("away: real ones are normal bubbles with a small origin tag", g.realTags.join() === "reply · routine,reply · agent" && g.quiet === 7, JSON.stringify(g));
await ev(`(__fv.selectSession(${JSON.stringify(OTHER)}), true)`); // away again before the dwell reads it
await fake();
await ev(`(window.__tx = ${JSON.stringify(awayTx())}, window.__rec = [${awayRec()}], __fv.state.announcedUnheard = new Set(), __fv.state.pendingUnheard = null, true)`);
n0 = (await tts()).length;
await open(500);
// The receipt catch-up runs on a cold load, reload or reconnect (as for the user's own background
// replies; a plain switch only replays held ones): the cold-load path.
await ev(`(localStorage.setItem('fleetvoice.lastTouchAt', String(Date.now())), __fv.checkUnheard('load'), true)`);
await settle(n0, 3, 15000);
got = (await tts()).slice(n0);
check("catch-up on opening reads the reminder and the agent's answer", got.includes(REMIND) && got.some((x) => /^Shelf labels checked/.test(x)), JSON.stringify(got));
check("catch-up never reads silent", !got.includes("silent"), JSON.stringify(got));
await ev(`(window.__tx = ${JSON.stringify(silentTx("routine"))}, window.__rec = [${silentRec("routine")}], true)`);
await open();

// 2. A live routine "silent" while the session is on screen: not spoken, joins the line.
n0 = (await tts()).length;
await live("ext-live1", "silent", "routine");
await settle(n0, 1, 3000);
g = await look();
check("live routine reply is not spoken", (await tts()).length === n0);
check('it joins the line: "silent · 8 times"', g.runs.length === 1 && /^silent · 8 times/.test(g.runs[0]), JSON.stringify(g.runs));
check("still no outline", g.outlined === 0 && g.quiet === 8, JSON.stringify(g));

// 3. The user's own message after that is spoken normally.
n0 = (await tts()).length;
await ev(`(__fv.addMessage('user', 'two plus two', null), __fv.sendText('two plus two'), true)`);
await settle(n0, 2, 15000);
got = (await tts()).slice(n0);
check("his own message's reply is spoken", got.some((t) => /two plus two is four/i.test(t)), JSON.stringify(got));

// 4. The session on screen: a REAL reply of any origin is a reply to the user (an agent's
// replies were once muted because its sub-agents had just messaged it).
const lastBubble = () => ev(`(() => { const e = [...document.querySelectorAll('#transcript .msg.assistant:not(.live)')].pop();
  return { text: e?.dataset.text, quiet: e?.classList.contains('quiet'), tag: e?.querySelector(':scope > .src-tag')?.textContent || '', unheard: e?.classList.contains('unheard'), inRun: !!e?.closest('.quiet-run'), cls: e?.className }; })()`);
n0 = (await tts()).length;
await live("ext-live2", LONG, "routine");
await settle(n0, 3, 15000);
got = (await tts()).slice(n0);
let lb = await lastBubble();
check("on screen: a long routine report is spoken", got.some((x) => /^The flour supplier moved/.test(x)) && got.some((x) => /^Loaves bake/.test(x)), JSON.stringify(got));
check("on screen: drawn as a normal bubble, small tag", lb.text === LONG && !lb.quiet && lb.tag === "reply · routine" && !lb.inRun, JSON.stringify(lb));
const AGENT_LIVE = "Shelf labels checked, no changes needed for the next printing.";
n0 = (await tts()).length;
await live("ext-live3", AGENT_LIVE, "agent");
await settle(n0, 1, 15000);
got = (await tts()).slice(n0);
lb = await lastBubble();
check("on screen: another agent's real reply is spoken", got.some((x) => /^Shelf labels checked/.test(x)), JSON.stringify(got));
check("on screen: and drawn as a normal bubble (not dashed, not muted)", lb.text === AGENT_LIVE && !lb.quiet && lb.tag === "reply · agent", JSON.stringify(lb));
const SHORT_REAL = "Checked: no new overdue books.";
n0 = (await tts()).length;
await live("ext-live4", SHORT_REAL, "routine");
await settle(n0, 1, 15000);
got = (await tts()).slice(n0);
check("on screen: a short real reply is spoken at its end", got.includes(SHORT_REAL), JSON.stringify(got));
n0 = (await tts()).length;
await live("ext-live5", "ok.", "agent");
await settle(n0, 1, 3000);
lb = await lastBubble();
check("on screen: a no-op is not spoken", (await tts()).length === n0, JSON.stringify((await tts()).slice(n0)));
check("on screen: a no-op is quiet, tagged, not outlined", lb.text === "ok." && lb.quiet && lb.tag === "routine · agent" && !lb.unheard, JSON.stringify(lb));
g = await look();
check("no routine count line", g.count === "", JSON.stringify(g.count));

// 5. Reload: history carries the origin, so it classifies the same.
await cdp("Page.reload");
await sleep(2500);
for (let i = 0; i < 40 && !(await ev(`typeof __fv !== 'undefined'`)); i++) await sleep(250);
await fake();
await ev(`(window.__tx = ${JSON.stringify([...silentTx("routine"), { role: "user", text: "two plus two", ts: iso(now) },
  { role: "assistant", text: "Two plus two is four.", ts: iso(now + 2000) }, { role: "assistant", text: LONG, ts: iso(now + 60000), origin: "routine" }])},
  window.__rec = [${silentRec("routine")}], true)`);
n0 = (await tts()).length;
await open();
await settle(n0, 1, 4000);
g = await look();
check("after reload: nothing spoken", (await tts()).length === n0, JSON.stringify((await tts()).slice(n0)));
check('after reload: one line "silent · 7 times"', g.runs.length === 1 && /^silent · 7 times/.test(g.runs[0]), JSON.stringify(g.runs));
check("after reload: the report is a normal tagged bubble, the run not outlined", g.quiet === 7 && g.runOutlined === 0 && g.realTags.join() === "reply · routine", JSON.stringify(g));

// 5b. Override off: fleetvoice.routineUnheard = "off" is the fully quiet 61d7bd3 behaviour.
await ev(`(localStorage.setItem('fleetvoice.routineUnheard', 'off'), true)`);
await cdp("Page.reload");
await sleep(2500);
for (let i = 0; i < 40 && !(await ev(`typeof __fv !== 'undefined'`)); i++) await sleep(250);
await fake();
const RM2 = "Reminder: the map scans need a confirmation by noon.", AG2 = "Sign-ups verified. The meetup list matches the trail report now.";
await ev(`(window.__tx = ${JSON.stringify(awayTx(RM2, AG2))}, window.__rec = [${awayRec(RM2, AG2)}], true)`);
n0 = (await tts()).length;
await open(1200);
g = await look();
await ev(`(localStorage.setItem('fleetvoice.lastTouchAt', String(Date.now())), __fv.checkUnheard('load'), true)`);
await settle(n0, 1, 4000);
check("override off: opening and the catch-up speak nothing", (await tts()).length === n0, JSON.stringify((await tts()).slice(n0)));
check("override off: nothing outlined, counted instead", g.outlined === 0 && g.count === "2 routine replies", JSON.stringify(g));
await ev(`(localStorage.removeItem('fleetvoice.routineUnheard'), true)`);
await cdp("Page.reload");
await sleep(2500);
for (let i = 0; i < 40 && !(await ev(`typeof __fv !== 'undefined'`)); i++) await sleep(250);
await fake();

// 6. Older bridge (no origin anywhere): today's behaviour, outlined and not collapsed.
// (Times after the user's last message: older replies count as heard, as before.)
await ev(`(window.__tx = ${JSON.stringify(silentTx(null, Date.now() + 31 * 60000))}, window.__rec = [], true)`);
await open();
g = await look();
check("old bridge: no line, no tags", g.runs.length === 0 && g.quiet === 0, JSON.stringify(g));
check("old bridge: replies outlined as before", g.unheardAll >= 7, JSON.stringify(g));

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
