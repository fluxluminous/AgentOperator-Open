// Headless check: quiet background replies (background.js; the bridge decides,
// quietmode.py). In the operator session: three quiet replies from history and their fleet
// prompts fold into one line "Background: 3 updates · <time>", nothing spoken, nothing unheard;
// a live quiet reply joins it unspoken and never shows while it streams; the line opens in
// place and a reply in it plays with its own play button; collapsed replies are not reachable by
// Previous / Next (no layout); an [attention] reply is spoken; a quiet reply during dictation
// does nothing; a normal reply waits during dictation or while fresh unsent words are in the box,
// then plays; the "Background replies" setting reads quiet in every session and is
// stored per session; in another session a fleet nudge's prompt is a small system line, never a
// "You" bubble, and neither its quiet reply nor a task notification's is spoken, while an answer
// hop ("answer", fleet.py _answer_hop) is spoken as a normal reply; all of it selectable. SHOTS=<dir> saves phone-size screenshots.
// Muted Chrome, mock server, transcript faked in the page. Needs Chrome, node 22.
//   node web/tests/quiet.check.mjs
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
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

const profile = mkdtempSync(join(tmpdir(), "quiet-"));
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, "--mute-audio", "--use-mock-keychain",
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
const shot = async (name) => {
  if (!process.env.SHOTS) return;
  mkdirSync(process.env.SHOTS, { recursive: true });
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(process.env.SHOTS, name), Buffer.from(r.result.data, "base64"));
};

const BASE = `http://127.0.0.1:${PORT}`;
const OP = "44444444-aaaa-4bbb-8ccc-000000000004"; // Agent Operator (mock)
const OTHER = "22222222-aaaa-4bbb-8ccc-000000000002"; // DesignBot
const tts = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
const fake = () => ev(`(() => {
  window.__tx ||= null;
  if (!window.__faked) {
    window.__faked = true;
    const f = window.fetch;
    const json = (o) => Promise.resolve(new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } }));
    window.fetch = (u, x) => {
      const s = String(u);
      const get = !x || !x.method || x.method === 'GET';
      if (s.includes(${JSON.stringify(OP)}) && s.endsWith('/receipts') && get) return json([]);
      if (s.includes(${JSON.stringify(OP)}) && s.includes('/transcript') && get && window.__tx) return json(window.__tx);
      return f(u, x);
    };
  }
  localStorage.setItem('fleetvoice.lastTouchAt', String(Date.now()));
  __fv.state.talkMuted = false; __fv.state.voiceOff = false; __fv.state.quiet = false; return true; })()`);
const open = async (sid, wait = 2500) => {
  await ev(`(__fv.selectSession(${JSON.stringify(sid === OP ? OTHER : OP)}), true)`);
  await sleep(700);
  await ev(`(localStorage.setItem('fleetvoice.lastTouchAt', String(Date.now())), __fv.selectSession(${JSON.stringify(sid)}), true)`);
  await sleep(wait);
};
const look = () => ev(`(() => {
  const t = document.getElementById('transcript');
  const runs = [...t.querySelectorAll('.bg-run')];
  const bg = [...t.querySelectorAll('.msg.assistant[data-bg="1"]')];
  return {
    heads: runs.map((r) => r.querySelector('.bg-run-head').textContent),
    hidden: runs.map((r) => r.querySelector('.quiet-run-body').hidden),
    bg: bg.length,
    bgOutlined: bg.filter((e) => e.classList.contains('unheard') || e.classList.contains('unplayed')).length,
    bgLaidOut: bg.filter((e) => e.getClientRects().length).length,
    prompts: t.querySelectorAll('.bg-run [data-fleet="1"]').length,
    liveShown: [...t.querySelectorAll('.msg.assistant.live[data-bg="1"]')].filter((e) => e.getClientRects().length).length,
    held: __fv.state.held.length,
  }; })()`);
const iso = (ms) => new Date(ms).toISOString();
const now = Date.now();
const QUIETS = ["Read the inbox: two status notes, nothing for you.", "WriterBot finished the README check. No changes.", "AtlasBot filed the new arrivals. Nothing new."];

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
await sleep(2500);
await fake();

