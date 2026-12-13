// Headless check: muted, the mic and mute buttons are one surface (mutehold.js; Casey 2026-11-23:
// "it merges into one single button with the mic button ... one big surface to press and hold to
// unmute, and ... if you press and hold to unmute and then keep holding past the unmute, it should
// be listening"). Real touch input through CDP at phone width, fake media devices, mock bridge:
//   1  muted: no mic button, the red mute button is the whole row
//   2  a hold shorter than 1 s does nothing (still muted, the hint shows, no talk)
//   3  a hold to 1 s, let go within the grace: unmuted only (no listening sound, nothing sent),
//      and the row is back exactly as it was before muting
//   4  held on past 1 s + the grace: the listening sound, the mic button shows Holding; the
//      release sends what was said, once
//   5  held on and slid up: cancelled as on the mic (nothing sent, the cancel cue)
//   6  a hold that MUTES, held on: mutes only (no talk)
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
const HOLD = 1000; // MUTE_HOLD_MS
const GRACE = 300; // MUTE_TALK_GRACE_MS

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

// 1. Muted: one surface.
await muteNow();
const m1 = await boxes();
check("muted: no mic button (unseen, and a touch where it was lands on the mute button)",
  (await ev(`getComputedStyle(document.getElementById('micBtn')).visibility`)) === "hidden"
  && (await ev(`(() => { const r = document.getElementById('micBtn').getBoundingClientRect(); const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return document.getElementById('muteBtn').contains(el); })()`)));
check("muted: the mute button is the whole row", Math.abs(m1.mute.w - m1.row.w) <= 1 && m1.mute.x === m1.row.x, JSON.stringify(m1));
check("muted: same height and place as before (nothing moves)", m1.mute.h === before.mute.h && m1.mute.y === before.mute.y, JSON.stringify([m1.mute, before.mute]));
check("muted: it reads as muted (red, the muted words, the hint)",
  (await ev(`getComputedStyle(document.getElementById('muteBtn')).backgroundColor`)) === "rgb(179, 38, 43)"
  && (await ev(`document.getElementById('muteLabel').textContent`)) === "Muted: mic and voice off"
  && (await ev(`document.querySelector('#muteBtn .mute-sub').textContent`)) === "Hold to unmute");
await settle();

// 2. A hold shorter than 1 s does nothing.
await clearChimes();
let p = await muteCenter();
await touch("touchStart", p.x, p.y);
await sleep(600);
await touch("touchEnd");
await sleep(500);
check("held 0.6 s: still muted", (await muted()) === true);
check("held 0.6 s: no talk, no listening sound", (await ev(`!__fv.state.hold`)) && !(await chimes()).includes("listen_start"), JSON.stringify(await chimes()));
check("held 0.6 s: the hint is emphasised", (await ev(`document.getElementById('muteBtn').dataset.hint`)) === "true");
await settle();

// 3. Held to 1 s, let go within the grace: unmuted only.
await clearChimes();
let n0 = sends().length;
p = await muteCenter();
await touch("touchStart", p.x, p.y);
await sleep(HOLD + 120);
check("held 1 s: unmuted while still down", (await muted()) === false);
await touch("touchEnd");
await sleep(GRACE + 700);
check("let go within the grace: unmuted only, no talk", (await muted()) === false && (await ev(`!__fv.state.hold || __fv.state.hold.released`)));
check("let go within the grace: no listening sound, nothing sent", !(await chimes()).includes("listen_start") && sends().length === n0, JSON.stringify(await chimes()));
await waitFor("__fv.state.micOn && __fv.state.standby", 8000);
await sleep(300);
const after = await boxes();
check("unmuted: the row is exactly as before muting", JSON.stringify(after) === JSON.stringify(before), JSON.stringify([before, after]));
await settle();

