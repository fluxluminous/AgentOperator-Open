// Headless check: muted, the talk button held talks and it stays muted (mutehold.js
// mutedTalkHold;
// Replaces the one surface of 2026-11-23. Real touch input through CDP
// at phone width, fake media devices, mock bridge:
//   1  muted: both buttons stay side by side (the mute button is the only thing that unmutes)
//   2  the talk button held under 1 s: still muted, no talk
//   3  held past the 1 s buildup: the mic's own hold, still muted; the release sends, still muted
//   4  held past the buildup and slid up: cancelled as on any hold (nothing sent)
//   5  a Bluetooth talk button (the page's muted button path, __fv.mutedButtonDown/Up): the same
//      buildup, talks while down, sends at the release, still muted; a short press does nothing
//   6  a hold that MUTES on the mute button, held on: mutes only (no talk)
//   7  the mic held when something else mutes: the finger's lift never unmutes
// Muted Chrome, mock server. Needs Chrome and node 22.
//   node web/tests/mutetalk.check.mjs
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};
const HOLD = 1000; // MUTED_TALK_HOLD_MS
const MUTE_HOLD = 500; // MUTE_HOLD_MS

const PORT = await freePort();
const DBG = await freePort();
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("mt")}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
  "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => { try { mock.kill(); } catch {} try { chrome.kill(); } catch {} });

