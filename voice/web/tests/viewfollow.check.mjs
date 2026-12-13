// Headless check: "the view follows the action" (Casey, 2026-11-11). One arbiter decides where
// the transcript is (viewfollow.js). On a phone (393 x 852, touch) and a desktop (1280 x 800,
// wheel), with real input gestures (CDP), against the mock server:
//  1. scrolled up, then a voice message: the view goes to the bottom, his words in view
//  2. a reply spoken while scrolled up (his hold over): the spoken sentence comes into view
//  3. his own drag during speech: the place is held (shortened hold, real time), then the view
//     returns to the spoken sentence; "Jump to current" shows during the hold
//  4. "Jump to current" returns at once and ends the hold
//  5. a drag away and back to the bottom himself ends the hold
//  6. a text selection extends the hold until it ends
//  7. the keyboard opening (the transcript shrinks) is not a scroll of his
//  8. replay (play button) and scrub paths: the same rules as a live reply
//  9. the real default: held at 15 s, back by 21 s (desktop only, one real-time assertion)
// 10. the spoken sentence kept in a band, 25 % to 60 % of the visible area (Casey, 2026-11-12,
//     replacing the centre of 2026-11-11), at speed 1.3, phone 393 x 852, 320 x 568 and
//     desktop, scrollTop and the sentence's place in the area sampled every frame: a far replay
//     glides (no jump, no reversal), each sentence settles in the band, the keyboard open
//     brings it into the band of the smaller area, a scrub and Previous/Next glide, his drag
//     stops the loop at once (held), Back to speaking returns, the very bottom and very top
//     clamp without fighting, and Reduce Motion positions directly (SAMPLES=dir saves samples)
// Muted. One Chrome, closed at the end.
//   node web/tests/viewfollow.check.mjs     (SHOTS=dir saves screenshots, DEBUG=1 traces, QUICK=1 skips 9,
//   CENTER_ONLY=1 runs only 10, SAMPLES=dir saves its per-frame samples)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("vf")}`,
  "--mute-audio", "--autoplay-policy=no-user-gesture-required", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
const errors = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) pending.get(d.id)(d);
  if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails?.exception?.description || d.params.exceptionDetails?.text);
};
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
  return r.result?.result?.value;
};
const waitFor = async (expr, ms = 10000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
  return false;
};

