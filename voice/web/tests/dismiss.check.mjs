// Headless check: a held-reply notice ("X has something") can be put away with its X or a
// sideways swipe (touch on a phone, mouse drag on desktop). Putting it away only hides it: the
// replies stay held, unread and unheard. Small or vertical drags leave it; it stays away after a
// re-render and a reload; a new reply shows a new notice; a tap still opens the session.
//   node web/tests/dismiss.check.mjs     (W=1280 H=800 for desktop; SHOTS=/dir saves screenshots)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const W = Number(process.env.W || 393), H = Number(process.env.H || 852);
const PHONE = W < 600;
const TAG = PHONE ? "phone" : "desktop";
const PORT = await freePort();
const DBG = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("dismiss")}`,
  "--mute-audio", "--autoplay-policy=no-user-gesture-required", `--window-size=${W},${H}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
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
const shot = async (name) => {
  if (!process.env.SHOTS) return;
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(process.env.SHOTS, `${TAG}-${name}.png`), Buffer.from(s.result.data, "base64"));
};


const HEALTH = "55555555-aaaa-4bbb-8ccc-000000000005";
const BIZ = "44444444-aaaa-4bbb-8ccc-000000000004"; // Agent Operator: attachable in the mock
const LONG = "Agent Operator quarterly revenue reconciliation and invoicing";
if (PHONE) await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 2, mobile: PHONE });

async function open(clear) {
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await sleep(2500);
  if (clear) { await ev("localStorage.clear(), true"); return open(false); }
  await ev(`(__fv.selectSession(${JSON.stringify(HEALTH)}), true)`);
  for (let i = 0; i < 40 && (await ev("__fv.state.activeId")) !== HEALTH; i++) await sleep(200);
  await sleep(1500);
  await ev(`(() => { const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(BIZ)}); if (s) s.name = ${JSON.stringify(LONG)}; __fv.renderHeldChips(); return true; })()`);
}
// News (reply kinds: three sentences, no question), so it has a notice; a short one is an acknowledgement and has none.
const reply = (tid, text = "The invoices for October are reconciled and two need your approval before Friday. Both are in the shared folder. The rest are paid.") =>
  ev(`(__fv.otherSessionReply({ sid: ${JSON.stringify(BIZ)}, turn_id: ${JSON.stringify(tid)}, index: 0, text: ${JSON.stringify(text)} }), true)`);
const chip = () => ev(`(() => { const w = document.querySelector('#heldChips .held-chip-wrap[data-sid="${BIZ}"]'); if (!w) return null;
  const r = (e) => { const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width, h: b.height }; };
  const x = w.querySelector(".notice-x"), c = w.querySelector(".held-chip");
  const tr = (e) => { const g = document.createRange(); g.selectNodeContents(e); return g.getBoundingClientRect().right; };
  return { wrap: r(w), x: x && r(x), label: x?.getAttribute("aria-label"), focusable: x ? x.tabIndex >= 0 : false,
    textRight: Math.max(Math.min(tr(c.querySelector("strong")), c.querySelector("strong").getBoundingClientRect().right), Math.min(tr(c.querySelector("span")), c.querySelector("span").getBoundingClientRect().right)) }; })()`);
const keep = () => ev(`(() => { const o = {}; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.includes(${JSON.stringify(BIZ)}) || /sessionHeld/.test(k)) o[k] = localStorage.getItem(k); } return JSON.stringify(o); })()`);
const mark = () => ev(`(() => { const row = [...document.querySelectorAll("#sessionList button.session")].find((b) => b.textContent.includes("Agent Operator"));
  return { row: row ? /reply for you/.test(row.textContent) : null, held: (__fv.state.sessionHeld[${JSON.stringify(BIZ)}] || []).length, active: __fv.state.activeId }; })()`);

async function tap(x, y) {
  if (PHONE) {
    await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } else {
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  }
  await sleep(400);
}
async function drag(x, y, dx, dy, steps = 10) {
  if (PHONE) await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  else await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  for (let i = 1; i <= steps; i++) {
    const px = x + (dx * i) / steps, py = y + (dy * i) / steps;
    if (PHONE) await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: px, y: py }] });
    else await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: px, y: py, button: "left", buttons: 1 });
    await sleep(30);
  }
  if (PHONE) await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  else await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: x + dx, y: y + dy, button: "left", clickCount: 1 });
  await sleep(500);
}
const mid = (c) => [c.wrap.l + c.wrap.w * 0.4, c.wrap.t + c.wrap.h / 2];

