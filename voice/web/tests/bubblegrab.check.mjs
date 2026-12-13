// Headless check: the expanded dictation card can be grabbed anywhere on it (Casey, 2026-11-25:
// "When you are holding with the Bluetooth button and with the new text that starts getting
// added to the actual button, it expands the size of the display button on the screen. It
// currently limits your ability to grab and drag within the dimensions of the original size of
// the button... make it so that you can actually grab up to and including the expanded size").
// On the real app.js in mock mode, iPhone 16 Pro Max size (440 x 956), touch:
//  - a Bluetooth button's hold, words in the card: a finger on the button takes the gestures
//    (baseline, unchanged); a finger on the card's far top edge, outside the button's own
//    rectangle, takes them the same way: drag up arms cancel, the lift cancels (nothing sent,
//    the cancel cue, the button's release ends nothing more); drag down puts the words in the field
//  - a finger just outside the card (above it, beside it) does nothing to the hold
//  - setting off: no card, a finger where the card would be does nothing; the button still takes
//  - a finger's own hold: the card stays touch-through (the other thumb scrolls the transcript)
//  - no hold: the card takes no touch; its text is never selectable (as before)
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/bubblegrab.check.mjs            (needs Chrome and node 22)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const W = 440, H = 956;
const PORT = await freePort();
const DBG = await freePort();
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("bg")}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
  `--window-size=${W},${H}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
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
const touch = (type, x, y) => cdp("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Network.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 3, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}` });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await waitFor("!!window.__fv", 15000);
await ev(`(()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false' && /Sketch2CNC/.test(b.textContent)) || [...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click(); return !!b})()`);
await sleep(1500);
await ev(`(()=>{ window.__chimes=[]; const f=__fv.cues.chime.bind(__fv.cues); __fv.cues.chime=(n,o)=>{__chimes.push(n); return f(n,o)}; return true })()`);
await ev("(__fv.voiceOn('test'), true)");
await waitFor("__fv.state.micOn", 10000);
await ev("(__fv.stopPlayback?.(), true)");
await sleep(1200);

const LONG = "Okay so here is the plan for today. First check the board status and tell me which tests failed. " +
  "Then look at the power rail on the second revision, the one that kept browning out last week when the motor started. " +
  "After that draft a note to Theo about the order, and keep it short because he reads on his phone.";

const geo = () => ev(`(() => {
  const c = document.getElementById("micCard"), m = document.getElementById("micBtn");
  const cr = c.getBoundingClientRect(), mr = m.getBoundingClientRect();
  return { show: c.classList.contains("show") && getComputedStyle(c).visibility === "visible", mode: c.dataset.mode,
    pe: getComputedStyle(c).pointerEvents, sel: getComputedStyle(c.firstElementChild).userSelect,
    card: { top: cr.top, bottom: cr.bottom, left: cr.left, right: cr.right, height: cr.height },
    mic: { top: mr.top, bottom: mr.bottom, left: mr.left, right: mr.right },
    gesture: m.dataset.gesture, label: document.getElementById("micLabel").textContent };
})()`);
const fingersOnHold = () => ev(`(() => { const s = window.__fvHoldPointers(); if (!s) return -1; let n = 0; for (const p of s.pts.values()) if (p.x != null) n++; return n; })()`);
const holdLive = () => ev("Boolean(__fv.state.hold && !__fv.state.hold.released)");
const hit = (x, y) => ev(`(() => { const e = document.elementFromPoint(${x}, ${y}); return { card: document.getElementById("micCard").contains(e), mic: document.getElementById("micBtn").contains(e) }; })()`);
const drag = async (x, y, dx, dy, steps = 6) => {
  await touch("touchStart", x, y);
  await sleep(120);
  for (let i = 1; i <= steps; i++) { await touch("touchMove", x + (dx * i) / steps, y + (dy * i) / steps); await sleep(30); }
  await sleep(150);
};
const reset = async () => {
  await ev("document.getElementById('typeInput').value=''; document.activeElement?.blur?.(); window.__chimes.length=0; true");
  await ev("(__fv.stopPlayback?.(), true)");
  await sleep(400);
};
const buttonHold = async (words) => {
  await stt(words);
  await ev("(__fv.buttonTalkBegin(), true)");
  await waitFor("__fv.state.hold?.confirmed && !!__fv.state.partial", 3000);
  await ev(`__fv.livePartial(${JSON.stringify(LONG)})`);
  await sleep(300);
};
const setPref = (on) => ev(`(()=>{ const t=document.getElementById('dictInButtonToggle'); if (t.checked !== ${on}) t.click(); return true })()`);