// A stand-in visualViewport (the keyboard), as keyboard.check.mjs does.
await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
  const fake = new EventTarget();
  fake.__h = null;
  Object.defineProperties(fake, {
    height: { get: () => fake.__h ?? document.documentElement.clientHeight }, width: { get: () => innerWidth },
    offsetTop: { get: () => 0 }, offsetLeft: { get: () => 0 }, pageTop: { get: () => scrollY }, scale: { get: () => 1 },
  });
  const ih = Object.getOwnPropertyDescriptor(window, 'innerHeight') || Object.getOwnPropertyDescriptor(Window.prototype, 'innerHeight');
  Object.defineProperty(window, 'innerHeight', { get: () => fake.__h ?? ih.get.call(window), configurable: true });
  window.__kb = (h) => { fake.__h = h; fake.dispatchEvent(new Event('resize')); };
  Object.defineProperty(window, 'visualViewport', { get: () => fake, configurable: true });
})();` });

const probe = `(() => {
  const t = document.getElementById('transcript');
  const box = t.getBoundingClientRect();
  const vv = window.visualViewport;
  const bottom = Math.min(box.bottom, vv ? vv.offsetTop + vv.height : box.bottom);
  const m = t.querySelector('mark.speaking');
  const r = m && m.getBoundingClientRect();
  const j = document.getElementById('jumpNow');
  const last = [...t.querySelectorAll('.msg.user')].pop();
  const lr = last && last.getBoundingClientRect();
  return { top: Math.round(t.scrollTop), max: t.scrollHeight - t.clientHeight, atBottom: t.scrollHeight - t.scrollTop - t.clientHeight < 80,
    active: __fv.queue.isActive, mark: m ? m.textContent.slice(0, 30) : null, vis: !!r && r.bottom > box.top + 2 && r.top < bottom - 2,
    jump: !!j && !j.hidden, lastUser: last ? last.textContent.slice(0, 40) : null, lastUserVis: !!lr && lr.bottom > box.top && lr.top < bottom };
})()`;
const P = () => ev(probe);
const dbg = (...a) => process.env.DEBUG && console.log("   ", ...a);

let phone = true;
const scrollBy = async (dy) => {
  // dy > 0: towards older messages (a finger moving down; a wheel moving up), over the
  // transcript's middle (a desktop shows the roster on the left).
  const { x, y } = await ev(`(() => { const r = document.getElementById('transcript').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  await cdp("Input.synthesizeScrollGesture", { x, y, yDistance: dy, speed: 2000, gestureSourceType: phone ? "touch" : "mouse" });
  await sleep(400);
};
const stopAll = async () => {
  await ev(`(__fv.queue.flush(), true)`);
  await waitFor(`!__fv.queue.isActive`, 5000);
  await sleep(300);
};
const sttSays = (text) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) });
let uidN = 0;
/** A voice message as a hold sends it: the recording goes through the real pipeline. */
const voiceSend = async (text) => {
  await sttSays(text);
  await ev(`(() => { const pcm = new Float32Array(16000); for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i / 7) * 0.2;
    __fv.handleUtterance(pcm, { uid: 'vf-${Date.now()}-${++uidN}' }); return true; })()`);
};
/** A reply that arrives and is spoken without a send of his (n sentences). */
let turnN = 0;
const injectReply = async (n = 40, speak = true) => {
  const tid = `vf-turn-${++turnN}`;
  await ev(`(() => { const s = __fv.state.stream; const tid = ${JSON.stringify(tid)};
    const sents = Array.from({ length: ${n} }, (_, i) => 'Injected sentence ' + (i + 1) + ' is long enough to fill a line or two on a phone.');
    s.onEvent({ type: 'turn_start', turn_id: tid });
    s.onEvent({ type: 'delta', turn_id: tid, text: sents.join(' ') });
    ${speak ? "sents.forEach((t, i) => s.onEvent({ type: 'sentence', turn_id: tid, index: i, text: t }));" : ""}
    s.onEvent({ type: 'turn_end', turn_id: tid, text: sents.join(' ') });
    return true; })()`);
  return tid;
};
const waitMark = (ms = 8000) => waitFor(`!!document.querySelector('#transcript mark.speaking')`, ms);
const setHold = (ms) => ev(`(localStorage.setItem('fleetvoice.viewHoldMs', ${JSON.stringify(String(ms))}), true)`);
const shot = async (name) => {
  if (!process.env.SHOTS) return;
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(process.env.SHOTS, `${name}.png`), Buffer.from(s.result.data, "base64"));
};

async function open(width, height, mobile) {
  phone = mobile;
  await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: mobile, maxTouchPoints: mobile ? 5 : 0 });
  await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
  await waitFor(`!!window.__fv && __fv.state.sessions.length > 0`, 15000);
  await sleep(500);
  const sid = await ev(`__fv.state.sessions.filter((s) => s.attachable !== false)[0].session_id`);
  await ev(`__fv.selectSession(${JSON.stringify(sid)}).then(() => true)`);
  await sleep(1200);
  await ev(`(__fv.state.quiet = false, __fv.state.talkMuted = false, true)`);
  await setHold(4000);
  // Enough conversation to scroll, unspoken.
  for (let i = 0; i < 3; i++) await injectReply(i === 1 ? 40 : 12, false); // the second: long enough for a replay to outlast a hold
  await sleep(600);
}

