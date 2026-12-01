// Headless check: the side keys while a reply speaks (sidekeys.js, app.js).
// Mock mode, muted, phone 393x852, a fake ButtonLink (Left ch_up, Right ch_down, as a Pryme)
// and a fake NowPlaying (the shell's path when the app is away):
//  1. Right: the next sentence of the reply; Left mid-sentence: the sentence before, again one
//     more back, at the first sentence that one again
//  2. Right held 2.1 s (side hold line 1 s, then a step every 0.8 s): two 0.5x steps click in (a tick each), the player's rate follows, pitch
//     kept; released, the speed stays; a skip keeps it
//  3. Left held: one step slower
//  4. held long: stops at 3x with the "can't go further" taps
//  5. the next reply starts at the user's normal speed
//  6. the shell's "faster" and "sentenceNext" (app away) act the same on the page's reply
//  7. nothing speaking: a hold changes nothing
//  8. a saved map (Left press = Previous pinned agent, Right = Next): a reply
//     speaking, a press still skips a sentence and stays on this agent; nothing speaking, the
//     saved press runs (a pinned agent step)
//   node web/tests/sidekeys.check.mjs
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync } from "node:fs";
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
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const profile = mkdtempSync(join(tmpdir(), "sidekeys-"));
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
  for (let i = 0; i < 150; i++) {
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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 600));
  return r.result?.result?.value;
};
const until = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(80)) if (await ev(expr)) return true;
  return false;
};

const VOICE = "11111111-aaaa-4bbb-8ccc-000000000001";
const say = (i, n) => Array.from({ length: n }, (_, k) => `Reply ${i} sentence ${k + 1} is about item ${i} and says enough to be heard.`).join(" ");
const history = [];
for (let i = 1; i <= 4; i++) {
  history.push({ role: "user", text: `question ${i}?`, ts: `2026-11-10T08:0${i}:00Z` });
  history.push({ role: "assistant", text: say(i, 12), ts: `2026-11-10T08:0${i}:05Z` });
}

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
  const H = ${JSON.stringify(history)};
  const real = window.fetch.bind(window);
  window.fetch = async (url, opts) => {
    const u = String(url);
    if (/api\\/sessions\\/[^/]+\\/transcript/.test(u)) return new Response(JSON.stringify(H), { headers: { "Content-Type": "application/json" } });
    if (/api\\/tts/.test(u) && opts?.body) { // clips of about 3 s: room to hold a key mid-sentence
      const b = JSON.parse(opts.body);
      b.text = String(b.text).slice(0, 60).padEnd(60, ".");
      opts = { ...opts, body: JSON.stringify(b) };
    }
    return real(url, opts);
  };
  const ok = (v = {}) => Promise.resolve(v);
  const BL = {}, NP = {};
  const H2 = (window.__hap = { tick: 0, light: 0 });
  window.__btn = { fire: (button, phase) => (BL.button || []).forEach((f) => f({ device: "dev1", button, phase, t: Date.now() })) };
  window.__np = { fire: (act) => (NP.remote || []).forEach((f) => f({ cmd: act, act, appActive: false })) };
  window.Capacitor = { Plugins: {
    Haptics: { selectionChanged: () => (H2.tick++, ok()), impact: ({ style } = {}) => (style === "LIGHT" && H2.light++, ok()), notification: () => ok() },
    ButtonLink: {
      addListener: (n, f) => ((BL[n] ||= []).push(f), ok()),
      status: () => ok({ supported: true, multipress: { gapMs: 450, holdMs: 600, pins: 0, grammar: 2, plan: 1 },
        devices: [{ id: "dev1", name: "PTT-M", connected: true, confidence: "confirmed",
          buttons: [{ key: "ptt", label: "Talk (big button)", main: true }, { key: "ch_up", label: "Left" }, { key: "ch_down", label: "Right" }] }] }),
      setMap: () => ok(), setPins: () => ok(),
    },
    NowPlaying: { update: () => ok(), configure: () => ok({ enabled: true }), addListener: (n, f) => ((NP[n] ||= []).push(f), ok()) },
  } };
})();` });
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&ttscache=1` });
check("page loads", await until(`!!window.__fv && !!document.querySelector('#sessionList')`, 20000));
await sleep(500);
await ev(`(__fv.state.quiet = false, __fv.state.talkMuted = false, true)`);
await ev(`(__fv.selectSession(${JSON.stringify(VOICE)}), true)`);
check("the session's replies are on screen", await until(`document.querySelectorAll('#transcript .msg.assistant').length === 4`, 10000));
await sleep(800);

