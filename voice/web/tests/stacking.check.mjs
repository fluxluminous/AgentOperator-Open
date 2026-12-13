// Headless check: nothing in the page sits above a modal surface (styles.css "Stacking").
// Casey, 2026-11-11: the [the owner's words, omitted] notices drew over Settings. With notices showing,
// at phone size (393 x 852), every point of every notice must be covered by: Settings, Plan
// usage, the session menu, the Sessions drawer, the speed dialog and the image viewer (an
// approval card is in the page's flow since 25ab761 and covers nothing). Also: the alert banner, "Jump to current" and the link-down banner stay
// under a sheet. Muted, closes what it starts.
//   node web/tests/stacking.check.mjs        (STACK_SHOT=/dir saves screenshots; needs Chrome and node 22)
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

const PROFILE = checkTemp("stacking");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${PROFILE}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
  if (!process.env.STACK_SHOT) return;
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(process.env.STACK_SHOT, `stacking-${name}.png`), Buffer.from(r.result.data, "base64"));
};

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
// Two notices, in the priority order: since Dec 6, 11:40 PM (c623660b) the default shows only the
// newest one (noticeOrder "recent"); this check needs two on screen.
await fetch(`${BASE}/api/settings`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scope: "global", values: { noticeOrder: "priority" }, by: "agent:check" }) });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
const sidOf = (name) => ev(`__fv.state.sessions.find((s) => s.name === ${JSON.stringify(name)})?.session_id`);
const A = await sidOf("voice test"), HB = await sidOf("FitBot"), OP = await sidOf("Agent Operator");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
// Two notices (the most that show), with long text.
await ev(`(__fv.otherSessionReply({ sid: ${JSON.stringify(HB)}, turn_id: "st1", index: 0, text: "A long reply from the fit bot that waits for him in a notice. It has news in it. And a third sentence.", priority: 1 }),
  __fv.otherSessionReply({ sid: ${JSON.stringify(OP)}, turn_id: "st2", index: 0, text: "And one from the operator, also waiting. It has news too. And a third sentence.", priority: 1 }), true)`);
check("two notices show", await waitFor("document.querySelectorAll('#heldChips .held-chip-wrap').length === 2", 5000));

/** Points over an element (corners, edges, center), each with the topmost element there:
 * how many are NOT inside `cover` (a selector). 0 = fully covered. */
const uncovered = (target, cover) => ev(`(() => {
  const out = [];
  for (const t of document.querySelectorAll(${JSON.stringify(target)})) {
    const r = t.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    for (const fx of [0.03, 0.25, 0.5, 0.75, 0.97]) for (const fy of [0.1, 0.5, 0.9]) {
      const x = r.left + r.width * fx, y = r.top + r.height * fy;
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
      const e = document.elementFromPoint(x, y);
      if (!e?.closest(${JSON.stringify(cover)})) out.push([Math.round(x), Math.round(y), (e?.id || e?.className || e?.tagName || "none").toString().slice(0, 40)]);
    }
  }
  return out;
})()`);
const CHIPS = "#heldChips .held-chip-wrap";
async function covered(name, cover, targets = [CHIPS]) {
  for (const t of targets) {
    const u = await uncovered(t, cover);
    check(`${name} covers ${t === CHIPS ? "the notices" : t}`, u.length === 0, JSON.stringify(u.slice(0, 4)));
  }
}

// Things of the page that must also stay under a sheet: the alert banner, Jump to current,
// the link-down banner (shown here by hand; their own checks cover when they appear).
await ev(`(() => {
  __fv.otherSessionReply({ sid: ${JSON.stringify(HB)}, turn_id: "st3", index: 0, text: "Urgent.", priority: 3 });
  const l = document.getElementById("linkBanner"); l.hidden = false; l.textContent = l.textContent || "Connection lost. Reconnecting.";
  let j = document.querySelector(".jump-now");
  if (!j) { j = Object.assign(document.createElement("button"), { className: "jump-now", textContent: "Jump to current" }); document.body.appendChild(j); }
  j.hidden = false; j.style.left = "50%"; j.style.top = "50%";
  return true;
})()`);
await sleep(300);
const PAGE = [CHIPS, "#alertBanner:not([hidden])", ".jump-now", "#linkBanner"];
await shot("0-page");

// 1. Settings.
await ev("(document.getElementById('settingsBtn').click(), true)");
await sleep(400);
await covered("Settings", "#settingsSheet", PAGE);
await shot("1-settings");
await ev("(document.getElementById('settingsClose').click(), true)");

// 2. Plan usage.
await ev("(document.getElementById('quotaPill').click(), true)");
await sleep(400);
await covered("Plan usage", "#quotaSheet", PAGE);
await ev("(document.getElementById('quotaClose').click(), true)");

// 3. The session menu (the sheet and its scrim).
await ev("(document.getElementById('activeCtl').click(), true)");
check("the session menu opens", await waitFor("!!document.getElementById('ctlSheet')", 3000));
await sleep(300);
await covered("The session menu", "#ctlSheet, .ctl-scrim", PAGE);
await shot("2-session-menu");
await ev("(document.querySelector('.ctl-scrim')?.click(), true)");
await sleep(300);
await ev("(document.getElementById('ctlSheet')?.remove(), document.querySelector('.ctl-scrim')?.remove(), true)");

// 4. The Sessions drawer (and its scrim over the rest of the page).
await ev("(document.getElementById('rosterToggle').click(), true)");
await sleep(500);
await covered("The Sessions drawer", "#roster, #scrim", [CHIPS, "#alertBanner:not([hidden])", ".jump-now"]);
await shot("3-drawer");
await ev("(document.getElementById('scrim').click(), true)");
await sleep(400);
if (await ev("document.body.classList.contains('roster-open')")) await ev("(document.getElementById('rosterToggle').click(), true)");

// 5. The speed dialog, the image viewer: the same scale, by their classes.
for (const [name, cls] of [["The speed dialog", "speed-dialog"], ["The image viewer", "sheet img-viewer"]]) {
  await ev(`(() => { const d = document.createElement("div"); d.className = ${JSON.stringify(cls)}; d.id = "stackProbe"; d.style.inset = "0"; document.body.appendChild(d); return true; })()`);
  await covered(name, "#stackProbe", PAGE);
  await ev("(document.getElementById('stackProbe').remove(), true)");
}
// An approval card is no longer a layer over the page (25ab761, Casey 2026-11-11: [the owner's words, omitted]
// ): it is a strip in the page's flow, so nothing to cover.
{
  const pos = await ev(`(() => { const d = document.createElement("div"); d.className = "appr-layer"; document.body.appendChild(d); const p = getComputedStyle(d).position; d.remove(); return p; })()`);
  check("an approval card sits in the page's flow (it covers nothing)", pos === "static" || pos === "relative", pos);
}

// 6. Closed again: the notices are back on top of the page and still take a tap.
const top = await uncovered(CHIPS, "#heldChips, #alertBanner, .jump-now");
check("with nothing open the notices are on top again", top.length === 0, JSON.stringify(top.slice(0, 4)));

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