async function suite(label) {
  const L = (s) => `${label}: ${s}`;

  // 1. Scrolled up, then a voice message: to the bottom, his words in view.
  await scrollBy(1500);
  let p = await P();
  dbg("scrolled up", JSON.stringify(p));
  check(L("set-up: scrolled up by hand"), !p.atBottom, JSON.stringify(p));
  await sleep(800);
  await voiceSend("show me the view at the bottom");
  await waitFor(`[...document.querySelectorAll('#transcript .msg.user')].some((b) => b.textContent.includes('show me the view'))`, 6000);
  await sleep(500);
  p = await P();
  check(L("1. a voice message while scrolled up goes to the bottom, his words in view"), p.atBottom && p.lastUserVis && /show me the view/.test(p.lastUser || ""), JSON.stringify(p));
  await waitFor(`__fv.queue.isActive`, 4000);
  await stopAll();
  await sleep(4000); // its reply finishes streaming (nothing happening from here)
  await stopAll();

  // 2. A reply spoken while scrolled up, his hold over: the spoken sentence comes into view.
  await scrollBy(1500);
  await sleep(4600); // the 4 s hold runs out with nothing happening: the view stays
  p = await P();
  check(L("2a. a hold that runs out with nothing happening leaves him where he is"), !p.atBottom && !p.jump, JSON.stringify(p));
  await injectReply(40);
  await waitMark();
  await waitFor(`(${probe}).vis`, 5000); // reached at the follow pace (at most 32 px a frame)
  p = await P();
  check(L("2. a reply spoken while scrolled up: the spoken sentence is in view"), p.mark && p.vis, JSON.stringify(p));

  // 3. His own drag during speech: held (real time, 4 s hold), then back to the spoken sentence.
  await scrollBy(phone ? 900 : 900);
  const away = (await P()).top;
  await sleep(1500);
  p = await P();
  dbg("held 1.5 s", JSON.stringify(p));
  check(L("3a. his drag during speech: the place is held"), p.active && Math.abs(p.top - away) < 30, `(${away} -> ${p.top}) ${JSON.stringify(p)}`);
  check(L("3b. 'Jump to current' shows during the hold"), p.jump, JSON.stringify(p));
  if (phone) await shot("view-follow-2026-11-11-hold");
  await sleep(1300);
  p = await P();
  check(L("3c. still held 2.8 s after his drag"), Math.abs(p.top - away) < 30 && p.jump, `(${away} -> ${p.top})`);
  await sleep(2000); // 4.8 s
  await waitMark(2000);
  await sleep(500);
  await waitMark(2000); // not between two sentences
  p = await P();
  check(L("3d. after the hold the view returns to the spoken sentence"), p.mark && p.vis && !p.jump, JSON.stringify(p));
  if (phone) await shot("view-follow-2026-11-11-returned");

  // 4. "Jump to current" returns at once and ends the hold.
  await scrollBy(1600); // far enough that the spoken sentence leaves the view
  p = await P();
  check(L("4a. held again after another drag"), p.jump, JSON.stringify(p));
  await ev(`(document.getElementById('jumpNow')?.click(), true)`);
  await sleep(900);
  await waitMark(2000);
  p = await P();
  check(L("4. 'Jump to current' brings the spoken sentence back at once"), p.mark && p.vis && !p.jump, JSON.stringify(p));
  await sleep(1500);
  p = await P();
  check(L("4b. and keeps following after"), p.mark ? p.vis : true, JSON.stringify(p));

  // 8a. A scrub (sideways drag) during speech is not a scroll of his: it keeps following.
  if (phone) {
    const drag = async (x0, y0, x1, y1) => {
      await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y: y0 }] });
      await sleep(320); // held still a quarter of a second first: the scrub arms (scrubhold.js ARM_MS)
      for (let s = 1; s <= 8; s++) { await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 + ((x1 - x0) * s) / 8, y: y0 + ((y1 - y0) * s) / 8 }] }); await sleep(16); }
      await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    await drag(40, 300, 370, 302);
    await sleep(2500);
    await waitMark(3000);
    p = await P();
    check(L("8a. after a scrub the spoken sentence is in view, no hold"), p.mark && p.vis && !p.jump, JSON.stringify(p));
  }
  await stopAll();

  // 5. A drag away and back to the bottom himself ends the hold: new content follows.
  await ev(`(document.getElementById('transcript').scrollTop = 1e9, true)`);
  await sleep(300);
  await scrollBy(800);
  await injectReply(2, false); // something new at the bottom while he is away
  await sleep(300);
  p = await P();
  check(L("5a. new content during his hold does not move him"), !p.atBottom && p.jump, JSON.stringify(p));
  await scrollBy(-5000);
  await sleep(400);
  p = await P();
  check(L("5b. back at the bottom himself: the hold ends"), p.atBottom && !p.jump, JSON.stringify(p));
  await injectReply(6, false);
  await sleep(400);
  p = await P();
  check(L("5. and new content follows the bottom again"), p.atBottom, JSON.stringify(p));

  // 6. A selection extends the hold until it ends.
  await setHold(1500);
  await scrollBy(800);
  await ev(`(() => { const b = [...document.querySelectorAll('#transcript .msg.assistant')].find((x) => { const r = x.getBoundingClientRect(); return r.top > 100 && r.bottom < 600; }) || document.querySelector('#transcript .msg.assistant'); getSelection().selectAllChildren(b); return true; })()`);
  await sleep(2500);
  await injectReply(4, false);
  await sleep(500);
  p = await P();
  check(L("6a. a selection past the hold: the view stays (no yank from under it)"), !p.atBottom && p.jump, JSON.stringify(p));
  await ev(`(getSelection().removeAllRanges(), true)`);
  await sleep(1200);
  p = await P();
  // Nothing spoken: the view stays where he left it (2026-11-12), with Jump to current offered
  // since new content came below; the button takes him there.
  check(L("6. the selection gone, nothing spoken: the view stays, Jump to current offered"), !p.atBottom && p.jump, JSON.stringify(p));
  await ev(`(document.getElementById('jumpNow')?.click(), true)`);
  await sleep(1200);
  p = await P();
  check(L("6b. Jump to current: the newest, the button gone"), p.atBottom && !p.jump, JSON.stringify(p));
  await setHold(4000);

  // 7. The keyboard opening (the transcript shrinks) is not a scroll of his.
  if (phone) {
    await ev(`(document.getElementById('typeInput').focus(), window.__kb(452), true)`);
    await sleep(600);
    await injectReply(4, false);
    await sleep(500);
    p = await P();
    check(L("7. the keyboard opening is not his scroll: no hold, still at the newest"), p.atBottom && !p.jump, JSON.stringify(p));
    await ev(`(window.__kb(null), document.getElementById('typeInput').blur(), true)`);
    await sleep(600);
    p = await P();
    check(L("7b. the keyboard closing: no hold either"), p.atBottom && !p.jump, JSON.stringify(p));
  }

  // 8b. Replay (play button on an older reply): a drag during it is held, then returns to it.
  await ev(`(() => { const long = [...document.querySelectorAll('#transcript .msg.assistant')].find((b) => b.textContent.includes('Injected sentence 40')); long.querySelector('.replay-btn').click(); return true; })()`);
  await waitMark();
  await sleep(800);
  await waitFor(`(${probe}).vis`, 2500); // a far replay is a glide now (about 1 s), not a jump
  p = await P();
  check(L("8b. replay: the old reply's sentence is in view"), p.mark && p.vis, JSON.stringify(p));
  await scrollBy(-1500);
  const away2 = (await P()).top;
  await sleep(1500);
  p = await P();
  check(L("8c. replay: his drag is held"), Math.abs(p.top - away2) < 30 && p.jump, `(${away2} -> ${p.top}) ${JSON.stringify(p)}`);
  await sleep(3500);
  await waitMark(2000);
  await sleep(400);
  p = await P();
  check(L("8d. replay: after the hold, back to the spoken sentence"), p.mark && p.vis && !p.jump, JSON.stringify(p));
  await stopAll();
}

