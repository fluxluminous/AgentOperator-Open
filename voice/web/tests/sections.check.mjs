// Headless check: the Sessions list in sections by kind (Dec 17, 2026).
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("sections")}`,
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


// Sidebar sections (Dec 17, 2026; Casey)
// Rows carry their fleet kind
// (agent_kind); the list draws PROJECTS (a code base indented under its project), SPECIALISTS,
// SERVICES, OTHER; empty sections hidden; headings selectable; rows work as before (tap opens, "...").
// Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/sections.check.mjs     (SECTIONS_SHOT=/path.png saves a phone screenshot)
const post = (row) => fetch(`${BASE}/mock/session`, { method: "POST", body: JSON.stringify(row) });
const ID = (n) => `9${n}999999-aaaa-4bbb-8ccc-00000000009${n}`;
await post({ session_id: "55555555-aaaa-4bbb-8ccc-000000000005", agent_kind: "service" }); // FitBot
await post({ session_id: "22222222-aaaa-4bbb-8ccc-000000000002", agent_kind: "specialist" }); // Sketch2CNC
await post({ session_id: ID(1), name: "Comets", persona: "Comets", agent_kind: "project", cwd: "/Users/sam/code/Comets", mode: "relay", attachable: true, pane: "%21", state: "idle" });
await post({ session_id: ID(2), name: "Comets code base", persona: "CometsCode", agent_kind: "codebase", project: "Comets", cwd: "/Users/sam/code/CometsCode", mode: "relay", attachable: true, pane: "%22", state: "idle" });
await post({ session_id: ID(3), name: "The Surveyor", persona: "OperatorLab", agent_kind: "codebase", cwd: "/Users/sam/code/AgentOperator", mode: "relay", attachable: true, pane: "%23", state: "working" });
await post({ session_id: ID(4), name: "FarBot", machine: "bluemac", cwd: "/Users/sample/code/FarBot", mode: "relay", attachable: true, pane: "%9", state: "idle" });
await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 1200, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
await sleep(2500);
await ev(`document.body.classList.add('roster-open')`);
await ev(`(()=>{const s=document.getElementById('rosterSort');s.value='attention';s.dispatchEvent(new Event('change'))})()`);
await ev(`(()=>{const g=document.getElementById('rosterGroupedToggle');if(!g.checked){g.checked=true;g.dispatchEvent(new Event('change'))}})()`); // buckets on (off by default since Dec 17)
await sleep(400);
const list = () => ev(`[...document.querySelectorAll('#sessionList > li')].map((li) => li.classList.contains('kind-head')
  ? { head: li.textContent, sel: getComputedStyle(li).userSelect, caps: getComputedStyle(li).textTransform }
  : { name: li.querySelector('.s-name')?.textContent, under: li.classList.contains('under-project'), more: Boolean(li.querySelector(':scope > .s-more')),
      x: Math.round(li.querySelector('.s-name')?.getBoundingClientRect().left || 0) })`);
const L = await list();
const order = L.map((x) => x.head ? `[${x.head}]` : `${x.under ? ">" : ""}${x.name}`).join(" | ");
const heads = L.filter((x) => x.head).map((x) => x.head);
check("the pinned area opens the list, then the unlinked code bases in their own bucket (Dec 17)", L[0]?.head === "Pinned" && L[2]?.head === "Code bases" && L[3]?.name === "The Surveyor", order);
check("sections in order, empty ones hidden", heads.join() === "Pinned,Code bases,Projects,Specialists,Services,Other", order);
const iP = L.findIndex((x) => x.name === "Comets");
check("a code base sits right under its project, indented", L[iP + 1]?.name === "Comets code base" && L[iP + 1].under && L[iP + 1].x > L[iP].x + 10, order);
const sec = (h) => { const i = L.findIndex((x) => x.head === h); const j = L.findIndex((x, k) => k > i && x.head); return L.slice(i + 1, j < 0 ? undefined : j).map((x) => x.name); };
check("specialists and services hold their rows", sec("Specialists").join() === "Sketch2CNC" && sec("Services").join() === "FitBot", order);
check("rows with no kind are under Other", sec("Other").includes("DeskBot") && sec("Other").includes("voice test"), order);
check("headings are small caps controls (a hold drags or collapses, never selects: Dec 17)", L.filter((x) => x.head).every((x) => x.sel === "none" && x.caps === "uppercase"), JSON.stringify(L.filter((x) => x.head)));
check("every row keeps its \"...\" button", L.filter((x) => !x.head).every((x) => x.more), order);
await ev(`[...document.querySelectorAll('#sessionList li')].find((li) => li.querySelector('.s-name')?.textContent === 'Comets code base').querySelector('button.session').click()`);
await sleep(600);
check("a tap on a row under a project opens it", (await ev(`document.querySelector('#sessionList button.session.active .s-name')?.textContent`)) === "Comets code base");
if (process.env.SECTIONS_SHOT) {
  await ev(`document.body.classList.add('roster-open')`);
  await sleep(300);
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(process.env.SECTIONS_SHOT, Buffer.from(s.result.data, "base64"));
}
// Sorted by Machine across Macs: the Mac headings take over, no sections; a search shows no sections either.
await ev(`(()=>{const s=document.getElementById('rosterSort');s.value='machine';s.dispatchEvent(new Event('change'))})()`);
await sleep(2500);
const M = await list();
check("sorted by Machine: Mac headings, no sections", !M.some((x) => ["Code bases", "Projects", "Specialists", "Services", "Other"].includes(x.head)), JSON.stringify(M.map((x) => x.head || x.name)));
await ev(`(()=>{const s=document.getElementById('rosterSort');s.value='attention';s.dispatchEvent(new Event('change'))})()`);
await sleep(300);
await ev(`(()=>{document.getElementById('rosterSearchBtn').click();const i=document.getElementById('rosterSearchInput');i.value='bron';i.dispatchEvent(new Event('input'))})()`);
await sleep(300);
const F = await list();
check("a search shows matches only, no sections", F.every((x) => !x.head) && F.some((x) => x.name === "Comets"), JSON.stringify(F));

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
