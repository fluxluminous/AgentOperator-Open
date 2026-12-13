// Headless check (V-132): the computer mirrors the iPhone's session. At desktop width the header has
// the mirror toggle (off by default); on, the page opens the session the phone has open (the
// bridge's answer at /api/device/active, then its live "phone_view" event), stays silent and never
// takes the floor; Lightning round does not count the phone's moves here. His own switch on the
// computer (a row click, a swipe) turns it off and later phone moves are not followed. At phone
// width, and on an iPhone, there is no toggle.
// Needs Chrome and node 22; starts the mock server itself. Mock mode, muted.
//   node web/tests/mirror.check.mjs   (SHOT_DIR=/dir saves mirror-off.png and mirror-on.png)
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
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const work = checkTemp("mirror");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${join(work, "profile")}`,
  "--window-size=1280,800", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => {
  mock.kill();
  chrome.kill();
  try { rmSync(work, { recursive: true, force: true }); } catch {}
});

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
async function until(expr, ms = 8000) {
  for (let t = 0; t < ms; t += 100) {
    try { if (await ev(expr)) return true; } catch {}
    await sleep(100);
  }
  return false;
}
const shot = async (name) => {
  if (!process.env.SHOT_DIR) return;
  const s = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 1280, height: 400, scale: 1 } });
  writeFileSync(join(process.env.SHOT_DIR, name), Buffer.from(s.result.data, "base64"));
};
/** The toggle alone, 4x, so the icon can be judged. */
const shotBtn = async (name) => {
  if (!process.env.SHOT_DIR) return;
  const r = await ev(`(() => { const r = document.getElementById('mirrorBtn').getBoundingClientRect(); return { x: r.x - 6, y: r.y - 6, width: r.width + 12, height: r.height + 12 }; })()`);
  const s = await cdp("Page.captureScreenshot", { format: "png", clip: { ...r, scale: 4 } });
  writeFileSync(join(process.env.SHOT_DIR, name), Buffer.from(s.result.data, "base64"));
};
const center = (sel) => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()`);
async function click(sel) {
  const [x, y] = await center(sel);
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}
const phoneView = (v) => fetch(`http://127.0.0.1:${PORT}/mock/phone-view`, { method: "POST", body: JSON.stringify(v) });
const inject = (e) => ev(`(__fv.onStreamEvent(${JSON.stringify(e)}, __fv.state.stream), true)`);
const active = () => ev("__fv.state.activeId");
const pressed = () => ev(`document.getElementById('mirrorBtn').getAttribute('aria-pressed')`);
const shown = () => ev(`(() => { const b = document.getElementById('mirrorBtn'); return Boolean(b) && !b.hidden && b.getBoundingClientRect().width > 0; })()`);

const S1 = "11111111-aaaa-4bbb-8ccc-000000000001";
const S2 = "22222222-aaaa-4bbb-8ccc-000000000002";
const S4 = "44444444-aaaa-4bbb-8ccc-000000000004";
const S5 = "55555555-aaaa-4bbb-8ccc-000000000005";

async function load(w, h, mobile, ua = "") {
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile });
  await cdp("Emulation.setUserAgentOverride", { userAgent: ua || "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36" });
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await until("Boolean(window.__fv && __fv.state.sessions.length)");
}

await cdp("Page.enable");
await phoneView({});
await load(1280, 800, false);
await ev(`(__fv.selectSession(${JSON.stringify(S1)}, { by: "row" }), true)`);
await until(`document.querySelectorAll('#transcript .msg').length > 0`);

// 1. Desktop: the toggle is there, off by default.
check("desktop: the mirror toggle is in the header", await shown());
check("desktop: off by default", (await pressed()) === "false");
check("desktop: the icon is the iPhone with a hand mirror", await ev(`Boolean(document.querySelector('#mirrorBtn svg .mi-phone') && document.querySelector('#mirrorBtn svg .mi-glass') && document.querySelector('#mirrorBtn svg .mi-handle'))`));
await shot("mirror-off.png");
await shotBtn("mirror-icon-off.png");

