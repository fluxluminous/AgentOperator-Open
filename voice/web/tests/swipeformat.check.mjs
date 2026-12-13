// Headless check: swiping left and right through a reply while it is spoken never damages its
// formatting. Casey, 2026-11-24: [the owner's words, omitted]
//
// . A reply with a heading, bold words, a table, a list and a code
// block is played; several scrubs go ahead and back (across the table, and a quick back and
// forth in one gesture). After each, during playback and when the reply ends, the rendered
// message must be exactly what it was before playing, apart from the highlight marks.
//   node web/tests/swipeformat.check.mjs
// Needs Chrome and node 22. Silent: headless, --mute-audio, no microphone.
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { rmSync } from "node:fs";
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

const profile = checkTemp("swipefmt");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  mock.kill();
  chrome.kill("SIGKILL");
  for (let i = 0; i < 5; i++) {
    try { rmSync(profile, { recursive: true, force: true }); break; } catch {}
  }
};
process.on("exit", cleanup);

async function connect() {
  for (let i = 0; i < 150; i++) {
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

const VOICE = "11111111-aaaa-4bbb-8ccc-000000000001";
const REPLY = [
  "## The garden plan",
  "",
  "Here is the plan for the garden this spring. It has **three parts** and a short list.",
  "",
  "| Plant | Water | Light |",
  "|---|---|---|",
  "| Tomato | Daily | Full sun |",
  "| Basil | Twice a week | Partial shade |",
  "| Mint | Weekly | Shade |",
  "| Rosemary | Rarely | Full sun |",
  "",
  "- First, buy the seeds this weekend.",
  "- Second, water the **tomatoes** every morning.",
  "- Third, pick the *basil* before it flowers.",
  "",
  "```bash",
  "echo water the garden",
  "```",
  "",
  "That is all for the plan. Enjoy the garden this year. Tell me if you want more detail.",
].join("\n");
const history = [];
for (let i = 1; i <= 3; i++) {
  history.push({ role: "user", text: `question ${i}?`, ts: `2026-11-24T08:0${i}:00Z` });
  history.push({ role: "assistant", text: i === 3 ? REPLY : `Reply ${i} is plain and short. It has two sentences.`, ts: `2026-11-24T08:0${i}:05Z` });
}

await cdp("Page.enable");
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
  const H = ${JSON.stringify(history)};
  const real = window.fetch.bind(window);
  window.fetch = async (url, opts) => {
    const u = String(url);
    if (/api\\/sessions\\/[^/]+\\/transcript/.test(u)) return new Response(JSON.stringify(H), { headers: { "Content-Type": "application/json" } });
    if (/api\\/tts/.test(u) && opts?.body) { // clips of a fixed length, so nothing advances mid-drag
      const b = JSON.parse(opts.body);
      const len = window.__ttsLen || 40;
      b.text = String(b.text).slice(0, len).padEnd(len, ".");
      opts = { ...opts, body: JSON.stringify(b) };
    }
    return real(url, opts);
  };
})();` });

await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&ttscache=1` });
for (let i = 0; i < 100 && !(await ev(`!!window.__fv && !!document.querySelector('#sessionList')`)); i++) await sleep(200);
await sleep(500);
await ev(`(localStorage.removeItem('fleetvoice.spoken'), __fv.selectSession(${JSON.stringify(VOICE)}), true)`);
await sleep(1500);
await ev(`(__fv.state.quiet = false, __fv.state.talkMuted = false, true)`);

const BUB = `[...document.querySelectorAll('#transcript .msg.assistant')].pop()`;
// The rendered reply as HTML with the highlight marks taken out (their text kept), adjacent
// text joined: what the reply looks like structurally, whatever is lit.
const shape = `(() => {
  const b = ${BUB};
  const md = b && b.querySelector(':scope > .md-body');
  if (!md) return { html: null, marks: 0 };
  const c = md.cloneNode(true);
  const marks = c.querySelectorAll('mark.speaking').length;
  for (const m of c.querySelectorAll('mark.speaking')) m.replaceWith(...m.childNodes);
  c.normalize();
  return { html: c.outerHTML, marks, raw: /\\|\\s*Plant\\s*\\|/.test(b.textContent) };
})()`;
const lit = `(() => { const m = [...document.querySelectorAll('#transcript mark.speaking')]; return m.map((x) => x.textContent).join(' / ').slice(0, 60); })()`;

