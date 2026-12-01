// Headless check: a dropped link to the Mac sounds like a soft pulse, never a voice
// (a spoken "reconnecting" is too intrusive).
//  1  a 1 s blip: no sound at all, nothing spoken
//  2  a 5 s drop while idle: silent; a long drop while busy: lost once, connected once, nothing spoken
//  3  a send's ticks already running: no retry pulse over them (one sound at a time)
//  4  a send waiting on the link: nothing spoken, no needs-you bell; unsent text: the bell only
//  5  talk-back muted: no pulse
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/linksound.check.mjs
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync } from "node:fs";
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

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "ls-"))}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
  "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 600));
  return r.result?.result?.value;
};

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1` });
await sleep(2500);
const ATLAS = "55555555-aaaa-4bbb-8ccc-000000000005";
await ev(`(__fv.selectSession(${JSON.stringify(ATLAS)}), true)`);
await sleep(1500);
// Record every cue and every line handed to the speech queue (and every TTS fetch).
await ev(`(() => {
  const L = (window.__ls = { chimes: [], spoken: [], tts: 0 });
  const ch = __fv.cues.chime.bind(__fv.cues);
  __fv.cues.chime = (n, o) => { L.chimes.push(n); return ch(n, o); };
  const enq = __fv.queue.enqueue.bind(__fv.queue);
  __fv.queue.enqueue = (t, o, m) => { L.spoken.push(String(t)); return enq(t, o, m); };
  const f = window.fetch.bind(window);
  window.fetch = (u, o) => { if (String(u).includes("api/tts")) L.tts++; return f(u, o); };
  return true; })()`);
const settle = async () => { for (let i = 0; i < 40 && (await ev("__fv.queue.isActive")); i++) await sleep(250); };
await settle();
const reset = () => ev(`(Object.assign(__ls, { chimes: [], spoken: [], tts: 0 }), true)`);
const got = () => ev(`({ chimes: __ls.chimes, spoken: __ls.spoken, tts: __ls.tts, down: __fv.linkSound.down })`);
const drop = () => ev(`(__fv.onStreamStatus("closed", { code: 1006, reason: "test", wasClean: false }), true)`);
const back = () => ev(`(__fv.onStreamStatus("open"), true)`);
const link = (c) => c.filter((n) => n === "link_down" || n === "link_up" || n === "link_failed");

// 1) a 1 s blip
await reset();
await drop();
await sleep(1000);
await back();
await sleep(2500);
let r = await got();
check("1 s blip: no retry or back sound", link(r.chimes).length === 0, JSON.stringify(r));
check("1 s blip: nothing spoken", r.spoken.length === 0 && r.tts === 0, JSON.stringify(r.spoken));

// 2) a 5 s drop while idle: silent (lost only after 10 s and only while the user is busy)
await reset();
await drop();
await sleep(5000);
await back();
await sleep(1500);
r = await got();
check("5 s drop while idle: no link sound", link(r.chimes).length === 0, JSON.stringify(r.chimes));

// 2b) a long drop (setting shortened to 2 s) while a reply is awaited: lost once, connected once
await reset();
await ev(`(__fv.linkSound.setLostAfter(2000), __fv.linkSound.noteActive(), true)`);
await drop();
await sleep(4000);
const mid = await got();
await back();
await sleep(1500);
r = await got();
await ev(`(__fv.linkSound.setLostAfter(10000), __fv.linkSound.lastActive = -Infinity, true)`);
check("long drop while busy: one lost sound", mid.down && r.chimes.filter((n) => n === "link_down").length === 1, JSON.stringify(mid));
check("long drop while busy: one connected when it returns", r.chimes.filter((n) => n === "link_up").length === 1 && !r.down, JSON.stringify(r));
check("long drop: zero speech", r.spoken.length === 0 && r.tts === 0, JSON.stringify(r.spoken));

// 3) a send's ticks are running: the link pulse stays quiet
await reset();
await ev(`(__fv.sendSound.start("ls-fake", { who: "AtlasBot" }), true)`);
await drop();
await sleep(4500);
r = await got();
check("send ticks running: no retry pulse over them", link(r.chimes).length === 0 && r.chimes.includes("sending"), JSON.stringify(r.chimes));
await ev(`(__fv.sendSound.stop("ls-fake"), true)`);
await back();
await sleep(1500);
r = await got();
check("send ticks running: no back note either", link(r.chimes).length === 0, JSON.stringify(r.chimes));

// 4) a send waiting on the link: nothing spoken and no needs-you bell (the link is not the user's to
//    fix); a reason the user must clear (unsent text) gets the bell, still no words
await reset();
await ev(`(__fv.sendSound.start("ls-x", { since: Date.now() - 6000, who: "AtlasBot" }), ["offline", "updating", "retrying"].forEach((code) => __fv.sendSound.update("ls-x", { code })), true)`);
await drop();
await sleep(1500);
await back();
await sleep(800);
r = await got();
check("link-state waits: nothing spoken, no needs-you bell", r.spoken.length === 0 && r.tts === 0 && !r.chimes.includes("needs"), JSON.stringify(r));
await ev(`(__fv.sendSound.update("ls-x", { code: "unsent_text" }), true)`);
await sleep(300);
r = await got();
check("a reason he must clear: one needs-you bell, nothing spoken", r.chimes.filter((n) => n === "needs").length === 1 && r.spoken.length === 0, JSON.stringify(r));
await ev(`(__fv.sendSound.stop("ls-x"), true)`);
await settle();

// 5) talk-back muted
await reset();
await ev(`(__fv.state.talkMuted = true, true)`);
await drop();
await sleep(3000);
await back();
await sleep(500);
r = await got();
check("talk-back muted: no pulse, no back note", link(r.chimes).length === 0, JSON.stringify(r.chimes));
await ev(`(__fv.state.talkMuted = false, true)`);

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `SOME FAILED (${fails})` : "ALL PASS");
cleanup();
process.exit(fails ? 1 : 0);
