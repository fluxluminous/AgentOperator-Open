// Headless check: following the spoken words is smooth, small and one-directional (Casey,
// 2026-11-12: "it scrolls up and down like dramatically ... jumps what looks like entire page
// worths ... It should do so smoothly and with very small micro movements"). Phone size
// (430 x 932, touch, DPR 3), muted, against the mock. A multi-paragraph markdown reply is spoken
// while (d) a long reply he stopped sits above, (a) it is still streaming in, (b) he sends a
// message mid-reply (new bubbles arrive below; the reply goes on under his message), and (c) its
// end re-renders the bubbles (markdown). Sampled every frame (in a timeout after each rAF, so
// after every callback's write):
//  1. no single frame moves the view more than MAX_STEP px (a same-frame move that keeps the
//     spoken sentence still on screen while content above re-renders is not a visible move)
//  2. the view only ever moves down with the speech (no up-and-down)
//  3. the spoken sentence is highlighted nearly all the time, also in the part of the reply
//     that goes on below his message (d7a4c87: it was never highlighted there)
//  4. his drag stops following at once and nothing moves while held; "Back to speaking" shows
//  5. after the return time (Settings > Reading along, set to 3 s here) the view glides back
//     (eased, several frames), and follows again
//  6. "Back to speaking" returns at once
//  7. a sideways scrub across a long reply (Casey, 2026-11-12: [the owner's words, omitted]
//     ): forward
//     and back, the highlighted sentence stays on screen every frame and settles in the band,
//     no frame moves more than MAX_STEP px, the scrub is not his scroll (no hold, no "Back to
//     speaking"), and at the lift speech goes on from that sentence with no jump
//  8. a vertical drag that starts on the text still holds the view (and is no scrub)
// FRAMES=dir saves the samples (JSON) and SHOTS=dir a strip of screenshots.
//   node web/tests/followsmooth.check.mjs        (WEB_ROOT=dir runs another copy of voice/web)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.env.WEB_ROOT || join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const MAX_STEP = 40;
const PORT = await freePort();
const DBG = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("fs")}`,
  "--mute-audio", "--autoplay-policy=no-user-gesture-required", "--window-size=430,932", "--no-first-run", "about:blank"]);
process.on("exit", () => { mock.kill(); chrome.kill(); });

let wsUrl;
for (let i = 0; i < 50 && !wsUrl; i++) {
  try { wsUrl = (await (await fetch(`http://127.0.0.1:${DBG}/json`)).json()).find((t) => t.type === "page")?.webSocketDebuggerUrl; } catch {}
  if (!wsUrl) await sleep(200);
}
const ws = new WebSocket(wsUrl);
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
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
  return false;
};
const SHOTS = process.env.SHOTS;
let shotN = 0;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, `${String(++shotN).padStart(2, "0")}-${name}.png`), Buffer.from(r.result.data, "base64"));
};

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 430, height: 932, deviceScaleFactor: 3, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await waitFor(`!!document.getElementById('rosterToggle')`);
await sleep(1500);
await ev(`(document.getElementById('rosterToggle').click(),0)`);
await sleep(500);
await ev(`document.querySelector('#sessionList button.session[data-sid]').click()`);
await sleep(1500);
const send = (text) => ev(`(()=>{const i=document.getElementById('typeInput');i.value=${JSON.stringify(text)};document.getElementById('typeForm').requestSubmit();})()`);

