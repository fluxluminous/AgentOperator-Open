// Headless check: every way a reply can start speaking follows it the same way. A long history
// (bubbles from the transcript, no turn ids), scrolled to the bottom; then an OLD reply is
// played by each entry point. For each: the transcript scrolls so the spoken sentence is on
// screen (inside the transcript box, not just the bubble top), the highlight advances
// sentence by sentence, the bubble is marked playing, and everything clears at the end, on
// stop, on a barge-in and when another playback starts. Casey 2026-11-11: [the owner's words, omitted]
// .
// Entry points: the play button, holding it (a run), a long press on the text (read from
// here), "repeat that" (voice), a scrub, the spoken catch-up after a reload ("From earlier:"
// unheard, by turn id with no bubble carrying it), another session's held replies spoken on
// switching to it, a barge-in that resumes, and a live reply (the reference).
//   node web/tests/follow.check.mjs            (SHOTS=/some/dir saves phone and desktop shots)
// Needs Chrome and node 22. Silent: headless, --mute-audio, no microphone.
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { rmSync, writeFileSync } from "node:fs";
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

const profile = checkTemp("follow");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  mock.kill();
  chrome.kill("SIGKILL");
  for (let i = 0; i < 5; i++) {
    try { rmSync(profile, { recursive: true, force: true }); break; } catch {}
  }
};
process.on("exit", cleanup);

async function connect() {
  for (let i = 0; i < 150; i++) { // a busy machine can take 20 s to start Chrome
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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 600));
  return r.result?.result?.value;
};

const VOICE = "11111111-aaaa-4bbb-8ccc-000000000001";
const OTHER = "22222222-aaaa-4bbb-8ccc-000000000002";
const say = (i, n) => Array.from({ length: n }, (_, k) => `Reply ${i} sentence ${k + 1} is about the history of item ${i} and says enough to wrap on a phone.`).join(" ");
// Twenty turns, the replies four to twelve sentences; reply 6 is long (taller than a phone screen).
const history = [];
for (let i = 1; i <= 20; i++) {
  history.push({ role: "user", text: `question ${i}?`, ts: `2026-11-10T08:${String(i).padStart(2, "0")}:00Z` });
  const md = i === 9 ? "Reply 9 has **bold words** in its first sentence for the rendered view. Then a list follows.\n\n- First item of the list is here.\n- Second item of the list is here.\n\nAnd the last sentence of reply 9 closes it." : null;
  const md2 = i === 12 ? "Reply 12 opens with **strong words** here. The second sentence of reply 12 is plain. The third has *emphasis* in it. The fourth sentence of reply 12 is here. The fifth sentence of reply 12 is here. The sixth sentence of reply 12 is here. The seventh sentence of reply 12 is here. The eighth sentence of reply 12 is here. The ninth and last sentence of reply 12." : null;
  history.push({ role: "assistant", text: md || md2 || say(i, i === 6 ? 14 : 4), ts: `2026-11-10T08:${String(i).padStart(2, "0")}:05Z` });
}