await setPref(true);
await reset();

// ---- no hold: the card takes no touch ----
let g = await geo();
check("no hold: the card is hidden and takes no touch", !g.show && g.pe === "none", JSON.stringify(g));

// ---- baseline: a Bluetooth button's hold, a finger on the button's own rectangle ----
await buttonHold("Baseline from the button never sent");
g = await geo();
check("button hold: the card shows tall above the button", g.show && g.mode === "button" && g.card.height > 80, JSON.stringify(g));
check("button hold: the card's text is not selectable (as before)", g.sel === "none", JSON.stringify(g));
let s0 = sends().length;
const mc = { x: (g.mic.left + g.mic.right) / 2, y: (g.mic.top + g.mic.bottom) / 2 };
await drag(mc.x, mc.y, 0, -95);
let g1 = await geo();
check("baseline (on the button): the finger takes the hold, drag up arms cancel", (await fingersOnHold()) === 1 && g1.gesture === "cancel" && g1.label === "Release to cancel", JSON.stringify(g1));
const baseLift = g.mic.top - g1.mic.top;
await touch("touchEnd");
await sleep(600);
await ev("(__fv.buttonTalkEnd('send'), true)");
await sleep(3000);
check("baseline: the lift cancels, nothing sent, the cancel cue", sends().length === s0 && (await ev("window.__chimes.includes('cancel')")) && !(await holdLive()), JSON.stringify({ sent: sends().slice(s0), chimes: await ev("window.__chimes") }));

// ---- the card's far top edge, outside the button's own rectangle: drag up, cancel ----
await reset();
await buttonHold("Grabbed by the card never sent");
g = await geo();
const far = { x: g.card.left + 24, y: g.card.top + 2 }; // the top edge, just past the 20 px rounded corner (outside the curve is not the card)
const inMicRect = far.x >= g.mic.left && far.x <= g.mic.right && far.y >= g.mic.top && far.y <= g.mic.bottom;
check("the card's top edge is outside the button's own rectangle", !inMicRect && far.y < g.mic.top - 60, JSON.stringify({ far, mic: g.mic, card: g.card }));
const h1 = await hit(far.x, far.y);
check("the card's top edge hits the card (it takes the touch)", h1.card, JSON.stringify(h1));
s0 = sends().length;
await touch("touchStart", far.x, far.y);
await sleep(150);
check("a finger on the card's top edge takes the hold like the button", (await fingersOnHold()) === 1 && (await holdLive()) && (await geo()).gesture === "", JSON.stringify(await geo()));
for (let i = 1; i <= 6; i++) { await touch("touchMove", far.x, far.y - (95 * i) / 6); await sleep(30); }
await sleep(150);
g1 = await geo();
check("drag up from the card: cancel armed, same hint", g1.gesture === "cancel" && g1.label === "Release to cancel", JSON.stringify(g1));
check("drag up from the card: the frame lifts with the finger, same distance as from the button", Math.abs((g.mic.top - g1.mic.top) - baseLift) <= 2 && baseLift > 60, JSON.stringify({ from: g.mic.top - g1.mic.top, baseLift }));
await touch("touchEnd");
await sleep(600);
await ev("(__fv.buttonTalkEnd('send'), true)");
await sleep(3000);
check("drag up from the card: the lift cancels, nothing sent, the cancel cue", sends().length === s0 && (await ev("window.__chimes.includes('cancel')")) && !(await holdLive()), JSON.stringify({ sent: sends().slice(s0), chimes: await ev("window.__chimes") }));
check("after: the card gone, takes no touch", !(await geo()).show && (await geo()).pe === "none");

