// Headless check: "Where the usage went" (tokenpage.js, V-157) in the real page. The Plan usage
// sheet shows the entry only when the bridge names a page (api/reports/tokens/newest), never on
// a bridge without one or an older bridge (404); a tap opens the page full screen in a sandboxed
// frame whose script runs; Done closes it. The bridge's answers are given here over CDP.
// Needs Chrome and node 22 (global WebSocket); starts the mock server itself.
//   node web/tests/tokenpage.check.mjs   (TOKEN_PAGE=<a -tokens.html> serves a real page;
//   SHOT_DIR=/dir saves tokenpage-<size>.png)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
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

const PAGE = process.env.TOKEN_PAGE ? readFileSync(process.env.TOKEN_PAGE, "utf8")
  : `<!DOCTYPE html><meta charset="utf-8"><body><p id="x">static</p><script>document.getElementById("x").textContent = "script ran";
     try { localStorage.getItem("a"); document.title = "storage open"; } catch (e) { document.title = "storage blocked"; }</script>`;
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; sandbox allow-scripts";

const profile = checkTemp("tokenpage");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => {
  mock.kill();
  chrome.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
});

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
let newest = { status: 404, body: { detail: "Not Found" } }; // what api/reports/tokens/newest answers
const pageHits = [];
const reply = (requestId, code, type, body, extra = []) => ws.send(JSON.stringify({ id: ++id, method: "Fetch.fulfillRequest", params: { requestId, responseCode: code,
  responseHeaders: [{ name: "Content-Type", value: type }, { name: "Cache-Control", value: "no-store" }, ...extra], body: Buffer.from(body).toString("base64") } }));
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.method === "Fetch.requestPaused") {
    const rid = d.params.requestId, url = d.params.request.url;
    if (/\/api\/reports\/tokens\/newest/.test(url)) return reply(rid, newest.status, "application/json", JSON.stringify(newest.body));
    if (/\/api\/reports\/tokens(\?|$)/.test(url)) {
      pageHits.push(url);
      return reply(rid, 200, "text/html; charset=utf-8", PAGE, [{ name: "Content-Security-Policy", value: CSP }]);
    }
    return ws.send(JSON.stringify({ id: ++id, method: "Fetch.continueRequest", params: { requestId: rid } }));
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
await cdp("Runtime.enable");
await cdp("Fetch.enable", { patterns: [{ urlPattern: "*/api/reports/tokens*" }] });
const errors = [];
ws.addEventListener("message", (m) => {
  const d = JSON.parse(m.data);
  if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails?.exception?.description || d.params.exceptionDetails?.text);
});

const openSheet = `(() => { document.getElementById('quotaSheet').hidden = true; document.getElementById('quotaPill').click(); return true; })()`;
const entry = `(() => { const b = document.getElementById('tokenPageBtn'), r = b.getBoundingClientRect();
  return { hidden: b.hidden, shown: !b.hidden && r.width > 0 && r.height > 0, text: b.textContent, inSheet: Boolean(b.closest('#quotaSheet')) }; })()`;

for (const [label, w, h, mobile] of [["phone", 393, 852, true], ["desktop", 1280, 800, false]]) {
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 2, mobile });
  newest = { status: 404, body: { detail: "Not Found" } };
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await until("Boolean(window.__fv && __fv.state.sessions.length)");

  await ev(openSheet);
  await sleep(600);
  let e = await ev(entry);
  check(`${label}: an older bridge (404): no entry`, e.hidden && !e.shown, JSON.stringify(e));
  newest = { status: 200, body: { day: null } };
  await ev(openSheet);
  await sleep(600);
  e = await ev(entry);
  check(`${label}: no page on this bridge: no entry`, e.hidden && !e.shown, JSON.stringify(e));

  newest = { status: 200, body: { day: "2026-12-08" } };
  await ev(openSheet);
  await until(`!document.getElementById('tokenPageBtn').hidden`);
  e = await ev(entry);
  check(`${label}: a page: "Where the usage went" in the Plan usage sheet`, e.shown && e.inSheet && e.text === "Where the usage went", JSON.stringify(e));

  const hits = pageHits.length;
  await ev(`(document.getElementById('tokenPageBtn').click(), true)`);
  await until(`!document.getElementById('tokenPageSheet').hidden`);
  await sleep(1200);
  const s = await ev(`(() => { const f = document.getElementById('tokenPageFrame'), r = f.getBoundingClientRect();
    return { src: f.getAttribute('src'), sandbox: f.getAttribute('sandbox'), w: r.width, h: r.height, vw: innerWidth, vh: innerHeight }; })()`);
  check(`${label}: the tap loads the page once in the frame`, pageHits.length === hits + 1 && /^api\/reports\/tokens\?t=\d+$/.test(s.src), JSON.stringify(s));
  check(`${label}: the frame fills the screen under the title`, s.w === s.vw && s.h > s.vh * 0.8, JSON.stringify(s));
  // A sandboxed frame is its own (opaque) origin, so Chrome runs it as a separate target: read
  // it there (the app itself cannot reach into it).
  const targets = await (await fetch(`http://127.0.0.1:${DBG}/json`)).json();
  const ft = targets.find((t) => t.type === "iframe" && /api\/reports\/tokens/.test(t.url));
  let inner = null;
  if (ft?.webSocketDebuggerUrl) {
    const fws = new WebSocket(ft.webSocketDebuggerUrl);
    await new Promise((r) => (fws.onopen = r));
    inner = await new Promise((res) => {
      fws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id === 1) res(d.result?.result?.value); };
      fws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { returnByValue: true,
        expression: "({ origin: self.origin, text: document.getElementById('x')?.textContent || null, title: document.title, body: document.body.innerText.length })" } }));
    });
    fws.close();
  }
  check(`${label}: the frame is an opaque (sandboxed) origin`, inner?.origin === "null", JSON.stringify(inner));
  if (!process.env.TOKEN_PAGE) check(`${label}: its script runs, its storage is blocked`, inner?.text === "script ran" && inner?.title === "storage blocked", JSON.stringify(inner));
  else check(`${label}: the real page drew something`, inner?.body > 50, JSON.stringify(inner));
  if (process.env.SHOT_DIR) {
    const shot = await cdp("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(process.env.SHOT_DIR, `tokenpage-${label}.png`), Buffer.from(shot.result.data, "base64"));
  }
  await ev(`(document.getElementById('tokenPageClose').click(), true)`);
  const closed = await ev(`({ hidden: document.getElementById('tokenPageSheet').hidden, src: document.getElementById('tokenPageFrame').getAttribute('src') })`);
  check(`${label}: Done closes it`, closed.hidden && closed.src === "about:blank", JSON.stringify(closed));
}
check("no script errors in the app", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
