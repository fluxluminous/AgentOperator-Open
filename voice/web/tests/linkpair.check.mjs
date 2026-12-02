// Headless check: the "Connect your iPhone" card (linkpair.js) against a mock of the bridge's
// link routes (bridge/app/linkpair.py), served with the web files by a small server in this
// file. Refused (the phone, another Mac): the card stays hidden. Not set up: plain words and
// Try again. Set up: Connect shows a code to scan with a countdown, Cancel closes it, a code
// that expires or is closed says so, a scanned code says "Connected: <name>", and Remove asks
// first and then removes. Text is selectable, nothing scrolls sideways at phone width, no
// technical words are shown. Needs Chrome and node 22.
//   node web/tests/linkpair.check.mjs
import { createServer } from "node:http";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, normalize, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, launchChrome, until } from "./harness.mjs";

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

// ---- the mock bridge ----
const ID1 = "1".repeat(64), ID2 = "2".repeat(64);
const mock = { mode: "ok", ready: true, devices: [{ id: ID1, name: "Old iPhone", paired_at: 1764633600 }], status: "waiting", seconds: 299, calls: [] };
const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<body style="margin:0;padding:16px;background:#0f1115;color:#e6e9ef;font:15px -apple-system,sans-serif">
<section id="s" hidden></section>
<script type="module">import { mountLinkPair } from "/linkpair.js"; window.__lp = mountLinkPair(document.getElementById("s"));</script></body>`;
const TYPES = { ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html" };
const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
const server = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const p = u.pathname;
  if (p.startsWith("/api/link/")) mock.calls.push(`${req.method} ${p}`);
  if (p === "/t.html") { res.writeHead(200, { "content-type": "text/html" }); return res.end(PAGE); }
  if (p.startsWith("/api/link/") && mock.mode === "refused") return json(res, 403, { detail: "Open this on the Mac itself." });
  if (p === "/api/link/devices" && req.method === "GET") return json(res, 200, { ready: mock.ready, devices: mock.devices });
  if (p === "/api/link/pair" && req.method === "POST") {
    if (!mock.ready) return json(res, 503, { error: "not_ready" });
    mock.status = "waiting";
    return json(res, 200, { code: "agentoperator://pair?v=1&id=" + "a".repeat(64) + "&s=" + "b".repeat(43) + "&exp=1", expires: 1, seconds: mock.seconds });
  }
  if (p === "/api/link/pair/status") {
    if (mock.status === "paired") return json(res, 200, { state: "paired", device: { id: ID2, name: "Test iPhone" } });
    if (mock.status === "waiting") return json(res, 200, { state: "waiting", seconds: mock.seconds });
    return json(res, 200, { state: mock.status });
  }
  if (p === "/api/link/pair" && req.method === "DELETE") { mock.status = "idle"; return json(res, 200, { ok: true }); }
  const m = p.match(/^\/api\/link\/devices\/([0-9a-f]{64})$/);
  if (m && req.method === "DELETE") {
    mock.devices = mock.devices.filter((d) => d.id !== m[1]);
    return json(res, 200, { ok: true, devices: mock.devices });
  }
  const file = normalize(join(root, p));
  if (!file.startsWith(root)) { res.writeHead(403); return res.end(); }
  try {
    const body = readFileSync(file);
    res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream" });
    res.end(body);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

// ---- the browser ----
const profile = mkdtempSync(join(tmpdir(), "lp-"));
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--window-size=1280,900", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => { server.close(); chrome.kill(); try { rmSync(profile, { recursive: true, force: true }); } catch {} });

async function connect() {
  for (let i = 0; i < 50; i++) {
    try {
      const pg = (await (await fetch(`http://127.0.0.1:${DBG}/json`)).json()).find((t) => t.type === "page");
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
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) pending.get(d.id)(d); };
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};
async function tapText(label) {
  const r = await ev(`(() => { const b = [...document.querySelectorAll("#s button")].find(x => x.textContent === ${JSON.stringify(label)});
    if (!b) return null; b.scrollIntoView({ block: "center" }); const q = b.getBoundingClientRect(); return { x: q.x + q.width / 2, y: q.y + q.height / 2 }; })()`);
  if (!r) return false;
  for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: r.x, y: r.y, button: "left", clickCount: 1 });
  return true;
}
const shown = () => ev(`document.getElementById("s").hidden ? null : document.getElementById("s").innerText`);
const waitText = (re, ms = 8000) => until(async () => re.test((await shown()) || ""), ms);
const seen = [];
const look = async () => { const t = await shown(); if (t) seen.push(t); return t; };
async function load() {
  mock.calls = [];
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/t.html` });
  await until(() => ev(`!!window.__lp`), 10000);
}
await cdp("Page.enable");
await cdp("Runtime.enable");

// refused: hidden, nothing asked beyond the device list
mock.mode = "refused";
await load();
await until(() => mock.calls.length > 0, 5000);
await sleep(500);
check("refused: the card stays hidden", (await shown()) === null);
check("refused: only the device list was asked", mock.calls.every((c) => c === "GET /api/link/devices"), mock.calls.join(","));

// not set up
mock.mode = "ok"; mock.ready = false;
await load();
check("not set up: plain words and what to do", await waitText(/not set up on this Mac yet[\s\S]*Restart this Mac, then try again/));
await look();
check("not set up: Try again is offered", await ev(`[...document.querySelectorAll("#s button")].some(b => b.textContent === "Try again")`));
mock.ready = true;
await tapText("Try again");
check("Try again finds it ready", await waitText(/Connect another iPhone/));

// the list and the code
check("the list shows the iPhone with Remove", await waitText(/Connected iPhones[\s\S]*Old iPhone[\s\S]*Remove/));
await look();
mock.seconds = 299;
await tapText("Connect another iPhone");
check("Connect shows the code to scan", await waitText(/scan this code/));
check("the code is one SVG path on white", await ev(`(() => { const s = document.querySelector("#s .lp-qr svg"); return !!s && s.querySelectorAll("path").length === 1 && s.querySelector("rect").getAttribute("fill") === "#fff"; })()`));
check("the countdown shows", /This code works for 4:5\d/.test(await look()));
mock.seconds = 120;
check("the countdown follows the Mac's clock", await waitText(/This code works for (2:00|1:5\d)/));
await tapText("Cancel");
check("Cancel closes the code", await until(() => mock.calls.includes("DELETE /api/link/pair"), 5000) && !(await ev(`!!document.querySelector("#s .lp-qr")`)));
await sleep(1500);
check("no more asking after Cancel", !mock.calls.slice(mock.calls.lastIndexOf("DELETE /api/link/pair") + 1).some((c) => c.includes("status")));

// expired, then closed
await tapText("Connect another iPhone");
await waitText(/scan this code/);
mock.status = "expired";
check("an expired code says so", await waitText(/This code has expired\.[\s\S]*Show a new code/));
await look();
await tapText("Show a new code");
await waitText(/scan this code/);
mock.status = "closed";
check("a closed code says so", await waitText(/This code was closed\./));
await look();

// connected
await tapText("Show a new code");
await waitText(/scan this code/);
await look();
mock.devices = [...mock.devices, { id: ID2, name: "Test iPhone", paired_at: 1764633700 }];
mock.status = "paired";
check("a scanned code says Connected and its name", await waitText(/Connected: Test iPhone/));
check("the new iPhone is in the list", /Test iPhone[\s\S]*Remove/.test(await look()));

// remove asks first
await ev(`(() => { const li = document.querySelector('#s .lp-dev[data-id="${ID1}"] button'); li.click(); return true; })()`);
check("Remove asks first", await waitText(/Remove Old iPhone\? It will stop connecting to this Mac\./));
await look();
await tapText("Keep");
check("Keep leaves it", await waitText(/Old iPhone/) && !/stop connecting/.test(await shown()) && mock.devices.length === 2);
await ev(`document.querySelector('#s .lp-dev[data-id="${ID1}"] button').click()`);
await waitText(/Remove Old iPhone\?/);
await ev(`document.querySelector('#s .lp-yes').click()`);
check("Remove removes it", await until(async () => !/Old iPhone/.test(await shown()), 5000) && mock.calls.includes(`DELETE /api/link/devices/${ID1}`));

// every word seen, the text and the width
const all = seen.join("\n");
check("no technical words shown", !/sidecar|relay|iroh|tailscale|\bpair|token/i.test(all));
check("no long dashes shown", !/\u2014|\u2013/.test(all));
check("all text is selectable", await ev(`[...document.querySelectorAll("#s, #s *")].every(n => getComputedStyle(n).userSelect !== "none")`));
await cdp("Emulation.setDeviceMetricsOverride", { width: 375, height: 740, deviceScaleFactor: 2, mobile: true });
await tapText("Connect another iPhone");
await waitText(/scan this code/);
check("no sideways scroll at phone width", await ev(`document.documentElement.scrollWidth <= innerWidth + 1 && [...document.querySelectorAll("#s *")].every(n => n.getBoundingClientRect().right <= innerWidth + 1)`));
await tapText("Cancel");

console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
