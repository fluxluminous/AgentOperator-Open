import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync } from "node:fs";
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

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("ts")}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=1280,800", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); };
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

const sel = () => ev(`String(getSelection())`);
const mouse = (type, x, y, extra = {}) => cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1, ...extra });
/** A real mouse drag from (x0,y0) to (x1,y1) in steps, left button held. */
async function drag(x0, y0, x1, y1, steps = 12) {
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0, y: y0, buttons: 0 });
  await mouse("mousePressed", x0, y0);
  for (let i = 1; i <= steps; i++) {
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0 + ((x1 - x0) * i) / steps, y: y0 + ((y1 - y0) * i) / steps, button: "left", buttons: 1 });
    await sleep(15);
  }
  await mouse("mouseReleased", x1, y1);
  await sleep(250);
}
async function click(x, y, count = 1) {
  for (let c = 1; c <= count; c++) {
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: c });
    await sleep(30);
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: c });
    await sleep(60);
  }
  await sleep(250);
}
/** Text box of a bubble's first text line: left, right, middle y. */
const box = (q) => ev(`(() => { const m = document.querySelector(${JSON.stringify(q)}); m.scrollIntoView({ block: "center" });
  const tn = document.createTreeWalker(m, NodeFilter.SHOW_TEXT, { acceptNode: (n) => n.textContent.trim().length > 20 ? 1 : 3 }).nextNode();
  const r = document.createRange(); r.selectNodeContents(tn); const rs = r.getClientRects()[0]; return { l: rs.left, r: rs.right, y: rs.top + rs.height / 2 }; })()`);
const busy = () => ev(`({ active: __fv.queue.isActive, replay: !!__fv.state.replay, readMode: !!__fv.state.readMode, scrubbing: !!__fv.state.scrubbing })`);

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1` });
await sleep(2500);
const HEALTH = "55555555-aaaa-4bbb-8ccc-000000000005";
await ev(`(__fv.selectSession(${JSON.stringify(HEALTH)}), true)`);
await sleep(1500);
await ev(`(() => { __fv.state.talkMuted = false;
  const u = __fv.addMessage("user", "Please check the morning numbers and tell me what changed since yesterday.", Date.now()); u.id = "tsuser";
  const a = __fv.addMessage("assistant", "Your resting heart rate dropped to fifty eight this morning. Sleep was seven hours and twelve minutes, a bit better than yesterday.", Date.now()); a.id = "tsidle";
  __fv.refreshUnread("test"); return true; })()`);
await sleep(400);
check("coarse pointer media query is off (desktop)", (await ev(`matchMedia("(pointer: fine)").matches`)) === true);

// 1. Drag across an idle reply selects text and plays nothing.
let b = await box("#tsidle");
await drag(b.l + 4, b.y, b.l + 220, b.y);
let s = await sel(), st = await busy();
check("drag on an idle reply selects text", s.trim().length > 10, JSON.stringify(s));
check("drag on an idle reply starts no playback, read mode or scrub", !st.active && !st.replay && !st.readMode && !st.scrubbing, JSON.stringify(st));
check("drag-select does not mark the reply read", (await ev(`document.getElementById("tsidle").classList.contains("unplayed")`)) === true);
check("no read hint after a drag-select", (await ev(`!!document.querySelector(".read-hint")`)) === false);
await click(5, 5); // clear

// 2. Drag across his own bubble.
b = await box("#tsuser");
await drag(b.l + 4, b.y, b.l + 220, b.y);
s = await sel();
check("drag on his own bubble selects text", s.trim().length > 10, JSON.stringify(s));
await click(5, 5);

// 3. Double-click selects a word, triple-click a paragraph.
b = await box("#tsidle");
await click(b.l + 60, b.y, 2);
s = await sel();
check("double-click selects a word", /^\S+\s?$/.test(s) && s.trim().length > 1, JSON.stringify(s));
await click(b.l + 60, b.y, 3);
s = await sel();
check("triple-click selects the paragraph", s.length > 60, JSON.stringify(s.slice(0, 40)));
st = await busy();
check("double/triple click start no playback", !st.active && !st.replay && !st.readMode, JSON.stringify(st));

// 4. Right-click is not blocked.
await ev(`(window.__ctx = null, document.addEventListener("contextmenu", (e) => setTimeout(() => (window.__ctx = e.defaultPrevented)), { once: true }), true)`);
await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: b.l + 60, y: b.y, button: "right", buttons: 2, clickCount: 1 });
await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: b.l + 60, y: b.y, button: "right", buttons: 0, clickCount: 1 });
await sleep(200);
check("right-click context menu not prevented", (await ev(`window.__ctx`)) === false, String(await ev(`window.__ctx`)));
await click(5, 5);

// 4b. Links: a drag across one selects text; a drag inside one (Chrome selects nothing there
// and ends it with a click) opens nothing; neither is a link drag.
const pages = async () => (await (await fetch(`http://127.0.0.1:${DBG}/json`)).json()).filter((t) => t.type === "page").length;
const lb = await ev(`(() => { const a = __fv.addMessage("assistant", "Order it at https://www.amazon.com/dp/B00EXAMPLE/ref=sr_1_1 before Friday.", Date.now()); a.id = "tslink";
  const l = a.querySelector("a.msg-link"); l.scrollIntoView({ block: "center" }); const r = l.getClientRects()[0];
  const t = a.querySelector(".md-body p, .md-body").firstChild; const rr = document.createRange(); rr.selectNodeContents(t); const tr = rr.getClientRects()[0];
  return { l: r.left, r: r.right, y: r.top + r.height / 2, t0: tr.left, drag: l.draggable }; })()`);
