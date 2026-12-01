// Headless check: settings round trip through the bridge's settings store (GET/PUT /api/settings,
// the bridge's own app/settings.py served by the mock), at phone size (393 x 852).
//   - a change made in the page reaches the bridge, logged with this device's id
//   - an agent's change on the bridge (global, and this device's scope) shows in the page on its
//     next roster load: sort order, wake phrases, silence, hands-free pause; Settings shows them
//   - a reset on the bridge takes the page back to its default; a reload keeps all of it
//   - a safety key is refused by the bridge
// Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/settings.check.mjs
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const profile = mkdtempSync(join(tmpdir(), "settings-"));
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); try { rmSync(profile, { recursive: true, force: true }); } catch {} };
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
const bridge = async () => (await (await fetch(`${BASE}/api/settings`)).json()).scopes;
const agentPut = (scope, values) => fetch(`${BASE}/api/settings`, { method: "PUT", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ scope, values, by: "agent:operator" }) });
const ls = (k) => ev(`localStorage.getItem('fleetvoice.${k}')`);
const nudge = async () => { // the page's roster load (every 20 s, and on focus) syncs settings
  await ev(`window.dispatchEvent(new Event('focus'))`);
  await sleep(900);
};
async function open() {
  await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
  await sleep(2500);
}

for (let i = 0; i < 50; i++) {
  try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {}
  await sleep(100);
}
await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await open();
const dev = await ev(`localStorage.getItem('fleetvoice.deviceId')`);
check("page loaded with a device id", /^dev-/.test(dev || ""), dev);

// 1. The page's own change reaches the bridge.
await ev(`(()=>{const s=document.getElementById('rosterSort');s.value='name';s.dispatchEvent(new Event('change'))})()`);
await sleep(1200);
let b = await bridge();
check("page change: on the bridge", b.global?.rosterSort?.value === "name", JSON.stringify(b.global?.rosterSort));
check("page change: logged with this device", b.global?.rosterSort?.by === dev);

// 2. An agent sets global and per-device settings; the page follows on its next roster load.
let r = await agentPut("global", { rosterSort: "machine", wakeEndPhrases: ["Over and out", "send it"], wakeSilenceSec: 30, showTest: true });
check("agent write accepted", r.status === 200);
r = await agentPut(`device:${dev}`, { pauseSec: 4 });
check("agent device write accepted", r.status === 200);
await nudge();
check("sort order followed", (await ev(`__fv.state.rosterSort`)) === "machine" && (await ev(`document.getElementById('rosterSort').value`)) === "machine");
check("show test sessions followed", (await ev(`__fv.state.showTest`)) === true && (await ev(`document.getElementById('showTestToggle').checked`)) === true);
check("wake phrases followed (Settings field)", (await ev(`document.getElementById('endPhrases').value`)) === "over and out, send it", await ev(`document.getElementById('endPhrases').value`));
check("wake silence followed", (await ev(`document.getElementById('wakeSilence').value`)) === "30");
check("hands-free pause followed (this device)", (await ev(`__fv.state.pauseSec`)) === 4 && (await ev(`document.getElementById('pauseOut').textContent`)) === "4 s");
check("kept in localStorage too", (await ls("rosterSort")) === '"machine"' && (await ls("pauseSec")) === "4");
const log = await (await fetch(`${BASE}/mock/settings-log`)).json();
check("agent writes logged with who, what, when", log.filter((x) => x.by === "agent:operator").length === 5 && log.every((x) => x.ts && x.key && "new" in x));

// 3. A reload keeps it; a reset on the bridge takes the page back to its default.
await open();
check("after a reload: still the agent's sort", (await ev(`__fv.state.rosterSort`)) === "machine");
await agentPut("global", { rosterSort: null });
await nudge();
check("reset: page back to its default sort", (await ev(`__fv.state.rosterSort`)) === "attention" && (await ls("rosterSort")) === null);
b = await bridge();
check("reset: nothing pushed back", b.global.rosterSort.value === null && b.global.rosterSort.by === "agent:operator");

// 4. Safety gates are not settings.
r = await agentPut("global", { bleAllow: ["ring"] });
const body = await r.json();
check("safety key refused (403)", r.status === 403 && body.code === "safety", JSON.stringify(body));
r = await agentPut(`device:${dev}`, { permissionMode: "bypassPermissions" });
check("permission mode refused (403)", r.status === 403);
check("no sideways scroll", await ev(`document.documentElement.scrollWidth <= window.innerWidth`));

// 5. Settings: one closed Developer box at the bottom; one pause slider writes both keys.
await ev(`(document.getElementById('settingsBtn').click(), true)`);
await sleep(600);
check("Developer box is closed and last", await ev(`(() => { const d = document.getElementById('devSection'); return !d.open && d.parentNode.lastElementChild === d; })()`));
check("tuning and test settings sit in it", await ev(`['seenStateToggle','showTestToggle','sensRange','minSpeechRange','wakeSilence','wakeNamePause','viewReturnRange','linkLost','buildInfo','updateList'].every((i) => document.getElementById(i)?.closest('details')?.id === 'devSection')`));
check("main settings stay outside it", await ev(`['pauseRange','endPhrases','cuesRange','defVoice','sysVoice','audioLockSel','outsideCaptureSel'].every((i) => !document.getElementById(i).closest('#devSection'))`));
check("a section added later goes into it, the box stays last", await ev(`(() => { const c = document.querySelector('#settingsSheet .sheet-card'); const a = Object.assign(document.createElement('section'), { id: 'linkSection' }); const z = document.createElement('section'); c.appendChild(a); c.appendChild(z); return new Promise((r) => setTimeout(() => r(a.parentNode.id === 'devSection' && c.lastElementChild.id === 'devSection' && z.parentNode === c), 50)); })()`));
check("audio mode offers only the call modes (no music: the iPhone's own mic)", await ev(`[...document.getElementById('audioLockSel').options].map((o) => o.value).join() === 'call,callPlain,callSolo'`));
check("audio mode reads Standard, No echo cancelling, then app audio only", await ev(`[...document.getElementById('audioLockSel').options].map((o) => o.textContent).join('|') === 'Standard|No echo cancelling|Call mode, app audio only'`));
check("only one pause slider",await ev(`!document.getElementById('wakeSendPause') && /^Send after a pause/.test(document.querySelector('label[for=pauseRange]').textContent)`));
check("first open: the Hey pause takes the hands-free one he sees (4 s)", (await ls("wakeSendPauseSec")) === "4", await ls("wakeSendPauseSec"));
await ev(`(()=>{const s=document.getElementById('pauseRange');s.value='3';s.dispatchEvent(new Event('input'))})()`);
await nudge();
b = await bridge();
check("the slider sets both keys", b[`device:${dev}`]?.pauseSec?.value === 3 && b.global?.wakeSendPauseSec?.value === 3, JSON.stringify([b[`device:${dev}`]?.pauseSec, b.global?.wakeSendPauseSec]));
check("settings text is selectable", await ev(`getComputedStyle(document.querySelector('#settingsSheet .sheet-card')).userSelect !== 'none'`));

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