// 1. History: the user's exchange, then three fleet wakes with quiet replies (the bridge marked them).
const tx = [
  { role: "user", text: "What is waiting on me?", ts: iso(now - 30 * 60000) },
  { role: "assistant", text: "Nothing right now. I will tell you when something needs you.", ts: iso(now - 30 * 60000 + 4000) },
];
QUIETS.forEach((q, i) => {
  tx.push({ role: "user", text: "[fleet] You have 1 unread fleet inbox message; it arrives with this prompt.", ts: iso(now - (20 - i * 5) * 60000) });
  tx.push({ role: "assistant", text: q, ts: iso(now - (20 - i * 5) * 60000 + 3000), origin: "agent", quiet: true });
});
await ev(`(window.__tx = ${JSON.stringify(tx)}, true)`);
let n0 = (await tts()).length;
await open(OP, 4000);
let s = await look();
check("history: one background line with the count and time", s.heads.length === 1 && /^Background: 3 updates · \d{1,2}:\d{2}/.test(s.heads[0]), JSON.stringify(s.heads));
check("history: collapsed, prompts folded in, nothing laid out", s.hidden[0] === true && s.prompts === 3 && s.bgLaidOut === 0, JSON.stringify(s));
check("history: quiet replies never unheard or unread", s.bg === 3 && s.bgOutlined === 0, JSON.stringify(s));
check("history: nothing spoken", !(await tts()).slice(n0).some((x) => QUIETS.some((q) => q.startsWith(x.slice(0, 12)))), JSON.stringify((await tts()).slice(n0)));
check("setting reads quiet for the operator", (await ev(`document.getElementById('bgReplies').value`)) === "quiet");
await shot("collapsed.png");

// 2. A live quiet reply (a fleet wake): hidden while it streams, never spoken, joins the line.
n0 = (await tts()).length;
const LIVE = "Two sessions reported in. Nothing needs you yet.";
await ev(`(() => { const on = (e) => __fv.state.stream.onEvent(e);
  on({ type: 'turn_start', turn_id: 'ext-q1', external: true, source: 'terminal', followup: false, origin: 'agent', quiet: true });
  on({ type: 'delta', turn_id: 'ext-q1', text: ${JSON.stringify(LIVE)}, external: true, quiet: true });
  on({ type: 'quiet_sentence', turn_id: 'ext-q1', index: 0, text: 'Two sessions reported in.', external: true, quiet: true });
  return true; })()`);
await sleep(300);
s = await look();
check("live: the streaming quiet reply is not shown", s.liveShown === 0, JSON.stringify(s));
await ev(`(__fv.state.stream.onEvent({ type: 'turn_end', turn_id: 'ext-q1', text: ${JSON.stringify(LIVE)}, external: true, source: 'terminal', origin: 'agent', quiet: true }), true)`);
await sleep(1500);
s = await look();
check("live: joins the line (4 updates), unheard never", s.heads.length === 1 && s.heads[0].startsWith("Background: 4 updates") && s.bgOutlined === 0, JSON.stringify(s));
check("live: nothing spoken", (await tts()).length === n0, JSON.stringify((await tts()).slice(n0)));

// 3. A quiet reply during dictation: nothing held, nothing spoken.
await ev(`(__fv.state.utterancePipeline = 1, true)`);
await ev(`(() => { const on = (e) => __fv.state.stream.onEvent(e);
  on({ type: 'turn_start', turn_id: 'ext-q2', external: true, source: 'terminal', origin: 'agent', quiet: true });
  on({ type: 'delta', turn_id: 'ext-q2', text: 'Inbox read. Nothing new.', external: true, quiet: true });
  on({ type: 'quiet_sentence', turn_id: 'ext-q2', index: 0, text: 'Inbox read.', external: true, quiet: true });
  on({ type: 'turn_end', turn_id: 'ext-q2', text: 'Inbox read. Nothing new.', external: true, origin: 'agent', quiet: true });
  return true; })()`);
await sleep(600);
s = await look();
check("dictating: a quiet reply is not held", s.held === 0, JSON.stringify(s));
await ev(`(__fv.state.utterancePipeline = 0, true)`);
await sleep(1500);
check("dictating: a quiet reply is never spoken", (await tts()).length === n0);

// 4. Open the line in place and play one reply with its own play button.
await ev(`(document.querySelector('.bg-run-head').click(), true)`);
await sleep(400);
s = await look();
check("open: the replies show in place", s.hidden[0] === false && s.bgLaidOut === s.bg, JSON.stringify(s));
const sel = await ev(`(() => { const h = document.querySelector('.bg-run-head'); const b = document.querySelector('.bg-run .msg.assistant');
  return [getComputedStyle(h).userSelect, getComputedStyle(b).userSelect, getComputedStyle(b.querySelector('.text') || b).userSelect]; })()`);
