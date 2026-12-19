// Headless check: the transport bar beside the status pill (Previous, Play/Pause, Stop, Next,
// Speed).
// Mock mode, muted, phone 393x852 and
// 320x640, desktop 1280x800: the bar shows with something to play and collapses without; Play
// plays the newest unheard reply; Pause holds the position and Resume goes on from it; Previous
// restarts past 3 s, then goes back one; Next advances and is disabled at the end; Stop clears;
// Speed applies to the next clip and persists; the per-bubble play buttons stay, no controls
// beside the bubbles; the mic button's rect is the same with and without the bar; during a
// hold the bar takes no touches.
//   node web/tests/transport.check.mjs          (SHOTS=/some/dir saves three screenshots)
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

const profile = checkTemp("transport");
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
      (window.__tts ||= []).push({ at: performance.now(), text: b.text, speed: b.speed }); // what was sent to be spoken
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


const st = `(() => { const b = document.getElementById('transport'); const q = (s) => b.querySelector(s);
  const all = [...document.querySelectorAll('#transcript .msg.assistant')];
  const hl = document.querySelector('#transcript mark.speaking');
  const r = b.getBoundingClientRect(), m = document.getElementById('micBtn').getBoundingClientRect(), s = document.getElementById('status').getBoundingClientRect();
  return { shown: !b.hidden && r.width > 0, playing: b.dataset.playing, playLabel: q('.tp-play').getAttribute('aria-label'),
    prev: !q('.tp-prev').disabled, next: !q('.tp-next').disabled, stop: !q('.tp-stop').disabled, speed: q('.tp-speed').value,
    active: __fv.queue.isActive, paused: __fv.queue.paused, pill: document.getElementById('status').dataset.state,
    idx: all.findIndex((x) => x.classList.contains('playing')), hl: hl ? hl.textContent.slice(0, 30) : null,
    mic: [m.x, m.y, m.width, m.height].map(Math.round).join(','), bar: [r.x, r.y, r.width, r.height].map(Math.round),
    pillRight: Math.round(s.right), pillBottom: Math.round(s.bottom), vw: innerWidth, sw: document.scrollingElement.scrollWidth,
    t: __fv.queue.audio ? __fv.queue.audio.currentTime : 0, item: __fv.queue.playing ? __fv.queue.playing.text.slice(0, 30) : null };
})()`;
const S = () => ev(st);
// The bar beside the pill on its right, on the same line (Dec 6, 11:20 AM: "they should be on the same
// line"; the pill shortens instead).
const besidePill = (s) => s.bar[0] >= s.pillRight - 1 && s.bar[1] < s.pillBottom;
const click = (cls) => ev(`(document.querySelector('#transport ${cls}').click(), true)`);
/** A real tap (CDP touch) at the centre of an element; returns what was under the finger. */
const tapEl = async (sel) => {
  const p = await ev(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  return p;
};
const until = async (expr, ms = 15000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await ev(expr)) return true;
    await sleep(100);
  }
  return false;
};
/** A real touch drag on an element: press at its centre, move by each dy (px, negative = up), release. */
const touchDrag = async (sel, dys, between = async () => {}) => {
  const p = await ev(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
  const seen = [];
  for (const dy of dys) {
    for (let k = 1; k <= 4; k++) { // a few moves per stop, as a finger does
      await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: p.x, y: p.y + (dy * k) / 4 }] });
      await sleep(16);
    }
    await sleep(150);
    seen.push(await between());
  }
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  return seen;
};
const speedNow = `(() => { const b = document.querySelector('#transport .tp-speed'); const a = __fv.queue.audio;
  return { shown: b.textContent, val: b.value, temp: b.classList.contains('temp'), vt: b.getAttribute('aria-valuetext'), rate: a ? Math.round(a.playbackRate * 100) / 100 : null,
    saved: __fv.state.speed, active: __fv.queue.isActive, sy: document.scrollingElement.scrollTop, ty: document.getElementById('transcript').scrollTop }; })()`;
