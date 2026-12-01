// Headless check: dictation in the button (dictcard.js). Swiping up to cancel or down to move the
// words into text tempts a drag on the text box itself, so the live words go into the button.
// On the real app.js in mock mode, iPhone 16 Pro Max size (440 x 956), touch:
//  - holding: the live words show in a card joined to the top of the talk button (same width,
//    same border colour), above the finger; the grey transcript line is hidden meanwhile
//  - five lines or more: the card stops growing (about five lines) and the oldest lines fade
//  - drag up: the whole frame lifts with the finger, cancel armed past 60 px as before; release:
//    nothing sent, the cancel cue
//  - drag down: the frame moves toward the text field, "to text" armed as before; release: the
//    words in the field, unsent
//  - a plain release: sent once, the card gone, the frame back in place
//  - a Bluetooth button's hold (no finger): the words in the card too, centred
//  - setting off ("Show dictation in the button"): no card, the grey line in the transcript
//  - the level meter (the recording indicator) stays visible above nothing: the card never covers it
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/dictcard.check.mjs            (needs Chrome and node 22)
//   SHOTS=<dir> node web/tests/dictcard.check.mjs (also saves screenshots of each state)
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = process.env.SHOTS || "";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "dc-"))}`,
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
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(r.result.data, "base64"));
};

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Network.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 3, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}` });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await waitFor("!!window.__fv", 15000);
await ev(`(()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false' && /DesignBot/.test(b.textContent)) || [...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click(); return !!b})()`);
await sleep(1500);
await ev(`(()=>{ window.__chimes=[]; const f=__fv.cues.chime.bind(__fv.cues); __fv.cues.chime=(n,o)=>{__chimes.push(n); return f(n,o)}; return true })()`);
await ev("(__fv.voiceOn('test'), true)");
await waitFor("__fv.state.micOn", 10000);
await ev("(__fv.stopPlayback?.(), true)");
await sleep(1200);

const ONE = "Can you check the bake list for me";
const LONG = "Okay so here is the plan for today. First check the bake list and tell me which trays came up short. " +
  "Then look at the oven schedule for the second batch, the one that kept running late last week when the rye went in. " +
  "After that draft a note to Sam about the spring issue, and keep it short because he reads on his phone. " +
  "Finally remind me to post the reading room hours tomorrow morning before ten for the library.";

// Geometry of the card, the button and the grey line, as drawn now.
const geo = () => ev(`(() => {
  const c = document.getElementById("micCard"), m = document.getElementById("micBtn"), t = c.querySelector(".mic-card-text");
  const cr = c.getBoundingClientRect(), mr = m.getBoundingClientRect(), meter = document.getElementById("micMeter").getBoundingClientRect();
  const cs = getComputedStyle(c), ms = getComputedStyle(m), line = document.getElementById("partialLine");
  return { show: c.classList.contains("show") && cs.visibility === "visible", mode: c.dataset.mode, text: t.textContent,
    card: { top: cr.top, bottom: cr.bottom, left: cr.left, width: cr.width, height: cr.height }, mic: { top: mr.top, bottom: mr.bottom, left: mr.left, width: mr.width },
    meterTop: meter.top, textH: t.clientHeight, innerH: t.firstElementChild.offsetHeight, lh: parseFloat(getComputedStyle(t).lineHeight), clipped: c.classList.contains("clipped"),
    sameBorder: cs.borderLeftColor === ms.borderLeftColor, sameFill: cs.backgroundColor === ms.backgroundColor,
    align: getComputedStyle(t).textAlign, lineShown: Boolean(line && getComputedStyle(line).display !== "none"), lineExists: Boolean(line),
    gesture: m.dataset.gesture, label: document.getElementById("micLabel").textContent, scrollY: document.scrollingElement.scrollTop, bodyScroll: document.body.scrollTop };
})()`);
const center = () => ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
let at = null;
const press = async () => { at = await center(); await touch("touchStart", at.x, at.y); await waitFor("__fv.state.hold?.confirmed && !!__fv.state.partial", 3000); };
const move = async (dx, dy, steps = 6) => { for (let i = 1; i <= steps; i++) { await touch("touchMove", at.x + (dx * i) / steps, at.y + (dy * i) / steps); await sleep(30); } await sleep(120); }; // pointer moves are aligned to frames
const release = () => touch("touchEnd");
const say = async (text) => { await ev(`__fv.livePartial(${JSON.stringify(text)})`); await sleep(250); };
const log = () => ev("(window.__clogData || []).slice(-14).map((e) => JSON.stringify(e).slice(0, 160))");
const reset = async () => { await ev("document.getElementById('typeInput').value=''; document.activeElement?.blur?.(); window.__chimes.length=0; true"); await sleep(300); };

