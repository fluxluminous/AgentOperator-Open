// Headless check: pinned agents. Pin two rows from the session sheet, see them on top
// with the mark, reorder with Move up and by dragging a row's number (mouse and touch), reload, survive a new session id (a /clear), pick
// up another device's change, pin and unpin by voice, then unpin. Phone size (390 x 844).
// Needs Chrome and node 22 (global WebSocket); starts the mock server itself.
//   node web/tests/pins.check.mjs        (PIN_SHOT=/path.png saves phone screenshots: list, and -sheet)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync } from "node:fs";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "pin-"))}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
const ttsLog = async () => (await fetch(`${BASE}/mock/tts-log`)).json();
const voiceOf = async (re, since) => (await ttsLog()).slice(since).filter((x) => re.test(x.text)).map((x) => x.voice);


const rowNames = () => ev(`[...document.querySelectorAll('#sessionList button.session')].map(b=>(b.classList.contains('pinned')&&b.querySelector('.s-pin')?'*':'')+b.querySelector('.s-name').textContent)`);
const sidOf = (name) => ev(`__fv.state.sessions.find(s=>s.name===${JSON.stringify(name)})?.session_id`);
const openSheet = async (name) => {
  await ev(`(()=>{const b=[...document.querySelectorAll('#sessionList li')].find(li=>li.querySelector('.s-name')?.textContent===${JSON.stringify(name)});b.querySelector('.s-more').click()})()`);
  await sleep(300);
};
const tap = async (id) => { await ev(`document.getElementById('${id}').click()`); await sleep(400); };
const closeSheet = async () => { await ev(`document.querySelector('.ctl-close')?.click()`); await sleep(200); };

async function open() {
  await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
  await sleep(2500);
  await ev(`document.body.classList.add('roster-open')`); // the drawer, as on the phone
  await sleep(300);
}

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await open();
// First run (the mock bridge has never had pins): the operator is pinned by itself, once.
const first = await rowNames();
check("first run: the operator is pinned automatically", first[0] === "*Agent Operator" && first.filter((n) => n.startsWith("*")).length === 1, JSON.stringify(first));
await openSheet("Agent Operator");
await tap("ctlPin"); // Unpin
await closeSheet();
await open();
const before = await rowNames();
check("he unpinned it: nothing pinned, even after a reload", before.every((n) => !n.startsWith("*")), JSON.stringify(before));

// Pin AtlasBot (has a persona), then TrailBot (no persona: machine + folder): bottom of the pinned group.
await openSheet("AtlasBot");
check("sheet offers Pin to top", (await ev(`document.getElementById('ctlPin')?.textContent`)) === "Pin to top");
await tap("ctlPin");
check("sheet now offers Unpin", (await ev(`document.getElementById('ctlPin')?.textContent`)) === "Unpin");
check("only pin: Move up and Move down disabled", await ev(`document.getElementById('ctlPinUp').disabled && document.getElementById('ctlPinDown').disabled`));
await closeSheet();
await openSheet("TrailBot");
await tap("ctlPin");
await closeSheet();
let names = await rowNames();
check("pinned on top in pin order with the mark", names[0] === "*AtlasBot" && names[1] === "*TrailBot", JSON.stringify(names));
check("only pinned rows have the mark", names.slice(2).every((n) => !n.startsWith("*")));
const stored = (await (await fetch(`${BASE}/api/roster/pins`)).json()).pins;
check("saved on the bridge", stored.length === 2 && stored[0].persona === "atlasbot" && stored[1].dir?.endsWith(":/Users/alex/code/TrailBot"), JSON.stringify(stored));
check("saved on this device", JSON.parse(await ev(`localStorage.getItem('fleetvoice.pins')`)).length === 2);
const shot = async (path) => {
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  if (path && r.result?.data) (await import("node:fs")).writeFileSync(path, Buffer.from(r.result.data, "base64"));
};
await shot(process.env.PIN_SHOT);

// Reorder: TrailBot up.
await openSheet("TrailBot");
await shot(process.env.PIN_SHOT && process.env.PIN_SHOT.replace(/\.png$/, "-sheet.png"));
check("bottom pin: Move down disabled", await ev(`document.getElementById('ctlPinDown').disabled && !document.getElementById('ctlPinUp').disabled`));
await tap("ctlPinUp");
check("after Move up: Move up disabled", await ev(`document.getElementById('ctlPinUp').disabled`));
await closeSheet();
names = await rowNames();
check("Move up reorders", names[0] === "*TrailBot" && names[1] === "*AtlasBot", JSON.stringify(names));