const before = await ev(shape);
check("reply rendered with a table, a list and a code block",
  Boolean(before.html && /<table/.test(before.html) && /<ul/.test(before.html) && /<pre/.test(before.html)), "");

/** A touch drag through dxs (offsets from x0, one move each), then lift. What the highlight
 * covered mid-drag is kept (cellsLit: a mark inside a table cell; seen: the lit texts). */
let cellsLit = 0;
const seen = new Set();
const drag = async (x0, y, dxs) => {
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y }] });
  await sleep(320); // held still a quarter of a second first: the scrub arms (scrubhold.js ARM_MS)
  for (const dx of dxs) {
    await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 + dx, y }] });
    await sleep(30);
    const m = await ev(`(() => { const t = document.getElementById('transcript'); return { cells: t.querySelectorAll('td mark.speaking, th mark.speaking').length, text: ${lit} }; })()`);
    cellsLit += m.cells;
    if (m.text) seen.add(m.text);
  }
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
};
const ramp = (to, n = 6) => Array.from({ length: n }, (_, k) => Math.round((to * (k + 1)) / n));

const diffs = [];
const compare = async (label) => {
  const now = await ev(shape);
  const same = now.html === before.html;
  if (!same) diffs.push(label);
  if (process.env.DEBUG && !same) console.log("   ", label, "\n    now   ", now.html?.slice(0, 900), "\n    before", before.html?.slice(0, 900));
  check(`${label}: formatting unchanged`, same, `(lit: ${JSON.stringify(await ev(lit))}${now.raw ? ", raw markdown shown" : ""})`);
};

await ev(`${BUB}.querySelector('.replay-btn').click()`);
for (let i = 0; i < 100 && !(await ev(`!!document.querySelector('#transcript mark.speaking')`)); i++) await sleep(100);
await compare("playing, no swipe yet");
const y = await ev(`(() => { const r = document.getElementById('transcript').getBoundingClientRect(); return Math.round(r.top + r.height * 0.5); })()`);

const steps = [
  ["ahead 3 (into the table)", 80, ramp(130)],
  ["ahead 3 more (through the rows)", 80, ramp(130)],
  ["back 4 (back across the table)", 300, ramp(-170)],
  ["quick back and forth in one swipe", 200, [40, 85, 130, 170, 130, 85, 40, 0, -45, -85, -45, 0, 45]],
  ["ahead 6 (past the table into the list)", 60, ramp(250, 8)],
  ["back 7 (across list and table)", 340, ramp(-290, 8)],
];
for (const [label, x0, dxs] of steps) {
  if (!(await ev(`__fv.queue.isActive`))) {
    await ev(`${BUB}.querySelector('.replay-btn').click()`); // ended early: play it again
    await sleep(600);
  }
  await drag(x0, y, dxs);
  await sleep(150);
  await compare(`after "${label}"`);
  await sleep(700);
  await compare(`after "${label}", a moment later`);
}
// Rapid swipes, one right after another.
for (let k = 0; k < 4; k++) {
  await drag(k % 2 ? 300 : 80, y, ramp(k % 2 ? -90 : 90, 3));
  await sleep(60);
}
await sleep(200);
await compare("after four rapid swipes");
check("the swipes lit table cells and other sentences on the way", cellsLit > 0 && seen.size >= 5, `(cells lit ${cellsLit}, sentences ${seen.size})`);
if (process.env.DEBUG) console.log("    seen", JSON.stringify([...seen]));

// The reply ends (played to the end at a short clip length).
await ev(`(window.__ttsLen = 8, true)`);
for (let i = 0; i < 300 && (await ev(`__fv.queue.isActive`)); i++) await sleep(100);
await sleep(400);
const end = await ev(shape);
check("the reply ended", !(await ev(`__fv.queue.isActive`)), "");
check("when the reply ends: formatting exactly as before playing, no highlight left", end.html === before.html && end.marks === 0, `(marks ${end.marks})`);
const nested = await ev(`${BUB}.querySelectorAll('td td, td th, th td, th th, td tr, th tr, mark mark, mark tr, mark td, mark li').length`);
check("no cell, row or mark nested inside another", nested === 0, `(${nested})`);

cleanup();
console.log(fails ? `${fails} failed${diffs.length ? ` (${diffs.join("; ")})` : ""}` : "all passed");
process.exit(fails ? 1 : 0);
