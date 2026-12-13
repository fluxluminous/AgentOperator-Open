// Headless check: a reply with a table, bold words and a list stays drawn (a real table, bold
// text, list items) through every way it is played, and never shows its raw markdown. Casey,
// 2026-12-04: [the owner's words, omitted]
// (his screenshot: "Audio paused", the reply as "| Gross pay | ... |",
// "|---|---|---|" and "**Her side**"). A tap on the text (pause, resume, play from here) and a
// long-press read-from-here redrew the reply as raw text to find the tapped word, and it stayed
// raw until playback ended. (Since 2026-12-06 a plain tap on the text is not playback; its play
// button pauses and resumes.) Paths driven: its play button, a pause and a resume by it, a
// scrub ahead and back, Previous and Next, a speed change, a new reply streaming in while one
// plays, an older reply's own play button, a tap to play from a table row, a long-press read
// from a list item, and the end of playback. After each: every reply with a table still has
// its <table>, and no "|---", "**" or "| " row text is visible.
//   node web/tests/rawmarkdown.check.mjs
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

const profile = checkTemp("rawmd");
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
// A reply in the shape of his: bold labels, two tables (one with an empty first header), a list.
const REPLY = [
  "Here is how the two ovens compare for the bakery this year.",
  "",
  "**Running costs**",
  "",
  "| | Gas oven | Electric oven |",
  "|---|---|---|",
  "| Fuel (estimate) | $450 | $0 |",
  "| Service plan (estimate) | $800 | $0 |",
  "| **Total for the year** | **about $5,820** | **$5,200** |",
  "| Warranty cover | none | full for the first two years |",
  "",
  "**Delivery side**",
  "",
  "| | Gas oven | Electric oven |",
  "|---|---|---|",
  "| Price | $5,200 | $5,200 |",
  "| Fitting and wiring | $400 | $730 |",
  "",
  "- First, ask the baker which one she prefers.",
  "- Second, check the **floor plan** for the vents.",
  "- Third, write the order down.",
  "",
  "That is the whole picture. Tell me which way you lean.",
].join("\n");
const OLDER = [
  "An older answer with a **small table** in it.",
  "",
  "| Plant | Water |",
  "|---|---|",
  "| Tomato | Daily |",
  "| Basil | Weekly |",
  "",
  "That was the older answer.",
].join("\n");
const STREAMED = "A new reply is coming in now.\n\n| Item | Cost |\n|---|---|\n| Paper | **$4** |\n| Ink | $9 |\n\nThat is the new one.";
const history = [
  { role: "user", text: "question one?", ts: "2026-12-04T08:01:00Z" },
  { role: "assistant", text: OLDER, ts: "2026-12-04T08:01:05Z" },
  { role: "user", text: "question two?", ts: "2026-12-04T08:02:00Z" },
  { role: "assistant", text: REPLY, ts: "2026-12-04T08:02:05Z" },
];

