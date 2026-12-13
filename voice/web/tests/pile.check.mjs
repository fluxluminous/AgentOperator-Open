// Headless check: the catch-up summary bubble of a pile of unseen replies (pileview.js, pile.js;
// bridge pilesum.py). One bubble at the place of the piled replies: the dark reply bubble with
// white text and a white 2 px outline (thicker than the 1 px border); the headlines while the
// summary is made, then the summary swapped in without moving what is on screen; an icon-only
// chevron shows the original replies in place, in order, and folds them again; text selectable.
// On arrival with a ready summary it is said instead of the replies, and heard to the end it marks
// the pile heard. Screenshots at 390 px with SHOTS=<dir> (collapsed and expanded).
// Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/pile.check.mjs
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("pile")}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
const REPLIES = [
  ["ext-p1", "On it. I will check the nightly build and report back in a few minutes."],
  ["ext-p2", "The nightly build failed on the **lint step** in two files. I fixed both and pushed the fix to `main`.\n\nShould I also turn on the stricter lint rule for the whole repo, or keep it to the voice folder?"],
  ["ext-p3", "The rerun passed. Deploy to the test Mac finished in 40 seconds and its health check is green."],
  ["ext-p4", "Background note: the log cleanup freed 2.1 GB on the test Mac."],
];
const spokenOf = (md) => md.replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim();
const HEADS = ["On it.", "Should I also turn on the stricter lint rule for the whole repo, or keep it to the voice folder?", "The rerun passed.", "Background note: the log cleanup freed 2.1 GB on the test Mac."];
const turns = REPLIES.map(([tid, md], i) => ({ turn_id: tid, t0: 1796500000 + i, quiet: i === 3, headline: HEADS[i], needs: i === 1, text: spokenOf(md) }));
// As the bridge makes it (pilesum.py shape, Dec 6): one order, shown and said: at most two short
// sentences of what changed, then the question last.
const NEEDS = "Should I also turn on the stricter lint rule for the whole repo, or keep it to the voice folder?";
const CHANGED = "The nightly build failed on lint in two files, and I fixed both. The rerun passed and the test Mac is deployed and healthy.";
const SUMMARY = { text: `${CHANGED} ${NEEDS}`, spoken: `${CHANGED} ${NEEDS}`, needs: NEEDS, changed: CHANGED };
const briefOf = (p) => (p ? { count: p.count, seen: 0, hash: p.hash, words: 80, before: 0, turns: p.turns.map(({ text, ...t }) => t), pile: p } : null);
const setPile = async (p) => (await post("/mock/pile", { sid: HEALTH, pile: p }), await post("/mock/brief", { sid: HEALTH, brief: briefOf(p) }));
const pile = (state, extra = {}) => ({ hash: "pilehash01", count: 4, needs: true, settled: true, turns, state, reason: null, summary: state === "ready" ? SUMMARY : null, model: state === "ready" ? "claude-sonnet-5-5" : null, ...extra });

