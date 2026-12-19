// Headless check (V-169, 2026-12-16): with a local usage source the usage pill shows every account
// together ("7d 20%"), "7d ?" when no reading is fresh, and a tap opens a sheet listing each account
// with its share used and when it rolls over, all text selectable. The page's GET api/quota is
// answered here, through the real fetch path, at phone and desktop size.
// Needs Chrome and node 22 (global WebSocket); starts the mock server itself.
//   node web/tests/usageaccounts.check.mjs   (SHOT_DIR=/dir saves accounts-phone.png and accounts-desktop.png)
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

const profile = checkTemp("usageaccounts");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
// What the page's GET api/quota gets (null: the mock's own answer).
let quotaReply = null;
const fulfill = (requestId, body) => ws.send(JSON.stringify({ id: ++id, method: "Fetch.fulfillRequest", params: { requestId, responseCode: 200,
  responseHeaders: [{ name: "Content-Type", value: "application/json" }], body: Buffer.from(JSON.stringify(body)).toString("base64") } }));
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.method === "Fetch.requestPaused") {
    const rid = d.params.requestId;
    if (!quotaReply || !/\/api\/quota(\?|$)/.test(d.params.request.url)) return ws.send(JSON.stringify({ id: ++id, method: "Fetch.continueRequest", params: { requestId: rid } }));
    return fulfill(rid, quotaReply);
  }
  if (d.id && pending.has(d.id)) pending.get(d.id)(d);
};
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};
async function until(expr, ms = 8000) {
  for (let t = 0; t < ms; t += 100) {
    try { if (await ev(expr)) return true; } catch {}
    await sleep(100);
  }
  return false;
}

await cdp("Page.enable");
await cdp("Fetch.enable", { patterns: [{ urlPattern: "*/api/quota*" }] });

const ACC = (over = {}) => ({ rows: [{ scope: "All models", seven_day: { pct: 46, resets_at: "2099-11-14T08:00:00+00:00" } }],
  account: { email: "mock@example.com" }, fetched_at: null,
  accounts: { stale: false, as_of: new Date().toISOString(), age_min: 0, as_of_text: "as of 6:04 AM", total: { pct: 20, count: 2 },
    accounts: [
      { name: "owner@example.com", pct: 1, in_total: true, reset_text: "Wed 2:00 AM", resets_in: "6d19h" },
      { name: "Fleet", pct: 39, in_total: true, reset_text: "Fri 10:00 AM", resets_in: "2d3h" },
      { name: "g@example.com (Other)", pct: 50, in_total: false, reset_text: "Mon 5:07 PM", resets_in: "5d11h" }],
    ...over } });

const desc = `(() => { const p = document.getElementById('quotaPill'); const rows = [...document.querySelectorAll('#quotaBody .q-row')];
  const b = document.getElementById('quotaBody');
  return { pill: p.textContent.split("\\n")[0], level: p.dataset.level, title: p.title,
    rows: rows.map((r) => ({ head: r.querySelector('h3')?.textContent, text: r.querySelector('.q-win')?.firstChild?.textContent,
      right: r.querySelector('.q-win > span')?.textContent, asof: r.querySelector('.q-asof')?.textContent || "",
      fill: r.querySelector(':scope > .q-bar > i')?.style.width })),
    select: getComputedStyle(b).userSelect || getComputedStyle(b).webkitUserSelect,
    foot: b.querySelector('.q-foot')?.textContent || "" }; })()`;

async function show(reply) {
  quotaReply = reply;
  await ev(`(() => { document.getElementById('quotaSheet').hidden = true; document.getElementById('quotaPill').click(); return true; })()`);
  await until(`!document.getElementById('quotaSheet').hidden && document.querySelectorAll('#quotaBody .q-row').length > 0`);
  await sleep(400);
  return ev(desc);
}

for (const [label, w, h, mobile] of [["phone", 393, 852, true], ["desktop", 1280, 800, false]]) {
  quotaReply = ACC();
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 2, mobile });
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await until("Boolean(window.__fv) && /7d/.test(document.getElementById('quotaPill').textContent)");
  let r = await show(ACC());
  check(`${label}: the pill shows every account together`, r.pill.startsWith("7d 20%") && !/46/.test(r.pill), JSON.stringify(r.pill));
  check(`${label}: the sheet starts with the total`, r.rows[0]?.head === "All accounts" && r.rows[0]?.text === "7 day: 20% used" && r.rows[0]?.right === "2 accounts together" && r.rows[0]?.fill === "20%", JSON.stringify(r.rows[0]));
  check(`${label}: each account with its share and when it rolls over`, r.rows[1]?.head === "owner@example.com" && r.rows[1]?.text === "1% used" && r.rows[1]?.right === "rolls over Wed 2:00 AM"
    && r.rows[2]?.head === "Fleet" && r.rows[2]?.right === "rolls over Fri 10:00 AM" && r.rows[2]?.fill === "39%", JSON.stringify(r.rows.slice(1, 3)));
  check(`${label}: an account outside the total says so`, r.rows[3]?.head === "g@example.com (Other) not in the total", JSON.stringify(r.rows[3]));
  check(`${label}: Claude Code's own rows are not shown`, !r.rows.some((x) => x.head === "All models"), JSON.stringify(r.rows.map((x) => x.head)));
  check(`${label}: all text selectable`, r.select === "text", r.select);
  check(`${label}: updated time in 12-hour form`, r.foot === "Updated 6:04 AM.", r.foot);
  if (process.env.SHOT_DIR) {
    const shot = await cdp("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(process.env.SHOT_DIR, `accounts-${label}.png`), Buffer.from(shot.result.data, "base64"));
  }
  r = await show(ACC({ stale: true, total: null, age_min: 130, as_of_text: "as of 3:50 AM" }));
  check(`${label}: no fresh reading shows no number`, r.pill.startsWith("7d ?") && r.level === "ok", JSON.stringify(r.pill));
  check(`${label}: the sheet says when the last reading was`, r.rows[0]?.asof === "No fresh reading. Last one as of 3:50 AM." && r.rows[0]?.text === "7 day: unknown" && r.rows[0]?.fill === "0%", JSON.stringify(r.rows[0]));
  check(`${label}: the accounts are still listed`, r.rows.length >= 4 && r.foot === "", JSON.stringify(r.rows.length));
  r = await show({ ...ACC(), accounts: { accounts: [], total: null, stale: true, error: "the usage reader failed" } });
  check(`${label}: a failed reader says so plainly`, r.pill.startsWith("7d ?") && r.rows[0]?.asof === "No reading right now.", JSON.stringify(r.rows[0]));
}
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
