// Headless check: one gesture, a quick tap on the transcript text, is play and pause
// (taptoggle.js). While an agent is talking, a quick tap on the text pauses it, and the same
// quick tap on a bubble plays it. Mock
// mode, muted, phone 393x852: a tap on the spoken bubble pauses (no new TTS, position and
// highlight kept, bar and pill say paused), a tap again resumes mid-reply; a tap on another
// bubble while speaking only pauses; while paused a tap on another bubble plays it from the
// tapped word; a link tap does not pause; a drag, a long-press and a double tap do not pause;
// a tap does not start the manual-scroll hold; with nothing loaded a tap on a bubble plays it.
//   node web/tests/tappause.check.mjs
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

const profile = mkdtempSync(join(tmpdir(), "tappause-"));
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

await open(393, 852, true);
await ev(`(window.__ttsLen = 70, true)`); // clips of about 3.5 s: room to pause mid-sentence
await tapEl("#transport .tp-play");
await sounding();
await sleep(900);

// 1. A tap on the spoken bubble pauses: position, item and highlight kept; nothing new fetched.
let pt = await ptOf(LAST);
check("a visible point on the spoken bubble", !!pt);
const before = await S();
const n0 = await ev(`window.__tts.length`);
await tapAt(pt);
await sleep(500);
const a1 = await S();
await sleep(1200);
const a2 = await S();
const fetched = await ttsSince(n0);
await shot("tappause-phone-paused", 393, 852);
check("tap on the spoken bubble pauses (pill audio-paused, bar shows Play)", a1.paused && a2.pill === "audio-paused" && a2.playing === "false" && a2.playLabel === "Resume", JSON.stringify(a2));
check("paused: position held, same clip, same bubble, highlight kept", Math.abs(a2.t - a1.t) < 0.05 && a1.t > 0.2 && a2.item === before.item && a2.idx === LAST && a2.hl === before.hl, JSON.stringify([a1.t, a2.t, before.hl, a2.hl]));
check("paused: no TTS for a restart or another message", fetched.every((x) => /^Reply 20 /.test(x) && !before.item?.startsWith(x.slice(0, 30))), JSON.stringify(fetched));
check("a tap does not start the manual-scroll hold", (await ev(`!__fv.view.manualAt && !document.querySelector('#jumpNow:not([hidden])')`)) === true);

// 2. A tap again resumes mid-reply.
await tapAt(pt);
await sleep(700);
const a3 = await S();
check("tap again resumes mid-sentence (same clip, later position)", a3.item === a2.item && a3.t > a2.t && !a3.paused && a3.playing === "true" && a3.idx === LAST, JSON.stringify([a2.t, a3.t, a3.playing]));

// 3. A tap on another bubble while speaking only pauses it.
let other = await visibleOther(LAST);
check("another reply is on screen", !!other);
await tapAt(other.p);
await sleep(500);
const b1 = await S();
check("tap on another bubble while speaking pauses (does not start it)", b1.paused && b1.pill === "audio-paused" && b1.idx === LAST && b1.item === a3.item, JSON.stringify(b1));

// 4. While paused, a tap on another bubble plays that one (from the tapped word).
other = await visibleOther(LAST);
await tapAt(other.p);
await sounding();
await sleep(400);
const b2 = await S();
check("paused: tap on another bubble plays it", b2.idx === other.i && !b2.paused && b2.playing === "true", JSON.stringify([other.i, b2.idx, b2.item]));

// 5. A link: opens (its click arrives) and does not pause.
await ev(`(window.__linkClicks = 0, true)`);
const lk = await visibleOther(-1);
await ev(`(() => { const r = document.caretRangeFromPoint(${lk.p.x}, ${lk.p.y}); const a = document.createElement('a');
  a.className = 'msg-link'; a.href = 'https://example.com/x'; a.target = '_blank'; a.textContent = 'LINKWORD'; a.id = 'tlink';
  r.insertNode(a);
  // Counted ahead of the app's own capture-phase link handler (bindLinks stops propagation), and
  // kept from opening a real tab, which would stall the headless page.
  document.addEventListener('click', (e) => { if (e.target.closest?.('#tlink')) { window.__linkClicks++; e.preventDefault(); } }, true);
  return true; })()`);
await tapEl("#tlink");
await sleep(600);
const c1 = await S();
check("a link tap reaches the link and does not pause", (await ev(`window.__linkClicks`)) === 1 && !c1.paused && c1.playing === "true", JSON.stringify(c1));
await ev(`(document.getElementById('tlink').remove(), true)`);

// 6. A drag does not pause.
let q = (await visibleOther(-1)).p;
await touch("touchStart", q.x, q.y);
for (let k = 1; k <= 5; k++) { await sleep(30); await touch("touchMove", q.x, q.y - 12 * k); }
await touch("touchEnd");
await sleep(600);
check("a drag does not pause", !(await S()).paused);

// 7. A long-press (selection) does not pause.
q = (await visibleOther(-1)).p;
await touch("touchStart", q.x, q.y);
await sleep(700);
await touch("touchEnd");
await sleep(600);
check("a long-press does not pause", !(await S()).paused);
await ev(`(window.getSelection().removeAllRanges(), true)`);

// 8. A double tap (word selection) does not pause.
q = (await visibleOther(-1)).p;
await tapAt(q);
await sleep(80);
await tapAt(q);
await sleep(700);
check("a double tap does not pause", !(await S()).paused);
await ev(`(window.getSelection().removeAllRanges(), true)`);

// 9. Holding the mic: a tap does nothing extra.
await ev(`(__fv.state.hold = { confirmed: true, released: false }, true)`);
q = (await visibleOther(-1)).p;
await tapAt(q);
await sleep(500);
check("a tap while the mic is held does nothing", !(await S()).paused);
await ev(`(__fv.state.hold = null, __fv.renderStatus(), true)`);

// 10. Nothing loaded: a tap on a bubble plays it.
await ev(`(__fv.queue.flush(), true)`);
await waitIdle(3000);
await sleep(500);
const idle = await visibleOther(-1);
await tapAt(idle.p);
await sounding();
await sleep(300);
const d1 = await S();
check("nothing loaded: a tap on a bubble plays it", d1.active && d1.idx === idle.i && d1.playing === "true", JSON.stringify([idle.i, d1.idx]));
await ev(`(__fv.queue.flush(), true)`);

console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
cleanup();
process.exit(fails ? 1 : 0);