// ---------- 10. the spoken sentence kept in the band ----------
// Each frame (its rAF timestamp), read after every rAF callback of that frame has run (so after
// the follow loop's write).
const BAND = 6; // px: slack for device-pixel rounding
const LO = 0.25, HI = 0.6; // viewfollow.js BAND_TOP, BAND_BOTTOM
/** How far (px) the sentence is outside the band (0: inside). */
const outOfBand = (r) => (r.mt == null ? 0 : Math.max(0, LO * r.area - r.mt, r.h > (HI - LO) * r.area ? 0 : r.mb - HI * r.area));
const SAMPLER_ON = `(() => { const t = document.getElementById('transcript');
  if (window.__cs) __cs.on = false;
  const cs = window.__cs = { rows: [], on: true, t0: performance.now() };
  // A read that comes after the next frame already ran is dropped (it would pair this frame's
  // time with the next frame's scroll).
  let frame = 0;
  const tick = (now) => { if (!cs.on) return; const f = ++frame; setTimeout(() => f === frame && read(now), 0); requestAnimationFrame(tick); };
  const read = (now) => { if (!cs.on) return;
    const box = t.getBoundingClientRect(); const vv = window.visualViewport;
    const bottom = Math.min(box.bottom, vv ? vv.offsetTop + vv.height : box.bottom);
    const m = t.querySelector('mark.speaking'); const r = m && m.getBoundingClientRect();
    cs.rows.push({ t: Math.round(now - __cs.t0), top: +t.scrollTop.toFixed(1), max: t.scrollHeight - t.clientHeight,
      err: r ? +((r.top + r.bottom) / 2 - (box.top + bottom) / 2).toFixed(1) : null, h: r ? Math.round(r.height) : 0,
      mt: r ? +(r.top - box.top).toFixed(1) : null, mb: r ? +(r.bottom - box.top).toFixed(1) : null,
      area: Math.round(bottom - box.top), key: m ? m.textContent.slice(0, 22) : null, jump: !!document.getElementById('jumpNow') && !document.getElementById('jumpNow').hidden }); };
  requestAnimationFrame(tick); return true; })()`;
