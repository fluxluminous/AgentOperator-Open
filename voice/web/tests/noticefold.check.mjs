// Headless check: "+N more" shows every notice at the top, and the same control, "Show fewer",
// folds them back exactly as they were (Casey, Dec 8, 5:50 PM)
// At 390 px, three notices (the default order shows
// one, "+2 more"): expand, re-renders keep it expanded, collapse, the collapsed look is the same as
// before, nothing dismissed, playback untouched, re-renders keep it collapsed.
//   node web/tests/noticefold.check.mjs        (FOLD_SHOT=/dir saves screenshots; needs Chrome and node 22)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const PROFILE = checkTemp("noticefold");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${PROFILE}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); try { rmSync(PROFILE, { recursive: true, force: true }); } catch {} };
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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
  return r.result?.result?.value;
};
const waitFor = async (expr, ms = 20000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
  return false;
};
const shot = async (name) => {
  if (!process.env.FOLD_SHOT) return;
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(process.env.FOLD_SHOT, `notice-fold-${name}-390.png`), Buffer.from(r.result.data, "base64"));
};

await fetch(`${BASE}/api/settings`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scope: "global", values: { noticeOrder: "recent", rapidExcludeOperator: false }, by: "agent:check" }) });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 3", 15000));
const named = await ev(`__fv.state.sessions.map((s) => [s.name, s.session_id])`);
const sidOf = (n) => named.find((x) => x[0] === n)?.[1];
const A = sidOf("voice test");
// FitBot and Agent Operator (as stacking.check.mjs), and one more session of the mock. The operator
// is let into his line for this check (rapidExcludeOperator off): since Dec 17 (L-299) an agent left out
// of the line has no pill, and the mock has only two other sessions with something for him.
const others = [sidOf("FitBot"), sidOf("Agent Operator"), ...named.filter((x) => ![" voice test", "voice test", "FitBot", "Agent Operator"].includes(x[0])).map((x) => x[1])].slice(0, 3);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
for (const [i, sid] of others.entries()) {
  await ev(`(__fv.otherSessionReply({ sid: ${JSON.stringify(sid)}, turn_id: "nf${i}", index: 0, text: "Reply number ${i + 1} is a long reply that waits for him in a notice. The totals are in the sheet now. And a third sentence to make it a real reply.", priority: 1 }), true)`);
  await sleep(150);
}
const WRAPS = "#heldChips .held-chip-wrap:not(.held-ghost)";
const look = () => ev(`(() => {
  const m = document.querySelector("#heldChips > .held-more");
  const st = document.querySelector("#heldChips .held-stack").getBoundingClientRect();
  return { sids: [...document.querySelectorAll(${JSON.stringify(WRAPS)})].map((w) => w.dataset.sid), more: m?.textContent || null,
    expanded: m?.getAttribute("aria-expanded") || null, stackH: Math.round(st.height), boxH: Math.round(document.getElementById("heldChips").getBoundingClientRect().height),
    playing: { active: __fv.queue.isActive, paused: Boolean(__fv.queue.paused) }, dismissed: [...document.querySelectorAll(".held-chip-wrap.dismissing, .held-chip-wrap.gone")].length };
})()`);
const settle = () => sleep(900); // the motion (noticemotion.js) settles within 300 ms + its height hold
check("three notices fold to one and +2 more", await waitFor(`document.querySelectorAll(${JSON.stringify(WRAPS)}).length === 1 && document.querySelector("#heldChips > .held-more")?.textContent === "+2 more"`, 8000),
  JSON.stringify({ named: named.map((x) => x[0]), html: await ev(`document.getElementById("heldChips")?.innerText || "none"`) }));
// A reply of the session on screen plays meanwhile (folding must not start, stop or move it).
await ev(`(__fv.speak("This reply is playing. It has a second sentence. And a third one, long enough to last.", ${JSON.stringify(A)}, { force: true }), true)`);
await sleep(300);
await settle();
const before = await look();
const clipShot = async () => {
  const r = await ev(`(() => { const b = document.getElementById("heldChips").getBoundingClientRect(); return { x: b.left, y: b.top, width: b.width, height: b.height }; })()`);
  const s = await cdp("Page.captureScreenshot", { format: "png", clip: { ...r, scale: 1 } });
  return s.result.data;
};
const shotBefore = await clipShot();
await shot("collapsed-before");
const press = async (sel) => {
  const p = await ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", clickCount: 1 });
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button: "left", clickCount: 1 });
};
await press("#heldChips > .held-more");
await settle();
let now = await look();
check("expanded: all three show", now.sids.length === 3, JSON.stringify(now));
check("expanded: the same control reads Show fewer", now.more === "Show fewer" && now.expanded === "true", JSON.stringify(now));
check("expanded: the folded one is still first", now.sids[0] === before.sids[0], JSON.stringify(now));
await shot("expanded");
// Re-renders: a redraw, a list refresh, a session reload. It stays expanded.
await ev(`(__fv.renderHeldChips(), true)`);
await ev(`__fv.loadSessions().then(() => true, () => true)`);
await settle();
now = await look();
check("a redraw and a list refresh keep it expanded", now.sids.length === 3 && now.more === "Show fewer", JSON.stringify(now));
await press("#heldChips > .held-more");
await settle();
const after = await look();
check("collapsed: the same notice and +2 more", JSON.stringify(after.sids) === JSON.stringify(before.sids) && after.more === "+2 more" && after.expanded === "false", JSON.stringify({ before, after }));
check("collapsed: the same height as before", after.stackH === before.stackH && after.boxH === before.boxH, JSON.stringify({ before, after }));
check("nothing dismissed", after.dismissed === 0 && (await ev(`__fv.renderHeldChips(), document.querySelectorAll("#heldChips .held-chip-wrap").length`)) === 1, JSON.stringify(after));
check("playback untouched", JSON.stringify(after.playing) === JSON.stringify(before.playing), JSON.stringify({ before: before.playing, after: after.playing }));
check("the collapsed look is the same pixels as before", (await clipShot()) === shotBefore);
await shot("collapsed-after");
await ev(`(__fv.renderHeldChips(), true)`);
await ev(`__fv.loadSessions().then(() => true, () => true)`);
await settle();
now = await look();
check("a redraw and a list refresh keep it collapsed", now.sids.length === 1 && now.more === "+2 more", JSON.stringify(now));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all ok");
process.exit(fails ? 1 : 0);
