// Headless check: a quoted passage in a reply can be selected and copied on the phone. Casey,
// 2026-11-24: quoted text in a reply "is not copyable, it's not selectable in the app." On a touch
// screen every reply is user-select none (so a long-press reads from a word); a blockquote is the exception: it is selectable, a touch
// long-press on it is left to the system (no read-from-here, selectstart not blocked), and it
// has the code block's copy button, which copies its plain text (no ">", paragraphs one blank
// line apart, links as their text). Swiping through the reply while it plays (marks crossing
// the quote and a table) leaves its formatting and the button intact.
//   node web/tests/quotecopy.check.mjs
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

const profile = checkTemp("quotecopy");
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
  "## Notes for the shipment",
  "",
  "Here is a note you can keep for the shipment. It covers the boards and the cables.",
  "",
  "> Good news, the boards shipped today. Tracking is at [the UPS page](https://www.ups.com/track?num=1Z999) and should update tonight.",
  ">",
  "> Cables are packed and go out tomorrow. Rings wait on the next run.",
  "",
  "| Item | Count | Status |",
  "|---|---|---|",
  "| Boards | Twelve | Shipped |",
  "| Cables | Thirty | Packed |",
  "| Rings | Four | Waiting |",
  "",
  "That is the whole note. Tell me if you want it shorter. I can also file it for you.",
].join("\n");
const QUOTE = "Good news, the boards shipped today. Tracking is at the UPS page and should update tonight.\n\nCables are packed and go out tomorrow. Rings wait on the next run.";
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
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&ttscache=1` });
for (let i = 0; i < 100 && !(await ev(`!!window.__fv && !!document.querySelector('#sessionList')`)); i++) await sleep(200);
await sleep(500);
await ev(`(localStorage.removeItem('fleetvoice.spoken'), __fv.selectSession(${JSON.stringify(VOICE)}), true)`);
await sleep(1500);
await ev(`(__fv.state.quiet = false, __fv.state.talkMuted = false, true)`);

const BUB = `[...document.querySelectorAll('#transcript .msg.assistant')].pop()`;
const busy = () => ev(`({ readMode: !!__fv.state.readMode, active: __fv.queue.isActive, replay: !!__fv.state.replay,
  pressing: document.getElementById('transcript').classList.contains('pressing') })`);
const stopAll = () => ev(`(__fv.state.replay = null, __fv.queue.flush(), __fv.queue.stop?.(), true)`);
/** Centre of the first text line of the element matched by sel (inside the last reply). */
const textPoint = (sel) => ev(`(() => { const e = ${BUB}.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: "center" });
  const tn = document.createTreeWalker(e, NodeFilter.SHOW_TEXT, { acceptNode: (n) => n.textContent.trim().length > 8 ? 1 : 3 }).nextNode();
  const r = document.createRange(); r.selectNodeContents(tn); const b = r.getClientRects()[0]; return { x: b.left + 30, y: b.top + b.height / 2 }; })()`);

// 1. The quote renders with the code block's copy button.
const shape0 = await ev(`(() => { const b = ${BUB}, w = b.querySelector('.md-body .quote-wrap'), q = w && w.querySelector(':scope > blockquote'),
  btn = w && w.querySelector(':scope > button.quote-copy');
  return { wrap: !!w, quote: !!q, btn: !!btn, codeLook: !!btn && btn.classList.contains('code-copy'), label: btn && btn.getAttribute('aria-label'),
    text: btn && btn.textContent, link: !!(q && q.querySelector('a.msg-link')), table: !!b.querySelector('.md-body table'),
    spoken: (b.dataset.text || '').includes('Copy') }; })()`);
check("blockquote renders inside a wrap with a copy button", shape0.wrap && shape0.quote && shape0.btn && shape0.label === "Copy quote", JSON.stringify(shape0));
check("the button is the code block's button (same class, same look)", shape0.codeLook);
check("the button carries no text (nothing spoken)", shape0.text === "" && !shape0.spoken);
check("the quote keeps its link, the reply its table", shape0.link && shape0.table);

// 2. Selection: on a touch screen, the quote is selectable and the rest of the reply is not.
const coarse = await ev(`matchMedia("(pointer: coarse)").matches`);
check("touch emulation gives a coarse pointer", coarse === true);
const sty = await ev(`(() => { const b = ${BUB}, q = b.querySelector('.md-body blockquote'), p = b.querySelector('.md-body > p:not(.md-h)');
  const us = (e) => { const c = getComputedStyle(e); return c.userSelect || c.webkitUserSelect; };
  return { quote: us(q), quoteText: us(q.querySelector('a') || q), para: us(p), callout: getComputedStyle(q).webkitTouchCallout || null }; })()`);
check("blockquote computed user-select is text", sty.quote === "text", JSON.stringify(sty));
check("its link inherits selectable text", sty.quoteText !== "none", JSON.stringify(sty));
check("an ordinary reply paragraph stays unselectable on touch (long-press reads from a word)", sty.para === "none", JSON.stringify(sty));
const decl = await ev(`[...document.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } })
  .filter((r) => r.selectorText && r.selectorText.includes('blockquote') && /user-select:\\s*text/.test(r.cssText)).length`);
check("a stylesheet rule declares user-select: text on the reply blockquote", decl >= 1, `(${decl})`);

// 3. A touch long-press on the quote: no read-from-here, selection not blocked.
await stopAll();
await sleep(300);
let p = await textPoint(".md-body blockquote");
await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
await sleep(700);
let held = await busy();
let blocked = await ev(`(() => { const q = ${BUB}.querySelector('.md-body blockquote'); return !q.firstChild.dispatchEvent(new Event('selectstart', { bubbles: true, cancelable: true })); })()`);
await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await sleep(500);
let after = await busy();
check("long-press on the quote: no read mode, no pressing state", !held.readMode && !held.pressing, JSON.stringify(held));
check("long-press on the quote: selectstart is not prevented", blocked === false);
check("long-press on the quote starts no reading", !after.active && !after.replay, JSON.stringify(after));
await stopAll();

// Control: the same long-press on an ordinary paragraph is still read-from-here.
p = await textPoint(".md-body > p:not(.md-h)");
await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
await sleep(700);
held = await busy();
// (read mode shows the reply as plain sentences: the paragraph is gone, so the node under the finger)
blocked = await ev(`(() => { const e = document.elementFromPoint(${p.x}, ${p.y}); return !e.dispatchEvent(new Event('selectstart', { bubbles: true, cancelable: true })); })()`);
await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await sleep(500);
after = await busy();
check("long-press on a paragraph is still read-from-here (selection blocked)", held.readMode && blocked === true, JSON.stringify(held));
check("its release reads", after.active || after.replay, JSON.stringify(after));
await stopAll();
await sleep(400);

// 4. The copy button: exact plain text, inside the tap's gesture, Copied shown, not a message tap.
await ev(`(() => {
  window.__copied = []; window.__reached = [];
  const t = document.getElementById("transcript");
  for (const k of ["pointerdown", "pointerup", "click"]) t.addEventListener(k, (e) => { if (e.target.closest(".quote-copy")) __reached.push(k); });
  navigator.clipboard.writeText = (s) => { __copied.push({ s, active: navigator.userActivation.isActive }); return Promise.resolve(); };
  return true; })()`);
const tapCopy = async () => {
  const b = await ev(`(() => { const e = ${BUB}.querySelector('.quote-copy'); e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await sleep(80);
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: b.x, y: b.y }] });
  await sleep(60);
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(300);
};
await tapCopy();
let r = await ev(`({ copied: __copied, reached: __reached, done: ${BUB}.querySelector('.quote-copy').classList.contains('copied'),
  chip: document.querySelector('.copy-chip')?.textContent || null, readMode: !!__fv.state.readMode, playing: __fv.queue.isActive || !!__fv.state.replay })`);