const sampleOn = () => ev(SAMPLER_ON);
const sampleOff = () => ev(`(__cs.on = false, __cs.rows)`);
/** Motion facts over sampled rows. Headless frames are irregular (16 to 150 ms under load) and
 * the loop advances at most 100 ms of motion per frame, so speeds use min(dt, 100).
 *  vmax   fastest frame (px/ms)
 *  accel  largest speed-up between two frames beyond what CENTER_AMAX allows over them (plus
 *         1 px of rounding), px/ms: over 0.5 (8 px in a 16.7 ms frame, slack for headless
 *         frames that arrive 16 to 230 ms apart; a jump is 30 px/ms and more) is a lurch
 *  step   largest move in one 16.7 ms frame while following (the sentence within 40 px of the
 *         band): the "few px" motion from one sentence to the next
 *  rev    direction reversals while the same sentence is lit (a glide that wobbles); fight:
 *         two reversals of any kind within 500 ms (back and forth at a clamp)
 *  moved  frames that moved */
function motion(rows) {
  let vmax = 0, accel = 0, step = 0, rev = 0, fight = 0, moved = 0, dir = 0, dirKey = null, prevV = 0, prevDt = 16.7, lastRevAt = -1e9;
  for (let i = 1; i < rows.length; i++) {
    const dt = Math.min(100, Math.max(1, rows[i].t - rows[i - 1].t));
    const st = rows[i].top - rows[i - 1].top;
    const v = st / dt;
    if (rows[i].max !== rows[i - 1].max && !rows[i].key) { prevV = 0; continue; } // content arrived at the bottom (followed, not ours to ease)
    vmax = Math.max(vmax, Math.abs(v));
    if (Math.abs(v) > Math.abs(prevV) && Math.sign(v) === Math.sign(prevV || v)) {
      accel = Math.max(accel, Math.abs(v) - Math.abs(prevV) - (0.06 * (dt + prevDt)) / 2 - 1 / dt);
    }
    if (rows[i - 1].key && outOfBand(rows[i - 1]) <= 40) step = Math.max(step, (Math.abs(st) * 16.7) / dt);
    if (Math.abs(st) > 0.6) {
      moved++;
      const d = Math.sign(st);
      if (dir && d !== dir) {
        if (rows[i].key && rows[i].key === dirKey) rev++;
        if (rows[i].t - lastRevAt < 500) fight++;
        lastRevAt = rows[i].t;
      }
      dir = d;
      dirKey = rows[i].key;
    }
    prevV = v;
    prevDt = dt;
  }
  return { vmax: +vmax.toFixed(2), accel: +accel.toFixed(3), step: +step.toFixed(1), rev, fight, moved };
}
const smooth = (m) => m.vmax <= VCAP && m.accel <= 0.5 && m.step <= 16 && m.rev === 0 && m.fight === 0; // step: a band move is a short ease (220 to 320 ms), so up to about 10 px a 60 fps frame
/** Each sentence that stayed lit 900 ms or more: how far outside the band it is at its last
 * frame (exempt when clamped at the very top or bottom, or taller than the area). */