const S = `(() => { const a = __fv.queue.audio; const it = __fv.queue.playing; const m = it?.meta || {};
  return { active: __fv.queue.isActive, temp: __fv.state.tempSpeed, rate: a ? Math.round(a.playbackRate * 100) / 100 : null, pitch: a ? a.preservesPitch !== false : null,
    sent: it ? it.text.slice(0, 32) : null, n: it ? Number((/sentence (\\d+)/.exec(it.text) || [])[1]) : null, reply: it ? Number((/Reply (\\d+)/.exec(it.text) || [])[1]) : null,
    t: a ? a.currentTime : 0, hap: { ...__hap } }; })()`;
const st = () => ev(S);
// A side key's down within SIDE_DOWN_GAP_MS (950) of its last down is the run's next press (a
// double; f9705dc), so a separate single waits 1.1 s from that key's last down. double: no wait.
const lastDown = {};
const press = async (key, ms = 120, { double = false } = {}) => {
  if (!double && lastDown[key] != null) await sleep(Math.max(0, 1100 - (Date.now() - lastDown[key])));
  lastDown[key] = Date.now();
  await ev(`(__btn.fire(${JSON.stringify(key)}, "down"), true)`);
  await sleep(ms);
  await ev(`(__btn.fire(${JSON.stringify(key)}, "up"), true)`);
};
const playReply = async (i) => {
  await ev(`(document.querySelectorAll('#transcript .msg.assistant')[${i}].querySelector('.replay-btn').click(), true)`);
  return until(`__fv.queue.audible && __fv.queue.playing`, 15000);
};

// 1. Skips
check("1: reply 2 plays", await playReply(1));
await until(`__fv.queue.audio && __fv.queue.audio.currentTime > 0.3`, 8000);
let a = await st();
check("1: at its first sentence", a.reply === 2 && a.n === 1, JSON.stringify(a));
await press("ch_down");
check("1: Right: the next sentence", await until(`(${S}).n === 2`, 6000), JSON.stringify(await st()));
await until(`__fv.queue.audio && __fv.queue.audio.currentTime > 0.1`, 6000);
// press waits past the double press window: a second single, not a double (a message on)
await press("ch_down");
check("1: Right again: the one after", await until(`(${S}).n === 3`, 6000), JSON.stringify(await st()));
await until(`__fv.queue.audio && __fv.queue.audio.currentTime > 1.3`, 8000);
await press("ch_up");
check("1: Left mid-sentence: the sentence before", await until(`(${S}).n === 2`, 6000), JSON.stringify(await st()));
await until(`__fv.queue.audio && __fv.queue.audio.currentTime > 0.6`, 8000);
await press("ch_up");
check("1: Left again: one more back", await until(`(${S}).n === 1`, 6000), JSON.stringify(await st()));
await until(`__fv.queue.audio && __fv.queue.audio.currentTime > 1.3`, 8000);
await press("ch_up");
await sleep(400);
a = await st();
check("1: Left at the first sentence: it again from its start, same reply", a.reply === 2 && a.n === 1 && a.t < 1, JSON.stringify(a));

// 2. Hold Right: two steps
const base = (await st()).rate;
const h0 = (await st()).hap.tick;
lastDown.ch_down = Date.now();
await ev(`(__btn.fire("ch_down", "down"), true)`);
await sleep(1300); // the side hold line is 1 s (SIDE_HOLD_MS), then a step every 0.8 s
a = await st();
check("2: held 1.3 s: one 0.5x step clicked in", a.temp === 1.5 && a.hap.tick === h0 + 1, JSON.stringify(a));
await sleep(800);
await ev(`(__btn.fire("ch_down", "up"), true)`);
await sleep(300);
a = await st();
check("2: held 2.1 s: two steps (2x), the player's rate follows, pitch kept", a.temp === 2 && a.rate === Math.round(base * 2 * 100) / 100 && a.pitch && a.hap.tick === h0 + 2, JSON.stringify({ base, ...a }));
await sleep(1200);
check("2: released: the speed stays", (await st()).temp === 2);
const nBefore = (await st()).n;
await press("ch_down");
await until(`(${S}).n === ${nBefore + 1}`, 6000);
a = await st();
check("2: a skip keeps the speed", a.temp === 2 && a.rate === Math.round(base * 2 * 100) / 100, JSON.stringify(a));

// 3. Hold Left: one step slower
await press("ch_up", 1300);
await sleep(200);
check("3: Left held 1.3 s: 1.5x", (await st()).temp === 1.5, JSON.stringify(await st()));