let url = null;
for (let i = 0; i < 60 && !url; i++) {
  try { url = (await (await fetch(`http://127.0.0.1:${DBG}/json`)).json()).find((t) => t.type === "page")?.webSocketDebuggerUrl; } catch {}
  if (!url) await sleep(200);
}
const ws = new WebSocket(url);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
const errors = [];
const reqs = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) pending.get(d.id)(d);
  if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails?.exception?.description || d.params.exceptionDetails?.text);
  if (d.method === "Network.requestWillBeSent") reqs.push({ url: d.params.request.url, body: d.params.request.postData || "" });
};
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
  return r.result?.result?.value;
};
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr).catch(() => false)) return true;
  return false;
};
const stt = (text) => fetch(`http://127.0.0.1:${PORT}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) }).catch(() => {});
const sends = () => reqs.filter((r) => /\/send$/.test(r.url.split("?")[0])).map((r) => { try { return JSON.parse(r.body).text; } catch { return null; } });

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Network.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await waitFor("!!window.__fv && !!__fv.state", 15000);
await ev(`(()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click(); return !!b})()`);
await sleep(1500);
await ev(`(()=>{ window.__chimes=[]; const f=__fv.cues.chime.bind(__fv.cues); __fv.cues.chime=(n,o)=>{__chimes.push(n); return f(n,o)}; return true })()`);

const muted = () => ev(`__fv.state.talkMuted`);
const boxes = () => ev(`(() => { const f = (id) => { const r = document.getElementById(id).getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; };
  return { mic: f("micBtn"), mute: f("muteBtn"), row: f("muteBtn").w ? (() => { const r = document.querySelector(".mic-row").getBoundingClientRect(); return { x: Math.round(r.left), w: Math.round(r.width) }; })() : null }; })()`);
const touch = (type, x, y) => cdp("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" || type === "touchCancel" ? [] : [{ x, y }] });
const muteCenter = async () => { const b = (await boxes()).mute; return { x: b.x + b.w / 2, y: b.y + b.h / 2 }; };
const chimes = () => ev(`window.__chimes.slice()`);
const clearChimes = () => ev(`(window.__chimes.length = 0, true)`);
const settle = () => sleep(1100); // past CLICK_AFTER_PRESS_MS
const muteNow = async () => {
  if (!(await muted())) await ev(`(document.getElementById('muteBtn').click(), true)`);
  await waitFor(`__fv.state.talkMuted && !__fv.state.hold`, 4000);
  await sleep(300);
};
// Start from Waiting for Hey (a tap on the mic), unmuted.
if (await muted()) await ev(`(document.getElementById('muteBtn').click(), true)`);
await sleep(300);
{
  const c = await ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await touch("touchStart", c.x, c.y);
  await sleep(80);
  await touch("touchEnd");
}
await waitFor("__fv.state.micOn && __fv.state.standby", 10000);
await sleep(800);
await ev("(__fv.queue.flush?.(), __fv.stopPlayback?.(), true)");
const before = await boxes();
check("unmuted: the mic button and the mute button side by side", before.mic.w > 150 && before.mute.w > 60 && before.mute.x > before.mic.x + before.mic.w - 1, JSON.stringify(before));
const micCenter = async () => { const b = (await boxes()).mic; return { x: b.x + b.w / 2, y: b.y + b.h / 2 }; };
const holdGone = () => ev(`!__fv.state.hold || __fv.state.hold.released`);
const waitSend = async (n0) => { for (let i = 0; i < 100 && sends().length === n0; i++) await sleep(150); }; // generous: the Mac is shared

// 1. Muted: both buttons stay.
await muteNow();
const m1 = await boxes();
check("muted: the talk button stays, visible, where it was", (await ev(`getComputedStyle(document.getElementById('micBtn')).visibility`)) === "visible"
  && m1.mic.w === before.mic.w && m1.mic.x === before.mic.x, JSON.stringify(m1));
check("muted: the mute button stays to its right", m1.mute.x > m1.mic.x + m1.mic.w - 1 && m1.mute.w > 60, JSON.stringify(m1));
await settle();

// 2. The talk button held under the buildup: nothing.
await clearChimes();
let n0 = sends().length;
let p = await micCenter();
await touch("touchStart", p.x, p.y);
await sleep(500);
await touch("touchEnd");
await sleep(600);
check("talk held 0.5 s: still muted, no talk, nothing sent", (await muted()) === true && (await holdGone()) && sends().length === n0);
await settle();

// 3. Held past the buildup: talks, stays muted, sends at the release.
await stt("Hello while muted");
n0 = sends().length;
p = await micCenter();
await touch("touchStart", p.x, p.y);
await sleep(HOLD + 300);
await waitFor(`!!__fv.state.hold?.confirmed`, 8000);
check("held past 1 s: the mic's own hold, confirmed", await ev(`!!__fv.state.hold && !__fv.state.hold.released && !!__fv.state.hold.confirmed`));
check("held past 1 s: still muted", (await muted()) === true);
check("held past 1 s: no sounds in mute (every cue is hushed)", (await ev(`__fv.cues.hushed()`)) === true, JSON.stringify(await chimes()));
await sleep(900);
await touch("touchEnd");
await waitSend(n0);
check("released: sent once, his words", sends().length === n0 + 1 && /while muted/.test(sends().at(-1) || ""), JSON.stringify(sends().slice(n0)));
await sleep(500);
check("released: still muted, the hold is over", (await muted()) === true && (await holdGone()));
await sleep(3000);
await settle();

// 4. Held past the buildup, slid up: cancelled.
await stt("This one is cancelled");
n0 = sends().length;
p = await micCenter();
await touch("touchStart", p.x, p.y);
await sleep(HOLD + 300);
await waitFor(`!!__fv.state.hold?.confirmed`, 8000);
for (let i = 1; i <= 8; i++) { await touch("touchMove", p.x, p.y - i * 20); await sleep(30); }
await sleep(200);
const armed = await ev(`__fv.state.hold?.gesture`);
check("held on, slid up: cancel armed", armed === "cancel", String(armed));
await touch("touchEnd");
await sleep(2500);
check("slid up and let go: nothing sent, still muted", sends().length === n0 && (await muted()) === true, JSON.stringify(sends().slice(n0)));
await settle();

// 5. A Bluetooth talk button in mute: the same buildup, talk, still muted.
check("button: a short press takes the press", (await ev(`__fv.mutedButtonDown("d1|ptt")`)) === true);
await sleep(400);
await ev(`(__fv.mutedButtonUp("d1|ptt"), true)`);
await sleep(600);
check("button: a short press in mute does nothing (still muted, no talk)", (await muted()) === true && (await holdGone()));
await stt("Hello from the button");
n0 = sends().length;
check("button: held, the press is the muted talk's", (await ev(`__fv.mutedButtonDown("d1|ptt")`)) === true);
await sleep(HOLD + 300);
await waitFor(`!!__fv.state.hold?.confirmed`, 8000);
check("button: held past 1 s, it talks and stays muted", (await ev(`!!__fv.state.hold?.confirmed && !__fv.state.hold.released`)) && (await muted()) === true);
await sleep(900);
await ev(`(__fv.mutedButtonUp("d1|ptt"), true)`);
await waitSend(n0);
check("button: released, sent once", sends().length === n0 + 1 && /the button/.test(sends().at(-1) || ""), JSON.stringify(sends().slice(n0)));
await sleep(500);
check("button: still muted after the release", (await muted()) === true && (await holdGone()));
await sleep(3000);
await settle();

// 6. A hold that mutes, held on: mutes only.
if (await muted()) await ev(`(document.getElementById('muteBtn').click(), true)`);
await waitFor("!__fv.state.talkMuted", 8000);
await settle();
p = await muteCenter();
await touch("touchStart", p.x, p.y);
await sleep(MUTE_HOLD + 1000);
check("a hold that mutes, held on: muted, no talk", (await muted()) === true && (await ev(`!__fv.state.hold`)));
await touch("touchEnd");
await sleep(300);
check("still muted after the release", (await muted()) === true);
await settle();

// 7. The mic held when something else mutes (a voice command, the Mac's menu bar): the lift
// never unmutes.
await ev(`(document.getElementById('muteBtn').click(), true)`);
await waitFor("!__fv.state.talkMuted && __fv.state.micOn", 8000);
await settle();
const mc = await micCenter();
await touch("touchStart", mc.x, mc.y);
await waitFor(`!!__fv.state.hold?.confirmed`, 8000);
await ev(`(document.getElementById('muteBtn').click(), true)`);
check("7: muted while the mic is held", (await muted()) === true);
await sleep(300);
await touch("touchEnd");
await sleep(800);
check("7: the finger's lift does not unmute", (await muted()) === true);
await settle();

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