check("selectable: the line and the replies", sel.every((v) => v !== "none"), JSON.stringify(sel));
await shot("expanded.png");
n0 = (await tts()).length;
const played = await ev(`(() => { const b = [...document.querySelectorAll('.bg-run .msg.assistant')][1]; const p = b.querySelector('.replay-btn'); if (!p) return 'no play button'; p.click(); return 'clicked'; })()`);
for (let i = 0; i < 40 && (await tts()).length === n0; i++) await sleep(250);
check("open: a reply in it plays with its play button", played === "clicked" && (await tts()).slice(n0).join(" ").includes("WriterBot"), `${played} ${JSON.stringify((await tts()).slice(n0))}`);
await ev(`(__fv.queue.flush?.(), true)`);
await ev(`(document.querySelector('.bg-run-head').click(), true)`);
await sleep(1500);

// 5. [attention] in a fleet-started turn: spoken as a normal reply, not folded.
n0 = (await tts()).length;
const ATT = "AtlasBot needs you to pick a shelf.";
await ev(`(() => { const on = (e) => __fv.state.stream.onEvent(e);
  on({ type: 'turn_start', turn_id: 'ext-a1', external: true, source: 'terminal', origin: 'agent', attention: true });
  on({ type: 'delta', turn_id: 'ext-a1', text: ${JSON.stringify(ATT)}, external: true, attention: true });
  on({ type: 'sentence', turn_id: 'ext-a1', index: 0, text: ${JSON.stringify(ATT)}, external: true, attention: true });
  on({ type: 'turn_end', turn_id: 'ext-a1', text: ${JSON.stringify(ATT)}, external: true, origin: 'agent', attention: true });
  return true; })()`);
for (let i = 0; i < 40 && !(await tts()).slice(n0).some((x) => x.includes("pick a shelf")); i++) await sleep(250);
check("attention: spoken", (await tts()).slice(n0).some((x) => x.includes("pick a shelf")), JSON.stringify((await tts()).slice(n0)));
check("attention: a normal bubble, not in the line", await ev(`(() => { const b = [...document.querySelectorAll('#transcript .msg.assistant')].find((x) => x.textContent.includes('pick a shelf')); return Boolean(b) && !b.closest('.bg-run') && b.dataset.bg !== '1'; })()`));
await sleep(2500);

// 6. A normal reply while fresh unsent words are in the box waits; it plays once they are sent or cleared.
n0 = (await tts()).length;
await ev(`(() => { const f = document.getElementById('typeInput'); f.value = 'my answer to your question'; f.dispatchEvent(new Event('input')); return true; })()`);
const NORM = "Here is the summary you asked for.";
await ev(`(() => { const on = (e) => __fv.state.stream.onEvent(e);
  on({ type: 'turn_start', turn_id: 'ext-n1', external: true, source: 'terminal' });
  on({ type: 'delta', turn_id: 'ext-n1', text: ${JSON.stringify(NORM)}, external: true });
  on({ type: 'sentence', turn_id: 'ext-n1', index: 0, text: ${JSON.stringify(NORM)}, external: true });
  on({ type: 'turn_end', turn_id: 'ext-n1', text: ${JSON.stringify(NORM)}, external: true, source: 'terminal' });
  return true; })()`);
await sleep(2500);
s = await look();
check("composing: a normal reply waits (held, not spoken)", s.held >= 1 && !(await tts()).slice(n0).some((x) => x.includes("summary")), JSON.stringify(s));
await ev(`(() => { const f = document.getElementById('typeInput'); f.value = ''; f.dispatchEvent(new Event('input')); f.blur(); return true; })()`);
for (let i = 0; i < 40 && !(await tts()).slice(n0).some((x) => x.includes("summary")); i++) await sleep(250);
check("composing: it plays once the box is cleared", (await tts()).slice(n0).some((x) => x.includes("summary")));
await sleep(2000);
// ... and during dictation (the earlier rule, kept).
n0 = (await tts()).length;
await ev(`(__fv.state.utterancePipeline = 1, true)`);
await ev(`(() => { const on = (e) => __fv.state.stream.onEvent(e);
  on({ type: 'turn_start', turn_id: 'ext-n2', external: true, source: 'terminal' });
  on({ type: 'delta', turn_id: 'ext-n2', text: 'The build is green.', external: true });
  on({ type: 'sentence', turn_id: 'ext-n2', index: 0, text: 'The build is green.', external: true });
  on({ type: 'turn_end', turn_id: 'ext-n2', text: 'The build is green.', external: true, source: 'terminal' });
  return true; })()`);
await sleep(2000);
check("dictating: a normal reply waits", !(await tts()).slice(n0).some((x) => x.includes("green")));
await ev(`(__fv.state.utterancePipeline = 0, true)`);
for (let i = 0; i < 40 && !(await tts()).slice(n0).some((x) => x.includes("green")); i++) await sleep(250);
check("dictating: it plays when he is done", (await tts()).slice(n0).some((x) => x.includes("green")));

