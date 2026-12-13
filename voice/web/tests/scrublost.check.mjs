// Headless check (2026-12-10 11:22 AM, Casey: [the owner's words, omitted]
// and [the owner's words, omitted]
// ): a scrub whose pointerup and pointercancel iOS drops must still
// end. Here a capture listener on window swallows both, as iOS did at 11:16 AM that day; the
// touchend with no finger left is all the page gets. Then: the label goes, the app no longer
// thinks he scrubs, and over the next sentence changes the view never jumps up to the old
// scrubbed-to sentence (the bug: up to an older reply at each sentence end, then back down).
// Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/scrublost.check.mjs            (this checkout)
//   WEB=/path/to/voice/web node .../scrublost.check.mjs   (another checkout, to see it fail)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.env.WEB || join(dirname(fileURLToPath(import.meta.url)), "..");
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("sl")}`,
  "--mute-audio", "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await sleep(2500);

await ev(`(document.getElementById('rosterToggle').click(),0)`);
await sleep(500);
await ev(`document.querySelector('#sessionList button.session[data-sid]').click()`);
await sleep(1500);
const send = async (text) => {
  await ev(`(()=>{const i=document.getElementById('typeInput');i.value=${JSON.stringify(text)};document.getElementById('typeForm').requestSubmit();})()`);
};
const probe = `(()=>{const t=document.getElementById('transcript');const m=t.querySelector('mark.speaking');
  const b=t.getBoundingClientRect();const r=m&&m.getBoundingClientRect();
  return {top:t.scrollTop,sp:!!m,y:r?Math.round(r.top-b.top):null,h:Math.round(b.height),text:m?m.textContent.slice(0,24):null};})()`;

// Two long replies: the scrub happens on the first, the follow is watched on the second (as on
// his phone: scrubbed at 11:16 on an older reply, the jumps at 11:20 on a newer one).
await send("long reply please");
for (const t0 = Date.now(); Date.now() - t0 < 30000 && !(await ev(probe)).sp; ) await sleep(100);
await sleep(1200);

// His 11:16 AM drift (26 px left, 22 px down over a few seconds) without the hold first: since
// the hold-buzz-slide scrub (Casey, 2026-12-10 about 3:40 PM) it does nothing to playback.
const x0 = 120, y0 = 420;
{
  if (process.env.DEBUG) await ev(`(window.__pl = [], ['pointerdown','pointermove','pointerup','pointercancel','touchmove'].forEach((t) => addEventListener(t, (e) => __pl.push([t, Math.round(e.clientX ?? e.touches?.[0]?.clientX), Math.round(e.clientY ?? e.touches?.[0]?.clientY), Math.round(performance.now())]), true)), 0)`);
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y: y0 }] });
  // Quicker than the hold (his real drift took 3.4 s: that one rests long enough to arm, ticks,
  // and then, going more down than across, ends untouched; scrubhold.test.mjs).
  for (let s = 1; s <= 6; s++) await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 - (26 * s) / 6, y: y0 + (22 * s) / 6 }] });
  await sleep(400);
  const drift = await ev(`({ scrubbing: !!__fv.state.scrubbing, badge: (()=>{const b=document.getElementById('scrubBadge');return b&&!b.hidden?b.textContent:null;})(), paused: !!__fv.queue.paused, playing: __fv.queue.isActive })`);
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(300);
  if (process.env.DEBUG) console.log("    pointer log", JSON.stringify(await ev(`__pl`)), JSON.stringify(await ev(`(window.__clogData || []).filter((x) => /scrub/.test(x.ev))`)));
  check("a drift without the hold starts no scrub and never pauses", !drift.scrubbing && !drift.badge && !drift.paused && drift.playing, JSON.stringify(drift));
}

// The hold set to 0 (setting scrubHoldMs; Casey, 2026-12-10 about 4:00 PM: [the owner's words, omitted]
// ): a clear quick swipe scrubs at once, and the page does not take it for a scroll.
{
  await ev(`(localStorage.setItem('fleetvoice.scrubHoldMs', '0'), 0)`);
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y: y0 }] });
  for (let s = 1; s <= 8; s++) await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 + 8 * s, y: y0 + (s % 2) }] });
  const swipe = await ev(`({ scrubbing: !!__fv.state.scrubbing, badge: (()=>{const b=document.getElementById('scrubBadge');return b&&!b.hidden?b.textContent:null;})(), paused: !!__fv.queue.paused })`);
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(600);
  const went = await ev(`({ scrubbing: !!__fv.state.scrubbing, playing: __fv.queue.isActive, arm: (window.__clogData || []).filter((x) => x.ev === 'scrub-arm').map((x) => x.how) })`);
  await ev(`(localStorage.removeItem('fleetvoice.scrubHoldMs'), 0)`);
  check("hold 0: a clear quick swipe scrubs at once (label, paused)", swipe.scrubbing && /^Ahead \d+ sentences?$/.test(swipe.badge || "") && swipe.paused, JSON.stringify(swipe));
  check("hold 0: the lift plays on from there", !went.scrubbing && went.playing && went.arm.includes("swipe"), JSON.stringify(went));
}

// The scrub, with its pointerup and pointercancel swallowed (iOS dropped them).
await ev(`(window.__drop = (e) => e.stopImmediatePropagation(), addEventListener('pointerup', __drop, true), addEventListener('pointercancel', __drop, true), true)`);
await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y: y0 }] });
await sleep(330); // held still a quarter of a second: armed (scrubhold.js ARM_MS)
// 60 px right, a little down: one sentence ahead (his drag at 11:16 was 26 px left and 22 down,
// "back 1"; here playback is at the first sentence, where back has nowhere to go).
for (let s = 1; s <= 6; s++) { await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 + (60 * s) / 6, y: y0 + (6 * s) / 6 }] }); await sleep(16); }
await sleep(150);
const during = await ev(`({ scrubbing: !!__fv.state.scrubbing, badge: (()=>{const b=document.getElementById('scrubBadge');return b&&!b.hidden?b.textContent:null;})() })`);
await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await sleep(600);
await ev(`(removeEventListener('pointerup', __drop, true), removeEventListener('pointercancel', __drop, true), true)`);
const after = await ev(`({ scrubbing: !!__fv.state.scrubbing, badge: (()=>{const b=document.getElementById('scrubBadge');return b&&!b.hidden?b.textContent:null;})(), playing: __fv.queue.isActive, paused: !!__fv.queue.paused })`);
check("the drag started a scrub with its label", during.scrubbing && !!during.badge, JSON.stringify(during));
check("the label reads in plain words", /^(Back|Ahead) \d+ sentences?$|^This sentence$/.test(during.badge || ""), JSON.stringify(during.badge));
check("a scrub whose lift was dropped still ends: no label, no scrubbing", !after.scrubbing && !after.badge, JSON.stringify(after));
check("playback carries on where it was (not paused, not moved)", after.playing && !after.paused, JSON.stringify(after));

// Wait for that reply to finish, then a second long reply: watch every sentence change.
for (const t0 = Date.now(); Date.now() - t0 < 60000 && (await ev(`__fv.queue.isActive`)); ) await sleep(200);
await send("long reply please");
for (const t0 = Date.now(); Date.now() - t0 < 30000 && !(await ev(probe)).sp; ) await sleep(100);
// Sample often: an upward excursion lasts only a few hundred ms around each sentence change.
const samples = await ev(`new Promise((res) => { const out = []; const t = document.getElementById('transcript'); const t0 = performance.now();
  (function tick() { const m = t.querySelector('mark.speaking'); out.push({ top: t.scrollTop, text: m ? m.textContent.slice(0, 24) : null });
    if (performance.now() - t0 < 9000) requestAnimationFrame(tick); else res(out); })(); })`);
let changes = 0, worstUp = 0, prev = null, top0 = samples[0]?.top ?? 0, minTop = Infinity, maxTop = 0;
for (const s of samples) {
  if (s.text && prev && s.text !== prev) changes++;
  if (s.text) prev = s.text;
  minTop = Math.min(minTop, s.top);
  maxTop = Math.max(maxTop, s.top);
}
// The view should only move down (forward) while it reads on: anything more than a line up is
// the jump to an old sentence.
let peak = top0;
for (const s of samples) { peak = Math.max(peak, s.top); worstUp = Math.max(worstUp, peak - s.top); }
check("several sentence changes were watched", changes >= 2, `(${changes} changes, ${samples.length} frames)`);
check("the view never jumps up at a sentence change", worstUp <= 30, `(worst upward move ${worstUp} px; scrollTop ${minTop} to ${maxTop})`);

// The gap between two sentences as on the phone (native clips leave a moment with no highlight;
// the mock starts the next clip at once): the highlight is unwrapped, the transcript changes, and
// the view must stay. Before the fix a scrub left open put the old sentence back here and the
// view went up to it.
await ev(`__fv.queue.pause(), true`);
// Let the view come to rest first: in this mock the first reply is still being written when the
// second is sent (two turns at once, which a real session never runs), so at the pause the
// follower can still be on its way up to the first reply's sentence above his message.
await ev(`new Promise((res) => { const t = document.getElementById('transcript'); let last = -1, still = 0; const t0 = performance.now();
  (function tick() { still = t.scrollTop === last ? still + 1 : 0; last = t.scrollTop; if (still >= 5 || performance.now() - t0 > 4000) res(true); else requestAnimationFrame(tick); })(); })`);
await sleep(300);
const gap = await ev(`new Promise((res) => { const t = document.getElementById('transcript');
  const was = (t.querySelector('mark.speaking') || {}).textContent?.slice(0, 24) || null;
  // top0 before the unwrap: this check's own unwrap (not the app's keepScroll) lets Chrome's scroll
  // anchoring move scrollTop within the same task, never painted; read after it, the highlight
  // put back looked like the view going up (55 to 123 px in the Dec 10 runs).
  const top0 = t.scrollTop; let low = top0; const t0 = performance.now();
  for (const m of [...t.querySelectorAll('mark.speaking')]) m.replaceWith(...m.childNodes);
  (function tick() { low = Math.min(low, t.scrollTop); if (performance.now() - t0 < 1500) requestAnimationFrame(tick);
    else res({ top0, low, was, mark: (t.querySelector('mark.speaking') || {}).textContent?.slice(0, 24) || null }); })(); })`);
await ev(`__fv.queue.resume(), true`);
// (The sentence playing may be lit again: its own highlight came off. Never another one.)
check("a sentence gap brings no old sentence back and does not move the view up", gap.top0 - gap.low <= 30 && (!gap.mark || gap.mark === gap.was), JSON.stringify(gap));

console.log(fails ? `${fails} FAILED` : "all passed");
cleanup();
process.exit(fails ? 1 : 0);
