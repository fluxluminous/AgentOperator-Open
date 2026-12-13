// Headless check: Settings > Sounds lists every short cue with a Play button (2026-11-12), so
// Casey can hear each one on his phone; and the cues the page plays are the palette's.
//  1  the list: one row per palette cue, in its order, plain names, text selectable
//  2  Play: that cue plays (forced, with wait sounds off too), at the volume above the list
//  3  the volume slider sits in the section and moves every cue
//  4  a cue made in code plays at once, and the page knows when it ends
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/sounds.check.mjs
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ORDER, PALETTE } from "../palette.js";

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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("snd")}`,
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
await ev(`(() => {
  window.__ch = [];
  const c = __fv.cues;
  const orig = c.chime.bind(c);
  c.chime = (n, o) => { __ch.push([n, Boolean(o?.force)]); return orig(n, o); };
  const plays = (window.__plays = []);
  const P = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () { plays.push(this.src); return P.call(this).catch(() => {}); };
  return true; })()`);

// 1) the list
check("1: the list is folded behind one \"Hear every sound\" row, closed (Dec 12)", await ev("(() => { const f = document.getElementById('soundListFold'); return !!f && !f.open && f.querySelector(':scope > summary').textContent === 'Hear every sound' && f.contains(document.getElementById('soundList')) && f.closest('details.settings-fold')?.id === 'sgSounds'; })()"));
await ev("(document.querySelector('#settingsSheet').hidden = false, document.getElementById('sgSounds').open = true, document.getElementById('soundListFold').open = true, true)");
await sleep(300);
const rows = await ev(`[...document.querySelectorAll("#soundList .sound-row")].map((r) => ({ cue: r.dataset.cue, name: r.querySelector(".sound-name")?.textContent, btn: r.querySelector("button")?.textContent, sel: getComputedStyle(r.querySelector(".sound-txt")).userSelect, h: r.getBoundingClientRect().height }))`);
check("1: one row per cue, in the palette's order", JSON.stringify(rows.map((r) => r.cue)) === JSON.stringify(ORDER), JSON.stringify(rows.map((r) => r.cue)));
check("1: plain names, a Play button each", rows.every((r) => r.name === PALETTE[r.cue].label && r.btn === "Play"), JSON.stringify(rows.slice(0, 3)));
check("1: the text is selectable", rows.every((r) => r.sel === "text" || r.sel === "auto"), JSON.stringify([...new Set(rows.map((r) => r.sel))]));
check("1: rows are tappable height (44 px or more)", rows.every((r) => r.h >= 44), JSON.stringify(rows.map((r) => Math.round(r.h))));
const inSection = await ev(`document.getElementById("soundList").closest("section")?.id === "soundsSection" && !!document.querySelector("#settingsTop #cuesRange")`);
check("3: the list is in the Sounds section, its volume slider on top of Settings (Dec 12 regrouping)", inSection);

// 2) Play, with wait sounds off
await ev("(__fv.cues.setEnabled(false), __ch.length = 0, __plays.length = 0, true)");
for (const cue of ["listen_start", "shh", "send_failed", "link_up", "btn_press"]) {
  await ev(`(document.querySelector('#soundList .sound-row[data-cue="${cue}"] button').click(), true)`);
  await sleep(150);
}
const ch = await ev("__ch");
check("2: each Play plays its cue, forced", JSON.stringify(ch) === JSON.stringify(["listen_start", "shh", "send_failed", "link_up", "btn_press"].map((n) => [n, true])), JSON.stringify(ch));
check("2: and the player was started each time", (await ev("__plays.length")) >= 5, String(await ev("__plays.length")));
await ev("(__fv.cues.setEnabled(true), true)");

// 3) the volume moves the cue: a louder volume, another blob
const blobA = await ev(`(__fv.cues._blob("listen_start"))`);
await ev(`(() => { const r = document.getElementById("cuesRange"); r.value = "-12"; r.dispatchEvent(new Event("input")); return true; })()`);
const blobB = await ev(`(__fv.cues._blob("listen_start"))`);
check("3: the volume above the list changes every cue", (await ev("__fv.cues.levelDb")) === -12 && blobA !== blobB, JSON.stringify([blobA, blobB]));
await ev(`(() => { const r = document.getElementById("cuesRange"); r.value = "-24"; r.dispatchEvent(new Event("input")); return true; })()`);
await ev("(document.querySelector('#settingsSheet').hidden = true, true)");

// 4) a cue made in code plays at once; the noise floor waits for its end
await ev("(__fv.cues.raw = {}, __fv.cues.loading = null, true)");
const t = await ev(`(async () => { const t0 = performance.now(); await __fv.cues.chime("cancel", { force: true }); return { ms: performance.now() - t0, ends: __fv.cues.fxEndsAt - __fv.cues.lastFxAt }; })()`);
check("4: made in code, it starts without loading the pads", t.ms < 200 && t.ends === PALETTE.cancel.ms, JSON.stringify(t));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} failed` : "all passed");
cleanup();
process.exit(fails ? 1 : 0);
