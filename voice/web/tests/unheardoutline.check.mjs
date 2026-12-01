// Headless check: a reply the owner has not heard carries a thin static outline (class "unheard",
// driven by the persisted heard record in app.js: played to the end, nothing else). A heard reply has none, playing the
// unheard one to the end removes it, the outline never changes layout, and the state comes
// back the same after the transcript is rebuilt and after a page reload. Real taps (CDP
// input), audio muted. Needs Chrome and node 22.
//   node web/tests/unheardoutline.check.mjs     (W=1280 H=800 for desktop; SHOTS=/dir saves screenshots)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "uo-"))}`,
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

const ATLAS = "55555555-aaaa-4bbb-8ccc-000000000005";
const HEARD = "The build finished in fifty eight seconds this morning.";
const UNHEARD = "The tests took seven minutes and twelve seconds, a bit faster than yesterday.";

async function open() {
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await sleep(2500);
  await ev(`(__fv.selectSession(${JSON.stringify(ATLAS)}), true)`);
  await sleep(1500);
}
/** Rebuild the two replies from scratch, the way a transcript load does (no in-memory flags survive). */
const build = () => ev(`(() => { __fv.state.talkMuted = false;
  document.querySelectorAll("#uoA, #uoB, .uo-user").forEach((e) => e.remove());
  __fv.addMessage("user", "What did you find and what are the sources?", Date.now()).classList.add("uo-user");
  __fv.addMessage("assistant", ${JSON.stringify(HEARD)}, Date.now()).id = "uoA";
  __fv.addMessage("user", "And the tests?", Date.now()).classList.add("uo-user");
  __fv.addMessage("assistant", ${JSON.stringify(UNHEARD)}, Date.now()).id = "uoB";
  __fv.refreshUnread("load");
  const t = document.getElementById("transcript"); t.scrollTop = t.scrollHeight; return true; })()`);
const look = () => ev(`(() => { const s = (id) => { const e = document.getElementById(id), cs = getComputedStyle(e), r = e.getBoundingClientRect();
  return { unheard: e.classList.contains("unheard"), read: e.classList.contains("unplayed") === false, shadow: cs.boxShadow, border: cs.borderTopColor, anim: cs.animationName, w: r.width, h: r.height, x: r.left }; };
  return { A: s("uoA"), B: s("uoB") }; })()`);
/** Tap a reply's play button (real input) and wait for playback to finish. */
async function playToEnd(sel) {
  const p = await ev(`(() => { const b = document.querySelector("${sel} > .replay-rail > .replay-btn"); b.scrollIntoView({ block: "center" });
    const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (PHONE) {
    await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
    await sleep(60);
    await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } else {
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", buttons: 1, clickCount: 1 });
    await sleep(40);
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button: "left", buttons: 0, clickCount: 1 });
  }
  let started = false;
  for (let i = 0; i < 100; i++) {
    await sleep(150);
    const busy = await ev(`__fv.queue.isActive || !!__fv.state.replay`);
    if (busy) started = true;
    else if (started) break;
  }
  await sleep(300);
  return started;
}

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 2, mobile: PHONE });
if (PHONE) await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await open();
await build();
await sleep(300);
let g = await look();
check("new replies start unheard, with the outline", g.A.unheard && g.B.unheard && g.B.shadow !== "none", JSON.stringify(g.B));
check("outline is static (no animation)", g.B.anim === "none", g.B.anim);

// 1. Hear the first reply to the end: its outline goes, the other keeps it.
check("first reply plays", await playToEnd("#uoA"));
g = await look();
check("played to the end: outline gone", !g.A.unheard && g.A.shadow === "none", JSON.stringify(g.A));
check("the other reply is still unheard", g.B.unheard && g.B.shadow !== "none", JSON.stringify(g.B));
const sz = await ev(`(() => { const e = document.getElementById("uoB"), r0 = e.getBoundingClientRect(); e.classList.remove("unheard");
  const r1 = e.getBoundingClientRect(); e.classList.add("unheard"); return { w0: r0.width, h0: r0.height, x0: r0.left, w1: r1.width, h1: r1.height, x1: r1.left }; })()`);
check("outline does not shift layout", sz.w0 === sz.w1 && sz.h0 === sz.h1 && sz.x0 === sz.x1, JSON.stringify(sz));
await ev(`(() => { const t = document.getElementById("transcript"); t.scrollTop = t.scrollHeight; return true; })()`);
await sleep(200);
await shot("1-heard-and-unheard");

// 1b. Read but not heard (a tap on the bubble marks it read): the outline stays.
await ev(`(document.getElementById("uoB").click(), true)`);
await sleep(200);
g = await look();
check("tapped (read, not heard): outline stays", g.B.read && g.B.unheard, JSON.stringify(g.B));

// 2. Rebuild the transcript: the state comes from the heard record, not the old elements.
await build();
await sleep(300);
g = await look();
check("rebuild: heard reply has no outline", !g.A.unheard, JSON.stringify(g.A));
check("rebuild: unheard reply keeps the outline", g.B.unheard, JSON.stringify(g.B));

// 3. Reload the page: same.
await open();
await build();
await sleep(300);
g = await look();
check("reload: heard reply has no outline", !g.A.unheard, JSON.stringify(g.A));
check("reload: unheard reply keeps the outline", g.B.unheard, JSON.stringify(g.B));

// 4. Play the unheard one to the end: its outline goes, and stays gone after a rebuild.
check("second reply plays", await playToEnd("#uoB"));
g = await look();
check("played to the end: second outline gone", !g.B.unheard && g.B.shadow === "none", JSON.stringify(g.B));
await ev(`(() => { const t = document.getElementById("transcript"); t.scrollTop = t.scrollHeight; return true; })()`);
await sleep(200);
await shot("2-both-heard");
await build();
await sleep(300);
g = await look();
check("rebuild after: neither has the outline", !g.A.unheard && !g.B.unheard, JSON.stringify(g));

console.log(fails ? `SOME FAILED (${fails})` : "ALL PASS");
cleanup();
process.exit(fails ? 1 : 0);