// History: an older stretch (so the view scrolls), his message, then the four replies he never saw.
const older = [];
for (let i = 0; i < 8; i++) {
  older.push({ role: "user", text: `Earlier question number ${i + 1} about the deploy.`, ts: `2026-12-05T10:${String(i * 2).padStart(2, "0")}:00Z` });
  older.push({ role: "assistant", text: `Earlier answer number ${i + 1}. The deploy step ${i + 1} is fine and nothing else changed there.`, ts: `2026-12-05T10:${String(i * 2).padStart(2, "0")}:30Z` });
}
await post("/mock/transcript-add", { sid: HEALTH, items: [
  ...older,
  { role: "user", text: "Please look at why the nightly build failed and fix it.", ts: "2026-12-05T11:00:00Z" },
  ...REPLIES.map(([, md], i) => ({ role: "assistant", text: md, ts: `2026-12-05T11:0${i + 1}:00Z` })),
] });
await setPile(pile("making"));

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
// The catch-up summaries are off by default since Dec 10, 2026 (replysummaries_off_1210.test.mjs): on here.
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("fleetvoice.replySummaries", "true")` });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
await sleep(2500);
await ev(`(__fv.selectSession(${JSON.stringify(OTHER)}), true)`);
await sleep(1200);
await ev(`(__fv.selectSession(${JSON.stringify(HEALTH)}), true)`);
await until(() => ev(`!!document.querySelector('#transcript .pile-bubble')`), 8000);
await sleep(600);

// 1. One bubble at the place of the piled replies, headlines while the summary is made.
const look = await ev(`(() => {
  const b = document.querySelector('#transcript .pile-bubble');
  if (!b) return null;
  const cs = getComputedStyle(b), reply = document.querySelector('#transcript .msg.assistant:not(.pile-folded)');
  const rs = reply ? getComputedStyle(reply) : null;
  const folded = [...document.querySelectorAll('#transcript .msg.pile-folded')];
  return { n: document.querySelectorAll('#transcript .pile-bubble').length, kind: b.dataset.kind, heads: [...b.querySelectorAll('li')].map((l) => l.textContent),
    border: cs.borderTopWidth, borderColor: cs.borderTopColor, bg: cs.backgroundColor, color: cs.color, replyBorder: rs?.borderTopWidth, replyBg: rs?.backgroundColor, replyColor: rs?.color,
    select: cs.userSelect || cs.webkitUserSelect, folded: folded.length, hidden: folded.every((f) => getComputedStyle(f).display === 'none'),
    beforeFirst: b.nextElementSibling === folded[0], toggle: b.querySelector('.pile-toggle')?.getAttribute('aria-expanded'), label: b.querySelector('.pile-toggle')?.getAttribute('aria-label'),
    toggleText: (b.querySelector('.pile-toggle')?.textContent || '').trim() };
})()`);
check("one pile bubble", look?.n === 1, JSON.stringify(look));
// Since the summary overhaul (Dec 6 evening): about eight words each (a stand-in), the question last.
const SHOWN_HEADS = ["On it.", "The rerun passed.", "Background note: the log cleanup freed 2.1 GB...", "Should I also turn on the stricter lint..."];
check("headlines while the summary is made", look?.kind === "headlines" && JSON.stringify(look.heads) === JSON.stringify(SHOWN_HEADS), JSON.stringify(look?.heads));
check("white outline, thicker than a reply's border", look?.border === "2px" && look?.borderColor === "rgb(255, 255, 255)" && look?.replyBorder === "1px", `${look?.border} ${look?.borderColor} vs ${look?.replyBorder}`);
check("dark box, white text: the reply's own colours", look?.bg === look?.replyBg && look?.color === look?.replyColor, `${look?.bg} ${look?.color}`);
check("text selectable", look?.select === "text");
check("the four replies folded under it, hidden not removed", look?.folded === 4 && look?.hidden === true);
check("placed where the piled replies begin", look?.beforeFirst === true);
check("icon-only toggle with an aria label", look?.toggle === "false" && look?.label && look?.toggleText === "", look?.label);
check("not said while the summary is made", (await ev(`[...__fv.queue.history, ...__fv.queue.items, ...(__fv.queue.playing ? [__fv.queue.playing] : [])].some((x) => x.meta?.pile)`)) === false);

// 2. The summary swaps in without moving what he sees.
const before = await ev(`(() => { const t = document.getElementById('transcript'), b = t.querySelector('.pile-bubble');
  t.scrollTop = Math.max(0, b.offsetTop - 120); return { top: b.getBoundingClientRect().top, st: t.scrollTop, atEnd: t.scrollTop + t.clientHeight >= t.scrollHeight - 2 }; })()`);
await sleep(300);
const pinned = await ev(`document.querySelector('#transcript .pile-bubble').getBoundingClientRect().top`);
await setPile(pile("ready"));
await ev(`__fvPile.refresh().then(() => true)`);
await sleep(400);
const after = await ev(`(() => { const t = document.getElementById('transcript'), b = t.querySelector('.pile-bubble');
  return { top: b.getBoundingClientRect().top, kind: b.dataset.kind, text: b.dataset.text, atEnd: t.scrollTop + t.clientHeight >= t.scrollHeight - 2 }; })()`);
check("summary swapped in", after.kind === "summary" && after.text === SUMMARY.text, after.text.slice(0, 60));
// Not at the bottom: the bubble keeps its place; at the bottom (nothing below it, the view cannot
// scroll further) a shorter bubble can only leave the view at the bottom, as it was.
check("swap kept the bubble where it was on screen, or the view at the bottom", Math.abs(after.top - pinned) <= 1 || (before.atEnd && after.atEnd), `${pinned} -> ${after.top} (scrollTop ${before.st}, at end ${before.atEnd}/${after.atEnd})`);
await ev(`document.querySelector('#transcript .pile-bubble').scrollIntoView({ block: 'center' })`);
await sleep(300);
await shot("pile-bubble-collapsed-390.png");

// 3. The chevron shows the original replies in place, in order, unchanged; again folds them.
await ev(`document.querySelector('#transcript .pile-toggle').click()`);
await sleep(300);
const open = await ev(`(() => { const b = document.querySelector('#transcript .pile-bubble');
  const shown = []; for (let n = b.nextElementSibling; n && shown.length < 4; n = n.nextElementSibling) if (n.matches('.msg.assistant')) shown.push(n);
  return { exp: b.querySelector('.pile-toggle').getAttribute('aria-expanded'), label: b.querySelector('.pile-toggle').getAttribute('aria-label'),
    folded: document.querySelectorAll('#transcript .msg.pile-folded').length, order: shown.map((n) => { const c = n.cloneNode(true); c.querySelectorAll('.who, .ts').forEach((x) => x.remove()); return (c.textContent || '').slice(0, 24); }),
    visible: shown.every((n) => getComputedStyle(n).display !== 'none'), summary: b.dataset.text === ${JSON.stringify(SUMMARY.text)} }; })()`);
check("expanded: replies shown, nothing folded", open.exp === "true" && open.folded === 0 && open.visible, JSON.stringify(open));
check("expanded: in order, unchanged", open.order[0].startsWith("On it.") && open.order[1].startsWith("The nightly build") && open.order[2].startsWith("The rerun") && open.order[3].startsWith("Background note"), JSON.stringify(open.order));
const seen = await until(async () => { const l = await (await fetch(`${BASE}/mock/pile-log`)).json(); return l.seen.length >= 4 ? l.seen : null; }, 4000);
check("expanding reports the replies seen", (seen || []).map((x) => x.turn_id).sort().join(",") === "ext-p1,ext-p2,ext-p3,ext-p4", JSON.stringify(seen));
await ev(`document.querySelector('#transcript .pile-bubble').scrollIntoView({ block: 'start' })`);
await sleep(300);
await shot("pile-bubble-expanded-390.png");
// a summary that changes while a reply below it is at the top of the view: that reply stays put
const anchor = await ev(`(() => { const t = document.getElementById('transcript'); const r = [...t.querySelectorAll('.msg.assistant')].find((n) => (n.textContent || '').startsWith('The rerun'));
  t.scrollTop += r.getBoundingClientRect().top - t.getBoundingClientRect().top - 10; return r.getBoundingClientRect().top; })()`);
await sleep(300);
const anchor0 = await ev(`[...document.querySelectorAll('#transcript .msg.assistant')].find((n) => (n.textContent || '').startsWith('The rerun')).getBoundingClientRect().top`);
await setPile(pile("ready", { summary: { ...SUMMARY, text: SUMMARY.text + " " + SUMMARY.text } }));
await ev(`__fvPile.refresh().then(() => true)`);
await sleep(400);
const anchor1 = await ev(`[...document.querySelectorAll('#transcript .msg.assistant')].find((n) => (n.textContent || '').startsWith('The rerun')).getBoundingClientRect().top`);
check("a taller summary above the view does not move the reply he reads", Math.abs(anchor1 - anchor0) <= 1, `${anchor} ${anchor0} -> ${anchor1}`);
await setPile(pile("ready"));
await ev(`__fvPile.refresh().then(() => true)`);
await ev(`document.querySelector('#transcript .pile-toggle').click()`);
await sleep(300);
check("collapsing folds them again", (await ev(`document.querySelectorAll('#transcript .msg.pile-folded').length`)) === 4
  && (await ev(`document.querySelector('#transcript .pile-toggle').getAttribute('aria-expanded')`)) === "false");

// 3b. Dec 6 (Casey: [the owner's words, omitted]
// ): the bubble is an
// ordinary reply bubble: the same play button in the same place, its time and copy button; a tap
// plays the summary from its first sentence as shown, which is the order it is said (Dec 6: the
// summary first, the question last; CoinBot: never from the bubble's second sentence), the sentence being said lights up and
// moves, the view follows, a tap while playing pauses (the bar's Stop stops); the transport treats it as one item.
const QUEUE = `[...new Set([...(__fv.queue.playing ? [__fv.queue.playing] : []), ...__fv.queue.items])]`;
// each measured centred in the view (a play button rides up a bubble that runs past the bottom)
const REPLY = `[...document.querySelectorAll('#transcript .msg.assistant:not(.pile-bubble):not(.pile-folded)')].pop()`;
const btnPos = (sel) => ev(`(() => { const b = ${sel}; b.scrollIntoView({ block: 'center' }); const br = b.getBoundingClientRect(), btn = b.querySelector(':scope > .replay-rail > .replay-btn');
  const r = btn?.getBoundingClientRect(); return r ? { w: r.width, right: Math.round(br.right - r.right), bottom: Math.round(br.bottom - r.bottom), label: btn.getAttribute('aria-label') } : null; })()`);
const rpos = await btnPos(REPLY);
await sleep(200);
const ppos = await btnPos(`document.querySelector('#transcript .pile-bubble')`);
await sleep(200);
const parts = await ev(`(() => {
  const b = document.querySelector('#transcript .pile-bubble');
  const btn = b.querySelector(':scope > .replay-rail > .replay-btn'), r = btn?.getBoundingClientRect();
  const tg = b.querySelector('.pile-toggle').getBoundingClientRect();
  return { isMsg: b.matches('.msg.assistant'), btn: !!btn, label: btn?.getAttribute('aria-label'), rlabel: ${JSON.stringify(rpos?.label)},
    w: ${ppos?.w}, rw: ${rpos?.w}, right: ${ppos?.right}, rright: ${rpos?.right}, bottom: ${ppos?.bottom}, rbottom: ${rpos?.bottom},
    ts: b.querySelector(':scope > .ts')?.textContent.trim() || '', copy: !!b.querySelector(':scope > .ts > .msg-copy'), who: b.querySelector(':scope > .who')?.textContent || '',
    overlap: r ? !(tg.bottom <= r.top || tg.top >= r.bottom) : null };
})()`);
check("the summary bubble is an ordinary reply bubble", parts.isMsg, JSON.stringify(parts));
check("the same play button in the same place (bottom right)", parts.btn && parts.label === parts.rlabel && parts.w === parts.rw && Math.abs(parts.right - parts.rright) <= 1 && Math.abs(parts.bottom - parts.rbottom) <= 1,
  `${parts.right}/${parts.rright} ${parts.bottom}/${parts.rbottom}`);
check("its time and copy button, and the agent's name", /\d:\d\d/.test(parts.ts) && parts.copy && parts.who.length > 0, `${parts.ts} ${parts.who}`);
check("the chevron does not cover the play button", parts.overlap === false);
await ev(`(__fv.queue.flush?.(), window.__clogData = [], true)`);
await ev(`document.querySelector('#transcript .pile-bubble').scrollIntoView({ block: 'center' })`);
await sleep(300);
await shot("pile-summary-before-play-390.png");
await ev(`document.querySelector('#transcript .pile-bubble > .replay-rail > .replay-btn').click()`);
const first = await until(() => ev(`(() => { const q = ${QUEUE}; return q.length ? q.map((x) => ({ text: x.text, pile: x.meta?.pile || null, el: x.meta?.replay?.el?.classList.contains('pile-bubble') || false, force: !!x.meta?.force })) : null; })()`), 4000);
check("tap plays the summary from its first sentence, as shown, the question last", first?.[0]?.text.startsWith("The nightly build failed") && first.every((x) => x.pile === "pilehash01" && x.el && x.force)
  && first[first.length - 1].text === NEEDS, JSON.stringify(first?.map((x) => x.text.slice(0, 24))));
check("the folded replies are not played with it", (first || []).length === 3, String(first?.length));
// the lit sentence moves through the summary as it is read
const lit = [];
const t0 = Date.now();
while (Date.now() - t0 < 30000) {
  const m = await ev(`(() => { const b = document.querySelector('#transcript .pile-bubble'); const ms = [...b.querySelectorAll('mark.speaking')];
    const t = document.getElementById('transcript'), tr = t.getBoundingClientRect(), r = ms[0]?.getBoundingClientRect();
    return { text: ms.map((x) => x.textContent).join(''), playing: b.classList.contains('playing'), stopLabel: b.querySelector('.replay-btn').getAttribute('aria-label'),
      inView: r ? r.top >= tr.top && r.bottom <= tr.bottom : null, bg: ms[0] ? getComputedStyle(ms[0]).backgroundColor : null }; })()`);
  if (m.text && lit[lit.length - 1]?.text !== m.text) {
    lit.push(m);
    if (lit.length === 2) await shot("pile-summary-mid-playback-390.png");
  }
  if (lit.length >= 3) break;
  await sleep(120);
}
const replyMark = await ev(`getComputedStyle(document.createElement('mark')).backgroundColor`);
check("the sentence being said is highlighted in the bubble", lit.length >= 1 && lit[0].text.startsWith("The nightly build failed"), JSON.stringify(lit.map((x) => x.text)));
check("the highlight moves with the voice, the question last", lit.length >= 3 && lit[1].text.startsWith("The rerun passed") && lit[2].text === NEEDS, JSON.stringify(lit.map((x) => x.text.slice(0, 20))));
check("the highlight is the replies' own (mark.speaking colour) and in view", lit.every((x) => x.bg === "rgb(43, 63, 99)" && x.inView), JSON.stringify(lit.map((x) => [x.bg, x.inView])) + ` ${replyMark}`);
check("while it plays its button is the pause button", lit.every((x) => x.playing && x.stopLabel === "Pause reading"));
const tpNow = await ev(`(() => { const f = __fv.tpFacts(); return { next: f.hasNext, current: f.hasCurrent }; })()`);
check("transport: the summary is one item (the folded replies are not next)", tpNow.current && tpNow.next === false, JSON.stringify(tpNow));
// A tap while it plays pauses it, as the transport's Pause (Casey, 2026-12-06); the bar's Stop stops.
await ev(`document.querySelector('#transcript .pile-bubble > .replay-rail > .replay-btn').click()`);
await sleep(400);
const paused = await ev(`(() => { const b = document.querySelector('#transcript .pile-bubble'); return { playing: b.classList.contains('playing'), held: b.classList.contains('held'),
  marks: b.querySelectorAll('mark.speaking').length, paused: __fv.queue.paused, label: b.querySelector('.replay-btn').getAttribute('aria-label'),
  log: (window.__clogData || []).filter((x) => x.ev === 'bubble-pause').pop() || null }; })()`);
check("a tap while playing pauses it (held, highlight kept, button says resume)", paused.playing && paused.held && paused.paused && paused.marks > 0 && paused.label === "Resume reading"
  && paused.log?.sid === HEALTH && paused.log?.reply === "pile:pilehash01", JSON.stringify(paused));
await ev(`document.querySelector('#transport .tp-stop').click()`);
await sleep(400);
const stopped = await ev(`(() => { const b = document.querySelector('#transcript .pile-bubble'); return { playing: b.classList.contains('playing'), marks: b.querySelectorAll('mark.speaking').length, q: ${QUEUE}.length,
  logs: (window.__clogData || []).filter((x) => /^pile-(play|stop|finish)$/.test(x.ev)) }; })()`);
check("the transport's Stop stops it, highlight cleared", !stopped.playing && stopped.marks === 0 && stopped.q === 0, JSON.stringify(stopped));
const plays = stopped.logs.filter((x) => x.ev === "pile-play"), stops = stopped.logs.filter((x) => x.ev === "pile-stop");
check("logged: play and one stop, with session and pile, no text", plays.length === 1 && plays[0].sid === HEALTH && plays[0].pile === "pilehash01" && plays[0].how === "button"
  && stops.length === 1 && stops[0].sid === HEALTH && stops[0].pile === "pilehash01" && !JSON.stringify(stopped.logs).includes("nightly"), JSON.stringify(stopped.logs));
// the transport's Play with nothing newer than the summary: the summary
await ev(`(window.__clogData = [], __fv.renderTransport(), document.querySelector('#transport .tp-play').click(), true)`);
const viaTp = await until(() => ev(`(() => { const q = ${QUEUE}; return q.length ? q.map((x) => x.meta?.pile || null) : null; })()`), 4000);
check("transport Play plays the summary as one item", (viaTp || []).length === 3 && viaTp.every((x) => x === "pilehash01"), JSON.stringify(viaTp));
await ev(`document.querySelector('#transport .tp-stop').click()`);
await sleep(300);
// expanded: each original reply keeps its own play button and highlight
await ev(`document.querySelector('#transcript .pile-toggle').click()`);
await sleep(300);
const orig = await ev(`(() => { const r = [...document.querySelectorAll('#transcript .msg.assistant')].find((n) => (n.dataset.text || '').startsWith('The rerun passed'));
  r.scrollIntoView({ block: 'center' }); r.querySelector(':scope > .replay-rail > .replay-btn').click(); return !!r; })()`);
const origLit = await until(() => ev(`(() => { const r = [...document.querySelectorAll('#transcript .msg.assistant')].find((n) => (n.dataset.text || '').startsWith('The rerun passed'));
  const m = r.querySelector('mark.speaking'); return m ? { text: m.textContent, playing: r.classList.contains('playing'), pile: !!document.querySelector('#transcript .pile-bubble mark.speaking') } : null; })()`), 8000);
check("expanded: an original reply plays from its own button, lit in its own bubble", orig && origLit?.text === "The rerun passed." && origLit.playing && !origLit.pile, JSON.stringify(origLit));
await shot("pile-expanded-original-playing-390.png");
await ev(`document.querySelector('#transport .tp-stop').click()`);
await sleep(300);
await ev(`document.querySelector('#transcript .pile-toggle').click()`);
await sleep(300);

// 4. Arrival with a ready summary: said instead of the replies; a reply of the pile that waited is
// not said; heard to the end marks the pile heard; the bubble stays.
await ev(`(__fv.selectSession(${JSON.stringify(OTHER)}), true)`);
await sleep(1200);
await ev(`(__fv.queue.flush?.(), __fv.queue.history.length = 0, true)`);
await ev(`(__fv.state.sessionHeld[${JSON.stringify(HEALTH)}] = [{ sid: ${JSON.stringify(HEALTH)}, text: "The rerun passed.", meta: { sid: ${JSON.stringify(HEALTH)}, turn_id: "ext-p3", index: 0, at: Date.now() } }], true)`);
await ev(`(localStorage.setItem("fleetvoice.lastTouchAt", String(Date.now())), true)`); // he tapped it: here
await ev(`(__fv.selectSession(${JSON.stringify(HEALTH)}), true)`);
const said = await until(async () => {
  const xs = await ev(`[...__fv.queue.history, ...(__fv.queue.playing ? [__fv.queue.playing] : []), ...__fv.queue.items].map((x) => ({ text: x.text, pile: x.meta?.pile || null, turn: x.meta?.turn_id ?? null }))`);
  return xs.some((x) => x.pile) ? xs : null;
}, 8000);
const pileLines = (said || []).filter((x) => x.pile);
check("arrival says the summary from the bubble's first sentence (Dec 6, CoinBot)", pileLines.length >= 2 && pileLines[0].text.startsWith("The nightly build failed") && pileLines[pileLines.length - 1].text === NEEDS, JSON.stringify(pileLines.map((x) => x.text.slice(0, 30))));
check("logged: autoplay-start from 0, why pile-<route>", (await ev(`(window.__clogData || []).some((x) => x.ev === 'autoplay-start' && x.from === 0 && /^pile-/.test(x.why) && x.sid === ${JSON.stringify(HEALTH).slice(0, 9)}")`)) === true);
check("no piled reply said on arrival", !(said || []).some((x) => ["ext-p1", "ext-p2", "ext-p3", "ext-p4"].includes(x.turn)), JSON.stringify(said));
check("in the agent's voice (no system voice)", (await ev(`[...__fv.queue.history, ...(__fv.queue.playing ? [__fv.queue.playing] : []), ...__fv.queue.items].filter((x) => x.meta?.pile).every((x) => !x.meta.sysVoice)`)) === true);
check("arrival speaks through the bubble (its highlight)", (await ev(`[...__fv.queue.history, ...(__fv.queue.playing ? [__fv.queue.playing] : []), ...__fv.queue.items].filter((x) => x.meta?.pile).every((x) => x.meta.replay?.el?.classList.contains('pile-bubble'))`)) === true);
const arrivalLit = await until(() => ev(`document.querySelector('#transcript .pile-bubble mark.speaking')?.textContent || null`), 8000);
check("arrival: the sentence said is lit in the bubble", Boolean(arrivalLit), String(arrivalLit));
const heard = await until(async () => { const l = await (await fetch(`${BASE}/mock/pile-log`)).json(); return l.heard.length ? l.heard : null; }, 25000);
check("logged: the summary heard to the end", (await ev(`(window.__clogData || []).some((x) => x.ev === 'pile-finish' && x.sid === ${JSON.stringify(HEALTH)} && x.pile === 'pilehash01')`)) === true);
check("heard to the end: the pile is marked heard", heard?.[0]?.hash === "pilehash01" && heard[0].sid === HEALTH, JSON.stringify(heard));
await ev(`__fvPile.refresh().then(() => true)`);
await sleep(300);
check("the bubble stays after it is heard", (await ev(`!!document.querySelector('#transcript .pile-bubble') && document.querySelectorAll('#transcript .msg.pile-folded').length === 4`)) === true);
// the suppression covers the piled replies and Lightning round's own line, not a tap
const anyText = (t) => ev(`[...__fv.queue.history, ...__fv.queue.items, ...(__fv.queue.playing ? [__fv.queue.playing] : [])].some((x) => x.text === ${JSON.stringify(t)})`);
await ev(`(__fv.speak("Piled reply said again.", ${JSON.stringify(HEALTH)}, { turn_id: "ext-p3", index: 0 }), true)`);
await sleep(200);
check("a piled reply is not said again by itself (inside the folded bubble)", !(await anyText("Piled reply said again.")));
await ev(`(__fv.speak("Piled reply, tapped.", ${JSON.stringify(HEALTH)}, { turn_id: "ext-p3", index: 0, force: true }), true)`);
await sleep(200);
check("a tap (force) still plays it", await anyText("Piled reply, tapped."));

// 5. Under three: no bubble, nothing folded.
await setPile(null);
await post("/mock/transcript-add", { sid: HEALTH, items: [{ role: "user", text: "Keep it to the voice folder.", ts: "2026-12-05T11:30:00Z" }] });
await ev(`(__fv.selectSession(${JSON.stringify(OTHER)}), true)`);
await sleep(1000);
await ev(`(__fv.selectSession(${JSON.stringify(HEALTH)}), true)`);
await sleep(2500);
check("no pile: no bubble, nothing folded", (await ev(`!document.querySelector('#transcript .pile-bubble') && !document.querySelector('#transcript .msg.pile-folded')`)) === true);

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