// The recorder: one sample per frame, taken in a timeout after the rAF (after every write).
await ev(`(() => {
  window.__rec = []; window.__phase = '';
  const t = document.getElementById('transcript');
  // dirty: the transcript changed after this frame's callbacks (a stream message between two
  // frames): the next frame's callbacks (the follower) run before that state is painted.
  let muts = 0;
  new MutationObserver(() => muts++).observe(t, { childList: true, subtree: true, characterData: true });
  const sample = (m0) => {
    const m = t.querySelector('mark.speaking'); const b = t.getBoundingClientRect(); const r = m && m.getBoundingClientRect();
    const j = document.getElementById('jumpNow');
    window.__rec.push({ t: Math.round(performance.now()), s: t.scrollTop, max: t.scrollHeight - t.clientHeight, h: t.clientHeight,
      mk: r ? r.top - b.top : null, mb: r ? r.bottom - b.top : null, key: m ? m.textContent.slice(0, 40) : null,
      act: __fv.queue.isActive, ph: window.__phase, jump: !!j && !j.hidden, jl: j && !j.hidden ? j.textContent : null,
      man: __fv.view.manualAt > 0, tch: __fv.view.touching, sc: !!__fv.state.scrubbing, fr: window.__fr, dirty: muts !== m0,
      bi: m ? [...t.querySelectorAll('.msg')].indexOf(m.closest('.msg')) : null, nm: t.querySelectorAll('.msg').length,
      q: __fv.queue.playing ? String(__fv.queue.playing.text || '').slice(0, 30) + ' #' + __fv.queue.playing.meta?.index : null });
  };
  window.__fr = 0;
  const loop = () => { window.__fr++; const m0 = muts; setTimeout(() => sample(m0), 0); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
})()`);
const phase = (p) => ev(`(window.__phase = ${JSON.stringify(p)}, 0)`);

for (let i = 0; i < 3; i++) { await send("hello two plus two"); await sleep(1500); }
// (d) a long reply above, stopped part way (Stop)
await phase("d-long-above");
await send("quick long story");
await sleep(9000);
await ev(`(__fv.queue.flush(), 0)`);
await sleep(1500);
// (a) a reply spoken while it is still streaming in
await phase("a-streaming");
await send("brisk long story please"); // written faster than spoken: the bottom runs ahead
await waitFor(`!!document.querySelector('#transcript mark.speaking')`, 20000);
await sleep(7000);
await shot("a-streaming");
// (b) he sends mid-reply: his message, its reply and the rest of the story arrive below
await phase("b-sent");
await send("meanwhile, keep going"); // the running turn takes it in (the mock sends no reply of its own)
await sleep(9000);
await shot("b-after-send");
// (c) the turn ends (re-render) while it is still being spoken
await phase("c-rerender");
await sleep(12000);
await shot("c-following");
const follow = await ev(`window.__rec`);