// ---- setting off: the old grey line (screenshot a) ----
await ev("(()=>{ const t=document.getElementById('dictInButtonToggle'); if (t.checked) t.click(); return true })()");
check("setting off: stored as false", (await ev("localStorage.getItem('fleetvoice.dictInButton')")) === "false");
await stt(ONE);
await press();
await say(ONE);
let g = await geo();
await shot("a-old-layout-mid-dictation");
check("setting off: no card, the grey line in the transcript", !g.show && g.lineShown && !(await ev("document.getElementById('micBtn').dataset.carded === 'true'")), JSON.stringify(g));
let s0 = sends().length;
await release();
await sleep(3000);
check("setting off: a plain release still sends once", sends().length === s0 + 1, JSON.stringify(sends().slice(s0)));
await sleep(3000);
await ev("(__fv.stopPlayback?.(), true)");

// ---- setting on (the default): the card ----
await ev("(()=>{ const t=document.getElementById('dictInButtonToggle'); if (!t.checked) t.click(); return true })()");
check("setting on: stored as true", (await ev("localStorage.getItem('fleetvoice.dictInButton')")) === "true");
await reset();
await stt(ONE);
await press();
g = await geo();
check("held, no words yet: the card shows a placeholder", g.show && /Listening/.test(g.text), JSON.stringify(g));
await say(ONE);
g = await geo();
await shot("b-new-layout-one-line");
check("held: the words show in the card", g.show && g.mode === "finger" && g.text === ONE, JSON.stringify(g));
check("held: the grey transcript line is hidden meanwhile", g.lineExists && !g.lineShown, JSON.stringify(g));
check("one frame: the card sits on the button's top edge, same left and width", Math.abs(g.card.bottom - g.mic.top) <= 1 && Math.abs(g.card.left - g.mic.left) <= 1 && Math.abs(g.card.width - g.mic.width) <= 1, JSON.stringify(g));
check("one frame: the same border colour and fill as the button", g.sameBorder && g.sameFill, JSON.stringify(g));
check("the words sit above the finger", g.card.bottom <= at.y, JSON.stringify({ card: g.card, finger: at }));
check("a short message: no fade", !g.clipped && g.innerH <= g.textH + 1, JSON.stringify(g));
check("the level meter stays visible (in the button, below the card)", g.meterTop >= g.card.bottom - 1, JSON.stringify(g));
await say(LONG);
g = await geo();
await shot("c-new-layout-five-plus-lines");
check("many lines: the card stops at about five lines, the oldest fade", g.textH <= Math.ceil(5 * g.lh) + 1 && g.innerH > g.textH && g.clipped, JSON.stringify(g));
check("many lines: the card stays on screen, under 40 percent of it", g.card.top > 0 && g.card.height < 0.4 * H + 30, JSON.stringify(g));
check("the page never scrolls as the card grows", g.scrollY === 0 && g.bodyScroll === 0, JSON.stringify(g));

// ---- plain release: sent once, the card gone ----
await stt("Okay so here is the plan for today"); // not the words sent above (a duplicate is blocked)
s0 = sends().length;
await release();
await sleep(400);
g = await geo();
check("released: the card goes at once, the frame back in place", !g.show && Math.abs(g.mic.top - (at.y - (g.mic.bottom - g.mic.top) / 2)) <= 2, JSON.stringify({ g, at }));
await sleep(3000);
check("plain release: sent once (unchanged)", sends().length === s0 + 1, JSON.stringify({ sent: sends().slice(s0), log: await log() }));
await sleep(3000);
await ev("(__fv.stopPlayback?.(), true)");