const n0 = await pages();
check("links are not draggable (a drag never drops the URL into the app)", lb.drag === false);
await drag(lb.t0 + 2, lb.y, lb.l + 120, lb.y);
s = await sel();
check("drag across a link selects text", s.includes("Order it") && s.includes("https://www."), JSON.stringify(s));
await click(5, 5);
await drag(lb.l + 6, lb.y, lb.r - 6, lb.y);
await sleep(300);
check("drag inside a link opens nothing", (await pages()) === n0 && (await ev(`location.search`)) === "?mock=1", String(await pages()));
await click(5, 5);

// 5. A plain click still marks the reply read, and never plays it: V-038 (Casey 2026-12-06,
// reversing the Nov 11 tap
// toggle). Playing and pausing is the bubble's own play button (V-096, bubblepause.check).
b = await box("#tsidle");
await click(b.l + 60, b.y);
check("plain click still marks the reply read", (await ev(`document.getElementById("tsidle").classList.contains("unplayed")`)) === false);
await sleep(500); // a double click would have been ruled out by now
st = await busy();
check("plain click on the text plays nothing (V-038)", !st.active && !st.replay, JSON.stringify(st));
await ev(`(__fv.state.replay = null, __fv.queue.flush(), true)`);
await sleep(300);

// 6. A still mouse hold is still read-from-here.
b = await box("#tsidle");
await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: b.l + 60, y: b.y, button: "left", buttons: 1, clickCount: 1 });
await sleep(700);
const rm = await busy();
await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: b.l + 60, y: b.y, button: "left", buttons: 0, clickCount: 1 });
await sleep(600);
st = await busy();
check("still mouse hold enters read mode, release reads", rm.readMode && (st.active || st.replay), JSON.stringify({ rm, st }));
check("read-from-here leaves no selection", (await sel()).trim() === "", JSON.stringify(await sel()));
// A still click on the text while it reads neither pauses nor stops it (V-038, Dec 6).
await click(b.l + 60, b.y);
await sleep(500);
st = await busy();
check("a still click on the text leaves the replay playing (V-038)", st.active && (await ev(`__fv.queue.paused`)) !== true, JSON.stringify(st));
await ev(`(__fv.state.replay = null, __fv.queue.flush(), true)`);
await sleep(300);

// 7. A playing reply: a drag on it scrubs and selects nothing; a drag on another bubble selects.
await ev(`(() => { window.__played = []; const _op = __fv.queue.onPlay; __fv.queue.onPlay = (it) => { __played.push(it && it.text); return _op(it); };
  const s = __fv.state.stream; s.notifySend = () => {};
  const S = ["Sentence one is first and it is long enough.", "Sentence two comes next in line.", "Sentence three is here for scrubbing.", "Sentence four is longer than the rest of them by far.", "Sentence five ends it."];
  s.onEvent({ type: "turn_start", turn_id: "tsplay" });
  S.forEach((t, i) => { s.onEvent({ type: "delta", turn_id: "tsplay", text: (i ? " " : "") + t }); s.onEvent({ type: "sentence", turn_id: "tsplay", index: i, text: t }); });
  s.onEvent({ type: "turn_end", turn_id: "tsplay", text: S.join(" ") }); return true; })()`);