function settled(rows) {
  const out = [];
  let i = 0;
  while (i < rows.length) {
    let j = i;
    while (j + 1 < rows.length && rows[j + 1].key === rows[i].key) j++;
    const a = rows[i], b = rows[j];
    if (a.key && b.t - a.t >= 900) {
      const clamped = (b.err < 0 && b.top <= BAND) || (b.err > 0 && b.top >= b.max - BAND) || b.h > b.area - 48;
      out.push({ key: a.key, out: +outOfBand(b).toFixed(1), mt: b.mt, area: b.area, clamped, top: b.top, max: b.max });
    }
    i = j + 1;
  }
  return out;
}
const inBand = (st) => st.length > 0 && st.every((x) => x.clamped || x.out <= BAND);
const VCAP = 30.5; // px/ms: a glide's peak speed is far below (about 6 px/ms at most)
const allSamples = {};
const keep = (name, rows) => (allSamples[name] = rows);
// The Speed button (f5fd91b: a button, no longer a select): its arrow keys set this playback's
// speed in 0.1 steps, live on the clip that is sounding, the way a drag does.
const setSpeed = (v) => ev(`(() => { const b = document.querySelector('#transport .tp-speed'); if (!b) return 'no button';
  for (let i = 0; i < 20 && parseFloat(b.textContent) !== ${v}; i++)
    b.dispatchEvent(new KeyboardEvent('keydown', { key: parseFloat(b.textContent) < ${v} ? 'ArrowUp' : 'ArrowDown', bubbles: true }));
  return b.textContent; })()`);
const clickReplay = (expr) => ev(`(() => { const b = ${expr}; if (!b) return false; b.querySelector('.replay-btn').click(); return true; })()`);
const LONG = `[...document.querySelectorAll('#transcript .msg.assistant')].find((b) => b.textContent.includes('Injected sentence 24 is'))`;