await open(true);
await reply("d1");
await sleep(400);
let c = await chip();
check("a notice appears with an X", !!c?.x, JSON.stringify(c));
check("X: aria-label Dismiss, focusable, target at least 32 px", c.label === "Dismiss" && c.focusable && c.x.w >= 32 && c.x.h >= 32, JSON.stringify(c.x));
check("X sits in the upper right, inside the notice", c.x.r <= c.wrap.r + 1 && c.x.t >= c.wrap.t - 1 && c.x.r > c.wrap.r - 12, JSON.stringify(c));
check("X does not overlap the text (long name)", c.textRight <= c.x.l + 8, JSON.stringify({ text: c.textRight, x: c.x.l }));
await shot("1-notice");
// The notices sit above the transcript, never over its text (2026-11-11 screenshot).
const lap = await ev(`(() => { const box = document.getElementById('heldChips').getBoundingClientRect();
  const t = document.getElementById('transcript').getBoundingClientRect();
  const m = [...document.querySelectorAll('#transcript .msg')].find((e) => { const r = e.getBoundingClientRect(); return r.height && r.bottom > t.top; });
  const r = m?.getBoundingClientRect();
  return { box: box.bottom, top: t.top, msg: r ? r.top : null, msgVisible: r ? Math.max(r.top, t.top) : null }; })()`);
check("notices do not overlap the first visible bubble", lap.msg !== null && lap.msgVisible >= lap.box - 0.5 && lap.top >= lap.box - 0.5, JSON.stringify(lap));
await sleep(1200); // the roster row catches up
const k0 = await keep(), m0 = await mark();
await tap(c.x.l + c.x.w / 2, c.x.t + c.x.h / 2);
check("X removes it", !(await chip()));
const m1 = await mark();
check("no session switch from the X", m1.active === m0.active, JSON.stringify([m0.active, m1.active]));
check("still held and unheard: heard, read and held records unchanged", (await keep()) === k0 && m1.held === m0.held && m1.held > 0, JSON.stringify([m0, m1]));
check("its roster row still says reply for you", m1.row === true, JSON.stringify([m0.row, m1.row]));
await ev("(__fv.renderHeldChips(), true)");
check("re-render: stays dismissed", !(await chip()));
await open(false);
check("reload: stays dismissed", !(await chip()));
check("reload: still held", (await mark()).held > 0);

await reply("d2", "A new reply from the operator. It has more news. Read it when you can.");
await sleep(400);
c = await chip();
check("a new reply shows a new notice", !!c);
let [x, y] = mid(c);
await drag(x, y, -15, 0);
check("small drag: stays", !!(await chip()));
await drag(x, y, 8, 120);
check("vertical drag: stays", !!(await chip()));
check("no session switch from drags", (await mark()).active === HEALTH);
await drag(x, y, -(c.wrap.w * 0.6), 6);
check("swipe left removes it", !(await chip()));
await reply("d3", "And another reply. With more news. And a third sentence.");
await sleep(400);
c = await chip();
[x, y] = mid(c);
await drag(x, y, c.wrap.w * 0.6, -6);
check("swipe right removes it", !(await chip()));
check("swipes: still held, no switch", (await mark()).held > 0 && (await mark()).active === HEALTH);
check("no X anywhere but held notices (approvals, failures untouched)", await ev(`[...document.querySelectorAll(".notice-x")].every((e) => e.closest(".held-chip-wrap"))`));

await reply("d4", "Last one. It also has news. And one more sentence.");
await sleep(400);
c = await chip();
await tap(c.wrap.l + 30, c.wrap.t + c.wrap.h / 2);
await sleep(1500);
const m4 = await mark();
check("tapping the notice still opens that session and plays its held replies", m4.active === BIZ && m4.held === 0, JSON.stringify(m4));
console.log(fails ? `SOME FAILED (${fails})` : "ALL PASS");
cleanup();
process.exit(fails ? 1 : 0);
