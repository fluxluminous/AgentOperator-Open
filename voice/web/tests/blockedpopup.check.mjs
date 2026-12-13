// Headless check: both silent pop-ups on a real page (2026-11-26). With one session open:
//  - a priority 3 fleet alert from another session shows in the alert banner (phonealerts.js);
//  - another session blocked on its terminal's prompt shows the needs-you card as a pop-up
//    (needsyou.js): who asks, the question, the choices as buttons; Close hides it and sends
//    nothing; the session's prompt gone, the pop-up clears;
//  - an alert for the session whose prompt is already up adds no banner (one pop-up per thing).
// Fakes only: the alert is handed to the page, the terminal's screen is a stubbed fetch.
// Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/blockedpopup.check.mjs        (SHOTS=/dir saves PNGs)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const SHOTS = process.env.SHOTS || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const profile = checkTemp("bp");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, "--mute-audio",
  "--window-size=430,932", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {}
};
process.on("exit", cleanup);

async function connect() {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DBG}/json`)).json();
      const pg = list.find((t) => t.type === "page");
      if (pg) return pg.webSocketDebuggerUrl;
    } catch {}
    await sleep(300);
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
async function shot(name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(s.result.data, "base64"));
}
async function tap(sel) { // a real mouse click at the element's center
  const r = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: r.x, y: r.y, button: "left", clickCount: 1 });
}

const OPEN = "44444444-aaaa-4bbb-8ccc-000000000004"; // Agent Operator: the session he is in
const BLOCKED = "55555555-aaaa-4bbb-8ccc-000000000005"; // FitBot (relay): blocked on a prompt
const ALERTER = "22222222-aaaa-4bbb-8ccc-000000000002"; // Sketch2CNC: raises a priority 3 alert
const PROMPT = { state: "none", kind: "choice", numbered: true, name: "FitBot", machine: "redmac", fingerprint: "fp-perm-1", needs_mac: false,
  question: "Do you want to proceed?", context: ["Bash command", "rm -rf build", "Do you want to proceed?"], lines: ["Do you want to proceed?"],
  options: [{ n: 1, index: 0, label: "Yes" }, { n: 2, index: 1, label: "No" }] };

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 430, height: 932, deviceScaleFactor: 3, mobile: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await sleep(3000);
await ev(`(localStorage.setItem("agentoperator.deviceToken", "tok-fake"), true)`);
await ev(`(() => {
  window.__calls = []; window.__screen = ${JSON.stringify(PROMPT)};
  const real = window.fetch.bind(window);
  const j = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
  window.fetch = async (u, init = {}) => {
    const url = String(u);
    if (!/api\\/sessions\\/[^/]+\\/(screen|answer)/.test(url)) return real(u, init);
    window.__calls.push({ url, method: init.method || "GET" });
    if (/\\/answer$/.test(url)) return j({ taken: true, label: "Yes", screen: { state: "empty", kind: "box" } });
    return j(/${BLOCKED}/.test(url) ? window.__screen : { state: "empty", kind: "box" });
  };
  return true;
})()`);
await ev(`__fv.selectSession(${JSON.stringify(OPEN)}).then(() => true)`);
await sleep(500);
check("he is in another session", (await ev(`__fv.state.activeId`)) === OPEN, String(await ev(`__fv.state.activeId`)));

// 1. a priority 3 alert from a third session: the alert banner
const alert = { type: "phone_alert", id: "fake-alert-1", ts: Date.now() / 1000, priority: 3, text: "the build is red", sid: ALERTER, from: "Sketch2CNC" };
await ev(`(__phoneAlerts.onEvent(${JSON.stringify(alert)}), true)`);
await sleep(200);
check("priority 3 alert: the banner is up with who and what", await ev(`(() => { const b = document.getElementById('alertBanner'); return !!b && !b.hidden && b.textContent === 'Sketch2CNC: the build is red'; })()`),
  await ev(`document.getElementById('alertBanner')?.textContent || 'none'`));
await shot("alert-banner");

// 2. FitBot blocked on a permission prompt: the needs-you card pops up over DeskBot
// The roster reloads from the mock now and then: mark the row blocked before every look.
const scan = () => ev(`(() => { const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(BLOCKED)}); s.state = "needs_attention"; s.mode = "relay"; return __needsYou.checkNow().then(() => (__needsYou.chip && !__needsYou.chip.hidden && __needsYou.expand(), true)); })()`); // another agent's card opens small since Dec 9: opened as he would
await scan();
await sleep(200);
check("blocked session: the card is up while another session is open", await ev(`!document.getElementById('needsYou').hidden && document.getElementById('needsYou').dataset.sid === ${JSON.stringify(BLOCKED)} && document.getElementById('needsYou').dataset.popup === '1'`));
check("it says who asks, the question and the choices", (await ev(`document.querySelector('#needsYou .ny-who').textContent + '|' + document.querySelector('#needsYou .ny-q').textContent + '|' + [...document.querySelectorAll('#needsYou .ny-btn')].map(b => b.textContent).join('|')`))
  === "FitBot on redmac|Do you want to proceed?|Yes|No");
check("the open session did not change", (await ev(`__fv.state.activeId`)) === OPEN);
check("both pop-ups are on the page at once", await ev(`!document.getElementById('alertBanner').hidden && !document.getElementById('needsYou').hidden`));
check("the card fits the screen", await ev(`(() => { const r = document.getElementById('needsYou').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; })()`));
await shot("both-popups");

// 3. an alert for the session whose prompt is already up: no second pop-up
await ev(`(document.getElementById('alertBanner').hidden = true, true)`);
await ev(`(__phoneAlerts.onEvent(${JSON.stringify({ ...alert, id: "fake-alert-2", sid: BLOCKED, text: "needs your permission", from: "FitBot" })}), true)`);
await sleep(200);
check("an alert for the prompt already up adds no banner", await ev(`document.getElementById('alertBanner').hidden`));

// 4. Close: gone, nothing answered, stays gone
await sleep(800); // past the tap guard
await tap("#needsYou .ny-close");
await sleep(200);
await scan();
await scan();
check("Close hides it and it stays hidden", await ev(`document.getElementById('needsYou').hidden`));
check("Close answered nothing", (await ev(`__calls.filter(c => c.method === 'POST').length`)) === 0);

// 5. a new prompt pops up; the prompt gone (answered at the Mac), the pop-up clears
await ev(`(__screen = { ...__screen, fingerprint: "fp-perm-2", question: "Do you want to create poem.txt?", context: ["poem.txt"], lines: ["poem.txt"] }, true)`);
await scan();
check("a new prompt pops up again", await ev(`!document.getElementById('needsYou').hidden && /poem\\.txt/.test(document.querySelector('#needsYou .ny-q').textContent)`),
  await ev(`JSON.stringify({ hidden: document.getElementById('needsYou').hidden, cur: __needsYou.current?.model?.fingerprint, calls: __calls.length, q: document.querySelector('#needsYou .ny-q')?.textContent })`));
await shot("popup-second");
await ev(`(__screen = { state: "empty", kind: "box" }, true)`);
await scan();
check("answered elsewhere: the pop-up clears", await ev(`document.getElementById('needsYou').hidden`));
check("still nothing was answered from the page", (await ev(`__calls.filter(c => c.method === 'POST').length`)) === 0);

ws.close();
cleanup();
console.log(fails ? `\n${fails} FAILED` : "\nall ok");
process.exit(fails ? 1 : 0);