check("copy: plain text, no >, paragraphs a blank line apart, link as its text", r.copied.length === 1 && r.copied[0].s === QUOTE, JSON.stringify(r.copied[0]?.s));
check("copy ran inside the tap's user gesture", r.copied[0]?.active === true);
check("copy shows Copied (button tick and chip)", r.done && r.chip === "Copied", JSON.stringify({ done: r.done, chip: r.chip }));
check("copy is not a message tap: no read mode, no playback", r.reached.length === 0 && !r.readMode && !r.playing, JSON.stringify(r));

// 5. Swiping through the reply while it plays: the highlight crosses the quote and the table,
// the formatting (and the quote's button) stays exactly as it was.
const shape = `(() => {
  const md = ${BUB}.querySelector(':scope > .md-body');
  if (!md) return { html: null, marks: 0 };
  const c = md.cloneNode(true);
  const marks = c.querySelectorAll('mark.speaking').length;
  for (const m of c.querySelectorAll('mark.speaking')) m.replaceWith(...m.childNodes);
  for (const b of c.querySelectorAll('.copied')) b.classList.remove('copied');
  c.normalize();
  return { html: c.outerHTML, marks };
})()`;
const before = await ev(shape);
let quoteLit = 0, cellsLit = 0;
const drag = async (x0, y, dxs) => {
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y }] });
  await sleep(320); // held still a quarter of a second first: the scrub arms (V-164, b7cf7018: no hold, no scrub)
  for (const dx of dxs) {
    await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 + dx, y }] });
    await sleep(30);
    const m = await ev(`(() => { const t = document.getElementById('transcript'); return { q: t.querySelectorAll('blockquote mark.speaking').length, c: t.querySelectorAll('td mark.speaking, th mark.speaking').length }; })()`);
    quoteLit += m.q;
    cellsLit += m.c;
  }
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
};
const ramp = (to, n = 6) => Array.from({ length: n }, (_, k) => Math.round((to * (k + 1)) / n));
await ev(`${BUB}.querySelector('.replay-btn').click()`);
for (let i = 0; i < 100 && !(await ev(`!!document.querySelector('#transcript mark.speaking')`)); i++) await sleep(100);
check("the reply plays with a highlight", await ev(`!!document.querySelector('#transcript mark.speaking')`));
const y = await ev(`(() => { const r = document.getElementById('transcript').getBoundingClientRect(); return Math.round(r.top + r.height * 0.5); })()`);
const steps = [["ahead 2 (into the quote)", 80, ramp(90)], ["ahead 3 (into the table)", 80, ramp(130)], ["back 4", 320, ramp(-170)],
  ["back and forth", 200, [40, 85, 130, 85, 40, 0, -45, 0, 45]], ["ahead 6", 60, ramp(250, 8)]];
