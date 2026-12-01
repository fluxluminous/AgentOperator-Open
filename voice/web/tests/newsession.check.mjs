// Headless check (W10): "New scratch session" needs a name. With the field blank the button is
// disabled and Enter creates nothing; a typed name creates the session and shows it selected
// (header and roster row); the same name again gets a number ("notes 2"), never a twin.
//   node web/tests/newsession.check.mjs        (SHOTS=/some/dir saves screenshots)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "ns-"))}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=402,874", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
const shot = async (name) => {
  if (!process.env.SHOTS) return;
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(process.env.SHOTS, `${name}.png`), Buffer.from(s.result.data, "base64"));
};

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await sleep(2500);
const count = () => ev("__fv.state.sessions.length");
const view = () => ev(`(() => { const b = document.querySelector('#newSessionForm button[type=submit]'); const act = document.querySelector('#sessionList .session.active .s-name');
  const head = document.getElementById('activeName').firstChild; return { disabled: b.disabled, active: act && act.textContent, header: head && head.textContent,
  names: __fv.state.sessions.map((s) => s.name), field: document.getElementById('newSessionName').value }; })()`);
const submit = () => ev("(document.querySelector('#newSessionForm button[type=submit]').click(), true)");
const type = (t) => ev(`(() => { const i = document.getElementById("newSessionName"); i.value = ${JSON.stringify(t)}; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
await ev("(document.getElementById('rosterToggle').click(), true)");
await sleep(500);
const n0 = await count();
let v = await view();
check("blank name: the button is disabled", v.disabled === true, JSON.stringify(v));
await shot("W10-blank");
await submit();
await sleep(800);
check("blank name: a press creates nothing", (await count()) === n0);
await type("   ");
v = await view();
check("spaces only: still disabled", v.disabled === true);
await type("notes");
v = await view();
check("a typed name enables the button", v.disabled === false);
await submit();
await sleep(1500);
v = await view();
check("the session is created", (await count()) === n0 + 1 && v.names.includes("notes"), JSON.stringify(v.names));
check("and shown selected (header)", v.header === "notes", JSON.stringify(v.header));
check("the field is cleared and the button waits again", v.field === "" && v.disabled === true);
await ev("(document.getElementById('rosterToggle').click(), true)");
await sleep(500);
await type("Notes");
await submit();
await sleep(1500);
v = await view();
check("the same name again gets a number", v.names.filter((n) => /^notes$/i.test(n)).length === 1 && v.names.includes("Notes 2"), JSON.stringify(v.names));
check("the new one is selected", v.header === "Notes 2", JSON.stringify(v.header));
await ev("(document.getElementById('rosterToggle').click(), true)");
await sleep(500);
v = await view();
check("its roster row is the active one", v.active === "Notes 2", JSON.stringify(v.active));
await shot("W10-created-twice");

console.log(fails ? `${fails} FAILED` : "ALL PASS");
cleanup();
process.exit(fails ? 1 : 0);