async function centerSuite(label, { phoneish }) {
  const L = (s) => `${label}: 10${s}`;
  await setHold(4000);
  await ev(`(document.getElementById('transcript').scrollTop = 1e9, true)`);
  // History above and below a long reply.
  await injectReply(24, false);
  await injectReply(5, false);
  await injectReply(5, false);
  await sleep(600);
  await ev(`(document.getElementById('transcript').scrollTop = 1e9, true)`);
  await sleep(300);

  // a. A far replay (from the bottom up to the long reply): one glide, then each sentence centred.
  await sampleOn();
  check(L("a. replay of a reply far above starts"), await clickReplay(LONG));
  await waitMark();
  const sp = await setSpeed("1.3");
  check(L("a. the Speed button sets 1.3x for this playback"), sp === "1.3x", sp);
  await sleep(8500);
  let rows = await sampleOff();
  keep(`${label}-replay`, rows);
  let m = motion(rows), st = settled(rows);
  dbg("a", JSON.stringify(m), JSON.stringify(st));
  check(L("a. the glide is smooth: velocity-capped, eased in, one direction, small steps while following"), smooth(m) && m.moved >= 6, JSON.stringify(m));
  check(L("a. each sentence settles within the band"), st.length >= 2 && inBand(st), JSON.stringify(st));
  if (label === "phone") await shot("center-follow-2026-11-11-phone");

  // b. The keyboard opens mid-reply: back in the band of the smaller area, no jump.
  if (phoneish) {
    const h = await ev(`innerHeight`);
    await sampleOn();
    await ev(`(document.getElementById('typeInput').focus(), window.__kb(${Math.round(h * 0.53)}), true)`);
    await sleep(3200);
    rows = await sampleOff();
    keep(`${label}-keyboard`, rows);
    m = motion(rows);
    st = settled(rows.filter((r) => r.area === rows[rows.length - 1].area)); // in the smaller area
    check(L("b. keyboard open: in the band of the area above it, smooth, no hold"), inBand(st) && smooth(m) && !rows.some((r) => r.jump), `${JSON.stringify(m)} ${JSON.stringify(st)}`);
    if (label === "320") await shot("center-follow-2026-11-11-320-keyboard");
    await ev(`(window.__kb(null), document.getElementById('typeInput').blur(), true)`);
    await sleep(1200);
  }

  // c. A scrub (sideways drag) moves the speech: the view glides to the new sentence.
  if (phoneish) {
    const w = await ev(`innerWidth`);
    await sampleOn();
    await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 30, y: 300 }] });
    await sleep(320); // held still a quarter of a second first: the scrub arms (scrubhold.js ARM_MS)
    for (let k = 1; k <= 8; k++) { await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 30 + ((w - 60) * k) / 8, y: 302 }] }); await sleep(16); }
    await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(3500);
    rows = await sampleOff();
    keep(`${label}-scrub`, rows);
    m = motion(rows);
    st = settled(rows);
    check(L("c. after a scrub: a smooth glide, each sentence in the band, no hold"), smooth(m) && inBand(st) && !rows.some((r) => r.jump), `${JSON.stringify(m)} ${JSON.stringify(st)}`);
  }

  // d. Next, then Previous: each a glide to the other message, then in the band.
  for (const btn of ["tp-next", "tp-prev"]) {
    await sampleOn();
    const before = await ev(`document.querySelector('#transcript mark.speaking')?.textContent.slice(0, 22) || null`);
    await ev(`(document.querySelector('#transport .${btn}')?.click(), true)`);
    if (btn === "tp-prev") { await sleep(150); }
    await sleep(3200);
    rows = await sampleOff();
    keep(`${label}-${btn}`, rows);
    m = motion(rows);
    st = settled(rows);
    // moved, or Previous restarted the same sentence that was already in the band (nothing to move)
    const moved = rows.some((r) => r.key && r.key !== before) || rows[0].top !== rows[rows.length - 1].top || (st.length > 0 && st.every((x) => x.out <= BAND));
    check(L(`d. ${btn === "tp-next" ? "Next" : "Previous"}: a smooth glide to the other message, in the band`), moved && smooth(m) && inBand(st), `${JSON.stringify(m)} ${JSON.stringify(st)} (was ${before})`);
  }

  // e. His drag mid-glide: the loop stops at once (held, nothing moves), Back to speaking returns.
  await scrollBy(phoneish ? 500 : 500);
  await sampleOn();
  await sleep(1500);
  rows = await sampleOff();
  const spread = Math.max(...rows.map((r) => r.top)) - Math.min(...rows.map((r) => r.top));
  check(L("e. his drag: the loop stops, nothing moves for 1.5 s, held"), spread <= 1 && rows.every((r) => r.jump), `spread ${spread}`);
  await sampleOn();
  await ev(`(document.getElementById('jumpNow')?.click(), true)`);
  await sleep(3000);
  rows = await sampleOff();
  m = motion(rows);
  st = settled(rows);
  check(L("e. Back to speaking: glides back, in the band"), inBand(st) && smooth(m) && !rows[rows.length - 1].jump, `${JSON.stringify(m)} ${JSON.stringify(st)}`);
  await stopAll();

  // f. The very bottom: a live reply at the end of the transcript, as close as allowed, no fighting.
  await ev(`(document.getElementById('transcript').scrollTop = 1e9, true)`);
  await sleep(300);
  await sampleOn();
  await injectReply(2);
  await waitMark();
  await setSpeed("1.3");
  await sleep(6500);
  rows = await sampleOff();
  keep(`${label}-bottom`, rows);
  m = motion(rows);
  st = settled(rows);
  check(L("f. the very bottom: as close as allowed, no fighting the clamp, sentences in band or clamped"), smooth(m) && rows.every((r) => r.top <= r.max + 0.5) && inBand(st) && rows.some((r) => r.key && r.mb > HI * r.area + BAND && r.top >= r.max - 1), `${JSON.stringify(m)} ${JSON.stringify(st)}`);
  await stopAll();

  // g. The very top: the first reply, near the start of the transcript.
  await sampleOn();
  check(L("g. replay of the first reply starts"), await clickReplay(`document.querySelector('#transcript .msg.assistant')`));
  await waitMark();
  await sleep(5000);
  rows = await sampleOff();
  keep(`${label}-top`, rows);
  m = motion(rows);
  st = settled(rows);
  check(L("g. the very top: as close as allowed, never below 0, smooth"), rows.every((r) => r.top >= 0) && m.rev === 0 && smooth(m) && inBand(st), `${JSON.stringify(m)} ${JSON.stringify(st)}`);
  await stopAll();

  // h. Reduce Motion: no animation, straight into the band.
  if (!phoneish) {
    await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await ev(`(document.getElementById('transcript').scrollTop = 1e9, true)`);
    await sleep(300);
    await sampleOn();
    await clickReplay(LONG);
    await waitMark();
    await sleep(1500);
    rows = await sampleOff();
    keep(`${label}-reduce`, rows);
    m = motion(rows);
    const lit = rows.filter((r) => r.key);
    const first = lit[0];
    check(L("h. Reduce Motion: one step, in the band at once"), m.moved <= 2 && lit.length > 0 && lit.every((r) => outOfBand(r) <= BAND || (r.err > 0 && r.top >= r.max - 1)), `${JSON.stringify(m)} ${JSON.stringify(first)}`);
    await cdp("Emulation.setEmulatedMedia", { features: [] });
    await stopAll();
  }
}

