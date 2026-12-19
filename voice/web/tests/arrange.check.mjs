// Headless check: arranging the Sessions list, collapse and drag (Dec 17, 2026).
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileSync } from "node:fs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("arrange")}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=1280,900", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => { mock.kill(); chrome.kill(); });

let wsUrl = null;
for (let i = 0; i < 50 && !wsUrl; i++) {
  try { wsUrl = (await (await fetch(`http://127.0.0.1:${DBG}/json`)).json()).find((t) => t.type === "page")?.webSocketDebuggerUrl; } catch {}
  if (!wsUrl) await sleep(200);
}
const ws = new WebSocket(wsUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) pending.get(d.id)(d); };
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};



// Collapse hides a project's members (and a section's rows) and lifts a member's needs onto it; a drag
// by the row's handle (touch) or a heading's handle (mouse) reorders; the order and collapse survive a
// reload; a hold on a handle never selects text.
//   node web/tests/arrange.check.mjs     (ARRANGE_SHOTS=/dir saves collapsed.png and reordered.png)
const post = (row) => fetch(`${BASE}/mock/session`, { method: "POST", body: JSON.stringify(row) });
const ID = (n) => `9${n}999999-aaaa-4bbb-8ccc-00000000009${n}`;
const SHOTS = process.env.ARRANGE_SHOTS;
await post({ session_id: "55555555-aaaa-4bbb-8ccc-000000000005", agent_kind: "service" }); // FitBot
await post({ session_id: "22222222-aaaa-4bbb-8ccc-000000000002", agent_kind: "specialist" }); // Sketch2CNC
await post({ session_id: ID(1), name: "Comets", persona: "Comets", agent_kind: "project", cwd: "/Users/sam/code/Comets", mode: "relay", attachable: true, pane: "%21", state: "idle" });
await post({ session_id: ID(2), name: "Comets code base", persona: "CometsCode", agent_kind: "codebase", project: "Comets", cwd: "/Users/sam/code/CometsCode", mode: "relay", attachable: true, pane: "%22", state: "idle" });
await post({ session_id: ID(5), name: "Thistle Alley", persona: "Thistle", agent_kind: "project", cwd: "/Users/sam/code/Thistle", mode: "relay", attachable: true, pane: "%25", state: "idle" });
await post({ session_id: ID(6), name: "2DBot", persona: "2DBot", agent_kind: "specialist", cwd: "/Users/sam/code/2DBot", mode: "relay", attachable: true, pane: "%26", state: "idle" });
await post({ session_id: ID(3), name: "The Surveyor", persona: "OperatorLab", agent_kind: "codebase", cwd: "/Users/sam/code/AgentOperator", mode: "relay", attachable: true, pane: "%23", state: "working" });
await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 1200, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
const open = async () => {
  await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
  await sleep(2500);
  await ev(`document.body.classList.add('roster-open')`);
  await ev(`(()=>{const s=document.getElementById('rosterSort');s.value='manual';s.dispatchEvent(new Event('change'))})()`); // the hand order shows in Manual (Dec 17)
  await ev(`(()=>{const g=document.getElementById('rosterGroupedToggle');if(!g.checked){g.checked=true;g.dispatchEvent(new Event('change'))}})()`); // buckets on (off by default since Dec 17)
  await sleep(400);
};
await open();
const list = () => ev(`[...document.querySelectorAll('#sessionList > li')].map((li) => li.classList.contains('kind-head')
  ? '[' + li.querySelector('.arr-name').textContent + (li.classList.contains('collapsed') ? '*' : '') + ']'
  : (li.classList.contains('under-project') ? '>' : '') + li.querySelector('.s-name')?.textContent)`);
const rowLi = (name) => `[...document.querySelectorAll('#sessionList > li')].find((li) => li.querySelector('.s-name')?.textContent === ${JSON.stringify(name)})`;
const headLi = (name) => `[...document.querySelectorAll('#sessionList > li.kind-head')].find((li) => li.querySelector('.arr-name')?.textContent === ${JSON.stringify(name)})`;
let L = await list();
check("a project with members has an arrow, every row a handle", (await ev(`Boolean(${rowLi("Comets")}.querySelector(':scope > .arr-tog')) && !${rowLi("Thistle Alley")}.querySelector(':scope > .arr-tog') && [...document.querySelectorAll('#sessionList > li:not(.kind-head)')].every((li) => li.querySelector(':scope > .arr-grip'))`)), L.join(" | "));