// Before the app loads: the transcript endpoint serves the long history, TTS clips are short.
await cdp("Page.enable");
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
  const H = ${JSON.stringify(history)};
  const real = window.fetch.bind(window);
  window.fetch = async (url, opts) => {
    const u = String(url);
    if (/api\\/sessions\\/[^/]+\\/transcript/.test(u)) return new Response(JSON.stringify(H), { headers: { "Content-Type": "application/json" } });
    if (/api\\/tts/.test(u) && opts?.body) { // clips of about 0.8 s, so a sentence advances quickly
      const b = JSON.parse(opts.body);
      (window.__tts ||= []).push({ at: performance.now(), text: b.text }); // what was sent to be spoken
      const len = window.__ttsLen || 16; // 16 characters: a clip of about 0.8 s
      b.text = String(b.text).slice(0, len).padEnd(len, ".");
      opts = { ...opts, body: JSON.stringify(b) };
      // window.__ttsMs: act like the voice service, one request at a time, each taking that
      // long, finished even when the page gives up on it (measured: 0.6 s alone, 6.1 s behind
      // three abandoned long ones).
      const { signal, ...rest } = opts;
      const job = (window.__ttsChain || Promise.resolve()).then(() => new Promise((r) => setTimeout(r, window.__ttsMs || 0))).then(() => real(url, rest));
      window.__ttsChain = job.catch(() => {});
      return new Promise((res, rej) => {
        signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), { once: true });
        job.then(res, rej);
      });
    }
    return real(url, opts);
  };
})();` });

const probe = `(() => {
  const t = document.getElementById('transcript');
  const hl = t.querySelector('mark.speaking') || t.querySelector('.snt.reading');
  const box = t.getBoundingClientRect();
  const r = hl && hl.getBoundingClientRect();
  const vv = window.visualViewport;
  const bottom = Math.min(box.bottom, vv ? vv.offsetTop + vv.height : box.bottom);
  const bub = hl && hl.closest('.msg');
  const all = [...t.querySelectorAll('.msg.assistant')];
  return { active: __fv.queue.isActive, hl: hl ? hl.textContent.slice(0, 40) : null,
    vis: !!r && r.top >= box.top - 2 && r.bottom <= bottom + 2,
    idx: bub ? all.indexOf(bub) : -1, playing: all.findIndex((b) => b.classList.contains('playing')),
    n: t.querySelectorAll('mark.speaking, .snt.reading').length, top: Math.round(t.scrollTop),
    rt: r ? Math.round(r.top) : null, rb: r ? Math.round(r.bottom) : null, bt: Math.round(box.top), bb: Math.round(bottom), follow: __fv.view ? !__fv.view.manualAt : null };
})()`;
const bubbleAt = (i) => `[...document.querySelectorAll('#transcript .msg.assistant')][${i}]`;
const toBottom = async () => {
  await ev(`(() => { const t = document.getElementById('transcript'); t.scrollTop = t.scrollHeight; return true; })()`);
  await sleep(300);
};
const waitIdle = async (ms = 20000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (!(await ev(`__fv.queue.isActive`))) return true;
    await sleep(100);
  }
  return false;
};
const stopAll = async () => {
  await ev(`(__fv.queue.flush(), true)`);
  await waitIdle(3000);
  await sleep(300);
};

/** Watch a playback that should be of bubble `want` (assistant index): samples every 150 ms
 * until three sentences were lit, the playback ends or ms pass (TTS can be slow under load). */
async function watch(want, ms = 12000, { live = false } = {}) {
  const seen = new Set();
  let samples = 0, onIt = 0, lit = 0, visible = 0, playing = 0, multi = 0, firstOn = 0, after = 0, afterVis = 0;
  for (let i = 0; i < 60 && !(await ev(`!!__fv.queue.playing`)); i++) await sleep(100); // the first clip is fetched
  const t0 = Date.now();
  await sleep(250);
  while (Date.now() - t0 < ms) {
    const p = await ev(probe);
    if (process.env.DEBUG) console.log("   ", Date.now() - t0, JSON.stringify(p));
    if (!p.active && !live) break; // a live reply goes idle between sentences while it streams
    if (!p.active) { if (seen.size >= 2) break; await sleep(150); continue; }
    samples++;
    if (p.hl) lit++;
    if (p.hl && p.idx === want) {
      onIt++;
      seen.add(p.hl);
      if (p.vis) visible++;
      firstOn ||= Date.now();
      if (Date.now() - firstOn >= GLIDE_MS) (after++, p.vis && afterVis++);
    }
    if (p.playing === want) playing++;
    if (p.n > 1) multi++;
    if (seen.size >= 3 && after >= 2) break;
    await sleep(150);
  }
  return { samples, lit, onIt, visible, playing, multi, sentences: seen.size, after, afterVis };
}
// The view glides to a far reply (the centred follow, about 1 s, longer on a loaded Mac's
// irregular headless frames) instead of jumping: on screen from GLIDE_MS after the highlight.
const GLIDE_MS = 1600;
// Samples between two sentences have no highlight; every sample WITH one must be on the old
// reply, and on screen once the glide has landed.
const report = (label, w) => {
  const ok = w.onIt >= 3 && w.onIt === w.lit && w.playing >= w.onIt - 1 && w.after >= 2 && w.afterVis === w.after && w.sentences >= 2 && w.multi === 0;
  check(`${label}: scrolls to the old reply and the highlight advances`, ok,
    `(samples ${w.samples}, lit ${w.lit}, on it ${w.onIt}, visible ${w.visible}, after the glide ${w.afterVis}/${w.after}, sentences ${w.sentences}, marked playing ${w.playing}, double ${w.multi})`);
  return ok;
};
const cleared = async (label) => {
  await waitIdle(30000);
  await sleep(300);
  const p = await ev(probe);
  check(`${label}: highlight and playing mark cleared`, p.n === 0 && p.playing < 0, `(highlights ${p.n}, playing ${p.playing})`);
};
const shot = async (name, w, h) => {
  if (!process.env.SHOTS) return;
  for (let i = 0; i < 30 && !(await ev(`!!document.querySelector('#transcript mark.speaking')`)); i++) await sleep(50); // not between two sentences
  const s = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: w, height: h, scale: 1 } });
  writeFileSync(join(process.env.SHOTS, `${name}.png`), Buffer.from(s.result.data, "base64"));
};

async function open(width = 393, height = 852, mobile = true) {
  await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: mobile });
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&ttscache=1` });
  for (let i = 0; i < 100 && !(await ev(`!!window.__fv && !!document.querySelector('#sessionList')`)); i++) await sleep(200);
  await sleep(500);
  await ev(`(localStorage.removeItem('fleetvoice.spoken'), __fv.selectSession(${JSON.stringify(VOICE)}), true)`);
  await sleep(1500);
  await ev(`(__fv.state.quiet = false, __fv.state.talkMuted = false, true)`);
  await toBottom();
}