/** The Speed dialog: tap the button, pick v, Done. */
const pickSpeed = async (v) => {
  await tapEl("#transport .tp-speed");
  await until(`!!document.getElementById('speedDialog') && !document.getElementById('speedDialog').hidden`, 3000);
  await tapEl(`#speedDialog .sd-opt[data-speed="${v}"]`);
  await sleep(100);
  await tapEl("#speedDialog .sd-done");
  await sleep(200);
};
const waitIdle = (ms = 20000) => until(`!__fv.queue.isActive`, ms);
const sounding = () => until(`__fv.queue.audible`, 15000);
const shot = async (name, w, h) => {
  if (!process.env.SHOTS) return;
  const s = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: w, height: h, scale: 1 } });
  writeFileSync(join(process.env.SHOTS, `${name}.png`), Buffer.from(s.result.data, "base64"));
};
async function open(width, height, mobile, { session = true } = {}) {
  await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: mobile });
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&ttscache=1` });
  await until(`!!window.__fv && !!document.querySelector('#sessionList')`, 20000);
  await sleep(500);
  await ev(`(__fv.state.quiet = false, __fv.state.talkMuted = false, true)`);
  // The right-handed order (pill left, bar right), as this check was written; the left-handed
  // default (Dec 6) is checked in handedness.check.mjs.
  await ev(`(() => { const s = document.getElementById("handednessSel"); s.value = "right"; s.dispatchEvent(new Event("change")); return true; })()`);
  if (!session) return;
  await ev(`(__fv.selectSession(${JSON.stringify(VOICE)}), true)`);
  await until(`document.querySelectorAll('#transcript .msg.assistant').length === 20`, 10000);
  await sleep(800);
}
const LAST = 19;
const micWithout = () => ev(`(() => { const t = document.getElementById('transport'); const was = t.hidden; t.hidden = true; t.parentElement.classList.remove('with-transport');
  const m = document.getElementById('micBtn').getBoundingClientRect(); t.hidden = was; t.parentElement.classList.toggle('with-transport', !was);
  return [m.x, m.y, m.width, m.height].map(Math.round).join(','); })()`);

// ---- phone 393x852 ----
await open(393, 852, true, { session: false });
await ev(`(document.querySelector('#transcript').innerHTML = '<p class="empty">x</p>', __fv.renderTransport(), true)`);
await sleep(300);
let s0 = await S();
check("no replies: the bar is collapsed", !s0.shown, JSON.stringify(s0.bar));
const micBare = s0.mic;
await ev(`(__fv.selectSession(${JSON.stringify(VOICE)}), true)`);
await until(`document.querySelectorAll('#transcript .msg.assistant').length === 20`, 10000);
await sleep(800);
let s = await S();
check("replies in the session: the bar shows", s.shown);
check("mic button unchanged by the bar (phone)", s.mic === micBare, `${micBare} vs ${s.mic}`);
check("bar right of the pill, inside the screen, no sideways scroll", besidePill(s) && s.bar[0] + s.bar[2] <= s.vw && s.sw <= s.vw, JSON.stringify(s));
check("touch targets at least 40 px", (await ev(`[...document.querySelectorAll('#transport button:not([hidden]), #transport select')].every((b) => { const r = b.getBoundingClientRect(); return r.width >= 40 && r.height >= 40; })`)) === true);
check("icons are drawn (svg), labelled", (await ev(`[...document.querySelectorAll('#transport .tp-btn')].every((b) => b.querySelector('svg') && b.getAttribute('aria-label'))`)) === true);
check("nothing loaded: Stop off, Play on", !s.stop && s.playing === "false", JSON.stringify(s));
check("every bubble keeps its play button", (await ev(`[...document.querySelectorAll('#transcript .msg.assistant')].every((b) => b.querySelector(':scope > .replay-rail > .replay-btn'))`)) === true);

// Play: the newest unheard reply (all 20 are unheard on a fresh profile).
await ev(`(window.__ttsLen = 70, true)`); // clips of about 3.5 s: room to pause mid-sentence
await tapEl("#transport .tp-play");
await sounding();
s = await S();
check("Play plays the newest unheard reply", s.idx === LAST && s.playing === "true" && s.playLabel === "Pause", JSON.stringify(s));
check("mic button unchanged while playing", s.mic === micBare);
check("no stop/next/speed controls beside the bubbles", (await ev(`!document.getElementById('speakCtl') && !document.querySelector('#transcript .sc-stop, #transcript .sc-next, .speak-ctl')`)) === true);
check("Next disabled on the last reply", !s.next, JSON.stringify(s));
await shot("transport-phone-playing", 393, 852);

// Pause holds the position; Resume continues from it, the same clip.
await sleep(900);
await tapEl("#transport .tp-play");
await sleep(300);
const p1 = await S();
await sleep(1500);
const p2 = await S();
check("Pause: held (pill audio paused, face Play, position kept)", p1.paused && p2.pill === "audio-paused" && p2.playing === "false" && p2.playLabel === "Resume" && Math.abs(p2.t - p1.t) < 0.05 && p1.t > 0.3, JSON.stringify([p1.t, p2.t, p2.pill, p2.playing]));
await shot("transport-phone-paused", 393, 852);
await tapEl("#transport .tp-play");
await sleep(600);
const p3 = await S();
check("Resume goes on mid-sentence (same clip, later position)", p3.item === p2.item && p3.t > p2.t && p3.playing === "true" && !p3.paused, JSON.stringify([p2.t, p3.t, p2.item, p3.item]));

// Previous: past 3 s it restarts this reply; at once again it goes back one.
await until(`__fv.tpFacts().elapsedMs > 3500`, 10000);
await tapEl("#transport .tp-prev");
await sounding();
s = await S();
check("Previous past 3 s restarts the reply", s.idx === LAST && /sentence 1 /.test(s.item || ""), JSON.stringify(s));
await sleep(500);
await tapEl("#transport .tp-prev");
await sounding();
await sleep(300);
s = await S();
check("Previous at once goes back one message (highlight follows)", s.idx === LAST - 1 && !!s.hl && s.next, JSON.stringify(s));

// Next advances; at the end it is disabled.
await tapEl("#transport .tp-next");
await sounding();
await sleep(300);
s = await S();
check("Next advances to the next message", s.idx === LAST, JSON.stringify(s));
check("Next disabled at the end", !s.next);

// Stop clears.
await tapEl("#transport .tp-stop");
await waitIdle(3000);
await sleep(300);
s = await S();
check("Stop ends playback and clears the highlight", !s.active && s.idx < 0 && !s.hl && s.playing === "false" && s.shown, JSON.stringify(s));

// Speed button: press and drag up = faster, down = slower, for this playback only; the playing
// clip's rate follows live; the saved speed is untouched; at the end it is the saved one again.
await ev(`(window.__ttsLen = 70, true)`);
await tapEl("#transport .tp-play");
await sounding();
await sleep(300);
const before = await ev(speedNow);
const ups = await touchDrag("#transport .tp-speed", [-30, -55, -80], () => ev(speedNow));
check("drag up raises the speed in 0.1 steps (24 px each)", ups.map((x) => x.shown).join() === "1.1x,1.2x,1.3x", JSON.stringify(ups.map((x) => x.shown)));
check("the playing audio's rate follows the drag live", ups.map((x) => x.rate).join() === "1.1,1.2,1.3", JSON.stringify(ups.map((x) => x.rate)));
check("the drag neither scrolls the page nor hits the neighbours", ups.every((x) => x.active && x.sy === before.sy) && (await ev(`getComputedStyle(document.querySelector('#transport .tp-speed')).touchAction`)) === "none" && !(await ev(`!!document.getElementById('speedDialog') && !document.getElementById('speedDialog').hidden`)), JSON.stringify([before.sy, ups.map((x) => [x.active, x.sy])]));
await sleep(400);
let sn = await ev(speedNow);
check("released: the speed holds, shown as temporary (accent), saved unchanged", sn.shown === "1.3x" && sn.temp && sn.saved === 1 && sn.rate === 1.3 && /for now/.test(sn.vt), JSON.stringify(sn));
const downs = await touchDrag("#transport .tp-speed", [30, 55], () => ev(speedNow));
check("drag down lowers it", downs.map((x) => x.shown).join() === "1.2x,1.1x" && downs[1].rate === 1.1, JSON.stringify(downs.map((x) => [x.shown, x.rate])));
check("the saved speed is unchanged by drags", (await ev(speedNow)).saved === 1);
// A tap while temporary (the owner, 2026-12-17): back to his own speed, no dialog.
await tapEl("#transport .tp-speed");
await sleep(300);
sn = await ev(speedNow);
const dlgOpen = () => ev(`!!document.getElementById('speedDialog') && !document.getElementById('speedDialog').hidden`);
check("a tap while sped up for now returns to the saved speed, live, no dialog", !sn.temp && sn.shown === "1x" && sn.rate === 1 && !(await dlgOpen()), JSON.stringify(sn));
// A tap at his own speed: the dialog that sets it.
await tapEl("#transport .tp-speed");
await sleep(300);
const dlg = await ev(`(() => { const d = document.getElementById('speedDialog'); return d && { open: !d.hidden, title: d.querySelector('.sd-title').textContent, back: d.querySelector('.sd-back').hidden ? null : d.querySelector('.sd-back').textContent,
  on: d.querySelector('.sd-opt.on')?.dataset.speed, n: d.querySelectorAll('.sd-opt').length, sw: document.scrollingElement.scrollWidth, vw: innerWidth }; })()`);
check("a tap at the saved speed opens the Speed dialog for every agent", dlg && dlg.open && dlg.title === "Speed for every agent" && dlg.back === null && dlg.on === "1" && dlg.n >= 6 && dlg.sw <= dlg.vw, JSON.stringify(dlg));
await shot("speed-dialog-phone", 393, 852);
await tapEl("#speedDialog .sd-done");
await sleep(200);
// Temporary again, then the reply ends: back to the saved speed.
await touchDrag("#transport .tp-speed", [-50]);
check("dragged again for the rest of the reply", (await ev(speedNow)).shown === "1.2x");
await waitIdle(30000);
await sleep(1200);
sn = await ev(speedNow);
check("at the end of playback the button is the saved speed again", sn.shown === "1x" && !sn.temp && sn.saved === 1, JSON.stringify(sn));
// Keyboard: arrows adjust for now; Enter goes back to the saved speed, then opens the dialog.
await ev(`(document.querySelector('#transport .tp-speed').focus(), true)`);
await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 });
await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 });
check("arrow up on the focused button: 1.1x for now", (await ev(speedNow)).shown === "1.1x");
const enter = async () => {
  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await cdp("Input.dispatchKeyEvent", { type: "char", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await sleep(200);
};
await enter();
sn = await ev(speedNow);
check("Enter while sped up for now: back to the saved speed", !sn.temp && sn.shown === "1x" && !(await dlgOpen()), JSON.stringify(sn));
await enter();
check("Enter at the saved speed opens the dialog", (await ev(`!document.getElementById('speedDialog').hidden`)) === true);
await tapEl("#speedDialog .sd-done");
await sleep(200);

// Speed: the dialog sets the session's speed, kept in sync with the session menu; it applies
// to the next clip and persists (saved per session).
await pickSpeed("1.5");
sn = await ev(speedNow);
check("choosing 1.5 in the dialog saves it and the session menu shows it", sn.saved === 1.5 && sn.shown === "1.5x" && !sn.temp && (await ev(`document.getElementById('voiceSpeed').value`)) === "1.5", JSON.stringify(sn));
await sleep(700); // the save is debounced
await ev(`(window.__tts = [], true)`);
await tapEl("#transport .tp-play");
await sounding();
const sp = await ev(`window.__tts.map((x) => x.speed)`);
const spRate = (await ev(speedNow)).rate;
// 1.5x: made at 1.25 (Kokoro blurs above it; voicespeed.js), played at 1.2.
check("Speed applies to the next clip", sp.length > 0 && sp.every((x) => Number(x) === 1.25) && spRate === 1.2, JSON.stringify([sp, spRate]));
// During a hold the bar dims and takes no touches.
await ev(`(__fv.state.hold = { confirmed: true, released: false }, __fv.renderStatus(), true)`);
await sleep(300);
const hold = await ev(`(() => { const b = document.querySelector('#transport .tp-stop'); const r = b.getBoundingClientRect();
  const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  return { pe: getComputedStyle(document.getElementById('transport')).pointerEvents, dim: document.getElementById('transport').classList.contains('dim'), onBar: !!hit?.closest('#transport') }; })()`);
check("during a hold the bar dims and does not take touches", hold.pe === "none" && hold.dim && !hold.onBar, JSON.stringify(hold));
await ev(`(__fv.state.hold = null, __fv.renderStatus(), true)`);
await ev(`(__fv.queue.flush(), true)`);
await waitIdle(3000);
// Keyboard open: the mic row steps aside; the bar stays in its row, above the text field.
await ev(`(document.documentElement.classList.add('kb-open'), true)`);
await sleep(200);
const kb = await ev(`(() => { const b = document.getElementById('transport').getBoundingClientRect(), f = document.getElementById('typeForm').getBoundingClientRect(); return { bb: b.bottom, ft: f.top, shown: b.width > 0 }; })()`);
check("keyboard open: the bar sits above the text field", kb.shown && kb.bb <= kb.ft, JSON.stringify(kb));
await ev(`(document.documentElement.classList.remove('kb-open'), true)`);
// Persisted: a reload keeps the speed.
await open(393, 852, true);
s = await S();
check("Speed persists across a reload", s.speed === "1.5", s.speed);
// One speed for every agent (the owner, 2026-12-17): set with this agent, another speaks at it.
const AGENT_B = await ev(`__fv.state.sessions.find((x) => x.session_id !== ${JSON.stringify(VOICE)})?.session_id`);
await ev(`(__fv.selectSession(${JSON.stringify(AGENT_B)}), __fv.loadSessions(), true)`);
await sleep(1200);
const other = await ev(`({ shown: document.querySelector('#transport .tp-speed')?.textContent, speed: __fv.state.speed, roster: __fv.state.sessions.every((x) => x.speed === 1.5) })`);
check("another agent speaks at the same speed (one for all)", other.speed === 1.5 && other.roster, JSON.stringify(other));
await ev(`(__fv.selectSession(${JSON.stringify(VOICE)}), true)`);
await until(`document.querySelectorAll('#transcript .msg.assistant').length === 20`, 10000);
await sleep(800);
await pickSpeed("1");
await sleep(700);

// Up to 4x (Casey, 2026-11-12)
// 4x is a clip made at 1.25 (voicespeed.js) played at 3.2, pitch kept; a replay of a long
// reply keeps the highlight on the sentence sounding, and a sentence takes about a quarter of
// its 1x time. Muted (--mute-audio): nothing is heard on the Mac.
const opts = await ev(`[...document.querySelectorAll('#voiceSpeed option')].map((o) => o.value).join()`);
check("the speed lists go to 4x", opts === "0.75,1,1.25,1.5,1.75,2,2.5,3,3.5,4", opts);
await tapEl("#transport .tp-speed");
await sleep(300);
const dl4 = await ev(`(() => { const d = document.getElementById('speedDialog'); const os = [...d.querySelectorAll('.sd-opt')];
  const fits = os.every((o) => o.scrollWidth <= o.clientWidth + 1); const c = d.querySelector('.sd-card').getBoundingClientRect();
  return { n: os.length, last: os[os.length - 1].textContent, fits, inside: c.left >= 0 && c.right <= innerWidth, sw: document.scrollingElement.scrollWidth, vw: innerWidth }; })()`);
check("the dialog offers 0.75x to 4x, labels fit, no sideways scroll", dl4.n === 10 && dl4.last === "4x" && dl4.fits && dl4.inside && dl4.sw <= dl4.vw, JSON.stringify(dl4));
await tapEl("#speedDialog .sd-done");
await sleep(200);
await pickSpeed("4");
sn = await ev(speedNow);
check("4x chosen: saved 4, shown 4x, the menu agrees", sn.saved === 4 && sn.shown === "4x" && (await ev(`document.getElementById('voiceSpeed').value`)) === "4", JSON.stringify(sn));
await sleep(700); // the save is debounced
check("4x is saved on the bridge (mock keeps 0.5 to 4)", (await ev(`fetch('api/sessions/${VOICE}/voice').then((r) => r.json()).then((j) => j.speed)`)) === 4);
await ev(`(window.__tts = [], window.__ttsLen = 40, window.__starts = [], window.__lit = [], true)`);
// Reply 6 (fourteen sentences). Every clip start (with its rate and synth speed) and, every 50 ms, the lit sentence against the one sounding.
await ev(`(() => { let last = null; clearInterval(window.__probe); window.__probe = setInterval(() => {
  const q = __fv.queue, a = q.audio, it = q.started; if (!it || !a) return;
  if (it !== last) { last = it; window.__starts.push({ t: performance.now(), rate: a.playbackRate, pitch: a.preservesPitch !== false, synth: it.opts?.speed, text: it.text.slice(0, 24) }); }
  const hl = document.querySelector('#transcript mark.speaking'); if (!a.paused) window.__lit.push([hl ? hl.textContent.replace(/\\s+/g, ' ').trim().slice(0, 16) : null, it.text.replace(/\\s+/g, ' ').trim().slice(0, 16)]);
}, 20); return true; })()`);
await ev(`(document.querySelectorAll('#transcript .msg.assistant')[5].querySelector('.replay-btn').click(), true)`);
await sounding();
await until(`window.__starts.length >= 6 || !__fv.queue.isActive`, 20000);
const run4 = await ev(`({ starts: window.__starts, sent: window.__tts.map((x) => x.speed), lit: window.__lit })`);
const st4 = run4.starts.slice(1, 6);
check("4x: each clip is asked for at synth speed 1.25", run4.sent.length >= 3 && run4.sent.every((x) => Number(x) === 1.25), JSON.stringify(run4.sent));
check("4x: every clip starts at playbackRate 3.2, pitch kept", st4.length >= 4 && st4.every((x) => x.rate === 3.2 && x.pitch), JSON.stringify(st4.map((x) => [x.rate, x.pitch, x.synth])));
const gaps = st4.slice(1).map((x, i) => x.t - st4[i].t).sort((a, b) => a - b);
const med = gaps[Math.floor(gaps.length / 2)];
// A 40-character clip is 2 s at 1x in the mock (tone_wav: 0.05 s a character over the synth speed), so 0.5 s at 4x.
check("4x: a sentence takes about a quarter of its 1x time", med > 350 && med < 900, `median ${Math.round(med)} ms between clip starts (1x: 2000)`);
const off = run4.lit.filter(([h, t]) => h !== null && h !== t);
check("4x: the highlight stays on the sentence sounding", run4.lit.length > 20 && off.length <= 2, `${off.length} of ${run4.lit.length} samples off: ${JSON.stringify(off.slice(0, 3))}`);
await ev(`(__fv.queue.flush(), true)`);
await waitIdle(3000);
// Mid-reply (reply 12, not yet made at 1.25, so nothing comes from the clip cache): from 1x to 4x. The clip sounding speeds up at once (its rate), the ones not fetched
// yet are made at 1.25, and each starts at its own rate.
await pickSpeed("1");
await sleep(700);
await ev(`(window.__tts = [], window.__starts = [], window.__ttsLen = 70, true)`);
await ev(`(document.querySelectorAll('#transcript .msg.assistant')[11].querySelector('.replay-btn').click(), true)`);
await sounding();
await sleep(400);
const r1 = await ev(speedNow);
const t0 = await ev(`window.__tts.length`);
await pickSpeed("4");
await sleep(150);
const r2 = await ev(speedNow);
check("mid-reply 1x to 4x: the clip sounding goes to 4 at once", r1.rate === 1 && r2.rate === 4 && r2.shown === "4x", JSON.stringify([r1.rate, r2.rate, r2.shown]));
await until(`window.__starts.length >= 6 || !__fv.queue.isActive`, 25000);
const mid = await ev(`({ starts: window.__starts.map((x) => [x.rate, x.synth]), sent: window.__tts.map((x) => x.speed) })`);
const after = mid.sent.slice(t0);
check("mid-reply: the clips asked for after the change are made at 1.25", after.length >= 2 && after.every((x) => Number(x) === 1.25), JSON.stringify(mid.sent));
check("mid-reply: each later clip starts at its own rate (made at 1: 4; made at 1.25: 3.2)", mid.starts.slice(1).every(([r, sy]) => r === 4 / Math.min(1.25, sy)) && mid.starts.some(([r]) => r === 3.2), JSON.stringify(mid.starts));
await ev(`(clearInterval(window.__probe), __fv.queue.flush(), true)`);
await waitIdle(3000);
await pickSpeed("1");
await sleep(700);

// ---- 320 x 640 ----
await open(320, 640, true);
const micNarrow = await micWithout();
await tapEl("#transport .tp-play");
await sounding();
s = await S();
check("320 px: bar fits, right of the pill, no sideways scroll", s.shown && besidePill(s) && s.bar[0] + s.bar[2] <= s.vw && s.sw <= s.vw, JSON.stringify(s));
check("320 px: mic button unchanged", s.mic === micNarrow, `${micNarrow} vs ${s.mic}`);
await ev(`(__fv.queue.flush(), true)`);
await waitIdle(3000);

// ---- desktop 1280 x 800 ----
await open(1280, 800, false);
const micDesk = await micWithout();
await ev(`(document.querySelector('#transport .tp-play').click(), true)`);
await sounding();
await sleep(400);
s = await S();
check("desktop: plays, bar right of the pill, mic unchanged", s.idx === LAST && s.bar[0] >= s.pillRight && s.mic === micDesk, JSON.stringify(s));
await shot("transport-desktop", 1280, 800);
// Space is still the mic key, not the focused transport button.
check("a transport tap does not keep focus (Space stays the mic key)", (await ev(`(document.querySelector('#transport .tp-stop').focus(), document.querySelector('#transport .tp-stop').click(), document.activeElement?.closest?.('#transport') == null)`)) === true);

console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
cleanup();
process.exit(fails ? 1 : 0);