// Drag to reorder: a pinned row's number (its button count) is the handle.
const nums = () => ev(`[...document.querySelectorAll('#sessionList li.pin-li')].map(li=>li.querySelector('.s-name').textContent+':'+li.querySelector('.s-grip .s-num').textContent)`);
check("pinned rows show their number", JSON.stringify(await nums()) === JSON.stringify(["TrailBot:1", "AtlasBot:2"]), JSON.stringify(await nums()));
const gripAt = (name) => ev(`(()=>{const li=[...document.querySelectorAll('#sessionList li.pin-li')].find(l=>l.querySelector('.s-name').textContent===${JSON.stringify(name)});li.scrollIntoView({block:'center'});const r=li.querySelector('.s-grip').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,h:li.getBoundingClientRect().height}})()`);
async function drag(name, dy, touch) {
  const p = await gripAt(name);
  const steps = 8;
  if (touch) {
    const t = (type, y) => cdp("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: p.x, y }] });
    await t("touchStart", p.y);
    for (let i = 1; i <= steps; i++) (await t("touchMove", p.y + (dy * i) / steps), await sleep(30));
    await t("touchEnd", p.y + dy);
  } else {
    const m = (type, y) => cdp("Input.dispatchMouseEvent", { type, x: p.x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
    await m("mousePressed", p.y);
    for (let i = 1; i <= steps; i++) (await m("mouseMoved", p.y + (dy * i) / steps), await sleep(30));
    await m("mouseReleased", p.y + dy);
  }
  await sleep(500);
  return p;
}
const active0 = await ev(`__fv.state.activeId`);
let g = await drag("AtlasBot", -120, false);
names = await rowNames();
check("mouse drag AtlasBot up: first", names[0] === "*AtlasBot" && names[1] === "*TrailBot", JSON.stringify(names));
check("numbers follow the new order", JSON.stringify(await nums()) === JSON.stringify(["AtlasBot:1", "TrailBot:2"]), JSON.stringify(await nums()));
let bridgePins = (await (await fetch(`${BASE}/api/roster/pins`)).json()).pins;
check("drag saved on the bridge", bridgePins[0]?.persona === "atlasbot" && bridgePins.length === 2, JSON.stringify(bridgePins));
check("drag did not open a session", (await ev(`__fv.state.activeId`)) === active0);
check("no drag styling left", await ev(`!document.querySelector('.pin-dragging') && !document.body.classList.contains('pin-drag')`));
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
g = await drag("TrailBot", -120, true);
names = await rowNames();
check("touch drag TrailBot up: first again", names[0] === "*TrailBot" && names[1] === "*AtlasBot", JSON.stringify(names));
bridgePins = (await (await fetch(`${BASE}/api/roster/pins`)).json()).pins;
check("touch drag saved on the bridge", bridgePins[0]?.dir?.endsWith("/TrailBot"), JSON.stringify(bridgePins));
check("saved on this device too", JSON.parse(await ev(`localStorage.getItem('fleetvoice.pins')`))[0]?.dir?.endsWith("/TrailBot"));
await drag("TrailBot", 6, true); // a small nudge: the order stays
names = await rowNames();
check("a small nudge keeps the order", names[0] === "*TrailBot" && names[1] === "*AtlasBot", JSON.stringify(names));
await cdp("Emulation.setTouchEmulationEnabled", { enabled: false });

// Other sorts: pinned stay on top, in the owner's order.
await ev(`(()=>{const s=document.getElementById('rosterSort');s.value='name';s.dispatchEvent(new Event('change'))})()`);
await sleep(300);
names = await rowNames();
check("sort by name keeps pins on top", names[0] === "*TrailBot" && names[1] === "*AtlasBot", JSON.stringify(names));
const rest = names.slice(2).map((n) => n.toLowerCase());
check("unpinned keep the name sort", rest.join() === [...rest].sort((a, b) => a.localeCompare(b)).join(), JSON.stringify(rest));

// Reload: still pinned, same order, mark shown.
await open();
names = await rowNames();
check("after reload: pinned on top in the same order", names[0] === "*TrailBot" && names[1] === "*AtlasBot", JSON.stringify(names));

// A /clear gives AtlasBot a new session id: still pinned (persona).
const oldSid = await sidOf("AtlasBot");
const { session_id: newSid } = await (await fetch(`${BASE}/mock/clear/${oldSid}`, { method: "POST" })).json();
await ev(`__fv.loadSessions()`);
await sleep(300);
names = await rowNames();
check("new session id stays pinned", newSid && newSid !== oldSid && names[1] === "*AtlasBot" && (await sidOf("AtlasBot")) === newSid, JSON.stringify(names));

// Another device's change arrives on the next roster load.
await fetch(`${BASE}/api/roster/pins`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ pins: [stored[1]] }) });
await ev(`__fv.loadSessions()`);
await sleep(300);
names = await rowNames();
check("synced from the bridge", names[0] === "*TrailBot" && !names.slice(1).some((n) => n.startsWith("*")), JSON.stringify(names));

// Voice: pin and unpin by name.
await ev(`__fv.handleText("Hey Command, pin atlasbot")`);
await sleep(300);
names = await rowNames();
check("voice: pin atlasbot", names[0] === "*TrailBot" && names[1] === "*AtlasBot", JSON.stringify(names));
await ev(`__fv.handleText("Hey Command, unpin trailbot")`);
await sleep(300);
names = await rowNames();
check("voice: unpin trailbot", names[0] === "*AtlasBot" && !names.slice(1).some((n) => n.startsWith("*")), JSON.stringify(names));

// Unpin from the sheet.
await openSheet("AtlasBot");
await tap("ctlPin");
await closeSheet();
names = await rowNames();
check("unpinned: no marks", names.every((n) => !n.startsWith("*")), JSON.stringify(names));
check("bridge empty after unpin", (await (await fetch(`${BASE}/api/roster/pins`)).json()).pins.length === 0);

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