const OLD = 5; // reply 6: long, far above the bottom
const results = {};

await open();
check("history loaded", (await ev(`document.querySelectorAll('#transcript .msg.assistant').length`)) === 20);

// 1. The play button on an old reply.
await toBottom();
await ev(`${bubbleAt(OLD)}.querySelector('.replay-btn').click()`);
results.playButton = report("play button", await watch(OLD));
await shot("phone-old-reply-playing", 393, 852);
await ev(`document.querySelector('#transport .tp-stop').click()`); // the transport's Stop (its own button pauses)
await cleared("play button, stopped");

// 2. Holding the play button: this reply and the unplayed ones after it (a run).
await toBottom();
await ev(`(() => { const b = ${bubbleAt(OLD)}.querySelector('.replay-btn'); const r = b.getBoundingClientRect();
  b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: r.x + 5, clientY: r.y + 5 })); return true; })()`);
await sleep(800);
await ev(`(() => { const b = ${bubbleAt(OLD)}.querySelector('.replay-btn'); b.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })); b.click(); return true; })()`); // the release's click
results.run = report("hold play (run)", await watch(OLD));
await stopAll();

// 3. A barge-in during a replay clears the highlight; the resume follows again.
await toBottom();
await ev(`${bubbleAt(OLD)}.querySelector('.replay-btn').click()`);
for (let i = 0; i < 50 && !(await ev(`!!__fv.queue.playing && !!document.querySelector('#transcript mark.speaking')`)); i++) await sleep(100);
const before = await ev(`({ active: __fv.queue.isActive, playing: !!__fv.queue.playing })`);
// Read in the same turn: with no utterance under way, releaseHeld would resume it shortly after.
let p = await ev(`(__fv.bargeIn(), ${probe})`);
if (process.env.DEBUG) console.log("    barge", JSON.stringify(before), await ev(`JSON.stringify({ n: __fv.state.interrupted?.items?.length, replay: !!__fv.state.interrupted?.replay })`));
check("barge-in clears the highlight", p.n === 0 && p.playing < 0, `(highlights ${p.n}, playing ${p.playing})`);
await toBottom();
await ev(`(__fv.settleBargeIn(false), true)`); // nothing was sent: the reply resumes
results.resume = report("resume after a barge-in", await watch(OLD));
await stopAll();

// 4. Another playback starting replaces the highlight (one at a time).
await ev(`${bubbleAt(OLD)}.querySelector('.replay-btn').click()`);
await sleep(1000);
await toBottom();
await ev(`${bubbleAt(OLD - 2)}.querySelector('.replay-btn').click()`);
results.replace = report("another playback replaces it", await watch(OLD - 2));
await stopAll();
p = await ev(probe);
check("stop clears everything", p.n === 0 && p.playing < 0, `(highlights ${p.n}, playing ${p.playing})`);

// 4b. A reply shown as rendered markdown: the highlight lands on its rendered text.
await toBottom();
await ev(`${bubbleAt(8)}.querySelector('.replay-btn').click()`);
results.markdown = report("markdown reply", await watch(8));
await stopAll();
check("markdown is rendered again after", await ev(`!!${bubbleAt(8)}.querySelector('strong')`));