// 4. Held on past the grace: listening, and the release sends.
await muteNow();
await settle();
await clearChimes();
await stt("Hello from the mute button");
n0 = sends().length;
p = await muteCenter();
await touch("touchStart", p.x, p.y);
await sleep(HOLD + GRACE + 600);
// The browser's mic may still be coming up from the unmute (a loaded Mac): the talk starts when it is.
await waitFor(`!!__fv.state.hold?.confirmed`, 8000);
const mid =await ev(`({ hold: !!__fv.state.hold && !__fv.state.hold.released, confirmed: !!__fv.state.hold?.confirmed, label: document.getElementById('micLabel').textContent,
  micShown: getComputedStyle(document.getElementById('micBtn')).visibility === 'visible' })`);
check("held on: listening (the mic's own hold, confirmed)", mid.hold && mid.confirmed, JSON.stringify(mid));
check("held on: the listening sound, as a hold on the mic", (await chimes()).includes("listen_start"), JSON.stringify(await chimes()));
check("held on: the mic button is back and shows the hold", mid.micShown && mid.label === "Holding", JSON.stringify(mid));
check("held on: unmuted", (await muted()) === false);
await sleep(900);
await touch("touchEnd");
await waitFor(`${n0} < 999 && document.querySelectorAll('#transcript .msg.user').length > 0`, 3000);
for (let i = 0; i < 100 && sends().length === n0; i++) await sleep(150); // generous: the Mac is shared
if (sends().length === n0) console.log("   (no send; log tail)", JSON.stringify(await ev(`(window.__clogData || []).slice(-25).map((e) => e.ev + (e.why ? ':' + e.why : '') + (e.reason ? ':' + e.reason : ''))`)));
check("released: sent once, his words", sends().length === n0 + 1 && /mute button/.test(sends().at(-1) || ""), JSON.stringify(sends().slice(n0)));
await sleep(500);
check("released: the hold is over", await ev(`!__fv.state.hold || __fv.state.hold.released`));
await sleep(4000); // the reply plays out
await ev("(__fv.queue.flush?.(), __fv.stopPlayback?.(), true)");

// 5. Held on, then slid up: cancelled as on the mic.
await muteNow();
await settle();
await clearChimes();
await stt("This one is cancelled");
n0 = sends().length;
p = await muteCenter();
await touch("touchStart", p.x, p.y);
await sleep(HOLD + GRACE + 500);
await waitFor(`!!__fv.state.hold?.confirmed`, 8000);
for (let i = 1; i <= 8; i++) { await touch("touchMove", p.x, p.y - i * 20); await sleep(30); }
await sleep(200);
const armed = await ev(`__fv.state.hold?.gesture`);
check("held on, slid up: cancel armed (the mic's slides)", armed === "cancel", String(armed));
await touch("touchEnd");
await sleep(2500);
check("slid up and let go: nothing sent, the cancel cue", sends().length === n0 && (await chimes()).includes("cancel"), JSON.stringify([sends().slice(n0), await chimes()]));
await settle();

// 6. A hold that mutes, held on: mutes only.
if (await muted()) await ev(`(document.getElementById('muteBtn').click(), true)`);
await waitFor("!__fv.state.talkMuted && __fv.state.micOn", 8000);
await settle();
await clearChimes();
p = await muteCenter();
await touch("touchStart", p.x, p.y);
await sleep(HOLD + GRACE + 600);
check("a hold that mutes, held on: muted, no talk", (await muted()) === true && (await ev(`!__fv.state.hold`)) && !(await chimes()).includes("listen_start"), JSON.stringify(await chimes()));
await touch("touchEnd");
await sleep(300);
check("still muted after the release", (await muted()) === true);

await settle();

// 7. The mic held when something else mutes (a voice command, the Mac's menu bar): the mute
// button now covers the row under that finger, and its lift is never a click that unmutes.
await ev(`(document.getElementById('muteBtn').click(), true)`);
await waitFor("!__fv.state.talkMuted && __fv.state.micOn", 8000);
await settle();
const mc = await ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
await touch("touchStart", mc.x, mc.y);
await waitFor(`!!__fv.state.hold?.confirmed`, 8000);
await ev(`(document.getElementById('muteBtn').click(), true)`);
check("7: muted while the mic is held", (await muted()) === true);
await sleep(300);
await touch("touchEnd");
await sleep(800);
check("7: the finger's lift over the mute button does not unmute", (await muted()) === true);
await settle();

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
