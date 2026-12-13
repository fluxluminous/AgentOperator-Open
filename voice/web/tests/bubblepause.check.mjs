// Headless check: a reply's text is only text, and its play button is play and pause. Casey,
// 2026-12-06: [the owner's words, omitted]
//
// 
// Mock mode, phone 390x844 (touch) and the Mac page 1280x860 (mouse): a tap on the text plays,
// pauses and resumes nothing (idle, playing, paused); the play button plays the reply, shows the
// transport's pause glyph while it plays, pauses exactly as the transport (position, clip and
// highlight held; play glyph while held), resumes the same reply mid-sentence, and another
// reply's button switches to that one from its beginning; the transport's Stop still stops; a
// finished reply shows play. Logs bubble-play, bubble-pause, bubble-resume with sid and reply,
// and never text-tap. SHOTS=dir saves the playing bubble at 390 px.
//   node web/tests/bubblepause.check.mjs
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

const profile = checkTemp("bubblepause");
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
    pillRight: Math.round(s.right), vw: innerWidth, sw: document.scrollingElement.scrollWidth,
    t: __fv.queue.audio ? __fv.queue.audio.currentTime : 0, item: __fv.queue.playing ? __fv.queue.playing.text.slice(0, 30) : null };
})()`;
const S = () => ev(st);
const click = (cls) => ev(`(document.querySelector('#transport ${cls}').click(), true)`);
/** A real tap (CDP touch) at the centre of an element; returns what was under the finger. */
const tapEl = async (sel) => {
  // While a reply plays the view follows it and the transcript moves: tap once the target is still.
  const at = () => ev(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  let p = await at();
  for (let i = 0, still = 0; i < 40 && still < 3; i++) {
    await sleep(120);
    const q = await at();
    still = q.x === p.x && q.y === p.y ? still + 1 : 0;
    p = q;
  }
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
  if (!session) return;
  await ev(`(__fv.selectSession(${JSON.stringify(VOICE)}), true)`);
  await until(`document.querySelectorAll('#transcript .msg.assistant').length === 20`, 10000);
  await sleep(800);
}
const LAST = 19;

// A point on a visible line of reply i's text (not its play button, not a link), or null.
const ptOf = (i) => ev(`(() => {
  const el = document.querySelectorAll('#transcript .msg.assistant')[${i}];
  const tr = document.getElementById('transcript').getBoundingClientRect();
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    if (!n.textContent.trim() || n.parentElement.closest('.replay-btn, a, button, .who')) continue; // the reply's text, not its name label
    const r = document.createRange(); r.selectNodeContents(n);
    for (const b of r.getClientRects()) {
      const x = b.left + Math.min(30, b.width / 2), y = b.top + b.height / 2;
      if (y < tr.top + 20 || y > tr.bottom - 20) continue;
      const hit = document.elementFromPoint(x, y);
      if (hit && el.contains(hit) && !hit.closest('.replay-btn, a, button')) return { x, y };
    }
  }
  return null; })()`);
const touch = (type, x, y) => cdp("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
const tapAt = async (pt) => { await touch("touchStart", pt.x, pt.y); await sleep(60); await touch("touchEnd"); };
const visibleOther = async (not) => {
  for (let i = LAST; i >= 0; i--) if (i !== not) { const p = await ptOf(i); if (p) return { i, p }; }
  return null;
};
const ttsSince = (n) => ev(`window.__tts.slice(${n}).map((x) => x.text.slice(0, 40))`);

const btnFace = (i) => ev(`(() => { const el = document.querySelectorAll('#transcript .msg.assistant')[${i}]; const b = el.querySelector('.replay-btn');
  const shown = (s) => getComputedStyle(b.querySelector(s)).display !== 'none';
  return { pause: shown('.i-pause'), play: shown('.i-play'), stop: !!b.querySelector('.i-stop'), label: b.getAttribute('aria-label'),
    playing: el.classList.contains('playing'), held: el.classList.contains('held') }; })()`);
/** A real tap (CDP touch, or a mouse click on the Mac page) on reply i's play button. */
const tapBtn = async (i, mouse = false) => {
  const p = await ev(`(() => { const b = document.querySelectorAll('#transcript .msg.assistant')[${i}].querySelector('.replay-btn');
    b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (mouse) return clickAt(p);
  await touch("touchStart", p.x, p.y);
  await sleep(60);
  await touch("touchEnd");
};
const mouse = (type, x, y) => cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
const clickAt = async (p) => { await mouse("mousePressed", p.x, p.y); await sleep(60); await mouse("mouseReleased", p.x, p.y); };
const logs = (name) => ev(`(window.__clogData || []).filter((x) => x.ev === ${JSON.stringify(name)})`);
const firstWords = (n) => ev(`(window.__tts || []).slice(${n}).map((x) => x.text.slice(0, 28))`);

for (const [label, w, h, mobile] of [["phone", 390, 900, true], ["mac", 1280, 860, false]]) {
  await open(w, h, mobile);
  await ev(`(window.__ttsLen = 160, window.__clogData = [], true)`); // clips of about 8 s: room to pause and resume mid-sentence
  const tapText = (pt) => (mobile ? tapAt(pt) : clickAt(pt));

  // 1. Nothing loaded: a tap on a reply's text plays nothing.
  let pt = await ptOf(LAST);
  check(`${label}: a visible point on the last reply's text`, !!pt);
  let n0 = await ev(`(window.__tts || []).length`);
  await tapText(pt);
  await sleep(1500);
  let s = await S();
  check(`${label}: nothing loaded, a tap on the text plays nothing`, !s.active && (await ev(`(window.__tts || []).length`)) === n0, JSON.stringify(s));
  await ev(`(window.getSelection().removeAllRanges(), true)`);

  // 2. Its play button: plays it, and the button shows the pause glyph.
  let f = await btnFace(LAST);
  check(`${label}: idle, the button shows play`, f.play && !f.pause && !f.stop && f.label === "Read this reply aloud", JSON.stringify(f));
  await tapBtn(LAST, !mobile);
  await sounding();
  await sleep(700);
  s = await S();
  f = await btnFace(LAST);
  check(`${label}: its play button plays it`, s.active && !s.paused && s.idx === LAST, JSON.stringify(s));
  check(`${label}: playing, the button shows the pause glyph (not stop)`, f.playing && !f.held && f.pause && !f.play && !f.stop && f.label === "Pause reading", JSON.stringify(f));
  if (mobile) await shot("bubble-pause-glyph-playing-390", w, h);
  let log = (await logs("bubble-play")).pop();
  check(`${label}: logged bubble-play with sid and reply`, log && log.sid === VOICE && typeof log.reply === "string" && !("text" in log), JSON.stringify(log));

  // 3. While it plays, a tap on its text (and on another reply's text) changes nothing.
  pt = await ptOf(LAST);
  await tapText(pt);
  await sleep(900);
  let s2 = await S();
  check(`${label}: playing, a tap on its text does not pause it`, s2.active && !s2.paused && s2.idx === LAST && s2.playing === "true", JSON.stringify(s2));
  let other = await visibleOther(LAST);
  await tapText(other.p);
  await sleep(900);
  s2 = await S();
  check(`${label}: playing, a tap on another reply's text neither pauses nor switches`, s2.active && !s2.paused && s2.idx === LAST, JSON.stringify(s2));
  await ev(`(window.getSelection().removeAllRanges(), true)`);

  // 4. The button pauses: exactly the transport's pause (position, clip and highlight held).
  const before = await S();
  n0 = await ev(`(window.__tts || []).length`);
  await tapBtn(LAST, !mobile);
  await sleep(400);
  const p1 = await S();
  await sleep(1200);
  const p2 = await S();
  f = await btnFace(LAST);
  check(`${label}: the button pauses (pill audio-paused, transport shows Play)`, p2.paused && p2.active && p2.pill === "audio-paused" && p2.playing === "false", JSON.stringify(p2));
  check(`${label}: paused, position, clip and highlight held`, Math.abs(p2.t - p1.t) < 0.05 && p2.item === before.item && p2.idx === LAST && p2.hl === before.hl, JSON.stringify([p1.t, p2.t]));
  check(`${label}: paused, the button shows play again (held)`, f.playing && f.held && f.play && !f.pause && f.label === "Resume reading", JSON.stringify(f));
  log = (await logs("bubble-pause")).pop();
  check(`${label}: logged bubble-pause with sid and reply`, log && log.sid === VOICE && typeof log.reply === "string", JSON.stringify(log));

  // 5. Paused: a tap on the text resumes nothing.
  pt = await ptOf(LAST);
  await tapText(pt);
  await sleep(900);
  const p3 = await S();
  check(`${label}: paused, a tap on the text does not resume`, p3.paused && Math.abs(p3.t - p2.t) < 0.05, JSON.stringify(p3));
  await ev(`(window.getSelection().removeAllRanges(), true)`);

  // 6. The button again: resumes the same reply from where it stopped (no new clip for a restart).
  await tapBtn(LAST, !mobile);
  await sleep(700);
  const r1 = await S();
  f = await btnFace(LAST);
  const fetched = await firstWords(n0);
  check(`${label}: the button again resumes mid-sentence`, !r1.paused && r1.playing === "true" && r1.item === p2.item && r1.t > p2.t && r1.idx === LAST, JSON.stringify([p2.t, r1.t, p2.item, r1.item]));
  check(`${label}: resumed, no restart was asked for`, !fetched.some((x) => /sentence 1 /.test(x)), JSON.stringify(fetched));
  check(`${label}: resumed, the button shows pause again`, f.pause && !f.held && f.label === "Pause reading", JSON.stringify(f));
  log = (await logs("bubble-resume")).pop();
  check(`${label}: logged bubble-resume with sid and reply`, log && log.sid === VOICE && log.reply === (await logs("bubble-pause")).pop()?.reply, JSON.stringify(log));

  // 7. Another reply's play button while this one plays: that one, from its beginning.
  other = await visibleOther(LAST);
  n0 = await ev(`(window.__tts || []).length`);
  await tapBtn(other.i, !mobile);
  await until(`__fv.queue.audible && [...document.querySelectorAll('#transcript .msg.assistant')].findIndex((x) => x.classList.contains('playing')) === ${other.i}`);
  await sleep(300);
  s = await S();
  const words = await firstWords(n0);
  const fo = await btnFace(other.i);
  const fl = await btnFace(LAST);
  check(`${label}: another reply's button switches to it`, s.idx === other.i && !s.paused, JSON.stringify([other.i, s.idx]));
  check(`${label}: from its beginning`, words.length > 0 && words[0].startsWith(`Reply ${other.i + 1} `) && !/sentence [2-9]/.test(words[0]), JSON.stringify(words));
  check(`${label}: its button shows pause, the old one play`, fo.pause && !fo.play && fl.play && !fl.pause && !fl.playing, JSON.stringify([fo, fl]));

  // 8. The transport's Stop keeps its meaning: stopped, every button back to play.
  await click(".tp-stop");
  await waitIdle(5000);
  await sleep(300);
  s = await S();
  f = await btnFace(other.i);
  check(`${label}: transport Stop stops`, !s.active, JSON.stringify(s));
  check(`${label}: stopped, the button shows play`, f.play && !f.pause && !f.playing && !f.held && f.label === "Read this reply aloud", JSON.stringify(f));

  // 9. Played to its end: back to play.
  await ev(`(window.__ttsLen = 8, true)`);
  await tapBtn(LAST, !mobile);
  await sounding();
  await waitIdle(30000);
  await sleep(300);
  f = await btnFace(LAST);
  check(`${label}: reply finished, the button shows play`, f.play && !f.pause && !f.playing && !f.held && f.label === "Read this reply aloud", JSON.stringify(f));

  check(`${label}: no text-tap log lines`, (await logs("text-tap")).length === 0);
}

console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
cleanup();
process.exit(fails ? 1 : 0);
