// Headless check: Settings > Action button > the slots of the press cycle (actionbutton.js,
// actionslots.js), on a phone-sized page (393 x 852) with a fake ActionButton plugin. The real
// app.js in mock mode:
//  1. the section shows the help line and the three default slots; the app got them resolved
//  2. nothing is wider than the screen; every control is at least 44 px high
//  3. change a slot, move one up, remove one, add one: saved, and sent to the app each time
//  4. six slots at most (Add a slot goes); the last slot cannot be removed
//  5. changing the pins changes "Pinned agent 1" for the app without touching Settings
//  6. a shell without `slots` keeps the old hint and shows no slot list
// Muted, one headless browser, its profile folder deleted at the end.
//   node web/tests/actionslots.check.mjs     (needs Chrome and node 22; SLOT_SHOT=/path.png saves a screenshot)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const PROFILE = mkdtempSync(join(tmpdir(), "actionslots-"));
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

// The fake shell: only the ActionButton plugin (settings in, status out).
const fake = (slots) => `(() => {
  const sets = [];
  window.__ab = { sets, last: () => sets.at(-1), slots: () => (sets.at(-1)?.slots || []).map((s) => s.kind + (s.n ? ":" + s.n : "") + (s.sid ? "=" + s.sid : "")) };
  const st = { supported: true, version: 2, slots: ${slots}, recording: false };
  window.Capacitor = { Plugins: { ActionButton: {
    addListener: () => Promise.resolve(),
    status: () => Promise.resolve(st),
    setSettings: (p) => (sets.push(JSON.parse(JSON.stringify(p))), Promise.resolve(st)),
    spoken: () => Promise.resolve({ items: [] }),
    openInstall: () => Promise.resolve(),
  } } };
})();`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
const script = await cdp("Page.addScriptToEvaluateOnNewDocument", { source: fake(true) });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });

const SEC = "document.querySelector('#actionButtonSection')";
const picks = () => ev(`[...${SEC}.querySelectorAll('.ab-pick')].map((s) => s.value)`);
const stored = () => ev(`JSON.parse(localStorage.getItem('fleetvoice.actionButton') || '{}').slots?.map((s) => s.kind + (s.n ? ':' + s.n : '') + (s.key ? ':' + s.key : ''))`);
const click = (sel) => ev(`(${SEC}.querySelector(${JSON.stringify(sel)}).click(), true)`);
const pick = (i, value) => ev(`(() => { const s = ${SEC}.querySelectorAll('.ab-pick')[${i}]; s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; })()`);

