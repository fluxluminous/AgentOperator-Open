// Headless check: following the spoken words never jitters up and down on WebKit (Casey,
// 2026-11-17: "it will scroll with a fast jitter up and down as it's dictating, it only moves up
// and down a few pixels but ... the whole message display looks like it's vibrating up and
// down"). Phone size (430 x 932, touch, DPR 3), muted, against the mock. Chrome stands in for
// WebKit with the two WebKit behaviors measured in WebKit 18.2 (Playwright) on 2026-11-17:
//  - scrollTop is stored as an integer and a write is truncated (100.7 reads back 100). The
//    follower wrote fractions, took the truncation for a layout shift and corrected it: +1, -1,
//    +1 ... every frame while the sentence sat in its band (19 to 70 reversals in 30 s).
//  - Range.surroundContents (the highlight placed on a sentence) lays out with the rest of the
//    bubble's text taken out, and the scroll is clamped to that shorter page: while a reply
//    still streams in, every new sentence threw the view up about 200 px (3 times in 30 s).
// A long reply is spoken while it streams in; scrollTop is sampled every frame. Checks:
//  1. no direction reversals while following (the view only moves down with the speech)
//  2. no frame moves the view up at all (beyond 1 px of rounding)
//  3. the follow loop rests while the sentence sits in its band (writes in few frames)
//  4. it does follow (the view moved down) and the sentence was lit
// FRAMES=dir saves the samples (JSON).
//   node web/tests/speechjitter.check.mjs        (WEB_ROOT=dir runs another copy of voice/web)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.env.WEB_ROOT || join(dirname(fileURLToPath(import.meta.url)), "..");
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("sj")}`,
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

await cdp("Page.enable");
await cdp("Runtime.enable");
// WebKit, as measured (see the top of this file).
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
  const st = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
  window.__writes = 0;
  Object.defineProperty(Element.prototype, "scrollTop", { configurable: true, get() { return st.get.call(this); },
    set(v) { if (this.id === "transcript") window.__writes++; st.set.call(this, Math.trunc(Number(v) || 0)); } });
  const surround = Range.prototype.surroundContents;
  Range.prototype.surroundContents = function (node) {
    // Measured in WebKit: the scroll lands where the page would end at the end of this range
    // (889 -> 671 with a 621 px view: 1292, the sentence's bottom), as if everything after it
    // were gone for a moment. Native setter: not counted as a page write.
    const t = document.getElementById("transcript");
    if (t && t.contains(this.endContainer)) {
      const end = this.getBoundingClientRect().bottom - t.getBoundingClientRect().top + st.get.call(t);
      const short = Math.max(0, Math.trunc(end - t.clientHeight));
      if (st.get.call(t) > short) st.set.call(t, short);
    }
    return surround.call(this, node);
  };
})()` });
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
for (let i = 0; i < 3; i++) { await send("hello two plus two"); await sleep(1500); }

// One sample per frame, in a timeout after the rAF (after every write in that frame).
await ev(`(() => {
  window.__rec = [];
  const t = document.getElementById('transcript');
  const loop = () => { setTimeout(() => { const m = t.querySelector('mark.speaking');
    window.__rec.push({ s: t.scrollTop, act: __fv.queue.isActive, lit: !!m, w: window.__writes }); }, 0); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
})()`);
await send("brisk long story please"); // written faster than spoken: it streams in while spoken
await waitFor(`!!document.querySelector('#transcript mark.speaking')`, 20000);
await sleep(25000);
const rec = await ev(`window.__rec`);
await ev(`(__fv.queue.flush(), 0)`);
if (process.env.FRAMES) { mkdirSync(process.env.FRAMES, { recursive: true }); writeFileSync(join(process.env.FRAMES, "speechjitter.json"), JSON.stringify(rec)); }

// ---------- judge ----------
const rows = rec.filter((r) => r.act);
let reversals = 0, last = 0, upPx = 0, maxUp = 0, moved = 0, writeFrames = 0;
for (let i = 1; i < rows.length; i++) {
  const d = rows[i].s - rows[i - 1].s;
  if (rows[i].w !== rows[i - 1].w) writeFrames++;
  if (!d) continue;
  moved += d;
  if (d < 0) (upPx -= d), (maxUp = Math.max(maxUp, -d));
  const dir = Math.sign(d);
  if (last && dir !== last) reversals++;
  last = dir;
}
check("1. no direction reversals while following", reversals === 0, `(${reversals} over ${rows.length} frames)`);
check("2. no frame moves the view up", maxUp <= 1, `(largest ${maxUp} px up, ${upPx} px up in all)`);
check("3. the follow loop rests while the sentence sits in its band", rows.length > 200 && writeFrames / rows.length < 0.3,
  `(writes in ${writeFrames} of ${rows.length} frames)`);
const lit = rows.filter((r) => r.lit).length;
check("4. it does follow: the view moved down, the sentence lit", moved > 200 && lit / Math.max(1, rows.length) > 0.8, `(${moved} px down, ${lit} of ${rows.length} frames lit)`);
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
