// Headless check: the talk-back button needs a 1 s hold both ways (mutehold.js; Casey
// 2026-11-18: "requires an intentional one second press to enable mute", then "Hold on both.").
// Real touch, mouse and key input through CDP at phone width: a 1 s hold mutes (before the
// release) and a bar fills the button; a release at 0.5 s, a slide off and a touch cancel do
// nothing; a short tap only emphasises the hint; muted, a tap stays muted and a 1 s hold
// unmutes; Enter held 1 s toggles; a click with no press (screen reader, desktop menu) toggles.
// Felt (2026-11-19, navigator.vibrate recorded): a buzz from the touch for the hold, cut at an
// early release or a slide off, and a firm buzz after a short gap at the change, both ways.
// Muted Chrome, mock server. Needs Chrome and node 22.
//   node web/tests/mutehold.check.mjs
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

const profile = checkTemp("mutehold");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, "--mute-audio",
  "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => {
  mock.kill();
  chrome.kill();
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {}
});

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
await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
// navigator.vibrate recorded (the plain browser's feel, mutehold.js holdFeel), installed before app.js runs.
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `window.__vib = []; navigator.vibrate = (p) => (window.__vib.push(p), true);` });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
for (let i = 0; i < 60 && !(await ev(`typeof __fv !== 'undefined' && Boolean(__fv.state)`)); i++) await sleep(250);
await sleep(1500);

const muted = () => ev(`__fv.state.talkMuted`);
const sub = () => ev(`document.querySelector('#muteBtn .mute-sub').textContent`);
const setMuted = (on) => ev(`(__fv.state.talkMuted !== ${on} && (document.getElementById('muteBtn').click()), true)`);
const box = await ev(`(() => { const r = document.getElementById('muteBtn').getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, l: r.left, t: r.top, w: r.width, h: r.height }; })()`);
const fill = () => ev(`(() => { const t = getComputedStyle(document.querySelector('#muteBtn .mute-hold')).transform;
  if (!t || t === 'none') return 0; return Number(t.match(/matrix\\(([^,]+)/)?.[1] ?? 0); })()`);
const touch = (type, x = box.x, y = box.y) => cdp("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" || type === "touchCancel" ? [] : [{ x, y }] });
const settle = () => sleep(CLICK_GAP);
const CLICK_GAP = 1100; // past CLICK_AFTER_PRESS_MS, so the next synthetic click is a real toggle

check("the button is on screen at phone width", box.w > 60 && box.h > 60, JSON.stringify(box));
await setMuted(false);
check("unmuted, the hint says Hold to mute", (await sub()) === "Hold to mute", await sub());

// 1. A 1 s touch hold mutes, before the finger lifts; the bar fills about half way at 0.5 s.
const vib = () => ev(`JSON.stringify(window.__vib.splice(0))`).then(JSON.parse);
await vib();
await touch("touchStart");
await sleep(60);
check("felt at the touch: the phone buzzes for the whole hold", JSON.stringify(await vib()) === "[1000]");
await sleep(440);
const half = await fill();
check("mid-hold at 0.5 s the bar is about half full", half > 0.3 && half < 0.75, String(half));
const rectMid = await ev(`JSON.stringify(document.getElementById('muteBtn').getBoundingClientRect())`);
check("the bar moves nothing (button box unchanged mid-hold)",
  JSON.stringify(JSON.parse(rectMid), ["left", "top", "width", "height"]) === JSON.stringify({ left: box.l, top: box.t, width: box.w, height: box.h }));
check("not muted yet at 0.5 s", (await muted()) === false);
await sleep(650);
check("held 1 s: muted while the finger is still down", (await muted()) === true);
check("the change is felt: the buzz ends, then one firm buzz", JSON.stringify(await vib()) === "[0,[0,70,120]]");
await touch("touchEnd");
await sleep(300);
check("the release after a completed hold does not toggle back", (await muted()) === true);
check("muted, the hint says Hold to unmute", (await sub()) === "Hold to unmute", await sub());
check("aria-pressed follows", (await ev(`document.getElementById('muteBtn').getAttribute('aria-pressed')`)) === "true");
await settle();