// 4-6. His drag, the hold, the return
await ev(`(localStorage.setItem('fleetvoice.viewReturnSec', '3'), 0)`);
await phase("drag");
const { x, y } = await ev(`(() => { const r = document.getElementById('transcript').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
await cdp("Input.synthesizeScrollGesture", { x, y, yDistance: 500, speed: 2000, gestureSourceType: "touch" });
await sleep(300);
await phase("held");
await sleep(2000);
await shot("held");
await phase("returning");
await sleep(3500);
await shot("returned");
await phase("after-return");
await sleep(3000);
// 6. Back to speaking returns at once
await phase("drag2");
await cdp("Input.synthesizeScrollGesture", { x, y, yDistance: 500, speed: 2000, gestureSourceType: "touch" });
await sleep(500);
const jl = await ev(`(() => { const j = document.getElementById('jumpNow'); return j && !j.hidden ? j.textContent : null; })()`);
await phase("jump");
await ev(`document.getElementById('jumpNow')?.click()`);
await sleep(1500);
await phase("end");
await sleep(1000);

// 7. Scrubs across a long reply, forward twice and back twice, each with the finger held still
// a moment (the view settles) before it lifts (speech goes on from there).
await ev(`(__fv.queue.flush(), 0)`);
await phase("scrub-prep");
await sleep(1500);
await send("quick long reply please"); // 60 sentences, rendered at once
await waitFor(`!!document.querySelector('#transcript mark.speaking')`, 20000);
await sleep(2500);
// (the follow has brought it on screen: a scrub that starts far away is tested in viewfollow.test)
await waitFor(`(() => { const m = document.querySelector('#transcript mark.speaking'); const t = document.getElementById('transcript');
  if (!m) return false; const r = m.getBoundingClientRect(), b = t.getBoundingClientRect(); return r.top >= b.top && r.bottom <= b.bottom; })()`, 15000);
await sleep(500);
// "At once" is 8 ms a chunk in the mock, which a loaded Mac stretches to many seconds: the
// scrubs need the whole reply on screen (a scrub only reaches sentences already shown, and a
// first scrub begun between two sentences not queued yet finds nothing playing).
await waitFor(`/Sentence number 60 says/.test(document.getElementById('transcript').textContent) && !!__fv.queue.playing`, 60000);
await sleep(300);
const touch = (type, tx, ty) => cdp("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: tx, y: ty }] });
const scrub = async (name, x0, x1, steps = 24) => {
  await phase(`scrub-${name}`);
  await touch("touchStart", x0, y);
  await sleep(320); // held still a quarter of a second first: the scrub arms (scrubhold.js ARM_MS)
  for (let k = 1; k <= steps; k++) { await touch("touchMove", x0 + ((x1 - x0) * k) / steps, y + (k % 2)); await sleep(16); }
  await phase(`scrubheld-${name}`);
  await sleep(1000); // the finger still: the view settles
  await phase(`scrubup-${name}`);
  await touch("touchEnd");
  await sleep(2500);
};
await scrub("fwd1", 40, 400);
await shot("scrub-fwd1");
await scrub("fwd2", 40, 400);
await scrub("back1", 400, 30);
await shot("scrub-back1");
await scrub("back2", 400, 30);
// 8. A vertical drag that starts on the text: his scroll, it holds.
await phase("vdrag");
await touch("touchStart", x, y + 150);
for (let k = 1; k <= 12; k++) { await touch("touchMove", x + (k % 3), y + 150 - 25 * k); await sleep(16); }
await touch("touchEnd");
await phase("vdrag-after");
await sleep(800);
await ev(`(__fv.queue.flush(), 0)`);
await phase("done");
await sleep(300);
const all = await ev(`window.__rec`);
if (process.env.FRAMES) { mkdirSync(process.env.FRAMES, { recursive: true }); writeFileSync(join(process.env.FRAMES, "frames.json"), JSON.stringify(all)); }

// ---------- judge ----------
// A frame's visible move: the scroll change, less what kept the same spoken sentence still on
// screen while content above it changed (its document position moved by the same amount); per
// animation frame (fr: a loaded machine can run two frames before the sample's timeout).
// A re-render can take the highlight away for a frame and put it back lower: across such
// frames the same sentence's move on screen is what was seen (k: the last row it was lit).
// Under load the samples' timeouts run late and bunch up between two frames, catching states
// that are never painted (a re-render placed before the follower's next frame holds it still):
// only the first sample after each animation frame is kept, and (painted, for the scrubs, where
// turn_end re-renders the bubble under the finger) not one taken after a change to the
// transcript that no frame has painted yet (dirty).
const moves = (all, painted = false) => {
  const rows = all.filter((r, i) => !(painted && r.dirty) && (r.fr == null || i === 0 || r.fr !== all[i - 1].fr));
  const out = [];
  let k = null, since = 0; // the last lit row, and the visible moves counted after it
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i];
    if (a.key) (k = a), (since = 0);
    const ds = b.s - a.s;
    let shift = 0;
    if (a.key && a.key === b.key) shift = (b.mk + b.s) - (a.mk + a.s); // the sentence's move in the document
    const n = Math.max(1, (b.fr ?? 0) - (a.fr ?? 0));
    let vis = ds - shift;
    if (!a.key && b.key && k && k.key === b.key) vis = (k.mk - b.mk) - since; // back after a gap: its move on screen
    if (!b.key) since += vis;
    out.push({ t: b.t, ds, vis: vis / n, ph: b.ph, key: b.key, ...(n > 1 ? { frames: n } : {}) });
  }
  return out;
};
const followRows = follow.filter((r) => /^[abc]-/.test(r.ph) && r.act);
// His send ends the reply he was hearing (sendends.check, "a sent message ends the reply") and
// takes the view down to his own words (viewVoice): that one move, up to the first sentence lit
// after his message, is his message coming into view, not the follow.
const firstLitB = followRows.find((r) => r.ph === "b-sent" && r.key);
const fm = moves(followRows).filter((m) => !(m.ph === "b-sent" && firstLitB && m.t <= firstLitB.t && m.vis > 0));
const big = fm.filter((m) => Math.abs(m.vis) > MAX_STEP);
const maxVis = Math.max(0, ...fm.map((m) => Math.abs(m.vis)));
check(`1. no frame moves the view more than ${MAX_STEP} px while following`, big.length === 0,
  `(max ${maxVis.toFixed(1)} px over ${fm.length} frames; ${big.length} over: ${JSON.stringify(big.slice(0, 4))})`);
const ups = fm.filter((m) => m.vis < -2);
const upTotal = -ups.reduce((a, m) => a + m.vis, 0);
check("2. the view only moves down with the speech (no up and down)", upTotal <= 4,
  `(${ups.length} frames up, ${upTotal.toFixed(1)} px in all)`);
const lit = followRows.filter((r) => r.key).length;
check("3. the spoken sentence is highlighted while it is spoken", lit / Math.max(1, followRows.length) > 0.85,
  `(${lit} of ${followRows.length} frames)`);
const bRows = followRows.filter((r) => r.ph === "b-sent" || r.ph === "c-rerender");
const bLit = bRows.filter((r) => r.key).length;
check("3b. also in the part of the reply that goes on below his message", bRows.length > 20 && bLit / bRows.length > 0.85, `(${bLit} of ${bRows.length})`);
// On screen, or the view moving towards it in that frame (a sentence that lights below the
// screen after a gap is reached at the follow pace, not in one jump).
const onOrComing = (rows) => rows.filter((r, i) => {
  if (!r.key || (r.mk >= -2 && r.mb <= r.h + 2)) return false;
  const ds = i > 0 ? r.s - rows[i - 1].s : 0;
  return !((r.mb > r.h && ds > 0) || (r.mk < 0 && ds < 0));
});
const away = onOrComing(followRows);
check("3c. the highlighted sentence stays on screen (or the view is moving to it)", away.length === 0, `(${away.length} of ${lit} frames not; ${JSON.stringify(away.slice(0, 2))})`);
const held = all.filter((r) => r.ph === "held");
const spread = held.length ? Math.max(...held.map((r) => r.s)) - Math.min(...held.map((r) => r.s)) : 999;
check("4. his drag holds the view: nothing moves while held", held.length > 5 && spread <= 1 && held.every((r) => r.act), `(spread ${spread} px over ${held.length} frames)`);
check("4b. 'Back to speaking' shows while held", held.length > 0 && held.every((r) => r.jump && r.jl === "Back to speaking"), JSON.stringify(held.slice(-1)));
const ret = all.filter((r) => r.ph === "returning");
const rm = moves(ret).filter((m) => Math.abs(m.ds) > 0.5);
const travel = ret.length ? ret[ret.length - 1].s - ret[0].s : 0;
const retMax = Math.max(0, ...rm.map((m) => Math.abs(m.ds)));
check("5. after the return time the view glides back (several frames, no single jump)", rm.length >= 4 && travel > 100 && retMax < 0.6 * travel,
  `(travel ${Math.round(travel)} px in ${rm.length} frames, largest ${Math.round(retMax)})`);
const after = all.filter((r) => r.ph === "after-return" && r.act);
const afterLit = after.filter((r) => r.key);
const lastLit = afterLit[afterLit.length - 1];
check("5b. and follows again: the sentence on screen (or the view moving to it), no hold", after.length > 5 && afterLit.length > 0 && onOrComing(after).length === 0 &&
  lastLit.mk >= -2 && lastLit.mb <= lastLit.h + 2 && !after.some((r) => r.jump), `(${after.length} frames, ${afterLit.length} lit)`);
const endRows = all.filter((r) => r.ph === "end");
const endLit = endRows.filter((r) => r.key);
const endLast = endLit[endLit.length - 1];
check("6. 'Back to speaking' shown after another drag, and it returns at once", jl === "Back to speaking" && endLit.length > 0 &&
  onOrComing(endRows).length === 0 && endLast.mk >= -2 && endLast.mb <= endLast.h + 2 && !endRows.some((r) => r.jump),
  `(${jl}; ${JSON.stringify(endLast)})`);
// 7. The scrubs
const scrubRows = all.filter((r) => /^scrub(held)?-/.test(r.ph) && r.ph !== "scrub-prep");
const sm = ["fwd1", "fwd2", "back1", "back2"].flatMap((n) => moves(scrubRows.filter((r) => r.ph === `scrub-${n}` || r.ph === `scrubheld-${n}`), true));
const sMax = Math.max(0, ...sm.map((m) => Math.abs(m.vis)));
const sBig = sm.filter((m) => Math.abs(m.vis) > MAX_STEP);
check(`7. no frame moves the view more than ${MAX_STEP} px while he scrubs`, scrubRows.length > 40 && sBig.length === 0,
  `(max ${sMax.toFixed(1)} px over ${sm.length} frames; ${JSON.stringify(sBig.slice(0, 3))})`);
const sLit = scrubRows.filter((r) => r.key);
const sOff = sLit.filter((r) => r.mk < -2 || r.mb > r.h + 2);
check("7a. the scrubbed-to sentence is on screen in every frame of the scrub", sLit.length > 40 && sOff.length === 0,
  `(${sOff.length} of ${sLit.length} frames off screen; ${JSON.stringify(sOff.slice(0, 2))})`);
const settledRows = ["fwd1", "fwd2", "back1", "back2"].map((n) => all.filter((r) => r.ph === `scrubheld-${n}`).pop()).filter(Boolean);
const inBand = (r) => r.key && ((r.mk >= 0.25 * r.h - 3 && (r.mb <= 0.6 * r.h + 3 || Math.abs(r.mk - 0.25 * r.h) < 3)) || r.s < 1 || r.s > r.max - 1);
check("7b. with the finger still it settles in the band (25 to 60 % of the height)", settledRows.length === 4 && settledRows.every(inBand),
  JSON.stringify(settledRows.map((r) => ({ mk: Math.round(r.mk), mb: Math.round(r.mb), h: r.h, s: Math.round(r.s) }))));
const travel7 = (n) => { const r = all.filter((q) => q.ph === `scrub-${n}` || q.ph === `scrubheld-${n}`); return r.length ? r[r.length - 1].s - r[0].s : 0; };
const tr7 = ["fwd1", "fwd2", "back1", "back2"].map((n) => Math.round(travel7(n)));
check("7c. it follows both ways (down while scrubbing ahead, up while scrubbing back)", tr7[0] > 100 && tr7[1] > 100 && tr7[2] < -100 && tr7[3] < -100, JSON.stringify(tr7));
const sHold = all.filter((r) => /^scrub(held|up)?-/.test(r.ph) && r.ph !== "scrub-prep" && (r.man || r.jump));
check("7d. a scrub is not his scroll: no hold, no 'Back to speaking'", sHold.length === 0, `(${sHold.length} frames; ${JSON.stringify(sHold.slice(0, 2))})`);
const resumed = ["fwd1", "fwd2", "back1", "back2"].map((n) => {
  const held = all.filter((r) => r.ph === `scrubheld-${n}`).pop();
  const up = all.filter((r) => r.ph === `scrubup-${n}`);
  const um = moves(up, true);
  return { at: held?.key, then: up.find((r) => r.key)?.key, max: Math.round(Math.max(0, ...um.map((m) => Math.abs(m.vis)))) };
});
check("7e. at the lift speech goes on from that sentence, no jump", resumed.every((q) => q.at && q.then === q.at && q.max <= MAX_STEP), JSON.stringify(resumed));
const vd = all.filter((r) => r.ph === "vdrag-after");
const vdLast = vd[vd.length - 1];
check("8. a vertical drag on the text still holds the view (and is no scrub)", vd.length > 5 && vdLast.man && vdLast.jump &&
  !all.some((r) => /^vdrag/.test(r.ph) && r.sc), JSON.stringify(vdLast));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