for (let k = 0; k < 60 && !(await ev(`__fv.queue.isActive && !!document.querySelector("#transcript .msg.playing")`)); k++) await sleep(100);
check("a reply is playing", await ev(`__fv.queue.isActive && !!document.querySelector("#transcript .msg.playing[data-turn-id=tsplay]")`));
const PQ = "#transcript .msg.assistant[data-turn-id=tsplay]";
b = await box(PQ);
let badge = null;
{
  const x0 = b.l + 30, y = b.y, x1 = x0 + 120;
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0, y, buttons: 0 });
  await mouse("mousePressed", x0, y);
  await sleep(320); // held still a quarter of a second first: the scrub arms (scrubhold.js ARM_MS)
  for (let i = 1; i <= 12; i++) { await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0 + (120 * i) / 12, y, button: "left", buttons: 1 }); await sleep(15); }
  badge = await ev(`({ scrubbing: !!__fv.state.scrubbing, badge: (document.getElementById("scrubBadge") || {}).textContent || null, sel: String(getSelection()) })`);
  await mouse("mouseReleased", x1, y);
  await sleep(300);
}
check("drag on the playing reply scrubs", badge.scrubbing && /ahead|back|this sentence/i.test(badge.badge || ""), JSON.stringify(badge));
check("drag on the playing reply selects nothing", badge.sel.trim() === "" && (await sel()).trim() === "", JSON.stringify({ during: badge.sel, after: await sel() }));
check("playback carries on after the scrub", await ev(`__fv.queue.isActive`));
// He scrolls up to it himself first (a wheel turns following off), as he would to reach it:
// a programmatic scroll alone left following on, and the follow scroll raced the drag.
{ const t = await ev(`(() => { const r = document.getElementById("transcript").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: t.x, y: t.y, deltaX: 0, deltaY: -120 });
  await sleep(300); }
b = await box("#tsuser");
await drag(b.l + 4, b.y, b.l + 220, b.y);
s = await sel(); st = await busy();
check("while playing, drag on another bubble selects text, no scrub", s.trim().length > 10 && !st.scrubbing, JSON.stringify({ s, st }));
check("while playing, that drag left playback running", st.active);


// 8. Paused (the owner, 2026-12-16): the paused reply's text selects with a held-then-dragged
// mouse press, no scrub, and the reply stays paused where it was.
await ev(`(__fv.state.replay = null, __fv.queue.flush(), true)`);
await sleep(300);
await ev(`(() => { const s = __fv.state.stream;
  const S = ["Paused one is first and it is long enough.", "Paused two comes next in line.", "Paused three ends it here."];
  s.onEvent({ type: "turn_start", turn_id: "tspause" });
  S.forEach((t, i) => { s.onEvent({ type: "delta", turn_id: "tspause", text: (i ? " " : "") + t }); s.onEvent({ type: "sentence", turn_id: "tspause", index: i, text: t }); });
  s.onEvent({ type: "turn_end", turn_id: "tspause", text: S.join(" ") }); return true; })()`);
for (let k = 0; k < 60 && !(await ev(`__fv.queue.isActive && !!document.querySelector("#transcript .msg.playing[data-turn-id=tspause]")`)); k++) await sleep(100);
await ev(`(__fv.queue.pause(), true)`);
await sleep(400);
check("paused: the transcript is marked speech-held", await ev(`document.getElementById("transcript").classList.contains("speech-held")`));
check("paused: the paused reply is selectable", await ev(`getComputedStyle(document.querySelector("#transcript .msg.assistant[data-turn-id=tspause] .md-body") || document.querySelector("#transcript .msg.assistant[data-turn-id=tspause]")).userSelect !== "none"`));
b = await box("#transcript .msg.assistant[data-turn-id=tspause]");
{
  const x0 = b.l + 30, y = b.y, x1 = x0 + 160;
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0, y, buttons: 0 });
  await mouse("mousePressed", x0, y);
  await sleep(320); // held still past the scrub's arm time
  for (let i = 1; i <= 12; i++) { await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0 + (160 * i) / 12, y, button: "left", buttons: 1 }); await sleep(15); }
  await mouse("mouseReleased", x1, y);
  await sleep(300);
}
s = await sel(); st = await busy();
check("paused: a held drag on the paused reply selects text, no scrub", s.trim().length > 10 && !st.scrubbing, JSON.stringify({ s, st }));
check("paused: the reply stays paused after the selection", st.active && (await ev(`__fv.queue.paused`)) === true);
await ev(`(__fv.queue.flush(), true)`);

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
