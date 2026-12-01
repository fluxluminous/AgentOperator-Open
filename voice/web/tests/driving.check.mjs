// Headless check: driving mode (driving.js) at phone size (393 x 852), muted.
//   - no switch in Settings or the session menu (it follows the phone's motion)
//   - the setting on (the bridge): the header pill shows; off: it goes
//   - a dictation that starts with a navigation prompt is sent without it, and the user's bubble
//     says what was left out; typed text is never touched
//   - a dictation that is all navigation is not sent, and shows a Send button
//   - spoken "driving mode on" / "off": the setting only, nothing is sent to the session
// Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/driving.check.mjs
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
const profile = mkdtempSync(join(tmpdir(), "driving-"));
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
const sends = async () => (await (await fetch(`${BASE}/mock/sends`)).json());
const pillShown = () => ev(`!document.getElementById('drivingPill').hidden && getComputedStyle(document.getElementById('drivingPill')).display !== 'none'`);

for (let i = 0; i < 50; i++) {
  try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {}
  await sleep(100);
}
await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
await sleep(2500);
const SID = "55555555-aaaa-4bbb-8ccc-000000000005"; // AtlasBot
await ev(`__fv.selectSession(${JSON.stringify(SID)}).then(() => true)`);
await sleep(800);

check("off at first: no pill", !(await pillShown()));

// 1. No switch in the app (it follows the phone's motion); the setting turns it on.
check("no Settings switch", await ev(`!document.getElementById('drivingToggle') && !document.getElementById('drivingSection')`));
const setDriving = (on) => fetch(`${BASE}/api/settings`, { method: "PUT", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ scope: "global", values: { drivingMode: on }, by: "motion:dev-test" }) });
await setDriving(true);
await ev(`window.dispatchEvent(new Event('focus'))`);
await sleep(1500);
check("the setting on: the pill shows", await pillShown());

// 2. A dictation with a navigation prompt at its start.
const before = (await sends()).length;
await ev(`__fv.handleText("In 500 feet, turn right onto Mill Street. How is the deploy going?", { uid: "drv-1" }).then(() => true)`);
await sleep(900);
let s = await sends();
check("sent without the prompt", s.length === before + 1 && s[s.length - 1].text === "How is the deploy going?", JSON.stringify(s.slice(before)));
const bubble = await ev(`(()=>{const u=[...document.querySelectorAll('#transcript .msg.user')].pop();return {note:u?.querySelector('.navcut')?.textContent||'', all:u?.textContent||''}})()`);
check("his bubble notes what was left out", bubble.note.includes("In 500 feet, turn right onto Mill Street."), JSON.stringify(bubble));

// 3. Typed text is never touched.
await ev(`__fv.handleText("In 500 feet, turn right. Typed by hand.").then(() => true)`);
await sleep(900);
s = await sends();
check("typed text unchanged", s[s.length - 1].text === "In 500 feet, turn right. Typed by hand.", s[s.length - 1].text);

// 4. All navigation: not sent, a Send button.
const n4 = s.length;
await ev(`__fv.handleText("Your destination is on the left.", { uid: "drv-2" }).then(() => true)`);
await sleep(900);
s = await sends();
check("all navigation: not sent", s.length === n4);
check("all navigation: shown with a Send button", await ev(`[...document.querySelectorAll('#transcript .line.ignored')].some((l)=>l.textContent.includes('sounded like navigation') && l.querySelector('button'))`));

// 5. The session menu has no switch.
await ev(`(document.getElementById('activeCtl').click(), true)`);
await sleep(400);
check("session menu: no driving switch", await ev(`!document.getElementById('ctlDrivingBtn') && !document.getElementById('ctlDriving')`));

// 6. The setting off (the detector, or an agent): the pill goes.
await setDriving(false);
await ev(`window.dispatchEvent(new Event('focus'))`);
await sleep(1500);
check("the setting off: the pill goes", !(await pillShown()));
check("still off on the bridge", (await bridge()).global.drivingMode.value === false);
// 7. Spoken "driving mode on" / "off": the setting only (a hand set), nothing sent.
const n7 = (await sends()).length;
await ev(`__fv.handleText("Hey Command, driving mode on.", { uid: "drv-3" }).then(() => true)`);
await sleep(1200);
check("spoken on: the pill shows", await pillShown());
check("spoken on: on the bridge", (await bridge()).global.drivingMode.value === true);
await ev(`__fv.handleText("Hey Command, Driving mode off.", { uid: "drv-4" }).then(() => true)`);
await sleep(1200);
check("spoken off: the pill goes", !(await pillShown()));
check("spoken off: on the bridge", (await bridge()).global.drivingMode.value === false);
check("spoken: nothing sent", (await sends()).length === n7);
check("no sideways scroll", await ev(`document.documentElement.scrollWidth <= window.innerWidth`));

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
