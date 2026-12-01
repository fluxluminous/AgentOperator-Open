// Headless check: the copy icon beside every bubble's time. A tap puts the
// whole message on the clipboard as written (a reply's markdown source, not the rendered
// HTML; the user's message as sent, link targets and all), turns the icon to a check for about
// 1.5 s, and is never a message tap: no read, no read-from-here, no pause or play of speech.
// Without navigator.clipboard it falls back to a hidden textarea + execCommand. Real taps
// (CDP touch input), so the user gesture is real.
// Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/msgcopy.check.mjs            (SHOT=/path.png saves a screenshot)
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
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

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "mc-"))}`,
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
const tap = async (sel, holdMs = 60, { scroll = true } = {}) => {
  const p = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; ${scroll ? 'e.scrollIntoView({ block: "center" });' : ""}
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

const ATLAS = "55555555-aaaa-4bbb-8ccc-000000000005";
await ev(`(__fv.selectSession(${JSON.stringify(ATLAS)}), true)`);
await sleep(1500);

const MINE = "Can you check [the dashboard](https://example.com/dash) and tell me\nwhat the build says?";
const REPLY = "The build is **green**. Two things:\n\n- the deploy waited 40 s for a quiet gap\n- one check was skipped\n\n```bash\nvoice/scripts/deploy.sh --at-cap-gap \"copy\"\n```\n\nSee [the log](https://example.com/log) for more.";
await ev(`(() => {
  window.__u = __fv.addMessage("user", ${JSON.stringify(MINE)}, Date.now() - 60000); __u.id = "mcuser";
  window.__m = __fv.addMessage("assistant", ${JSON.stringify(REPLY)}, Date.now()); __m.id = "mcmsg";
  __fv.refreshUnread("test"); return true; })()`);
await sleep(300);
await ev(`(() => {
  window.__copied = [];
  window.__reached = [];
  const t = document.getElementById("transcript");
  for (const k of ["pointerdown", "pointerup", "click"]) t.addEventListener(k, (e) => { if (e.target.closest(".msg-copy")) __reached.push(k); });
  navigator.clipboard.writeText = (s) => { __copied.push({ s, active: navigator.userActivation.isActive }); return Promise.resolve(); };
  return true; })()`);

const shape = await ev(`(() => {
  const out = {};
  for (const [k, el] of [["user", __u], ["bot", __m]]) {
    const ts = el.querySelector(":scope > .ts"), b = ts && ts.querySelector(".msg-copy"), cs = b && getComputedStyle(b);
    const r = b && b.getBoundingClientRect();
    out[k] = { ts: !!ts, last: el.lastElementChild === ts, time: ts && ts.textContent, button: !!b, label: b && b.getAttribute("aria-label"),
      text: b && b.textContent, select: cs && cs.userSelect, w: r && Math.round(r.width), h: r && Math.round(r.height) };
  }
  out.botText = __m.dataset.text;
  out.unplayed = __m.classList.contains("unplayed");
  return out; })()`);
check("his bubble: copy icon beside the time", shape.user.ts && shape.user.last && shape.user.button && /\d/.test(shape.user.time) && shape.user.label === "Copy message", JSON.stringify(shape.user));
check("reply bubble: copy icon beside the time", shape.bot.ts && shape.bot.last && shape.bot.button && /\d/.test(shape.bot.time) && shape.bot.label === "Copy message", JSON.stringify(shape.bot));
check("icon carries no text and stays out of selection", shape.user.text === "" && shape.bot.text === "" && shape.bot.select === "none" && shape.user.select === "none");
check("icon is small", shape.bot.w <= 24 && shape.bot.h <= 20, JSON.stringify(shape.bot));
check("the spoken text is unchanged by the icon", shape.botText === REPLY);
check("reply starts unread", shape.unplayed === true);
if (process.env.SHOT) {
  await ev(`(document.getElementById("mcuser").scrollIntoView({ block: "start" }), true)`);
  await sleep(300);
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(process.env.SHOT, Buffer.from(shot.result.data, "base64"));
}

// 1. The reply: its whole markdown source, inside the gesture, with a check for about 1.5 s.
await tap("#mcmsg .msg-copy");
let r = await ev(`({ copied: __copied, reached: __reached, unplayed: __m.classList.contains("unplayed"), hint: !!document.querySelector(".read-hint"),
  readMode: !!__fv.state.readMode, playing: !!document.querySelector("#transcript .msg.playing") || __fv.queue.isActive,
  done: document.querySelector("#mcmsg .msg-copy").classList.contains("copied"),
  check: getComputedStyle(document.querySelector("#mcmsg .msg-copy .i-done")).display })`);