// ---- the card's far top edge: drag down, to text ----
await reset();
await buttonHold("Card words to the field");
g = await geo();
s0 = sends().length;
await drag(g.card.right - 24, g.card.top + 2, 0, 90);
g1 = await geo();
check("drag down from the card: to text armed", g1.gesture === "text" && g1.label === "Release for text", JSON.stringify(g1));
await touch("touchEnd");
await sleep(600);
await ev("(__fv.buttonTalkEnd('send'), true)");
await sleep(2500);
check("drag down from the card: the words in the field, not sent", sends().length === s0 && (await ev("document.getElementById('typeInput').value")) === "Card words to the field",
  JSON.stringify({ sent: sends().slice(s0), field: await ev("document.getElementById('typeInput').value") }));

// ---- just outside the card: nothing ----
await reset();
await buttonHold("Outside touches change nothing");
g = await geo();
s0 = sends().length;
const above = { x: g.card.left + 6, y: g.card.top - 6 };
const h2 = await hit(above.x, above.y);
check("just above the card: not the card, not the button", !h2.card && !h2.mic, JSON.stringify(h2));
await drag(above.x, above.y, 0, -95);
g1 = await geo();
check("a finger just above the card: no take, nothing armed, the hold goes on", (await fingersOnHold()) === 0 && g1.gesture === "" && (await holdLive()), JSON.stringify(g1));
await touch("touchEnd");
await sleep(300);
if (g.card.right + 8 < W) {
  const beside = { x: g.card.right + 6, y: g.card.top + 20 };
  const h3 = await hit(beside.x, beside.y);
  await drag(beside.x, beside.y, 0, -95);
  g1 = await geo();
  check("a finger just beside the card: no take, nothing armed", !h3.card && !h3.mic && (await fingersOnHold()) === 0 && g1.gesture === "" && (await holdLive()), JSON.stringify({ h3, g1 }));
  await touch("touchEnd");
  await sleep(300);
}
await ev("(__fv.buttonTalkEnd('send'), true)");
await sleep(3500);
check("outside touches: the button's release still sends once", sends().length === s0 + 1, JSON.stringify(sends().slice(s0)));

// ---- a finger's own hold: the card stays touch-through ----
await reset();
await stt("A finger hold never sent");
const c0 = await ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
await touch("touchStart", c0.x, c0.y);
await waitFor("__fv.state.hold?.confirmed && !!__fv.state.partial", 3000);
await ev(`__fv.livePartial(${JSON.stringify(LONG)})`);
await sleep(300);
g = await geo();
check("a finger's hold: the card shows, touch-through (the other thumb scrolls beneath)", g.show && g.mode === "finger" && g.pe === "none" && !(await hit(g.card.left + 24, g.card.top + 2)).card, JSON.stringify(g));
s0 = sends().length;
for (let i = 1; i <= 6; i++) { await touch("touchMove", c0.x, c0.y - (95 * i) / 6); await sleep(30); }
await sleep(150);
check("a finger's hold: drag up still arms cancel (unchanged)", (await geo()).gesture === "cancel");
await touch("touchEnd");
await sleep(2500);
check("a finger's hold: the lift cancels, nothing sent", sends().length === s0 && !(await holdLive()), JSON.stringify(sends().slice(s0)));

// ---- setting off: no card, nothing where it would be; the button still takes ----
await reset();
await setPref(false);
await buttonHold("Setting off from the button");
g = await geo();
check("setting off: no card on a button's hold", !g.show && g.pe === "none", JSON.stringify(g));
s0 = sends().length;
await drag(far.x, far.y, 0, -95);
check("setting off: a finger where the card would be does nothing", (await fingersOnHold()) === 0 && (await geo()).gesture === "" && (await holdLive()));
await touch("touchEnd");
await sleep(300);
await touch("touchStart", mc.x, mc.y);
await sleep(150);
check("setting off: a finger on the button still takes the hold (unchanged)", (await fingersOnHold()) === 1);
await touch("touchEnd"); // a plain lift: the button still holds the talk
await sleep(300);
await ev("(__fv.buttonTalkEnd('send'), true)");
await sleep(3500);
check("setting off: the button's release sends once", sends().length === s0 + 1, JSON.stringify(sends().slice(s0)));
await setPref(true);

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
