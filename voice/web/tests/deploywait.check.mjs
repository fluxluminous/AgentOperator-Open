// Headless check (Dec 9, 2026): "Update now" while a bridge deploy waits for his quiet gap (Casey,
// about 2:24 PM: [the owner's words, omitted]
// ). The real app.js in mock mode:
//  1. nothing waits: no pill
//  2. the bridge says a deploy waits: the header pill shows "Update now · <build>"
//  3. one press: the pill goes at once and the release is logged; the same wait re-sent (a
//     reconnect) does not bring it back
//  4. the wait ends, released: when the new build is there the page reloads at once, no second press
// Muted, no microphone, closes what it starts.
//   node web/tests/deploywait.check.mjs        (needs Chrome and node 22)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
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

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("deploywait")}`,
  "--mute-audio", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) {
    try {
      if (await ev(expr)) return true;
    } catch {}
  }
  return false;
};

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 20000));
const pill = "document.getElementById('updatePill')";
const visible = `(!${pill}.hidden && ${pill}.getBoundingClientRect().width > 0)`;

// 1. Nothing waits.
check("1: no pill when nothing waits", await ev(`${pill}.hidden === true`));

// 2. A deploy waits.
const since = Math.floor(Date.now() / 1000) - 30;
const waiting = JSON.stringify({ type: "deploy_waiting", waiting: true, commit: "abc1234def", reason: "auto-update abc1234", since });
await ev(`(__fv.onDeployWaiting(${waiting}), true)`);
check("2: the pill shows", await ev(visible));
check("2: it says Update now and the build", await ev(`${pill}.textContent === "Update now · abc1234"`), await ev(`${pill}.textContent`));

// 3. One press.
await ev(`(${pill}.click(), true)`);
check("3: gone on the first press", await ev(`${pill}.hidden === true`));
check("3: the release is logged", await ev("(window.__clogData || []).some((e) => e.ev === 'deploy-release-press' && e.commit === 'abc1234def')"));
await ev(`(__fv.onDeployWaiting(${waiting}), true)`);
check("3: a re-sent wait does not bring it back", await ev(`${pill}.hidden === true`));

// 4. Released and over; the new build arrives: the page reloads at once, no second press.
await ev(`(__fv.onDeployWaiting({ type: "deploy_waiting", waiting: false, commit: "abc1234def", outcome: "released", released: { by: "device:iPhone" } }), true)`);
check("4: still no pill", await ev(`${pill}.hidden === true`));
await ev("(window.__marker = 1, __fv.updateNowCarried({ web_version: 'fff0000aaa' }, 'test'), true)");
let reloaded = false;
for (let i = 0; i < 80 && !reloaded; i++) {
  await sleep(150);
  try { reloaded = (await ev("window.__marker === undefined")) === true; } catch {}
}
check("4: reloaded without a second press", reloaded);
check("4: page back", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 20000));
check("4: no pill after the reload (nothing waits)", await ev(`${pill}.hidden === true`));

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