check("reply copy: the whole message as written (markdown source)", r.copied.length === 1 && r.copied[0].s === REPLY, JSON.stringify(r.copied[0]?.s));
check("reply copy ran inside the tap's user gesture", r.copied[0]?.active === true);
check("reply copy: the icon turns to a check", r.done && r.check === "block", JSON.stringify({ done: r.done, check: r.check }));
check("reply copy: never reaches the message tap handlers", r.reached.length === 0, JSON.stringify(r.reached));
check("reply copy: stays unread, no read hint, no read mode, no playback", r.unplayed && !r.hint && !r.readMode && !r.playing, JSON.stringify(r));
await sleep(1500);
check("the check goes back to the copy icon", (await ev(`document.querySelector("#mcmsg .msg-copy").classList.contains("copied")`)) === false);

// 2. The user's message: as sent (the link's target, not just its label).
await ev(`(window.__copied = [], true)`);
await tap("#mcuser .msg-copy");
r = await ev(`({ copied: __copied, reached: __reached, done: document.querySelector("#mcuser .msg-copy").classList.contains("copied") })`);
check("his copy: the message as sent", r.copied.length === 1 && r.copied[0].s === MINE && r.copied[0].active, JSON.stringify(r.copied));
check("his copy: the check shows, no message tap", r.done && r.reached.length === 0, JSON.stringify(r));

// 3. A long hold on the icon is not a read-from-here long-press.
await ev(`(window.__copied = [], true)`);
await tap("#mcmsg .msg-copy", 700);
r = await ev(`({ readMode: !!__fv.state.readMode, playing: __fv.queue.isActive || !!__fv.state.replay, reached: __reached, unplayed: __m.classList.contains("unplayed") })`);
check("holding the icon starts no read-from-here and no playback", !r.readMode && !r.playing && r.reached.length === 0 && r.unplayed, JSON.stringify(r));

// 4. While the reply is being read aloud (its text shown as sentence spans): a tap on the icon
// neither pauses nor stops the speech, and still copies the whole message.
await ev(`(document.querySelector("#mcmsg .replay-btn").click(), true)`);
await sleep(1200);
const before = await ev(`({ active: __fv.queue.isActive, paused: !!__fv.queue.paused, playing: __m.classList.contains("playing"), md: !!__m.querySelector(".md-body") })`);
await ev(`(window.__copied = [], true)`);
await tap("#mcmsg .msg-copy", 60, { scroll: false });
await sleep(TEXT_TAP_WAIT());
r = await ev(`({ active: __fv.queue.isActive, paused: !!__fv.queue.paused, playing: __m.classList.contains("playing"), copied: __copied, reached: __reached })`);
check("during playback the reply is being read", before.active && before.playing, JSON.stringify(before));
check("during playback: a copy tap neither pauses nor stops it", r.active && !r.paused && r.playing && r.reached.length === 0, JSON.stringify(r));
check("during playback: still the whole message", r.copied.length === 1 && r.copied[0].s === REPLY, JSON.stringify(r.copied[0]?.s?.slice(0, 60)));
await ev(`(__fv.queue.stop?.(), true)`);
await sleep(400);

// 5. Fallback: no navigator.clipboard at all (an http page, older WebKit) -> textarea + execCommand.
await ev(`(() => {
  window.__exec = [];
  Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  document.execCommand = (cmd) => { const a = document.activeElement; __exec.push({ cmd, tag: a && a.tagName, text: a && a.value && a.value.slice(a.selectionStart, a.selectionEnd) }); return true; };
  return true; })()`);
await tap("#mcuser .msg-copy");
r = await ev(`({ exec: __exec, left: document.querySelectorAll("body > textarea").length, done: document.querySelector("#mcuser .msg-copy").classList.contains("copied") })`);
check("fallback: execCommand copy of the whole message", r.exec.length === 1 && r.exec[0].cmd === "copy" && r.exec[0].tag === "TEXTAREA" && r.exec[0].text === MINE, JSON.stringify(r.exec));
check("fallback: textarea removed, check shown", r.left === 0 && r.done, JSON.stringify(r));

// 6. A tap on the reply's own text still marks it read (the message tap is unchanged).
await tap("#mcmsg .md-body p");
check("plain tap on the reply text still marks it read", (await ev(`__m.classList.contains("unplayed")`)) === false);

function TEXT_TAP_WAIT() { return 500; } // past the double-tap window, when a text tap would act
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