// 2. Muted, a short tap does nothing but the hint; a 1 s hold unmutes.
await touch("touchStart");
await sleep(120);
await touch("touchEnd");
await sleep(200);
check("muted: a tap does not unmute", (await muted()) === true);
check("muted: a tap emphasises the hint", (await ev(`document.getElementById('muteBtn').dataset.hint`)) === "true");
await settle();
// Let go as soon as it unmutes, inside the talk grace: unmuted at 1.0 s, a press still down
// 0.3 s later talks (MUTE_TALK_GRACE_MS, V-073). A fixed sleep plus round trips used to let go
// past that on a busy Mac: a talk started and its two taps (vibrate(10)) landed in step 3.
await touch("touchStart");
const t0 = Date.now();
const unmutedWhileHeld = await ev(`new Promise((ok) => { const t = setInterval(() => !__fv.state.talkMuted && (clearInterval(t), ok(true)), 5);
  setTimeout(() => (clearInterval(t), ok(false)), 2500); })`);
const heldMs = Date.now() - t0;
await touch("touchEnd");
await sleep(300);
check("muted: held 1 s unmutes, before the finger lifts", unmutedWhileHeld && heldMs >= 900, String(heldMs));
{
  const v = JSON.stringify(await vib()); // the short tap's buzz (cut at its release), then the hold's
  check("muted: the tap was felt and cut short; the unmute hold is felt the same way as mute, and no talk (let go within the grace)",
    v === "[1000,0,1000,0,[0,70,120]]", v);
}
check("still unmuted after the release", (await muted()) === false);
await settle();

// 3. Released at 0.5 s: nothing changes, the bar drains, the hint shows.
await touch("touchStart");
await sleep(500);
await touch("touchEnd");
await sleep(800);
check("released at 0.5 s: not muted", (await muted()) === false);
{
  const v = JSON.stringify(await vib());
  check("released at 0.5 s: the buzz stopped at the release, no firm buzz", v === "[1000,0]", v);
}
check("released at 0.5 s: the bar drained", (await fill()) < 0.05, String(await fill()));
check("released at 0.5 s: the hint is emphasised", (await ev(`document.getElementById('muteBtn').dataset.hint`)) === "true");
await settle();

// 4. The finger slides off the button: cancelled, even if it stays down past 1 s.
await touch("touchStart");
await sleep(300);
await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: box.l - 40, y: box.y }] });
await sleep(1000);
check("slid off: not muted though held past 1 s", (await muted()) === false);
check("slid off: the buzz stopped as it left the button", JSON.stringify(await vib()) === "[1000,0]");
await touch("touchEnd", box.l - 40, box.y);
await sleep(300);
check("slid off: still not muted after the release", (await muted()) === false);
await settle();

// 5. A touch cancel (the browser took it for a scroll) cancels.
await touch("touchStart");
await sleep(400);
await touch("touchCancel");
await sleep(900);
check("touch cancel: not muted", (await muted()) === false);
await settle();

// 6. Mouse: the same hold (desktop).
await cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", buttons: 1, clickCount: 1 });
await sleep(200);
await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", buttons: 0, clickCount: 1 });
await sleep(300);
check("mouse: a click (not held) does not mute", (await muted()) === false);
await settle();
await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", buttons: 1, clickCount: 1 });
await sleep(1150);
await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", buttons: 0, clickCount: 1 });
await sleep(300);
check("mouse: held 1 s mutes, and its click does not undo it", (await muted()) === true);
await settle();
await setMuted(false);
await settle();

// 7. Keyboard: Enter held 1 s toggles; a quick Enter does not.
await ev(`(document.getElementById('muteBtn').focus(), true)`);
const key = (type) => cdp("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) });
await key("keyDown");
await sleep(100);
await key("keyUp");
await sleep(300);
check("keyboard: a quick Enter does not mute", (await muted()) === false);
await settle();
await key("keyDown");
await sleep(1150);
check("keyboard: Enter held 1 s mutes", (await muted()) === true);
await key("keyUp");
await sleep(300);
check("keyboard: still muted after the key comes up", (await muted()) === true);
await settle();

// 8. A click with no press before it (VoiceOver, the desktop menu bar) toggles at once, both ways.
await ev(`(document.getElementById('muteBtn').click(), true)`);
check("synthetic click unmutes", (await muted()) === false);
await ev(`(document.getElementById('muteBtn').click(), true)`);
check("synthetic click mutes", (await muted()) === true);
await ev(`(document.getElementById('muteBtn').click(), true)`);
check("synthetic click unmutes again", (await muted()) === false);

// 9. Every other mute path is unchanged (no hold): the "mute" voice command acts at once.
await ev(`__fv.handleText("Hey Command, mute").then(() => true)`);
for (let i = 0; i < 20 && !(await muted()); i++) await sleep(100);
check("the mute voice command still mutes at once", (await muted()) === true);
await ev(`__fv.handleText("Hey Command, unmute").then(() => true)`);
for (let i = 0; i < 20 && (await muted()); i++) await sleep(100);
check("the unmute voice command still unmutes at once", (await muted()) === false);

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
