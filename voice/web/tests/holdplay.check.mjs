// Headless check: a reply's play button, tap versus hold (Casey, 2026-11-18: [the owner's words, omitted]
//
// ).
// Real touches (CDP touch input) at iPhone size, every reply already heard (the usual case; the
// old run took only unplayed replies, so a hold there played one reply, the same as a tap).
//   1. A quick tap plays only that reply and stops.
//   2. A hold plays that reply, then every later reply in order; the hold gives a haptic, a
//      "Playing on" note and a ring and badge on the playing reply's button (also on later ones);
//      the release after the hold is not a tap.
//   3. A tap on the playing button during the run pauses it (2026-12-06: pause, not stop); the
//      transport's Stop then stops it all.
//   4. Muted: a hold says nothing, says "Muted. Unmute to hear it." and gives no haptic.
// Muted Chrome, mock server. Needs Chrome and node 22.
//   node web/tests/holdplay.check.mjs
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const profile = checkTemp("holdplay");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, "--mute-audio",
  "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  for (let i = 0; i < 20; i++) { try { rmSync(profile, { recursive: true, force: true }); break; } catch {} }
};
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

const BASE = `http://127.0.0.1:${PORT}`;
const SID = "22222222-aaaa-4bbb-8ccc-000000000002";
const REPLIES = { hpA: "Alpha report is done.", hpB: "Bravo checked the boards.", hpC: "Charlie shipped the fixtures.", hpD: "Delta is the last one." };
const WORD = { hpA: /Alpha/, hpB: /Bravo/, hpC: /Charlie/, hpD: /Delta/ };
const tts = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
/** Which replies were spoken in the tts log since index t0, in the order they were first asked for. */
const spokenSince = async (t0) => {
  const out = [];
  for (const t of (await tts()).slice(t0)) for (const [k, re] of Object.entries(WORD)) if (re.test(t) && !out.includes(k)) out.push(k);
  return out;
};
const idle = () => ev(`!__fv.queue.isActive && !__fv.state.replay`);
const waitIdle = async (ms = 20000) => { for (let t = 0; t < ms && !(await idle()); t += 150) await sleep(150); return idle(); };

/** Where a reply's play button is on screen now (brought into view first, as he would see it),
 *  once the transcript has stopped moving (the view glides after speech ends). */
const btnAt = async (msgId) => {
  let last = null;
  for (let i = 0; i < 30; i++) {
    const p = await ev(`(() => { const m = document.getElementById(${JSON.stringify(msgId)}), t = document.getElementById("transcript");
      const r0 = m.getBoundingClientRect(), tb = t.getBoundingClientRect();
      if (r0.top < tb.top + 40 || r0.bottom > tb.bottom - 40) m.scrollIntoView({ block: "center", behavior: "instant" });
      const b = m.querySelector(":scope > .replay-rail > .replay-btn"), r = b.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2, h = document.elementFromPoint(x, y);
      return { x, y, hit: !!h && (h === b || b.contains(h)) }; })()`);
    if (last && Math.abs(last.x - p.x) < 0.5 && Math.abs(last.y - p.y) < 0.5) return p;
    last = p;
    await sleep(200);
  }
  return last;
};
const touchDown = (p) => cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
const touchUp = () => cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
const tap = async (p) => { await touchDown(p); await sleep(70); await touchUp(); await sleep(250); };

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
for (let i = 0; i < 60 && !(await ev(`typeof __fv !== 'undefined' && Boolean(__fv.state)`)); i++) await sleep(250);
await ev(`(__fv.selectSession(${JSON.stringify(SID)}), true)`);
await sleep(2000);
// Four replies, his messages between them, all already heard. A haptic bridge stand-in records.
await ev(`(() => { localStorage.setItem('fleetvoice.lastTouchAt', String(Date.now()));
  __fv.state.quiet = false; __fv.state.voiceOff = false; __fv.state.talkMuted = false;
  window.__haptics = [];
  window.Capacitor = { Plugins: { Haptics: { impact: (o) => window.__haptics.push(o), selectionChanged() {} } } };
  const R = ${JSON.stringify(REPLIES)};
  let n = 0;
  for (const [id, text] of Object.entries(R)) {
    if (n++) __fv.addMessage('user', 'And then ' + n, Date.now() - 60000 + n * 1000);
    __fv.addMessage('assistant', text, Date.now() - 60000 + n * 1000 + 500).id = id;
  }
  for (const m of document.querySelectorAll('#transcript .msg.assistant')) m.classList.remove('unplayed', 'unheard');
  return true; })()`);
await sleep(500);
if (!(await waitIdle(8000))) await ev(`(__fv.queue.flush(), true)`);

// 1. A quick tap on Alpha's button: Alpha, and nothing after it.
let p = await btnAt("hpA");
check("Alpha's play button is on screen and tappable", p.hit, JSON.stringify(p));
let t0 = (await tts()).length;
await tap(p);
check("tap: a single play (not a run)", (await ev(`!!__fv.state.replay && __fv.state.replay.run === false && __fv.state.replay.group.length === 1`)),
  JSON.stringify(await ev(`__fv.state.replay && { run: __fv.state.replay.run, n: __fv.state.replay.group.length }`)));