let same = true;
for (const [label, x0, dxs] of steps) {
  if (!(await ev(`__fv.queue.isActive`))) {
    await ev(`${BUB}.querySelector('.replay-btn').click()`);
    await sleep(600);
  }
  await drag(x0, y, dxs);
  await sleep(200);
  const now = await ev(shape);
  if (now.html !== before.html) {
    same = false;
    check(`after "${label}": formatting unchanged`, false);
  }
}
check("swipes left the reply's formatting and the quote's button unchanged", same);
check("the swipes lit the quote and the table on the way", quoteLit > 0 && cellsLit > 0, `(quote ${quoteLit}, cells ${cellsLit})`);
await ev(`(window.__ttsLen = 8, true)`);
for (let i = 0; i < 300 && (await ev(`__fv.queue.isActive`)); i++) await sleep(100);
await sleep(400);
const end = await ev(shape);
check("when the reply ends: formatting as before, no highlight left", end.html === before.html && end.marks === 0, `(marks ${end.marks})`);
await ev(`(window.__copied = [], true)`);
await tapCopy();
r = await ev(`({ copied: __copied })`);
check("after the swipes the quote still copies the same text", r.copied.length === 1 && r.copied[0].s === QUOTE, JSON.stringify(r.copied[0]?.s));

cleanup();
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