// 4c. He scrolls away himself during an old reply: his place is held (as for a live reply; viewfollow.check.mjs
// checks the return when the hold ends).
await toBottom();
await ev(`${bubbleAt(OLD)}.querySelector('.replay-btn').click()`);
for (let i = 0; i < 50 && !(await ev(`!!document.querySelector('#transcript mark.speaking')`)); i++) await sleep(100);
await sleep(600);
await cdp("Input.synthesizeScrollGesture", { x: 200, y: 300, yDistance: -900, speed: 2000, gestureSourceType: "touch" });
await sleep(600);
const away = (await ev(probe)).top;
await sleep(2500);
p = await ev(probe);
check("a scroll of his own during an old reply is respected", p.active && !p.follow && Math.abs(p.top - away) < 40, `(${away} -> ${p.top}, following ${p.follow})`);
await stopAll();

// 5. "Repeat that" (voice): the start of the last reply.
await ev(`(() => { const t = document.getElementById('transcript'); t.scrollTop = 0; return true; })()`);
await sleep(300);
await ev(`(__fv.handleText ? __fv.handleText('Hey Command, repeat that') : null, true)`);
results.repeat = report("voice: repeat that", await watch(19));
await stopAll();

// 6. The spoken catch-up after a reload: unheard replies by turn id; history bubbles carry none.
await toBottom();
await ev(`(() => {
  const all = [...document.querySelectorAll('#transcript .msg.assistant')];
  const texts = (el) => el.dataset.text.match(/[^.]+\\./g).map((s) => s.trim());
  __fv.speak(texts(all[${OLD}])[0], ${JSON.stringify(VOICE)}, { turn_id: 'turn-old-6', index: 0, earlier: true, at: Date.now() });
  texts(all[${OLD}]).slice(1, 6).forEach((t, k) => __fv.speak(t, ${JSON.stringify(VOICE)}, { turn_id: 'turn-old-6', index: k + 1, earlier: true, at: Date.now() }));
  return true; })()`);
results.unheard = report("catch-up after a reload (by turn id, history bubble)", await watch(OLD));
await shot("phone-catchup-playing", 393, 852);
await cleared("catch-up, played to the end");

// 7. Another session's held replies, spoken on switching to it (its bubbles come from history).
await ev(`(__fv.selectSession(${JSON.stringify(OTHER)}), true)`);
await sleep(1500);
await ev(`(__fv.selectSession(${JSON.stringify(VOICE)}), true)`);
for (let i = 0; i < 50 && (await ev(`document.querySelectorAll('#transcript .msg.assistant').length`)) !== 20; i++) await sleep(100);
await sleep(500);
await toBottom();
await ev(`(() => {
  const all = [...document.querySelectorAll('#transcript .msg.assistant')];
  const texts = all[${OLD}].dataset.text.match(/[^.]+\\./g).map((s) => s.trim());
  texts.slice(0, 5).forEach((t, k) => __fv.speak(t, ${JSON.stringify(VOICE)}, { turn_id: 'turn-held-6', index: k, at: Date.now() }));
  return true; })()`);
results.switchBack = report("after a session switch and back (by turn id)", await watch(OLD));
await stopAll();

// 8. Reference: a live reply (follows today).
await toBottom();
await ev(`(() => { const i = document.getElementById('typeInput'); i.value = 'tell me more'; document.getElementById('typeForm').requestSubmit(); return true; })()`);
results.live = report("live reply", await watch(20, 12000, { live: true }));
await cleared("live reply");

