// Headless check: the Stop task button beside the status pill (stoptask.js, app.js stopTask).
// It shows only while the open session works, one tap stops it (no confirm, nothing over the
// screen), the pill then says "Stopped" or the bridge's plain reason, and the session menu of a
// working session offers "Stop its task". Needs Chrome and node 22; starts the mock server.
//   node web/tests/stoptask.check.mjs            (SHOTS=/dir saves PNGs)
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

const profile = checkTemp("stop");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, "--mute-audio",
  "--autoplay-policy=no-user-gesture-required", "--window-size=1280,900", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => {
  mock.kill();
  chrome.kill();
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {}
});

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
  const r = await ev(`(() => { const b = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: r.x, y: r.y, button: "left", clickCount: 1 });
}
const mockSet = (d) => fetch(`http://127.0.0.1:${PORT}/mock/stop`, { method: "POST", body: JSON.stringify(d) });
const stops = async () => (await fetch(`http://127.0.0.1:${PORT}/mock/stops`)).json();
const visible = () => ev(`(() => { const b = document.getElementById('stopTaskBtn'); return !b.hidden && b.getBoundingClientRect().width > 0; })()`);
const pill = () => ev(`(() => { const f = document.getElementById('statusFlash'); return f.hidden ? document.getElementById('statusText').textContent : f.textContent; })()`);

const SID = "55555555-aaaa-4bbb-8ccc-000000000005"; // FitBot, a relay session in the mock roster

await cdp("Page.enable");
for (const [w, h, mobile] of [[393, 852, true], [1280, 800, false]]) {
  const tag = `${w}x${h}`;
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: mobile ? 3 : 1, mobile });
  await mockSet({ sid: SID, working: false, answer: "stopped" });
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await sleep(2500);
  await ev(`(__fv.selectSession(${JSON.stringify(SID)}), true)`);
  await sleep(1200);
  check(`${tag} idle: no stop button`, !(await visible()));

  // working (the roster says so): the button shows beside the pill
  await mockSet({ sid: SID, working: true, answer: "stopped", delay_ms: 600 });
  await ev(`__fv.loadSessions().then(() => (__fv.renderStatus(), true))`);
  await sleep(300);
  check(`${tag} working: the pill says Thinking`, (await pill()) === "Thinking", await pill());
  check(`${tag} working: the stop button shows`, await visible());
  check(`${tag} it sits in the pill, after its words`, await ev(`document.getElementById('stopTaskBtn').parentElement === document.getElementById('status')`));
  check(`${tag} the pill's word is not cut`, await ev(`(() => { const t = document.getElementById('statusText'); return t.scrollWidth <= t.clientWidth + 1; })()`));
  check(`${tag} nothing covers the screen`, await ev(`!document.getElementById('ctlSheet') && !document.querySelector('.ctl-scrim')`));
  await shot(`${tag}-1-working`);

  // one tap stops it, no confirm; "Stopping..." while it waits, then "Stopped"
  const before = (await stops()).length;
  await tap("#stopTaskBtn");
  await sleep(200);
  check(`${tag} the pill says Stopping at once`, (await pill()) === "Stopping", await pill());
  check(`${tag} the button is disabled while it goes`, await ev(`document.getElementById('stopTaskBtn').disabled`));
  await shot(`${tag}-2-stopping`);
  await sleep(900);
  check(`${tag} one call, no confirm dialog`, (await stops()).length === before + 1 && (await ev(`!document.querySelector('dialog[open], .ctl-sheet')`)));
  check(`${tag} the pill says Stopped`, (await pill()) === "Stopped", await pill());
  check(`${tag} the pill's words are selectable`, await ev(`getComputedStyle(document.getElementById('statusFlash')).userSelect !== 'none'`));
  await shot(`${tag}-3-stopped`);
  await ev(`__fv.loadSessions().then(() => (__fv.renderStatus(), true))`);
  await sleep(300);
  check(`${tag} after the stop: the button goes`, !(await visible()));

  // His message, then Stop before any reply: an interrupt that early sends no turn end at all.
  // "Stopped", then the true idle state, never "Thinking" again (Casey, 2026-11-12: [the owner's words, omitted]
  // ).
  await sleep(2200);
  await mockSet({ sid: SID, working: true, answer: "stopped" });
  await ev(`(__fv.sendText("meanwhile do the long thing"), true)`); // the mock answers nothing to it
  await sleep(1500);
  check(`${tag} his message: the pill says Thinking`, (await pill()) === "Thinking", await pill());
  await tap("#stopTaskBtn");
  await sleep(700);
  check(`${tag} his message stopped: the pill says Stopped`, (await pill()) === "Stopped", await pill());
  await sleep(2600); // "Stopped" has had its moment
  await ev(`__fv.renderStatus(), true`);
  check(`${tag} then not Thinking again`, (await pill()) !== "Thinking", await pill());
  check(`${tag} and no stop button`, !(await visible()));
  await ev(`__fv.loadSessions().then(() => (__fv.renderStatus(), true))`); // the next roster poll
  await sleep(300);
  check(`${tag} nor after the next roster poll`, (await pill()) !== "Thinking" && !(await visible()), await pill());

  // a question on screen: refused with its plain reason, in full
  await sleep(2000); // "Stopped" has had its moment; the button comes back for a working session
  await mockSet({ sid: SID, working: true, answer: "question" });
  await ev(`__fv.loadSessions().then(() => (__fv.renderStatus(), true))`);
  await sleep(300);
  const rowH0 = await ev(`document.querySelector(".status-row").getBoundingClientRect().height`); // one line, or two with the pill above the controls (Dec 6)
  await tap("#stopTaskBtn");
  await sleep(600);
  const why = await pill();
  check(`${tag} a question: the plain reason`, why === "It's asking you a question", why);
  check(`${tag} the full sentence is its tooltip`, (await ev(`document.getElementById("statusFlash").title`)) === "The agent is waiting on a question, not working. Nothing was pressed.");
  check(`${tag} the row did not grow (the mic button stays put)`, await ev(`document.querySelector(".status-row").getBoundingClientRect().height <= ${rowH0} + 1 && document.querySelector(".status-row").getBoundingClientRect().height < 100`));
  check(`${tag} the reason is not cut off`, await ev(`(() => { const f = document.getElementById('statusFlash'); return f.scrollWidth <= f.clientWidth + 1; })()`));
  await shot(`${tag}-4-question`);

  // the session menu offers it for a working session
  await sleep(5200);
  await ev(`document.getElementById('activeCtl').click()`);
  await sleep(600);
  check(`${tag} the session menu has Stop its task`, await ev(`!!document.getElementById('ctlStopTaskBtn')`));
  await shot(`${tag}-5-menu`);
  await mockSet({ sid: SID, working: true, answer: "stopped" });
  const n0 = (await stops()).length;
  await tap("#ctlStopTaskBtn");
  await sleep(700);
  check(`${tag} the menu closes and the stop goes`, (await stops()).length === n0 + 1 && (await ev(`!document.getElementById('ctlSheet')`)));
  check(`${tag} and the pill says Stopped`, (await pill()) === "Stopped", await pill());
}

console.log(fails ? `\n${fails} failed` : "\nall passed");
process.exit(fails ? 1 : 0);
