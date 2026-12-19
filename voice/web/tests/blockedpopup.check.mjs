// Headless check: both silent pop-ups on a real page (2026-11-26). With one session open:
//  - a priority 3 fleet alert from another session shows in the alert banner (phonealerts.js);
//  - another session blocked on its terminal's prompt shows one red pill at the top (Dec 17, L-299),
//    no card popping up by itself; a press on the pill opens the needs-you card in place (who asks,
//    the question, the choices as buttons); Close hides it and sends nothing; one press answers;
//  - an alert for the blocked session adds no banner (one blocked agent, one red item).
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
async function waitFor(expr, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ev(expr)) return true;
    await sleep(150);
  }
  return false;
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

// 2. FitBot blocked on a permission prompt: one red pill at the top, no card or chip popping up by
// itself (Dec 17, L-299: one blocked agent reaches him once, as one red, pressable item).
// The roster reloads from the mock now and then: mark the row blocked before every look.
const mark = () => ev(`(() => { const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(BLOCKED)}); s.state = "needs_attention"; s.need_at = 1700000000; s.mode = "relay"; __fv.renderHeldChips(); return true; })()`);
const scan = async () => { await mark(); await ev("__needsYou.checkNow().then(() => true)"); };
const PILL = `#heldChips .held-chip-wrap[data-sid="${BLOCKED}"]`;
await scan();
await sleep(300);
await mark();
check("blocked session: a red pill at the top", await ev(`(() => { const w = document.querySelector(${JSON.stringify(PILL)}); return !!w && w.dataset.blocked === "1"; })()`),
  await ev(`document.getElementById("heldChips")?.outerHTML.slice(0, 400) || "none"`));
check("the red pill sits on top of the stack, shown (not behind +N more)", await ev(`document.querySelector("#heldChips .held-stack > .held-chip-wrap")?.dataset.sid === ${JSON.stringify(BLOCKED)}`),
  await ev(`[...document.querySelectorAll("#heldChips .held-stack > .held-chip-wrap")].map((w) => w.dataset.sid.slice(0, 8)).join(",")`));
check("the pill says who is blocked", /FitBot is blocked and needs you/.test(await ev(`document.querySelector(${JSON.stringify(PILL)})?.textContent || ""`)));
check("no card or chip pops up by itself", await ev(`document.getElementById('needsYou').hidden && (!__needsYou.chip || __needsYou.chip.hidden)`));
await shot("red-pill");

// 3. an alert for the blocked session: folded into its pill, no banner
await ev(`(document.getElementById('alertBanner').hidden = true, true)`);
await ev(`(__phoneAlerts.onEvent(${JSON.stringify({ ...alert, id: "fake-alert-2", sid: BLOCKED, text: "needs your permission", from: "FitBot", kind: "prompt" })}), true)`);
await sleep(200);
check("an alert for the blocked agent adds no banner", await ev(`document.getElementById('alertBanner').hidden`));
check("its pill is still the one item", await ev(`document.querySelectorAll(${JSON.stringify(PILL)}).length === 1`));

// 4. a press on the pill: the card opens here, over the session he is in (answer in place)
await sleep(800); // past the tap guard
await tap(`${PILL} .held-chip`);
check("the pill opens the card in place", await waitFor(`!document.getElementById('needsYou').hidden && document.getElementById('needsYou').dataset.sid === ${JSON.stringify(BLOCKED)}`, 5000));
check("it says who asks, the question and the choices", (await ev(`document.querySelector('#needsYou .ny-who').textContent + '|' + document.querySelector('#needsYou .ny-q').textContent + '|' + [...document.querySelectorAll('#needsYou .ny-btn')].map(b => b.textContent).join('|')`))
  === "FitBot on redmac|Do you want to proceed?|Yes|No");
check("the open session did not change", (await ev(`__fv.state.activeId`)) === OPEN);
check("the card fits the screen", await ev(`(() => { const r = document.getElementById('needsYou').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; })()`));
await shot("card-in-place");

// 5. Close: gone, nothing answered, stays gone
await sleep(800);
await tap("#needsYou .ny-close");
await sleep(200);
await scan();
await scan();
check("Close hides it and it stays hidden", await ev(`document.getElementById('needsYou').hidden`));
check("Close answered nothing", (await ev(`__calls.filter(c => c.method === 'POST').length`)) === 0);

// 6. one press answers it: a new prompt, the pill again, the card, Yes
await ev(`(__screen = { ...__screen, fingerprint: "fp-perm-2", question: "Do you want to create poem.txt?", context: ["poem.txt"], lines: ["poem.txt"] }, true)`);
await scan();
await sleep(800);
await mark();
await tap(`${PILL} .held-chip`);
check("the new prompt's card opens from its pill", await waitFor(`!document.getElementById('needsYou').hidden && /poem\\.txt/.test(document.querySelector('#needsYou .ny-q')?.textContent || "")`, 5000),
  await ev(`JSON.stringify({ hidden: document.getElementById('needsYou').hidden, cur: __needsYou.current?.model?.fingerprint, q: document.querySelector('#needsYou .ny-q')?.textContent })`));
await sleep(800);
await tap("#needsYou .ny-btn");
check("one press answers it", await waitFor(`__calls.filter(c => c.method === 'POST' && /answer$/.test(c.url)).length === 1`, 5000));
await ev(`(__screen = { state: "empty", kind: "box" }, true)`);
await scan();
check("answered: the card is gone", await waitFor(`document.getElementById('needsYou').hidden`, 5000));

ws.close();
cleanup();
console.log(fails ? `\n${fails} FAILED` : "\nall ok");
process.exit(fails ? 1 : 0);