check("page loads with the fake shell", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
const A = await ev("__fv.state.sessions.filter((s) => s.attachable !== false)[0].session_id");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await ev("(document.querySelector('#settingsSheet').hidden = false, true)");

// 1. The section
check("1: the slot list shows", await waitFor(`!!${SEC} && ${SEC}.querySelectorAll('.ab-slot').length === 3`, 8000));
check("1: the help line", await ev(`${SEC}.querySelector('.ab-help').textContent === 'Press until you hear what you want, then talk. Press again to send.'`));
check("1: defaults: Current agent, Pinned agent 1, Flashlight", JSON.stringify(await picks()) === JSON.stringify(["current", "pin:1", "flashlight"]), JSON.stringify(await picks()));
check("1: the picker lists agents by name and the actions", await ev(`(() => {
  const s = ${SEC}.querySelector('.ab-pick');
  const groups = [...s.querySelectorAll('optgroup')].map((g) => g.label);
  const acts = [...s.querySelector('optgroup[label=Actions]').children].map((o) => o.textContent);
  return groups.join() === 'Pinned,Agents,Actions' && s.querySelector('optgroup[label=Agents]').children.length >= 2
    && acts.join() === 'Flashlight,Stop speaking,Repeat last reply,Cancel';
})()`));
check("1: the app got the slots, the current one resolved to the open session", await waitFor(`__ab.sets.length > 0 && __ab.slots()[0] === ${JSON.stringify("current=" + A)} && __ab.last().settleMs === 1500`, 5000), JSON.stringify(await ev("__ab.slots()")));
check("1: the first-run pin (the operator) fills Pinned agent 1 for the app", await waitFor("/^pin:1=./.test(__ab.slots()[1] || '')", 8000), JSON.stringify(await ev("__ab.slots()")));

// 2. Layout on the phone
await ev(`(${SEC}.scrollIntoView({ block: 'start' }), true)`);
const lay = await ev(`(() => {
  const w = document.documentElement.clientWidth;
  const out = { w, wide: [], low: [], scroll: document.documentElement.scrollWidth };
  for (const el of ${SEC}.querySelectorAll('.ab-slot, .ab-pick, .ab-btn, #abAdd, .ab-help')) {
    const r = el.getBoundingClientRect();
    if (r.right > w + 0.5 || r.left < -0.5) out.wide.push(el.className || el.id);
  }
  for (const el of ${SEC}.querySelectorAll('.ab-pick, .ab-btn, #abAdd')) if (el.getBoundingClientRect().height < 43.5) out.low.push(el.className);
  return out;
})()`);
check("2: 393 wide, nothing past the screen edge", lay.w === 393 && !lay.wide.length && lay.scroll <= 393, JSON.stringify(lay));
check("2: pickers and buttons are 44 px high", !lay.low.length, JSON.stringify(lay.low));
if (process.env.SLOT_SHOT) {
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(process.env.SLOT_SHOT, Buffer.from(r.result.data, "base64"));
}

// 3. Edits
await pick(1, "pin:3");
check("3: a pinned agent that is not there: said under the slot", await ev(`[...${SEC}.querySelectorAll('.ab-skip')].some((p) => p.textContent === 'No pinned agent 3 yet: skipped.')`));
check("3: and the app gets it with no session", await waitFor("__ab.slots()[1] === 'pin:3'", 3000), JSON.stringify(await ev("__ab.slots()")));
let n = await ev("__ab.sets.length");
await pick(1, "repeat");
check("3: change slot 2 to Repeat last reply: saved", JSON.stringify(await stored()) === JSON.stringify(["current", "repeat", "flashlight"]), JSON.stringify(await stored()));
check("3: and sent to the app", await waitFor(`__ab.sets.length > ${n} && __ab.slots()[1] === 'repeat'`, 3000));
await click(".ab-slot:nth-of-type(3) .ab-btn[aria-label='Move slot 3 up']");
check("3: move the flashlight up", JSON.stringify(await picks()) === JSON.stringify(["current", "flashlight", "repeat"]), JSON.stringify(await picks()));
await pick(0, "repeat");
check("3: picking a choice another slot has swaps the two", JSON.stringify(await picks()) === JSON.stringify(["repeat", "flashlight", "current"]), JSON.stringify(await picks()));
await click(".ab-btn[aria-label='Remove slot 2']");
check("3: remove slot 2", JSON.stringify(await stored()) === JSON.stringify(["repeat", "current"]), JSON.stringify(await stored()));
const key = await ev(`[...${SEC}.querySelector('.ab-pick optgroup[label=Agents]').children].at(-1).value`);
await pick(0, key);
check("3: a specific agent, kept by its stable identity", (await stored())[0] === key && /^agent:[pd]:/.test(key), JSON.stringify(await stored()));
check("3: the app gets that agent's session, name and voice", await waitFor("(() => { const s = __ab.last().slots[0]; return s.kind === 'agent' && !!s.sid && !!s.name && !!s.voice; })()", 3000), JSON.stringify(await ev("__ab.last().slots[0]")));

// 4. Limits
for (let i = 0; i < 6; i++) if (await ev(`!${SEC}.querySelector('#abAdd').hidden`)) await click("#abAdd");
check("4: six slots, then Add a slot goes", (await picks()).length === 6 && await ev(`${SEC}.querySelector('#abAdd').hidden`), JSON.stringify(await picks()));
check("4: no choice twice", new Set(await picks()).size === 6);
for (let i = 0; i < 5; i++) await click(".ab-btn[aria-label='Remove slot 1']");
check("4: the last slot stays (its remove is off)", (await picks()).length === 1 && await ev(`${SEC}.querySelector(".ab-btn[aria-label='Remove slot 1']").disabled`));

// 5. Pins reach the app without Settings
await ev("(localStorage.removeItem('fleetvoice.actionButton'), true)");
await cdp("Page.reload");
await waitFor("!!window.__fv && __fv.state.sessions.length > 1 && window.__ab && __ab.sets.length > 0", 15000);
await waitFor("/^pin:1=./.test(__ab.slots()[1] || '')", 8000);
const row = await ev("(() => { const was = __ab.last().slots[1].sid; const s = __fv.state.sessions.find((x) => x.persona && x.attachable !== false && x.session_id !== was); return { persona: s.persona, dir: (s.machine || '') + ':' + s.cwd, name: s.name, sid: s.session_id }; })()");
await fetch(`${BASE}/api/roster/pins`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ pins: [{ persona: row.persona, dir: row.dir, name: row.name }] }) });
await ev("__fv.loadSessions({ quiet: true }).then(() => true)");
check("5: a pinned agent: the app's slot 2 is that session", await waitFor(`__ab.slots()[1] === ${JSON.stringify("pin:1=" + row.sid)}`, 8000), JSON.stringify(await ev("__ab.slots()")));
await fetch(`${BASE}/api/roster/pins`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ pins: [] }) });

// 6. An older shell
await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier: script.result.identifier });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: fake(false) });
await cdp("Page.reload");
await waitFor(`!!window.__fv && !!${SEC}`, 15000);
check("6: a shell without slots: no slot list, the old hint", await ev(`!${SEC}.querySelector('#abSlots') && !${SEC}.querySelector('#abAdd') && /Two quick presses: cancel/.test(${SEC}.textContent)`));

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
console.log(fails ? `FAILED ${fails}` : "PASS");
ws.close();
cleanup();
process.exit(fails ? 1 : 0);