// 4. The limit
const l0 = (await st()).hap.light;
await press("ch_down", 3700); // 1.0, 1.8, 2.6, 3.4 s: 2x, 2.5x, 3x, then the limit
await sleep(200);
a = await st();
check("4: held long: stops at 3x", a.temp === 3, JSON.stringify(a));
check("4: with the two soft taps at the limit", a.hap.light >= l0 + 2, JSON.stringify(a));

// 5. The next reply: the user's normal speed
await ev(`(document.querySelector('#transport .tp-next').click(), true)`);
check("5: the next reply plays", await until(`(${S}).reply === 3`, 10000), JSON.stringify(await st()));
// the reset lands with the clip's play event, a moment after the clip is first seen playing
await until(`(${S}).temp == null`, 2000);
a = await st();
check("5: at his normal speed", a.temp == null && a.rate === base && a.t < 1, JSON.stringify({ base, ...a }));

// 6. The shell's path (app away): faster, a sentence on
await until(`__fv.queue.audio && __fv.queue.audio.currentTime > 0.2`, 6000);
const n6 = (await st()).n;
await ev(`(__np.fire("faster"), true)`);
await sleep(200);
check("6: the shell's faster: 1.5x on the page's reply", (await st()).temp === 1.5, JSON.stringify(await st()));
await ev(`(__np.fire("sentenceNext"), true)`);
check("6: the shell's sentence on", await until(`(${S}).n === ${n6 + 1}`, 6000), JSON.stringify(await st()));

// 6b. Double press: Left twice = the message before, Right twice = the next.
await sleep(600);
await press("ch_up");
await sleep(150);
await press("ch_up", 120, { double: true });
check("6b: Left double: the message before, from its start", await until(`(${S}).reply === 2 && (${S}).n === 1`, 8000), JSON.stringify(await st()));
await until(`__fv.queue.audio && __fv.queue.audio.currentTime > 0.3`, 8000);
await sleep(600);
await press("ch_down");
await sleep(150);
await press("ch_down", 120, { double: true });
check("6b: Right double: the next message (one, not two)", await until(`(${S}).reply === 3`, 8000), JSON.stringify(await st()));
await sleep(800);
check("6b: ... and it stays there", (await st()).reply === 3, JSON.stringify(await st()));

// 7. Nothing speaking
await ev(`(__fv.stopPlayback(), true)`);
await until(`!__fv.queue.isActive`, 6000);
await press("ch_down", 1300);
await sleep(200);
a = await st();
check("7: nothing speaking: a hold changes nothing", !a.active && a.temp == null, JSON.stringify(a));

// 8. A saved map: prev / next on the single press
await ev(`(localStorage.setItem("fleetvoice.buttonMap", ${JSON.stringify(JSON.stringify({ target: "screen", devices: { dev1: { name: "PTT-MA28", buttons: {
  ptt: { press: null, hold: "talk" }, ch_up: { press: "prev", hold: "speedDown" }, ch_down: { press: "next", hold: "speedUp" } } } } }))}), true)`);
await cdp("Page.reload");
check("8: page reloads with his map", await until(`!!window.__fv && !!document.querySelector('#sessionList')`, 20000));
await sleep(500);
await ev(`(__fv.state.quiet = false, __fv.state.talkMuted = false, true)`);
await ev(`(__fv.selectSession(${JSON.stringify(VOICE)}), true)`);
await until(`document.querySelectorAll('#transcript .msg.assistant').length === 4`, 10000);
await sleep(800);
check("8: reply 2 plays", await playReply(1));
await until(`__fv.queue.audio && __fv.queue.audio.currentTime > 0.3`, 8000);
const n8 = (await st()).n;
await press("ch_down");
check("8: Right (saved: Next pinned agent) while speaking: the next sentence", await until(`(${S}).n === ${n8 + 1}`, 6000), JSON.stringify(await st()));
check("8: ... and still on this agent", (await ev(`__fv.state.activeId`)) === VOICE);
await until(`__fv.queue.audio && __fv.queue.audio.currentTime > 1.2`, 6000);
await press("ch_up");
await sleep(300);
a = await st();
check("8: Left (saved: Previous pinned agent) mid-sentence: the sentence before", a.n === n8 && (await ev(`__fv.state.activeId`)) === VOICE, JSON.stringify(a));
await ev(`(__fv.stopPlayback(), true)`);
await until(`!__fv.queue.isActive`, 6000);
await press("ch_down");
await sleep(300);
a = await st();
check("8: nothing speaking: the saved press runs (a pin step: an agent's name, no sentence)", a.n == null && a.reply == null, JSON.stringify(a));

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `\n${fails} failed` : "\nall passed");
cleanup();
process.exit(fails ? 1 : 0);