// 9. Scrubbing during playback (Casey: [the owner's words, omitted]
// , [the owner's words, omitted]). The
// TTS acts like the real voice service here (600 ms each, one at a time).
const drag = async (x0, y, dx) => {
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y }] });
  await sleep(320); // held still a quarter of a second first: the scrub arms (scrubhold.js ARM_MS)
  for (let k = 1; k <= 6; k++) { await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 + (dx * k) / 6, y }] }); await sleep(16); }
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  return ev(`performance.now()`);
};
/** From his release to the first sound of the new position (ms), or null. */
const resumeMs = async (t0, prev) => {
  for (let i = 0; i < 200; i++) {
    const r = await ev(`(() => { const s = __fv.queue.started; return s && s.text !== ${JSON.stringify(prev)} ? { at: performance.now(), text: s.text } : null; })()`);
    if (r) return Math.round(r.at - t0);
    await sleep(25);
  }
  return null;
};
const spokenNow = () => ev(`__fv.queue.started ? __fv.queue.started.text : null`);
const mdShown = () => ev(`(() => { const b = ${bubbleAt(11)}; return !!b.querySelector('strong') && !/\\*\\*/.test(b.textContent); })()`);
await toBottom();
await ev(`(window.__ttsMs = 600, window.__ttsLen = 60, window.__tts = [], true)`); // 3 s clips: nothing advances by itself mid-drag
// Two ahead, as when this was written: the queue now fetches four short sentences ahead
// (23b57e5), which reaches the "five ahead" target below before the drag.
await ev(`(window.__pf0 = __fv.queue.prefetch, __fv.queue.prefetch = 2, true)`);
await ev(`(window.__h0 = __fv.queue.history[__fv.queue.history.length - 1] || null, true)`);
await ev(`${bubbleAt(11)}.querySelector('.replay-btn').click()`);
for (let i = 0; i < 100 && !/second sentence of reply 12/.test((await spokenNow()) || ""); i++) await sleep(50); // the second sentence plays
// Mid-transcript (a touch drag scrubs anywhere on it), under where the first-time hint shows.
const y = await ev(`(() => { const r = document.getElementById('transcript').getBoundingClientRect(); return Math.round(r.top + r.height * 0.6); })()`);
let prev = await spokenNow();
let t0 = await drag(300, y, -50); // one back: the first sentence, heard a moment ago
const back = await resumeMs(t0, prev);
const mdBack = await mdShown();
await sleep(600); // a second gesture right on the first one is a double tap to the browser
prev = await spokenNow();
const y2 = y;
if (process.env.DEBUG) await ev(`(window.__pe = [], ['pointerdown','pointermove','pointerup','pointercancel'].forEach((n) => document.getElementById('transcript').addEventListener(n, (e) => __pe.push([n, Math.round(e.clientX), Math.round(e.clientY), e.target.className, __fv.queue.isActive, !!__fv.state.readMode, !!__fv.state.hold]), true)), true)`);
t0 = await drag(60, y2, 210); // five ahead: never synthesized yet
if (process.env.DEBUG) console.log("    pe", y2, JSON.stringify(await ev(`__pe.slice(0, 4).concat(__pe.slice(-2))`)));
const ahead = await resumeMs(t0, prev);
const mdAhead = await mdShown();
await shot("phone-after-scrub", 393, 852);
await waitIdle(20000);
await sleep(300);
// What was spoken: every clip played since (fetched now or reused from the cache) and every text sent.
const sent = await ev(`[...__fv.queue.history.slice(__fv.queue.history.indexOf(window.__h0) + 1).map((i) => i.text), ...window.__tts.map((x) => x.text)]`);
const logged = await ev(`(window.__clogData || []).filter((x) => x.ev === 'scrub-resume').map((x) => ({ ms: x.ms, cached: x.cached }))`);
await ev(`(__fv.queue.prefetch = window.__pf0, true)`);
if (process.env.DEBUG) console.log("    tts", JSON.stringify(await ev(`window.__tts.map((x) => [Math.round(x.at), x.text.slice(0, 30)])`)), "release ahead at", Math.round(t0));
if (process.env.DEBUG) console.log("    scrub log", JSON.stringify(await ev(`(window.__clogData || []).filter((x) => /scrub/.test(x.ev))`)));
check("scrub back to a sentence just heard resumes at once (cached)", back != null && back < 500, `(${back} ms)`);
check("scrub ahead resumes in about one sentence's synthesis", ahead != null && ahead < 1500, `(${ahead} ms, synthesis 600 ms)`);
check("scrub-resume logged with ms and cached", logged.length >= 2 && logged[0].cached === true && logged[1].cached === false, JSON.stringify(logged));
check("markdown stays rendered after a scrub (during and after playback)", mdBack && mdAhead && (await mdShown()));
check("nothing sent to be spoken has markdown markers", sent.length > 0 && sent.every((t) => !/[*`]|^#|^- /.test(t)), JSON.stringify(sent.filter((t) => /[*`]|^#|^- /.test(t)).slice(0, 3)));
results.scrub = { back, ahead, logged };
await ev(`(window.__ttsMs = 0, window.__ttsLen = 16, true)`);

// Desktop width: the play button on an old reply.
await open(1280, 860, false);
await ev(`${bubbleAt(OLD)}.querySelector('.replay-btn').click()`);
results.desktop = report("desktop: play button", await watch(OLD));
await shot("desktop-old-reply-playing", 1280, 860);
await stopAll();

console.log(JSON.stringify(results));
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