// 7. The setting elsewhere: quiet by default too.
await open(OTHER, 2500);
check("setting reads quiet for another session", (await ev(`document.getElementById('bgReplies').value`)) === "quiet");
await fake();

// 8. Another session: a fleet nudge, a task notification, an answer hop (the bridge decided each).
const youBubbles = () => ev(`[...document.querySelectorAll('#transcript .msg.user')].filter((e) => e.textContent.includes('unread fleet inbox')).length`);
n0 = (await tts()).length;
const NUDGE = "That was a late ready reply; nothing to act on.";
await ev(`(() => { const on = (e) => __fv.state.stream.onEvent(e);
  on({ type: 'user_message', text: '[fleet] You have 1 unread fleet inbox message; they arrive with this prompt. Please read and act on them.', source: 'terminal', ts: new Date().toISOString() });
  on({ type: 'turn_start', turn_id: 'ext-f1', external: true, source: 'terminal', origin: 'agent', quiet: true });
  on({ type: 'delta', turn_id: 'ext-f1', text: ${JSON.stringify(NUDGE)}, external: true, quiet: true });
  on({ type: 'quiet_sentence', turn_id: 'ext-f1', index: 0, text: ${JSON.stringify(NUDGE)}, external: true, quiet: true });
  on({ type: 'turn_end', turn_id: 'ext-f1', text: ${JSON.stringify(NUDGE)}, external: true, source: 'terminal', origin: 'agent', quiet: true });
  return true; })()`);
await sleep(1500);
check("nudge: its prompt is no You bubble", (await youBubbles()) === 0,
  await ev(`[...document.querySelectorAll('#transcript [data-fleet="1"]')].map((e) => e.className).join(',')`));
check("nudge: its prompt folds into the background line", await ev(`document.querySelectorAll('#transcript .bg-run [data-fleet="1"]').length >= 1`));
check("nudge: its reply is not spoken", !(await tts()).slice(n0).some((x) => x.includes("late ready")), JSON.stringify((await tts()).slice(n0)));
const TASK = "Still waiting on the deploy.";
await ev(`(() => { const on = (e) => __fv.state.stream.onEvent(e);
  on({ type: 'turn_start', turn_id: 'ext-t1', external: true, source: 'background', origin: 'routine', followup: true, quiet: true });
  on({ type: 'delta', turn_id: 'ext-t1', text: ${JSON.stringify(TASK)}, external: true, quiet: true });
  on({ type: 'quiet_sentence', turn_id: 'ext-t1', index: 0, text: ${JSON.stringify(TASK)}, external: true, quiet: true });
  on({ type: 'turn_end', turn_id: 'ext-t1', text: ${JSON.stringify(TASK)}, external: true, source: 'background', origin: 'routine', quiet: true });
  return true; })()`);
await sleep(1500);
check("task notification: not spoken, no You bubble", !(await tts()).slice(n0).some((x) => x.includes("deploy"))
  && (await youBubbles()) === 0, JSON.stringify((await tts()).slice(n0)));
const ANS = "BakeHQ says the oven powers up fine.";
await ev(`(() => { const on = (e) => __fv.state.stream.onEvent(e);
  on({ type: 'turn_start', turn_id: 'ext-h1', external: true, source: 'terminal', origin: 'answer' });
  on({ type: 'delta', turn_id: 'ext-h1', text: ${JSON.stringify(ANS)}, external: true });
  on({ type: 'sentence', turn_id: 'ext-h1', index: 0, text: ${JSON.stringify(ANS)}, external: true });
  on({ type: 'turn_end', turn_id: 'ext-h1', text: ${JSON.stringify(ANS)}, external: true, source: 'terminal', origin: 'answer' });
  return true; })()`);
for (let i = 0; i < 40 && !(await tts()).slice(n0).some((x) => x.includes("powers up")); i++) await sleep(250);
check("answer hop: spoken", (await tts()).slice(n0).some((x) => x.includes("powers up")), JSON.stringify((await tts()).slice(n0)));
check("answer hop: a normal bubble, not in the line", await ev(`(() => { const b = [...document.querySelectorAll('#transcript .msg.assistant')].find((x) => x.textContent.includes('powers up')); return Boolean(b) && !b.closest('.bg-run') && b.dataset.bg !== '1'; })()`));
await sleep(2000);

await ev(`(() => { const s = document.getElementById('bgReplies'); s.value = 'normal'; s.dispatchEvent(new Event('change')); return true; })()`);
await sleep(800);
check("setting stored per session", (await ev(`localStorage.getItem('fleetvoice.backgroundReplies.${OTHER}')`)) === '"normal"');

console.log(fails ? `${fails} failed` : "quiet.check.mjs: all ok");
cleanup();
process.exit(fails ? 1 : 0);