// Collapse: the member is hidden; its need is lifted onto the project row (blocked: red); a tap opens it.
await ev(`${rowLi("Comets")}.querySelector(':scope > .arr-tog').click()`);
await sleep(300);
L = await list();
check("collapse hides the project's members", !L.includes(">Comets code base") && L.includes("Comets"), L.join(" | "));
await post({ session_id: ID(2), state: "blocked", need: "Allow npm install?" });
await ev(`window.__fv.loadSessions()`);
await sleep(1200);
const lift = await ev(`(()=>{const c=${rowLi("Comets")}.querySelector('.s-lift');return c?{text:c.textContent,red:c.classList.contains('red'),color:getComputedStyle(c).color}:null})()`);
check("a member's need is lifted onto the collapsed project, red when blocked", lift?.text?.startsWith("Comets code base:") && lift.red, JSON.stringify(lift));
if (SHOTS) {
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, "collapsed.png"), Buffer.from(s.result.data, "base64"));
}
await ev(`${rowLi("Comets")}.querySelector('.s-lift').click()`);
await sleep(600);
check("tapping the lifted label opens that member", (await ev(`window.__fv.state.activeId`)) === ID(2));
await ev(`document.body.classList.add('roster-open')`); // the pick closed the list, as a row tap does
await sleep(500);
// A whole section collapses the same way, with the same rule.
await ev(`${headLi("Projects")}.querySelector('.arr-tog').click()`);
await sleep(300);
L = await list();
check("a collapsed section hides its rows and lifts their needs", L.includes("[Projects*]") && !L.includes("Comets") && (await ev(`Boolean(${headLi("Projects")}.querySelector('.s-lift.red'))`)), L.join(" | "));
await ev(`${headLi("Projects")}.querySelector('.arr-tog').click()`);
await sleep(300);

// Hold on a handle: no text selection, no scroll (touch-action none).
const gripAt = (sel) => ev(`(()=>{const r=${sel}.querySelector(':scope > .arr-grip').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
let p = await gripAt(rowLi("2DBot"));
await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
await sleep(900);
const held = await ev(`({sel: String(getSelection()), us: getComputedStyle(${rowLi("2DBot")}.querySelector('.arr-grip')).userSelect, ta: getComputedStyle(${rowLi("2DBot")}.querySelector('.arr-grip')).touchAction, talk: Boolean(window.__fv.state.hold)})`);
check("a hold on a handle selects no text and starts no talk", held.sel === "" && held.us === "none" && held.ta === "none" && !held.talk, JSON.stringify(held));
// Touch drag: 2DBot above Sketch2CNC.
const q = await ev(`(()=>{const r=${rowLi("Sketch2CNC")}.getBoundingClientRect();return {y:r.top-6}})()`);
for (let i = 1; i <= 8; i++) {
  await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: p.x, y: p.y + ((q.y - p.y) * i) / 8 }] });
  await sleep(40);
}
await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await sleep(500);
L = await list();
const iS = L.indexOf("[Specialists]");
check("a touch drag reorders agents within their section", L[iS + 1] === "2DBot" && L[iS + 2] === "Sketch2CNC", L.join(" | "));
// Mouse drag: the Specialists section above Projects, by its heading's handle.
await cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
p = await ev(`(()=>{const r=${headLi("Specialists")}.querySelector('.arr-grip').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
const top = await ev(`${headLi("Projects")}.getBoundingClientRect().top - 20`);
await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", buttons: 1, clickCount: 1 });
const atDown = await ev(`(()=>{const e=document.elementFromPoint(${p.x},${p.y});return (e?.className?.baseVal ?? e?.className) + ' / ' + e?.closest('li')?.className + ' drag=' + document.body.classList.contains('pin-drag')})()`);
for (let i = 1; i <= 10; i++) {
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y + ((top - p.y) * i) / 10, button: "left", buttons: 1 });
  await sleep(40);
}
await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: top, button: "left", buttons: 0, clickCount: 1 });
await sleep(500);
L = await list();
check("a mouse drag moves a whole section", L.indexOf("[Specialists]") >= 0 && L.indexOf("[Specialists]") < L.indexOf("[Projects]"), L.join(" | ") + " :: " + atDown);
check("no text was selected by the drags", (await ev(`String(getSelection())`)) === "");
await sleep(1500); // the settings push is batched
const saved = await ev(`fetch('/api/settings').then((r)=>r.json()).then((j)=>j.scopes.global.rosterOrder?.value || '')`);
check("the order is saved on the bridge (every device)", /sections:(codebase,)?specialist,project/.test(saved) && /2dbot@/.test(saved), saved);
// Comets is still collapsed; reload: this device keeps both. Then as a new device (nothing stored
// here): the bridge's copy brings both back.
const kept = (X) => X.indexOf("[Specialists]") < X.indexOf("[Projects]") && X[X.indexOf("[Specialists]") + 1] === "2DBot" && !X.includes(">Comets code base") && X.includes("Comets");
await open();
const L1 = await list();
check("order and collapse survive a reload", kept(L1), L1.join(" | "));
await ev(`localStorage.clear()`);
await open();
await sleep(1500);
const L2 = await list();
check("a new device gets the same order and collapse (from the bridge)", kept(L2), L2.join(" | "));
if (SHOTS) {
  await ev(`${rowLi("Comets")}.querySelector(':scope > .arr-tog').click()`);
  await sleep(400);
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, "reordered.png"), Buffer.from(s.result.data, "base64"));
}

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
