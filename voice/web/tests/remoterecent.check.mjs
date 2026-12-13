// Headless check: a persona on another Mac that just had a turn rises to the top of the
// "Recent" sort on the next roster poll, with no manual Refresh (TideOS, 2026-11-11).
//   node web/tests/remoterecent.check.mjs        (SHOTS=/some/dir saves screenshots)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync } from "node:fs";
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
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("rr")}`,
  "--no-first-run", "about:blank"], { stdio: "ignore" });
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
const upsert = async (row) => {
  for (let i = 0; i < 50; i++) {
    try {
      return await (await fetch(`http://127.0.0.1:${PORT}/mock/session`, { method: "POST", body: JSON.stringify(row) })).json();
    } catch { await sleep(200); }
  }
};
const now = Date.now();
const FLOW = "8b8e5266-aaaa-4bbb-8ccc-000000000009";
// This Mac's sessions were active minutes ago; TideOS on bluemac last showed its process start.
await upsert({ session_id: "44444444-aaaa-4bbb-8ccc-000000000004", last_active: now - 60_000, machine: "redmac" });
await upsert({ session_id: "55555555-aaaa-4bbb-8ccc-000000000005", last_active: now - 120_000, machine: "redmac" });
await upsert({ session_id: "33333333-aaaa-4bbb-8ccc-000000000003", last_active: now - 180_000, machine: "redmac" });
await upsert({ session_id: FLOW, name: "TideOS", machine: "bluemac", mode: "relay", pane: "%0", attachable: true,
  state: "idle", cwd: "/Users/alex/code/spintoys", last_active: now - 21 * 3600_000 });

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
const names = () => ev("[...document.querySelectorAll('#sessionList .session .s-name')].map((e) => e.textContent)");

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
// Pins set before (to none), so the first-run operator pin does not reorder this list.
await fetch(`http://127.0.0.1:${PORT}/api/roster/pins`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ pins: [] }) });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await sleep(2500);
await ev("(document.getElementById('rosterToggle').click(), true)");
await ev("(() => { const s = document.getElementById('rosterSort'); s.value = 'recent'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
await sleep(500);
let n = await names();
check("before its turn: TideOS is listed", n.includes("TideOS"), JSON.stringify(n));
check("before its turn: it sorts below this Mac's recent sessions", n.indexOf("TideOS") > n.indexOf("Agent Operator"), JSON.stringify(n));
await shot("remote-recent-before");

// The bridge's next probe sees the turn in the remote transcript's mtime.
await upsert({ session_id: FLOW, last_active: Date.now() });
const t0 = Date.now();
let top = null;
while (Date.now() - t0 < 25_000) {
  await sleep(1000);
  n = await names();
  if (n[0] === "TideOS") { top = (Date.now() - t0) / 1000; break; }
}
check("after its turn: TideOS is first under Recent, no manual Refresh", n[0] === "TideOS", `${JSON.stringify(n)} after ${top ?? "-"}s`);
await shot("remote-recent-after");

console.log(fails ? `${fails} FAILED` : "ALL PASS");
cleanup();
process.exit(fails ? 1 : 0);
