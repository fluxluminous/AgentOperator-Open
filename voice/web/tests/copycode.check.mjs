// Headless check: copying terminal commands out of replies. A fenced block's copy button puts
// the block's exact text on the clipboard (multi-line intact, trailing newline gone, no
// backticks); without navigator.clipboard it falls back to a hidden textarea + execCommand;
// a short tap on inline code copies it; none of these is a message tap (read, read hint,
// read-from-here, playback). Real taps (CDP touch input), so the user gesture is real.
// Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/copycode.check.mjs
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("cc")}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
/** A real finger tap (or hold) at the centre of the element matched by sel. */
const tap = async (sel, holdMs = 60) => {
  const p = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: "center" });
    const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!p) throw new Error(`no element ${sel}`);
  await sleep(80);
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
  await sleep(holdMs);
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(250);
};

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await sleep(2500);

const HEALTH = "55555555-aaaa-4bbb-8ccc-000000000005";
await ev(`(__fv.selectSession(${JSON.stringify(HEALTH)}), true)`);
await sleep(1500);

const LONG = "pbpaste | python3 -c 'import sys; print(sys.stdin.read().strip())' | fleet token --stdin --account default --label phone-copy-check -";
const BLOCK = `${LONG}\n  claude setup-token`;
const REPLY = "Run these on the Mac:\n\n```bash\n" + BLOCK + "\n\n```\n\nThen `claude setup-token` again.";
await ev(`(() => { window.__m = __fv.addMessage("assistant", ${JSON.stringify(REPLY)}, Date.now()); __m.id = "ccmsg"; __fv.refreshUnread("test"); return true; })()`);
await sleep(300);
// Spies: the clipboard, and what reaches the transcript's own (message) handlers.
await ev(`(() => {
  window.__copied = [];
  window.__reached = [];
  const t = document.getElementById("transcript");
  for (const k of ["pointerdown", "pointerup", "click"]) t.addEventListener(k, (e) => { if (e.target.closest(".code-copy, .md-body code")) __reached.push(k); });
  navigator.clipboard.writeText = (s) => { __copied.push({ s, active: navigator.userActivation.isActive }); return Promise.resolve(); };
  return true; })()`);

const shape = await ev(`(() => { const w = document.querySelector("#ccmsg .code-wrap"), b = w && w.querySelector(".code-copy"), pre = w && w.querySelector("pre");
  const cs = pre && getComputedStyle(pre), br = b.getBoundingClientRect();
  return { wrap: !!w, button: !!b, label: b && b.getAttribute("aria-label"), btnText: b && b.textContent, overflow: cs && cs.overflowX, ws: cs && cs.whiteSpace,
    scrolls: pre && pre.scrollWidth > pre.clientWidth, bg: cs && cs.backgroundColor, w: br.width, unplayed: __m.classList.contains("unplayed"),
    spoken: __m.dataset.text.includes("Copy") }; })()`);
check("block gets a copy button in a wrapper", shape.wrap && shape.button && shape.label === "Copy code", JSON.stringify(shape));
check("button carries no text (nothing to speak or count)", shape.btnText === "" && shape.spoken === false);
check("block keeps its styling and horizontal scroll", shape.overflow === "auto" && shape.ws === "pre" && shape.scrolls && shape.bg !== "rgba(0, 0, 0, 0)");
check("reply starts unread", shape.unplayed === true);
if (process.env.SHOT) {
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(process.env.SHOT, Buffer.from(shot.result.data, "base64"));
}

// 1. Block copy via navigator.clipboard.
await tap("#ccmsg .code-copy");
let r = await ev(`({ copied: __copied, reached: __reached, unplayed: __m.classList.contains("unplayed"), hint: !!document.querySelector(".read-hint"),
  readMode: !!__fv.state.readMode, playing: !!document.querySelector("#transcript .msg.playing") || __fv.queue.isActive,
  done: document.querySelector("#ccmsg .code-copy").classList.contains("copied"), chip: document.querySelector(".copy-chip")?.textContent || null })`);
check("block copy: exact text, multi-line, no trailing newline, no backticks", r.copied.length === 1 && r.copied[0].s === BLOCK, JSON.stringify(r.copied[0]?.s));
check("block copy ran inside the tap's user gesture", r.copied[0]?.active === true);
check("block copy: shows Copied", r.done && r.chip === "Copied", JSON.stringify({ done: r.done, chip: r.chip }));
check("block copy: never reaches the message tap handlers", r.reached.length === 0, JSON.stringify(r.reached));
check("block copy: reply stays unread, no read hint, no read mode, no playback", r.unplayed && !r.hint && !r.readMode && !r.playing, JSON.stringify(r));

// 2. A long hold on the button is not a read-from-here long-press.
await tap("#ccmsg .code-copy", 700);
r = await ev(`({ readMode: !!__fv.state.readMode, playing: __fv.queue.isActive || !!__fv.state.replay, reached: __reached, unplayed: __m.classList.contains("unplayed") })`);
check("holding the button starts no read-from-here and no playback", !r.readMode && !r.playing && r.reached.length === 0 && r.unplayed, JSON.stringify(r));

// 3. Fallback: no navigator.clipboard at all (an http page) -> hidden textarea + execCommand.
await ev(`(() => {
  window.__exec = [];
  Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  document.execCommand = (cmd) => { const a = document.activeElement; __exec.push({ cmd, tag: a && a.tagName, text: a && a.value && a.value.slice(a.selectionStart, a.selectionEnd), ro: a && a.readOnly }); return true; };
  return true; })()`);