const ONLY_CENTER = process.env.CENTER_ONLY; // 1: only 10; or one of phone, 320, desktop
const want = (l) => !ONLY_CENTER || ONLY_CENTER === "1" || ONLY_CENTER === l;
await open(393, 852, true);
if (want("phone")) await centerSuite("phone", { phoneish: true });
if (!ONLY_CENTER) await suite("phone");
if (want("320")) {
  await open(320, 568, true);
  await centerSuite("320", { phoneish: true });
}
await open(1280, 800, false);
if (want("desktop")) await centerSuite("desktop", { phoneish: false });
if (!ONLY_CENTER) await suite("desktop");
if (process.env.SAMPLES) writeFileSync(join(process.env.SAMPLES, "center-follow-samples.json"), JSON.stringify(allSamples));

// 9. The real default, once: held at 15 s; by 21 s the hold is over, and with nothing spoken
// the view stays where he is (2026-11-12), Jump to current offered for the new content.
if (!process.env.QUICK && !ONLY_CENTER) {
  await ev(`(localStorage.removeItem('fleetvoice.viewHoldMs'), true)`);
  check("9. the hold constant is 20 s by default", (await ev(`__fv.viewHoldMs ? __fv.viewHoldMs() : null`)) === 20000);
  await ev(`(document.getElementById('transcript').scrollTop = 1e9, true)`);
  await sleep(300);
  await scrollBy(800);
  const t0 = Date.now();
  const away = (await P()).top;
  await injectReply(3, false); // something new at the bottom while he is away
  while (Date.now() - t0 < 15000) await sleep(500);
  let p = await P();
  check("9a. default hold: still held 15 s after his scroll", Math.abs(p.top - away) < 30 && p.jump, JSON.stringify(p));
  while (Date.now() - t0 < 21000) await sleep(500);
  p = await P();
  check("9b. default hold over, nothing spoken: still where he is, Jump to current offered", Math.abs(p.top - away) < 30 && p.jump, JSON.stringify(p));
  check("9c. the hold is over (no hold timer left)", (await ev(`__fv.view.manualAt`)) === 0, "");
}

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