await cdp("Page.enable");
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
  const H = ${JSON.stringify(history)};
  const real = window.fetch.bind(window);
  window.fetch = async (url, opts) => {
    const u = String(url);
    if (/api\\/sessions\\/[^/]+\\/transcript/.test(u)) return new Response(JSON.stringify(H), { headers: { "Content-Type": "application/json" } });
    if (/api\\/tts/.test(u) && opts?.body) { // clips of a fixed length, so nothing advances mid-step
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

const BUBS = `[...document.querySelectorAll('#transcript .msg.assistant')]`;
const MAIN = `${BUBS}.find((b) => (b.dataset.text || '').includes('Delivery side'))`;
const OLD = `${BUBS}.find((b) => (b.dataset.text || '').includes('older answer'))`;

// Every reply whose text has a table: drawn (its tables there, bold as <strong>, list items),
// and none of its raw markdown visible.
const look = `(() => {
  const out = [];
  for (const b of ${BUBS}) {
    const text = b.dataset.text || '';
    if (!/\\|\\s*:?-{2,}/.test(text)) continue;
    const seen = b.innerText;
    const want = (text.match(/^\\s*\\|?\\s*:?-{2,}/gm) || []).length;
    out.push({
      name: text.slice(0, 18),
      tables: b.querySelectorAll('.md-body table').length, want,
      strong: b.querySelectorAll('.md-body strong').length,
      li: b.querySelectorAll('.md-body li').length, wantLi: (text.match(/^- /gm) || []).length,
      mtext: b.querySelectorAll('.mtext').length,
      raw: /\\|\\s*-{2,}|\\*\\*|^\\s*\\|/m.test(seen) ? (seen.match(/.*(\\|\\s*-{2,}|\\*\\*|^\\s*\\|).*/m) || [''])[0].slice(0, 60) : '',
    });
  }
  return out;
})()`;
const fmt = async (label) => {
  const all = await ev(look);
  const bad = all.filter((x) => x.tables < x.want || x.mtext || x.raw || !x.strong || x.li < x.wantLi);
  check(`${label}: tables, bold and lists drawn, no raw markdown`, all.length > 0 && !bad.length,
    bad.length ? JSON.stringify(bad) : `(${all.length} replies with tables)`);
};

const lit = `(() => { const m = [...document.querySelectorAll('#transcript mark.speaking')]; return m.map((x) => x.textContent).join(' / ').slice(0, 60); })()`;
const waitLit = async () => { for (let i = 0; i < 100 && !(await ev(`!!document.querySelector('#transcript mark.speaking')`)); i++) await sleep(100); };

/** A touch at the middle of the element sel finds (scrolled into view first); hold ms. */
async function touchAt(sel, ms = 60) {
  const p = await ev(`(() => { const e = ${sel}; if (!e) return null; e.scrollIntoView({ block: 'center' }); return true; })()`);
  if (!p) return null;
  await sleep(250); // the view settles
  // Its first word: the first line of its text (a list item may wrap).
  const q = await ev(`(() => { const g = document.createRange(); g.selectNodeContents(${sel}); const r = g.getClientRects()[0]; return { x: Math.round(r.left + Math.min(r.width / 2, 12)), y: Math.round(r.top + r.height / 2) }; })()`);
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [q] });
  await sleep(ms);
  return q;
}
const lift = () => cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
const tap = async (sel) => {
  const q = await touchAt(sel, 60);
  await lift();
  await sleep(500); // past the double-tap wait, acted on
  return q;
};
const drag = async (x0, y, dxs) => {
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y }] });
  await sleep(320); // held still a quarter of a second first: the scrub arms (scrubhold.js ARM_MS)
  for (const dx of dxs) {
    await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 + dx, y }] });
    await sleep(30);
  }
  await lift();
};
const ramp = (to, n = 6) => Array.from({ length: n }, (_, k) => Math.round((to * (k + 1)) / n));
const inject = (e) => ev(`(__fv.onStreamEvent(${JSON.stringify(e)}, __fv.state.stream), true)`);

await fmt("before playing");

// 1. Its play button.
await ev(`${MAIN}.querySelector('.replay-btn').click()`);
await waitLit();
await fmt("its play button, playing");

// 2. A tap on a table cell changes nothing (since 2026-12-06 a tap on the text is not playback);
// its play button pauses (his screenshot: "Audio paused" and the raw rows).
const cellSel = `[...${MAIN}.querySelectorAll('td')].find((td) => td.textContent.includes('Warranty cover'))`;
await tap(cellSel);
check("a tap on a table cell does not pause it", await ev(`__fv.queue.isActive && !__fv.queue.paused`), "");
await fmt("a tap on a cell");
await ev(`${MAIN}.querySelector('.replay-btn').click()`);
check("its play button paused it", await ev(`__fv.queue.isActive && __fv.queue.paused === true`), "");
await fmt("its button paused it");
await sleep(800);
await fmt("paused, a moment later");

// 3. Its play button again resumes.
await ev(`${MAIN}.querySelector('.replay-btn').click()`);
await sleep(300);
await fmt("its button resumed it");

// 4. Scrub ahead and back.
if (!(await ev(`__fv.queue.isActive`))) { await ev(`${MAIN}.querySelector('.replay-btn').click()`); await waitLit(); }
const y = await ev(`(() => { const r = document.getElementById('transcript').getBoundingClientRect(); return Math.round(r.top + r.height * 0.5); })()`);
await drag(80, y, ramp(170));
await sleep(200);
await fmt("a scrub ahead");
await drag(300, y, ramp(-170));
await sleep(200);
await fmt("a scrub back");
await sleep(600);
await fmt("after the scrubs, a moment later");

// 5. Previous and Next.
await ev(`(document.querySelector('#transport .tp-next')?.click(), true)`);
await sleep(600);
await fmt("Next");
await ev(`(document.querySelector('#transport .tp-prev')?.click(), true)`);
await sleep(600);
await fmt("Previous");

