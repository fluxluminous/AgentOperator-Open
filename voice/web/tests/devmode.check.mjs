// Headless check: Developer mode (devmode.js, V-150) at phone width (390 px), through the real page
// and the bridge's own settings store (served by the mock, which starts as an existing install:
// on). On: the Developer box shows as before, plus the "Developer mode" row. Off: the box hides
// and nothing else does (everything outside Settings, and the essential settings, stay). The
// switch reaches the bridge, an agent's change reaches the page.
// Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/devmode.check.mjs   (SHOT_DIR=/dir saves devmode-on.png and devmode-off.png)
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
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const profile = checkTemp("devmode");
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
  await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
  for (let i = 0; i < 100; i++) {
    try { if (await ev(`Boolean(window.__fv) && Boolean(document.getElementById('settingsBtn'))`)) break; } catch {}
    await sleep(100);
  }
  await sleep(1200);
}
async function until(expr, ms = 8000) {
  for (let t = 0; t < ms; t += 100) {
    try { if (await ev(expr)) return true; } catch {}
    await sleep(100);
  }
  return false;
}
for (let i = 0; i < 50; i++) {
  try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {}
  await sleep(100);
}
await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
// What shows, by id: every element with an id whose box is drawn (outside the open Settings sheet,
// and inside it), so on and off can be compared item by item.
const VISIBLE = `(() => { const out = { page: [], settings: [] };
  for (const el of document.querySelectorAll('[id]')) {
    if (!el.getClientRects().length) continue;
    (el.closest('#settingsSheet') ? out.settings : out.page).push(el.id);
  }
  return out; })()`;
const shot = async (name) => {
  if (!process.env.SHOT_DIR) return;
  await ev(`document.getElementById('devModeSection').scrollIntoView({ block: 'center' }), true`);
  await sleep(250);
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(process.env.SHOT_DIR, name), Buffer.from(r.result.data, "base64"));
};

// 1. An existing install: on. The page takes it from the bridge; the box shows as before.
let b = await bridge();
check("bridge: on for an install that existed", b.global?.developerMode?.value === true, JSON.stringify(b.global?.developerMode));
await open();
check("page follows the bridge: on", await until(`document.body.classList.contains('dev-mode')`));
await ev(`(document.getElementById('settingsBtn').click(), true)`);
await sleep(600);
// Settings sits in closed sections since Dec 12 (settingsfold.js): open them all, so what shows can be compared.
await ev(`(document.querySelectorAll('#settingsSheet details.settings-fold').forEach((d) => (d.open = true)), true)`);
check("the switch reads on", await ev(`document.getElementById('devModeToggle').checked === true`));
check("the label is exactly Developer mode", await ev(`document.getElementById('devModeToggle').parentNode.textContent.trim() === 'Developer mode'`));
check("Developer box shows, closed, last; the switch just above it", await ev(`(() => { const d = document.getElementById('devSection'); return d.getClientRects().length > 0 && !d.open && d.parentNode.lastElementChild === d && d.previousElementSibling?.id === 'devModeSection'; })()`));
await ev(`(document.getElementById('devSection').open = true, true)`);
await sleep(300);
const marked = await ev(`[...document.querySelectorAll('[data-dev]')].map((e) => e.id)`);
check("one marked item today: the Developer box", JSON.stringify(marked) === '["devSection"]', JSON.stringify(marked));
check("on: every marked item shows", await ev(`[...document.querySelectorAll('[data-dev]')].every((e) => e.getClientRects().length > 0)`));
const on = await ev(VISIBLE);
await ev(`(document.getElementById('devSection').open = false, true)`);
const onClosed = await ev(VISIBLE);
await shot("devmode-on.png");
check("fits 390 px, no sideways scroll (on)", await ev(`document.documentElement.scrollWidth <= innerWidth`));

// 2. He turns it off: the box hides, nothing else does; the bridge gets it.
await ev(`(() => { const t = document.getElementById('devModeToggle'); t.checked = false; t.dispatchEvent(new Event('change')); return true; })()`);
await sleep(200);
check("off: the body class goes", await ev(`!document.body.classList.contains('dev-mode')`));
check("off: the Developer box is hidden", await ev(`document.getElementById('devSection').getClientRects().length === 0`));
const off = await ev(VISIBLE);
const gone = onClosed.settings.filter((i) => !off.settings.includes(i));
const gonePage = onClosed.page.filter((i) => !off.page.includes(i));
const outside = await ev(`${JSON.stringify(gone)}.filter((i) => !document.getElementById(i)?.closest('#devSection'))`);
check("off: only the Developer box and what is in it leave Settings", gone[0] === "devSection" && outside.length === 0, JSON.stringify(outside));
check("off: nothing outside Settings changes", gonePage.length === 0 && off.page.length === onClosed.page.length, JSON.stringify(gonePage));
const ESSENTIAL = ['devModeSection', 'devModeToggle', 'pairSection', 'machineList', 'pauseRange', 'endPhrases', 'userName', 'attentionVoiceSel',
  'explainPromptsToggle', 'cuesToggle', 'cuesRange', 'defVoice', 'sysVoice', 'settingsClose'];
const missing = ESSENTIAL.filter((i) => !off.settings.includes(i));
check("off: the essential settings stay", missing.length === 0, JSON.stringify(missing));
check("never marked: reconnect, update, approvals, mic, prompts", await ev(`['netPill','updatePill','linkBanner','health','pairSection','linkPairSection','micBtn','muteBtn','settingsBtn','status','transcript','typeForm','devModeSection']
  .every((i) => { const e = document.getElementById(i); return e && !e.closest('[data-dev]'); })`));
check("off: settings text still selectable", await ev(`getComputedStyle(document.querySelector('#settingsSheet .sheet-card')).userSelect !== 'none'`));
await shot("devmode-off.png");
check("fits 390 px, no sideways scroll (off)", await ev(`document.documentElement.scrollWidth <= innerWidth`));
await nudge();
b = await bridge();
check("the switch reached the bridge", b.global?.developerMode?.value === false, JSON.stringify(b.global?.developerMode));
check("hidden settings keep working (values kept)", (await ls("developerMode")) === "false" && await ev(`document.getElementById('showTestToggle') !== null && document.getElementById('updateList') !== null`));

// 3. A reload keeps it off; an agent turns it on and the page follows.
await open();
check("reload: still off", await ev(`!document.body.classList.contains('dev-mode') && document.getElementById('devModeToggle').checked === false`));
await agentPut("global", { developerMode: true });
await nudge();
check("an agent's change shows", await until(`document.body.classList.contains('dev-mode') && document.getElementById('devModeToggle').checked === true`));
await ev(`(document.getElementById('settingsBtn').click(), true)`);
await sleep(600);
await ev(`(document.getElementById('devSection').open = true, true)`);
await sleep(300);
const on2 = await ev(VISIBLE);
check("on again: the same items as before", JSON.stringify(on2.settings) === JSON.stringify(on.settings), JSON.stringify(on.settings.filter((i) => !on2.settings.includes(i)).concat(on2.settings.filter((i) => !on.settings.includes(i)))));

// 4. A new install: the bridge has no value (reset to the default): off.
await agentPut("global", { developerMode: null });
await nudge();
check("default (no value): off", await until(`!document.body.classList.contains('dev-mode') && document.getElementById('devSection').getClientRects().length === 0`));

ws.close();
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