// ---- drag up: cancel ----
await reset();
await stt("This must never be sent");
await press();
await say("This must never be sent");
const before = await geo();
await move(0, -40, 3);
g = await geo();
check("drag up 40 px (under the threshold): the frame follows, nothing armed", Math.abs(g.mic.top - (before.mic.top - 40)) <= 2 && Math.abs(g.card.bottom - g.mic.top) <= 1 && g.gesture === "", JSON.stringify({ before: before.mic, now: g.mic, gesture: g.gesture }));
await move(0, -95);
g = await geo();
await shot("d-mid-drag-up-cancel");
check("drag up 95 px: the frame lifted with the finger, card joined", g.mic.top < before.mic.top - 80 && Math.abs(g.card.bottom - g.mic.top) <= 1, JSON.stringify({ before: before.mic, now: g.mic, card: g.card }));
check("drag up: cancel armed with the cancel hint and colour", g.gesture === "cancel" && g.label === "Release to cancel" && g.sameBorder, JSON.stringify(g));
s0 = sends().length;
await release();
await sleep(2500);
check("drag up release: nothing sent, the cancel cue (unchanged)", sends().length === s0 && (await ev("window.__chimes.includes('cancel')")), JSON.stringify({ sent: sends().slice(s0), chimes: await ev("window.__chimes") }));
g = await geo();
check("after the cancel: no card, the frame back", !g.show && Math.abs(g.mic.top - before.mic.top) <= 2, JSON.stringify(g));

// ---- drag down: to text ----
await reset();
await stt("Put this in the field");
await press();
await say("Put this in the field");
const b2 = await geo();
await move(0, 90);
g = await geo();
await shot("e-mid-drag-down-to-text");
const form = await ev("(() => { const r = document.getElementById('typeForm').getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; })()");
check("drag down: the frame moved toward the text field, never past its bottom", g.mic.top > b2.mic.top + 30 && g.mic.bottom <= form.bottom + 1, JSON.stringify({ before: b2.mic, now: g.mic, form }));
const dropT = await ev("document.getElementById('typeForm').classList.contains('drop-target')");
check("drag down: to text armed with its hint (unchanged)", g.gesture === "text" && g.label === "Release for text" && dropT, JSON.stringify({ g, dropT }));
check("drag down: the button draws over the text field (not under it)", await ev(`(() => { const m = document.getElementById("micBtn").getBoundingClientRect(); const x = m.left + m.width / 2, y = m.bottom - 6; return document.getElementById("micBtn").contains(document.elementFromPoint(x, y)); })()`));
s0 = sends().length;
await release();
await sleep(2500);
check("drag down release: the words in the text field, not sent (unchanged)", sends().length === s0 && (await ev("document.getElementById('typeInput').value")) === "Put this in the field",
  JSON.stringify({ sent: sends().slice(s0), field: await ev("document.getElementById('typeInput').value"), log: await log() }));
check("the field's words stay selectable", (await ev("getComputedStyle(document.getElementById('typeInput')).userSelect")) !== "none");

// ---- a Bluetooth button's hold: no finger, centred ----
await reset();
await stt("From the ring button");
await ev("(__fv.buttonTalkBegin(), true)");
await waitFor("__fv.state.hold?.confirmed && !!__fv.state.partial", 3000);
await say("From the ring button");
g = await geo();
await shot("f-bluetooth-button-hold");
check("a button's hold: the words in the card, centred, the frame still", g.show && g.mode === "button" && g.text === "From the ring button" && g.align === "center" && Math.abs(g.card.bottom - g.mic.top) <= 1, JSON.stringify(g));
// The press flash (scale 0.97 + brighten) runs while the card shows on a button's hold: carded, it is
// skipped, so the button never shrinks inside the card's width or turns brighter than the card.
await ev("(document.getElementById('micBtn').classList.add('pressed'), true)");
const pg = await geo();
const pf = await ev("(() => { const cs = getComputedStyle(document.getElementById('micBtn')); return { transform: cs.transform, filter: cs.filter }; })()");
check("a press flash while carded: one shape (same width, joined, no scale, no brighten)",
  Math.abs(pg.card.width - pg.mic.width) <= 1 && Math.abs(pg.card.left - pg.mic.left) <= 1 && Math.abs(pg.card.bottom - pg.mic.top) <= 1 && pf.transform === "none" && pf.filter === "none",
  JSON.stringify({ card: pg.card, mic: pg.mic, pf }));
s0 = sends().length;
await ev("(__fv.buttonTalkEnd('send'), true)");
await sleep(3500);
check("a button's hold released: sent once, the card gone", sends().length === s0 + 1 && !(await geo()).show, JSON.stringify(sends().slice(s0)));

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