// 2. On: the phone's session opens here at once; the toggle shows it; this page is silent.
await phoneView({ device: "phone-1", session_id: S2, at: 1 });
await click("#mirrorBtn");
check("on: the toggle shows it", (await pressed()) === "true");
check("on: the phone's session opens here", await until(`__fv.state.activeId === ${JSON.stringify(S2)}`));
check("on: the open thread loads as usual", await until(`document.querySelectorAll('#transcript .msg').length > 0`));
check("on: kept on this device only (not a synced setting)", (await ev(`localStorage.getItem('fleetvoice.mirrorPhone')`)) === "true");
check("on: the page says it is silent here", await until(`(() => { const p = document.getElementById('speakPill'); return p && !p.hidden && /mirroring/.test(p.textContent); })()`), await ev(`document.getElementById('speakPill')?.outerHTML`));
await sleep(300);
await shot("mirror-on.png");
await shotBtn("mirror-icon-on.png");
check("on: the click did not take the floor from the phone", (await ev("__fv.state.activeDevice?.id || ''")) === "");
await click("#transcript");
check("on: a click in the thread does not take the floor either", (await ev("__fv.state.activeDevice?.id || ''")) === "");
const said0 = await ev("__fv.queue.history.length + __fv.queue.items.length + (__fv.queue.playing ? 1 : 0)");
await ev(`(__fv.speak("This must not be said here.", ${JSON.stringify(S2)}, { turn_id: 9901, index: 0, sid: ${JSON.stringify(S2)} }), true)`);
await sleep(300);
check("on: a reply sentence is not spoken here", (await ev("__fv.queue.history.length + __fv.queue.items.length + (__fv.queue.playing ? 1 : 0)")) === said0);

// 3. The phone moves (live event): this page follows; Lightning round here does not count the move.
await ev(`(__fv.state.rapid.on = true, __fv.state.rapid.trail = [], true)`);
await inject({ type: "phone_view", device: "phone-1", session_id: S4, at: 2 });
check("the phone's next session (live event) opens here", await until(`__fv.state.activeId === ${JSON.stringify(S4)}`));
check("still mirroring after following", (await pressed()) === "true");
check("Lightning round here took no part (no visit, no trail)", await ev(`__fv.state.rapid.visit === null && __fv.state.rapid.trail.length === 0`), JSON.stringify(await ev(`({ v: __fv.state.rapid.visit, t: __fv.state.rapid.trail })`)));
await ev(`(__fv.state.rapid.on = false, true)`);
await inject({ type: "phone_view", device: "phone-1", session_id: S4, at: 2 });
await phoneView({ device: "phone-1", session_id: S4, at: 2 });
await sleep(200);
check("the same report again changes nothing", (await active()) === S4);

// 4. His own switch on the computer turns it off; later phone moves are not followed.
await click(`.session[data-sid="${S1}"]`);
check("a row click here opens that session", await until(`__fv.state.activeId === ${JSON.stringify(S1)}`));
check("and turns the mirror off", (await pressed()) === "false");
check("off is kept", (await ev(`localStorage.getItem('fleetvoice.mirrorPhone')`)) === "false");
await inject({ type: "phone_view", device: "phone-1", session_id: S5, at: 3 });
await sleep(400);
check("off: a phone move is not followed", (await active()) === S1);
const said1 = await ev("__fv.queue.history.length + __fv.queue.items.length + (__fv.queue.playing ? 1 : 0)");
await ev(`(__fv.speak("Said here again.", ${JSON.stringify(S1)}, { turn_id: 9902, index: 0, sid: ${JSON.stringify(S1)} }), true)`);
check("off: the same kind of sentence is spoken here again (the control for part 2)", await until(`__fv.queue.history.length + __fv.queue.items.length + (__fv.queue.playing ? 1 : 0) > ${said1}`, 3000));
await ev("(__fv.queue.flush(), true)");

// 5. On again (the phone is on S5 now), then a swipe-like switch here: off as well.
await phoneView({ device: "phone-1", session_id: S5, at: 3 });
await click("#mirrorBtn");
check("on again: follows the phone's session now", await until(`__fv.state.activeId === ${JSON.stringify(S5)}`));
await ev(`__fv.selectSession(${JSON.stringify(S2)}, { by: "swipe" }).then(() => true)`);
check("a swipe here turns it off", (await pressed()) === "false" && (await active()) === S2);

// 6. A reload keeps the device's choice (on), and a restore does not turn it off.
await click("#mirrorBtn");
await until(`__fv.state.activeId === ${JSON.stringify(S5)}`);
await load(1280, 800, false);
check("after a reload: still on", (await pressed()) === "true");
check("after a reload: on the phone's session", await until(`__fv.state.activeId === ${JSON.stringify(S5)}`, 10000));

// 7. Phone width and the iPhone: no toggle.
await load(700, 800, false);
check("narrow window: no toggle", !(await shown()));
await load(393, 852, true, "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1");
check("iPhone: no toggle", !(await shown()));
check("iPhone: never mirroring, even with the stored choice", (await ev(`document.getElementById('mirrorBtn').getAttribute('aria-pressed')`)) === "false");

ws.close();
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
