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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("sortgroup")}`,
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



// Grouped off by default (one flat list, sorted Recent), the type icons, a drag in Recent switches to
// Manual, a drag into the pinned area pins at that place, out of it unpins; Grouped on shows buckets
// (V-180, Dec 17, 2026).   node web/tests/sortgroup.check.mjs
const post = (row) => fetch(`${BASE}/mock/session`, { method: "POST", body: JSON.stringify(row) });
const ID = (n) => `8${n}888888-aaaa-4bbb-8ccc-00000000008${n}`;
await post({ session_id: "55555555-aaaa-4bbb-8ccc-000000000005", agent_kind: "service" }); // FitBot
await post({ session_id: "22222222-aaaa-4bbb-8ccc-000000000002", agent_kind: "specialist" }); // Sketch2CNC
await post({ session_id: ID(1), name: "Comets", persona: "Comets", agent_kind: "project", cwd: "/Users/sam/code/Comets", mode: "relay", attachable: true, pane: "%21", state: "idle", last_user_active: Date.now() - 50000 });
await post({ session_id: ID(2), name: "Comets code base", persona: "CometsCode", agent_kind: "codebase", project: "Comets", cwd: "/Users/sam/code/CometsCode", mode: "relay", attachable: true, pane: "%22", state: "idle", last_user_active: Date.now() - 1000 });
await post({ session_id: ID(6), name: "2DBot", persona: "2DBot", agent_kind: "specialist", cwd: "/Users/sam/code/2DBot", mode: "relay", attachable: true, pane: "%26", state: "idle", last_user_active: Date.now() - 20000 });
await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 1400, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
await sleep(2500);
await ev(`document.body.classList.add('roster-open')`);
await sleep(400);
const list = () => ev(`[...document.querySelectorAll('#sessionList > li')].map((li) => li.classList.contains('kind-head')
  ? '[' + (li.querySelector('.arr-name')?.textContent || li.textContent) + ']'
  : (li.classList.contains('under-project') ? '>' : '') + li.querySelector('.s-name')?.textContent + (li.querySelector('.s-proj') ? '(' + li.querySelector('.s-proj').textContent + ')' : ''))`);
const rowLi = (name) => `[...document.querySelectorAll('#sessionList > li')].find((li) => li.querySelector('.s-name')?.textContent === ${JSON.stringify(name)})`;
let L = await list();
const ui = await ev(`({g: document.getElementById('rosterGroupedToggle').checked, s: document.getElementById('rosterSort').value, label: document.getElementById('rosterSort').selectedOptions[0].textContent})`);
check("a new user: grouped off, sorted Recent", !ui.g && ui.s === "mine" && ui.label === "Recent", JSON.stringify(ui));
const rest = L.filter((x) => !x.startsWith("["));
check("flat: no buckets, only the pinned area's heading", L.filter((x) => x.startsWith("[")).every((x) => x === "[Pinned]"), L.join(" | "));
const iC = L.indexOf("Comets code base(Comets)"), i3 = L.indexOf("2DBot"), iB = L.indexOf("Comets");
check("Recent: his latest message first; a member names its project", iC >= 0 && iC < i3 && i3 < iB, L.join(" | "));
const icons = await ev(`["Comets","Comets code base","2DBot"].map((n) => ${"[...document.querySelectorAll('#sessionList > li')]"}.find((li) => li.querySelector('.s-name')?.textContent === n)?.querySelector('.s-type')?.getAttribute('aria-label'))`);
check("each row's type icon", icons.join() === "Project,Code base,Specialist", icons.join());
const sel = await ev(`[".s-name", ".s-proj"].map((c) => getComputedStyle(${rowLi("Comets code base")}.querySelector(c)).userSelect)`);
check("the project name selects like the row's name", sel[0] === sel[1], sel.join());

const gripOf = (sel) => ev(`(()=>{const r=${sel}.querySelector(':scope > .arr-grip').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
const drag = async (from, toY) => {
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y });
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 });
  for (let i = 1; i <= 10; i++) {
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y + ((toY - from.y) * i) / 10, button: "left", buttons: 1 });
    await sleep(40);
  }
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: from.x, y: toY, button: "left", buttons: 0, clickCount: 1 });
  await sleep(600);
};
// A drag in Recent: Comets above 2DBot; the list switches to Manual and nothing else moves.
const before = rest.filter((x) => x !== "Comets");
let y = await ev(`${rowLi("2DBot")}.getBoundingClientRect().top + 4`);
await drag(await gripOf(rowLi("Comets")), y);
L = await list();
const after = L.filter((x) => !x.startsWith("["));
check("a drag in Recent switches the sort to Manual", (await ev(`document.getElementById('rosterSort').value`)) === "manual");
check("the dragged row moved, the rest kept their order", after.indexOf("Comets") === after.indexOf("2DBot") - 1 && after.filter((x) => x !== "Comets").join() === before.join(), after.join(" | "));
// Into the pinned area: 2DBot pinned at the top of the pins.
const pinsBefore = await ev(`window.__fv.state.pins.length`);
y = await ev(`document.querySelector('#sessionList > li.pin-head').getBoundingClientRect().bottom + 2`);
await drag(await gripOf(rowLi("2DBot")), y);
L = await list();
const pins = await ev(`window.__fv.state.pins.map((e) => e.persona || e.dir)`);
check("a drag into the pinned area pins it at that place", pins.length === pinsBefore + 1 && pins[0] === "2DBot" && L[1] === "2DBot", pins.join() + " :: " + L.join(" | "));
await sleep(1500);
const onBridge = await ev(`fetch('/api/roster/pins').then((r)=>r.json()).then((j)=>JSON.stringify(j))`);
check("the pins are saved on the bridge", /2DBot/.test(onBridge), onBridge.slice(0, 200));
// Out of the pinned area: unpinned.
y = await ev(`[...document.querySelectorAll('#sessionList > li')].at(-1).getBoundingClientRect().bottom - 4`);
await drag(await gripOf(rowLi("2DBot")), y);
const pins2 = await ev(`window.__fv.state.pins.map((e) => e.persona || e.dir)`);
check("a drag out of the pinned area unpins it", !pins2.includes("2DBot") && pins2.length === pinsBefore, pins2.join());
// Grouped on: buckets, the sort inside each; the member under its project, no project chip there.
await ev(`(()=>{const g=document.getElementById('rosterGroupedToggle');g.checked=true;g.dispatchEvent(new Event('change'))})()`);
await sleep(400);
L = await list();
check("grouped: buckets with their headings", L.includes("[Projects]") && L.includes("[Specialists]") && L.includes(">Comets code base"), L.join(" | "));
check("grouped is saved on the bridge", (await ev(`new Promise((r)=>setTimeout(r,1500)).then(()=>fetch('/api/settings')).then((r)=>r.json()).then((j)=>j.scopes.global.rosterGrouped?.value)`)) === true);

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
