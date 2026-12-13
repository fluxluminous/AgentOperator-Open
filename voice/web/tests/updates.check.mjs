// Headless check: Settings > Updates shows one plain line per Mac from GET api/fleet/updates
// (answered here), through the real page and fetch path, at phone width, with no sideways
// scroll. Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/updates.check.mjs   (SHOT_DIR=/dir saves updates-phone.png)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { rmSync, writeFileSync } from "node:fs";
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

const iso = (minAgo) => new Date(Date.now() - minAgo * 60000).toISOString();
const REPLY = { local: "redmac", machines: [
  { machine: "redmac", display: "redmac", commit: "abc1234", ok: true, state: "updated", updated_at: iso(3), checked_at: iso(1),
    voice: { state: "deployed", commit: "abc1234", message: "deployed" } },
  { machine: "bluemac", display: "bluemac", commit: "abc1234", ok: true, state: "current", checked_at: iso(1) },
  { machine: "graymac", display: "graymac", commit: "9f8e7d6", ok: false, state: "refused", checked_at: iso(1),
    message: "not updated: 1 file(s) changed locally (fleet/fleet.py); main is at abc1234" },
  { machine: "silvermac", display: "silvermac", unreachable: true },
] };

const profile = checkTemp("updates");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
};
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
let asked = 0;
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.method === "Fetch.requestPaused") {
    asked++;
    return ws.send(JSON.stringify({ id: ++id, method: "Fetch.fulfillRequest", params: { requestId: d.params.requestId, responseCode: 200,
      responseHeaders: [{ name: "Content-Type", value: "application/json" }], body: Buffer.from(JSON.stringify(REPLY)).toString("base64") } }));
  }
  if (d.id && pending.has(d.id)) pending.get(d.id)(d);
};
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  return r.result?.result?.value;
};
async function until(expr, ms = 10000) {
  for (let t = 0; t < ms; t += 100) {
    try { if (await ev(expr)) return true; } catch {}
    await sleep(100);
  }
  return false;
}

await cdp("Page.enable");
await cdp("Fetch.enable", { patterns: [{ urlPattern: "*/api/fleet/updates*" }] });
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await until("Boolean(window.__fv) && Boolean(document.getElementById('settingsBtn'))");
await ev("document.getElementById('settingsBtn').click(), true");
check("Updates sit in the closed Phones and Macs section, outside the Developer box (Dec 12)", await ev("document.getElementById('updatesSection').closest('details')?.id === 'sgDevices' && !document.getElementById('sgDevices').open && !document.getElementById('updatesSection').closest('[data-dev]')"));
await ev("(document.getElementById('sgDevices').open = true, true)");
const shown = await until("document.querySelectorAll('#updateList .update-row').length === 4");
check("asked the bridge once", asked >= 1, `asked=${asked}`);
check("four lines, one per Mac", shown);
const rows = await ev(`[...document.querySelectorAll('#updateList .update-row')].map((r) => ({ text: r.textContent, level: r.dataset.level }))`);
console.log(JSON.stringify(rows, null, 1));
check("redmac line", /^redmac up to date at abc1234, updated 3 min ago · voice app abc1234 deployed$/.test(rows?.[0]?.text || ""), rows?.[0]?.text);
check("graymac says why, in red", rows?.[2]?.level === "bad" && /changed locally/.test(rows?.[2]?.text || ""));
check("silvermac unreachable, amber", rows?.[3]?.level === "warn" && /can't reach it/.test(rows?.[3]?.text || ""));
const layout = await ev(`(() => { const s = document.getElementById('updatesSection').getBoundingClientRect();
  return { fits: s.right <= innerWidth + 0.5 && s.width > 0, scroll: document.documentElement.scrollWidth <= innerWidth,
    sel: getComputedStyle(document.getElementById('updateList')).userSelect }; })()`);
check("fits the phone width, no sideways scroll", layout?.fits && layout?.scroll, JSON.stringify(layout));
check("text is selectable", layout?.sel !== "none", JSON.stringify(layout));
if (process.env.SHOT_DIR) {
  await ev("document.getElementById('updatesSection').scrollIntoView(), true");
  await sleep(200);
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(process.env.SHOT_DIR, "updates-phone.png"), Buffer.from(shot.result.data, "base64"));
}
ws.close();
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