check("tap: no 'playing on' ring or badge", !(await ev(`document.querySelector('#transcript .msg.run')`)));
check("tap: it stops by itself", await waitIdle());
await sleep(800); // nothing starts after it
let said = await spokenSince(t0);
check("tap: only Alpha was spoken", said.join() === "hpA" && (await idle()), JSON.stringify(said));
check("tap: no haptic", (await ev(`window.__haptics.length`)) === 0);

// 2. A hold on Alpha's button: Alpha, Bravo, Charlie, Delta, in order.
p = await btnAt("hpA");
t0 = (await tts()).length;
await touchDown(p);
await sleep(300);
check("hold: before the threshold nothing plays yet", !(await ev(`!!__fv.state.replay`)));
await sleep(500);
const fired = await ev(`({ run: __fv.state.replay?.run, ids: (__fv.state.replay?.group || []).map((m) => m.id),
  haptics: window.__haptics.length, flash: document.getElementById('statusFlash')?.hidden ? '' : document.getElementById('statusFlash')?.textContent })`);
await touchUp();
await sleep(250);
check("hold: a run of Alpha and every reply after it, heard or not", fired.run === true && fired.ids.join() === "hpA,hpB,hpC,hpD", JSON.stringify(fired));
check("hold: a haptic tick when it takes", fired.haptics === 1, JSON.stringify(fired));
check("hold: the note says it plays on", /Playing on: 3 more/.test(fired.flash || ""), JSON.stringify(fired.flash));
check("hold: the release is not a tap (the run goes on)", await ev(`__fv.state.replay?.run === true`));
let seen = { ring: false, laterRing: false, label: "" };
for (let t = 0; t < 20000 && !(await idle()); t += 100) {
  const s = await ev(`(() => { const m = document.querySelector('#transcript .msg.playing'); if (!m) return null;
    const b = m.querySelector('.replay-btn'), cs = getComputedStyle(b), badge = getComputedStyle(b, '::after').content;
    return { id: m.id, run: m.classList.contains('run'), ring: cs.boxShadow.includes('3px'), badge, label: b.getAttribute('aria-label') }; })()`);
  if (s?.run && s.ring && s.badge && s.badge !== "none") {
    seen.ring = true;
    seen.label = s.label;
    if (s.id !== "hpA") seen.laterRing = true;
  }
  await sleep(100);
}
check("hold: the playing reply's button shows the run (ring and badge)", seen.ring, JSON.stringify(seen));
check("hold: a later reply in the run shows it too", seen.laterRing, JSON.stringify(seen));
check("hold: its label says a tap pauses the run", seen.label === "Pause playing on", JSON.stringify(seen));
said = await spokenSince(t0);
check("hold: Alpha, Bravo, Charlie, Delta spoken in order", said.join() === "hpA,hpB,hpC,hpD", JSON.stringify(said));
check("hold: the ring goes when the run ends", !(await ev(`document.querySelector('#transcript .msg.run')`)));

// 3. During a run, a tap on the playing reply's button stops it all.
p = await btnAt("hpB");
await touchDown(p);
await sleep(800);
const runB = await ev(`(__fv.state.replay?.group || []).map((m) => m.id).join()`);
await touchUp();
await sleep(250);
let playing = "";
for (let t = 0; t < 8000 && !playing; t += 100) { playing = await ev(`document.querySelector('#transcript .msg.playing')?.id || ''`); await sleep(100); }
check("a hold on Bravo starts a run from Bravo", runB === "hpB,hpC,hpD" && !!playing, JSON.stringify({ runB, playing }));
t0 = (await tts()).length;
await tap(await btnAt(playing));
await sleep(400);
check("a tap on the playing button pauses the run (as the transport's Pause)", await ev(`__fv.queue.isActive && __fv.queue.paused && (__fv.state.replay?.group || []).length === 3`));
await ev(`(document.querySelector('#transport .tp-stop').click(), true)`);
check("the transport's Stop stops the run", await waitIdle(3000));
await sleep(1500);
check("nothing more is spoken after the stop", (await idle()) && (await spokenSince(t0)).filter((k) => k !== playing).length === 0, JSON.stringify(await spokenSince(t0)));

// 4. Muted: a hold says nothing, says why, and gives no haptic.
await ev(`(document.getElementById('muteBtn').click(), true)`);
check("the Muted button mutes", (await ev(`__fv.state.talkMuted`)) === true);
const h0 = await ev(`window.__haptics.length`);
t0 = (await tts()).length;
p = await btnAt("hpA");
await touchDown(p);
await sleep(800);
const flashText = await ev(`document.getElementById('statusFlash')?.textContent || ''`);
await touchUp();
await sleep(1500);
check("muted: a hold says nothing", (await idle()) && (await tts()).length === t0, JSON.stringify((await tts()).slice(t0)));
check("muted: it says 'Muted. Unmute to hear it.'", flashText === "Muted. Unmute to hear it.", JSON.stringify(flashText));
check("muted: no haptic", (await ev(`window.__haptics.length`)) === h0);
await ev(`(document.getElementById('muteBtn').click(), true)`);

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