// 6. A speed change while it plays.
if (!(await ev(`__fv.queue.isActive`))) { await ev(`${MAIN}.querySelector('.replay-btn').click()`); await waitLit(); }
await ev(`(() => { const b = document.querySelector('#transport .tp-speed'); b.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); return true; })()`);
await sleep(400);
await fmt("a speed change");

// 7. A new reply streams in while this one plays.
if (!(await ev(`__fv.queue.isActive`))) { await ev(`${MAIN}.querySelector('.replay-btn').click()`); await waitLit(); }
await inject({ type: "turn_start", turn_id: "rawmd-live" });
const parts = STREAMED.match(/[\s\S]{1,24}/g);
for (const p of parts) {
  await inject({ type: "delta", turn_id: "rawmd-live", text: p });
  await sleep(40);
}
await sleep(300);
await fmt("a reply streaming in while one plays");
await inject({ type: "turn_end", turn_id: "rawmd-live", text: STREAMED });
await sleep(400);
await fmt("the streamed reply ended");
const streamedDrawn = await ev(`(() => { const b = ${BUBS}.find((x) => (x.dataset.text || '').includes('new reply is coming')); return b ? b.querySelectorAll('.md-body table').length : -1; })()`);
check("the streamed reply has its table", streamedDrawn === 1, `(${streamedDrawn})`);

// 8. An older reply's own play button.
await ev(`(__fv.stopPlayback?.(), true)`);
await sleep(300);
await ev(`${OLD}.querySelector('.replay-btn').click()`);
await waitLit();
await fmt("an older reply's own play button");
await tap(`[...${OLD}.querySelectorAll('td')].find((td) => td.textContent.includes('Basil'))`);
await fmt("a tap on the older reply's table");

// 9. Nothing playing: a tap on a table row plays nothing (2026-12-06); a long-press on it reads
// from that row.
await ev(`(__fv.stopPlayback?.(), true)`);
for (let i = 0; i < 30 && (await ev(`__fv.queue.isActive`)); i++) await sleep(100);
await sleep(300);
await fmt("stopped");
const rowSel = `[...${MAIN}.querySelectorAll('td')].find((td) => td.textContent.includes('Price'))`;
await tap(rowSel);
await sleep(900);
check("a tap on a row plays nothing", !(await ev(`__fv.queue.isActive`)), "");
await fmt("a tap on a row");
await touchAt(rowSel, 700);
await lift();
await waitLit();
await fmt("a long-press on a row, playing from there");
// Where it read from: the offset in the reply's own text (the page's "replay" log line).
const readAt = () => ev(`(() => { const r = (window.__clogData || []).filter((x) => x.ev === 'replay').pop(); return r ? r.offset : null; })()`);
const rowAt = await readAt();
check("a long-press on a row plays from that row", rowAt != null && REPLY.slice(rowAt).startsWith("Price"), `(from ${JSON.stringify(rowAt != null ? REPLY.slice(rowAt, rowAt + 24) : null)}, lit ${JSON.stringify(await ev(lit))})`);
check("the row being read is lit in its cells", await ev(`!!document.querySelector('#transcript td mark.speaking')`), "");

// 10. Nothing playing: a long-press on a list item reads from there.
await ev(`(__fv.stopPlayback?.(), true)`);
for (let i = 0; i < 30 && (await ev(`__fv.queue.isActive`)); i++) await sleep(100);
await sleep(300);
await touchAt(`[...${MAIN}.querySelectorAll('li')].find((li) => li.textContent.includes('Second'))`, 700);
const caret = await ev(`(() => { const c = document.getElementById('readCaret'); return !!c && !c.hidden; })()`);
check("a long-press shows the read caret", caret, "");
await fmt("a long-press, caret up");
await lift();
await waitLit();
await fmt("read from the list item");
const liAt = await readAt();
check("the long-press reads from the list item", liAt != null && REPLY.slice(liAt).startsWith("Second"), `(from ${JSON.stringify(liAt != null ? REPLY.slice(liAt, liAt + 24) : null)}, lit ${JSON.stringify(await ev(lit))})`);

// 11. Played to the end.
await ev(`(window.__ttsLen = 8, true)`);
for (let i = 0; i < 400 && (await ev(`__fv.queue.isActive`)); i++) await sleep(100);
await sleep(400);
check("playback ended", !(await ev(`__fv.queue.isActive`)), "");
await fmt("playback ended");
const marks = await ev(`document.querySelectorAll('#transcript mark.speaking').length`);
check("no highlight left", marks === 0, `(${marks})`);

cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
