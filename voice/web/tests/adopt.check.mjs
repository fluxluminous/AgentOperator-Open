// Headless check: "Add an existing session" in the New agent sheet (newagent.js) against the mock
// server. A paired device switches to the second entry and sees the Claude sessions on the chosen
// Mac by their own names, newest first: ready ones with Add, open ones saying where in plain words
// (no Add). A session that opened since the list was made is refused and moves down; one that does
// not start shows its screen. Adding one closes the sheet and the session is in the list, selected.
// Times read in 12-hour AM/PM, all text can be selected, the token goes only in the header.
// Needs Chrome and node 22.
//   node web/tests/adopt.check.mjs            (SHOTS=/dir saves PNGs per state and size)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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

const profile = mkdtempSync(join(tmpdir(), "adopt-"));
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=1280,900", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
async function shot(name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(s.result.data, "base64"));
}
async function tap(sel) { // a real mouse click at the element's center
  await ev(`document.querySelector(${JSON.stringify(sel)}).scrollIntoView({ block: "center" })`);
  await sleep(150);
  const r = await ev(`(() => { const b = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: r.x, y: r.y, button: "left", clickCount: 1 });
}
const text = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)})?.textContent ?? null)`);
const exists = (sel) => ev(`!!document.querySelector(${JSON.stringify(sel)})`);
const adopts = async () => (await fetch(`http://127.0.0.1:${PORT}/mock/adopts`)).json();
const WATCH = `(() => { window.__sent = []; const real = window.fetch.bind(window);
  window.fetch = (u, init = {}) => { if (/api\\/(adoptable|adopt)/.test(String(u))) window.__sent.push({ url: String(u), headers: init.headers || {} }); return real(u, init); }; return true; })()`;
const names = (sel) => ev(`[...document.querySelectorAll(${JSON.stringify(sel)})].map(r => r.querySelector('.na-session-name').textContent)`);
const sid = (name) => ev(`[...document.querySelectorAll('.na-session')].find(r => r.querySelector('.na-session-name').textContent === ${JSON.stringify(name)})?.dataset.sid`);

async function load(paired) {
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await sleep(2500);
  await ev(paired ? `(localStorage.setItem("agentoperator.deviceToken", "tok-secret-123"), localStorage.setItem("agentoperator.pairedDevice", JSON.stringify({ id: "d1", name: "iPhone" })), true)`
    : `(localStorage.removeItem("agentoperator.deviceToken"), localStorage.removeItem("agentoperator.pairedDevice"), true)`);
  await ev(`(localStorage.removeItem("agentoperator.pairing"), true)`);
  await ev(WATCH);
}
async function openSheet(mobile) {
  if (mobile && !(await ev("document.body.classList.contains('roster-open')"))) {
    await ev("(document.getElementById('rosterToggle').click(), true)");
    await sleep(500);
  }
  await tap("#newAgentBtn");
  await sleep(900);
}

await cdp("Page.enable");
for (const [w, h, mobile, target] of [[393, 852, true, "Map scans"], [1280, 800, false, "Bake list"]]) {
  const tag = `${w}x${h}`;
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: mobile ? 3 : 1, mobile });

  // ---- unpaired: nothing listed, nothing asked
  await load(false);
  await openSheet(mobile);
  check(`${tag} unpaired: no entries, told to pair`, !(await exists(".na-entries")) && /Pair this device first/.test(await text("#newAgentBody")));
  check(`${tag} unpaired: the Mac was not asked`, (await ev("__sent.length")) === 0);

  // ---- paired: the second entry
  await load(true);
  await openSheet(mobile);
  check(`${tag} the sheet offers both ways in`, (await ev("[...document.querySelectorAll('.na-entries .btn')].map(b => b.textContent).join('|')")) === "New agent|Add an existing session");
  await tap('.na-entries [data-entry="existing"]');
  await sleep(900);
  check(`${tag} the existing entry is selected`, (await ev(`document.querySelector('.na-entries [data-entry="existing"]').getAttribute('aria-selected')`)) === "true");
  check(`${tag} this Mac is chosen`, (await ev("document.getElementById('newAgentExistingMachine').value")) === "studiomac");
  const ready = await names(".na-session:not(.na-blocked)");
  const blocked = await names(".na-session.na-blocked");
  if (mobile) {
    check(`${tag} ready ones by their Claude name, newest first`, ready.join("|") === "Map scans|Raced|Bake list|Broken", ready.join("|"));
    check(`${tag} the rest below, newest first`, blocked.join("|") === "Shelf labels|DesignBot|Old project", blocked.join("|"));
  } else {
    check(`${tag} the added one is gone, the raced one moved down`, !ready.includes("Map scans") && blocked.includes("Raced") && ready.includes(target), ready.join("|"));
  }
  check(`${tag} only ready ones have Add`, (await ev("document.querySelectorAll('.na-blocked .na-add').length")) === 0
    && (await ev("document.querySelectorAll('.na-session:not(.na-blocked) .na-add').length")) === ready.length);
  const why = await ev(`[...document.querySelectorAll('.na-blocked .na-session-why')].map(x => x.textContent)`);
  check(`${tag} open ones say where in plain words`, why.some((t) => /^It is open in the Claude desktop app right now\./.test(t))
    && why.some((t) => /^It is open in a terminal right now\./.test(t)) && why.some((t) => /folder is no longer/.test(t)), JSON.stringify(why));
  const all = await text("#newAgentBody");
  check(`${tag} the note promises both apps and warns against two copies`, /stays in the Claude desktop app's list/.test(all) && /Don't open it in the Claude desktop app at the same time/.test(all));
  check(`${tag} no terminal words, no em dash`, !/tmux|attach/i.test(all) && !all.includes("—"));
  check(`${tag} last used in 12-hour time`, /last used (today|yesterday) \d{1,2}:\d{2} (AM|PM)/.test(all) && !/\b(1[3-9]|2[0-3]):\d{2}/.test(all));
  check(`${tag} names, reasons and notes can be selected`, (await ev(`['.na-session-name', '.na-session-why', '.na-adopt-caution', '.na-session .hint']
    .every(s => getComputedStyle(document.querySelector(s)).userSelect === 'text')`)) === true);
  check(`${tag} the list fits the width`, (await ev("document.querySelector('#newAgentSheet .sheet-card').scrollWidth <= document.querySelector('#newAgentSheet .sheet-card').clientWidth")) === true);
  await ev("document.querySelector('#newAgentSheet .sheet-card').scrollTop = 0");
  await shot(`${tag}-existing-list`);

  if (mobile) {
    // opened in the desktop app since the list was made: refused, moved down, one request
    const before = (await adopts()).length;
    await tap(`.na-session[data-sid="${await sid("Raced")}"] .na-add`);
    await sleep(900);
    check(`${tag} a session opened meanwhile is refused in plain words`, /open in the Claude desktop app/.test(await text(".na-existing .na-error")));
    check(`${tag} and moves down without Add`, (await names(".na-session.na-blocked")).includes("Raced") && !(await names(".na-session:not(.na-blocked)")).includes("Raced"));
    check(`${tag} one request, no retry`, (await adopts()).length === before + 1);
    check(`${tag} the sheet stays open`, (await ev("document.getElementById('newAgentSheet').hidden")) === false);
    await ev("document.querySelector('.na-existing .na-error').scrollIntoView({ block: 'center' })");
    await shot(`${tag}-refused`);
    // does not start: the screen comes back
    await tap(`.na-session[data-sid="${await sid("Broken")}"] .na-add`);
    await sleep(900);
    check(`${tag} a failed start shows the screen`, /did not start/.test(await text(".na-existing .na-error")) && /No conversation found/.test(await text(".na-existing .na-screen")));
    // another Mac
    await ev(`(() => { const s = document.getElementById('newAgentExistingMachine'); s.value = 'workmac'; s.dispatchEvent(new Event('change')); return true; })()`);
    await sleep(900);
    check(`${tag} another Mac lists its own sessions`, (await names(".na-session")).join("|") === "Spring issue");
    await ev(`(() => { const s = document.getElementById('newAgentExistingMachine'); s.value = 'studiomac'; s.dispatchEvent(new Event('change')); return true; })()`);
    await sleep(900);
  }

  // add one: the sheet closes, the session is in the list under its Claude name, selected
  const targetSid = await sid(target);
  await tap(`.na-session[data-sid="${targetSid}"] .na-add`);
  await sleep(2500);
  const sent = (await adopts()).filter((p) => p.session_id === targetSid);
  check(`${tag} one add was sent for that session on this Mac`, sent.length === 1 && sent[0].machine === "studiomac" && sent[0].name === target, JSON.stringify(sent));
  const st = await ev(`(() => ({ hidden: document.getElementById('newAgentSheet').hidden, active: __fv.state.activeId,
    name: __fv.state.sessions.find(s => s.session_id === __fv.state.activeId)?.name }))()`);
  check(`${tag} the sheet closed`, st.hidden === true);
  check(`${tag} it is in the list, selected, under its Claude name`, st.active === targetSid && st.name === target, JSON.stringify(st));
  const leaks = await ev(`__sent.filter(c => c.url.includes("tok-secret-123")).length`);
  const authed = await ev(`__sent.length > 0 && __sent.every(c => c.headers.Authorization === "Device tok-secret-123")`);
  check(`${tag} the token goes in the Authorization header only`, leaks === 0 && authed === true);
  await shot(`${tag}-added`);
}
console.log(fails ? `${fails} FAILED` : "all ok");
cleanup();
process.exit(fails ? 1 : 0);