await tap("#ccmsg .code-copy");
r = await ev(`({ exec: __exec, left: document.querySelectorAll("body > textarea").length, reached: __reached, unplayed: __m.classList.contains("unplayed") })`);
check("fallback: execCommand copy of the selected textarea text", r.exec.length === 1 && r.exec[0].cmd === "copy" && r.exec[0].tag === "TEXTAREA" && r.exec[0].text === BLOCK && r.exec[0].ro === true, JSON.stringify(r.exec));
check("fallback: textarea removed, still not a message tap", r.left === 0 && r.reached.length === 0 && r.unplayed, JSON.stringify(r));

// 4. Inline code: a short tap copies it (back on the clipboard API) and is not a message tap.
await ev(`(() => { delete navigator.clipboard; window.__copied = [];
  navigator.clipboard.writeText = (s) => { __copied.push({ s, active: navigator.userActivation.isActive }); return Promise.resolve(); }; return true; })()`);
await tap("#ccmsg .md-body p code");
r = await ev(`({ copied: __copied, unplayed: __m.classList.contains("unplayed"), hint: !!document.querySelector(".read-hint"), readMode: !!__fv.state.readMode,
  flash: document.querySelector("#ccmsg .md-body p code").classList.contains("copied") })`);
check("inline tap copies the span", r.copied.length === 1 && r.copied[0].s === "claude setup-token" && r.copied[0].active, JSON.stringify(r.copied));
check("inline tap: reply stays unread, no read hint, no read mode", r.unplayed && !r.hint && !r.readMode && r.flash, JSON.stringify(r));

// 5. A long-press on inline code is still read-from-here, and copies nothing.
await ev(`(window.__copied = [], true)`);
await tap("#ccmsg .md-body p code", 700);
await sleep(300);
r = await ev(`({ copied: __copied.length, read: !!document.querySelector("#transcript .msg.playing") || __fv.queue.isActive || !!__fv.state.replay })`);
check("inline long-press: read from here, no copy", r.copied === 0 && r.read, JSON.stringify(r));
await ev(`(__fv.queue.stop?.(), true)`);

// 6. A tap on the reply's plain text still marks it read (the message tap is unchanged).
await ev(`(() => { const m = __fv.addMessage("assistant", "Plain reply with **bold** words and nothing to copy.", Date.now()); m.id = "ccplain"; __fv.refreshUnread("test"); return true; })()`);
await sleep(300);
await tap("#ccplain .md-body p");
check("plain tap on a reply still marks it read", (await ev(`document.getElementById("ccplain").classList.contains("unplayed")`)) === false);

// 7. A copy card (a fenced block tagged `copy`, Casey 2026-12-09): the reading font, wrapped,
// selectable, the code block's button (a 44 px target) copying exactly the block's text.
const DRAFT = "Hi Sam, so glad to hear it. The shop opens at nine and the boards are on the bench by the door.\nSee you Friday.";
await ev(`(() => { delete navigator.clipboard; window.__copied = []; window.__reached = [];
  navigator.clipboard.writeText = (s) => { __copied.push({ s, active: navigator.userActivation.isActive }); return Promise.resolve(); };
  const m = __fv.addMessage("assistant", ${JSON.stringify("Send this:\n\n```copy\n" + DRAFT + "\n```\n\nDone.")}, Date.now()); m.id = "cccard"; __fv.refreshUnread("test"); return true; })()`);
await sleep(300);
await ev(`(document.querySelector("#cccard .copy-wrap").scrollIntoView({ block: "center" }), true)`);
await sleep(300);
const card = await ev(`(() => { const w = document.querySelector("#cccard .copy-wrap"), c = w && w.querySelector(".md-copy"), b = w && w.querySelector(".code-copy");
  const cs = c && getComputedStyle(c), pcs = getComputedStyle(document.querySelector("#cccard .md-body p")), br = b.getBoundingClientRect();
  const hit = (dx, dy) => document.elementFromPoint(br.left + br.width / 2 + dx, br.top + br.height / 2 + dy)?.closest(".code-copy") === b;
  return { wrap: !!w, label: b && b.getAttribute("aria-label"), font: cs.fontFamily, pFont: pcs.fontFamily, ws: cs.whiteSpace,
    wraps: c.scrollWidth <= c.clientWidth + 1, lines: c.getBoundingClientRect().height > 40, select: cs.webkitUserSelect || cs.userSelect,
    target: [hit(-21.5, 0), hit(21.5, 0), hit(0, 21.5), hit(0, -21.5)].join(), text: c.textContent, pre: !!document.querySelector("#cccard pre") }; })()`);
check("copy card: a card with the copy button, no pre", card.wrap && card.label === "Copy text" && !card.pre, JSON.stringify(card));
check("copy card: reading font, wrapped, selectable", card.font === card.pFont && !/mono|Menlo/i.test(card.font) && card.ws === "pre-wrap" && card.wraps && card.lines && card.select === "text", JSON.stringify(card));
check("copy card: the button's target is 44 px", card.target === "true,true,true,true", JSON.stringify(card));
await tap("#cccard .code-copy");
r = await ev(`({ copied: __copied, reached: __reached, unplayed: document.getElementById("cccard").classList.contains("unplayed"),
  done: document.querySelector("#cccard .code-copy").classList.contains("copied") })`);
check("copy card: one tap copies exactly the text, inside the gesture, shows copied", r.copied.length === 1 && r.copied[0].s === DRAFT && r.copied[0].active && r.done, JSON.stringify(r.copied));
check("copy card: not a message tap", r.reached.length === 0 && r.unplayed, JSON.stringify(r));
if (process.env.SHOT_CARD) {
  await ev(`(document.getElementById("cccard").scrollIntoView({ block: "center" }), true)`);
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(process.env.SHOT_CARD, Buffer.from(shot.result.data, "base64"));
}

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
