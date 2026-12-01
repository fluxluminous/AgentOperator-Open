// Headless check: the usage sheet ends with the open session's context, drawn as the same bar
// as the plan usage rows (.q-row > .q-win + .q-bar > i), through the real fetch path (the
// page's GET api/sessions/<id>/context is answered here), at phone and desktop size.
// The usage menu had stopped showing a session's context. Root cause: a session on another Mac got no context from the bridge and the
// sheet then drew nothing at all. Now: numbers when known, "Checking context" while loading,
// "Context not available for this session" when not, nothing with no session open.
// Needs Chrome and node 22 (global WebSocket); starts the mock server itself.
//   node web/tests/ctxbar.check.mjs   (SHOT_DIR=/dir saves ctx-phone.png and ctx-desktop.png)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const profile = mkdtempSync(join(tmpdir(), "ctxbar-"));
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
// What the page's context request gets: a JSON body, or "hold" to leave it pending (loading).
let ctxReply = null;
const held = [];
const fulfill = (requestId, body) => ws.send(JSON.stringify({ id: ++id, method: "Fetch.fulfillRequest", params: { requestId, responseCode: 200,
  responseHeaders: [{ name: "Content-Type", value: "application/json" }], body: Buffer.from(JSON.stringify(body)).toString("base64") } }));
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.method === "Fetch.requestPaused") {
    const rid = d.params.requestId;
    if (!ctxReply) return ws.send(JSON.stringify({ id: ++id, method: "Fetch.continueRequest", params: { requestId: rid } }));
    if (ctxReply === "hold") return held.push(rid);
    return fulfill(rid, ctxReply);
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
await cdp("Fetch.enable", { patterns: [{ urlPattern: "*/api/sessions/*/context*" }] });
const SID = "44444444-aaaa-4bbb-8ccc-000000000004";

async function load(w, h, mobile) {
  // answered before the page loads: a reload restores the last session and asks at once
  ctxReply = { session_id: SID, context_tokens: 150000, context_window: 200000, model: "claude-sonnet-5-5" };
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 2, mobile });
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await until("Boolean(window.__fv && __fv.state.sessions.length)");
  await ev(`(__fv.selectSession(${JSON.stringify(SID)}), true)`);
  await until(`__fv.state.context?.context_tokens === 150000 && /ctx/.test(document.getElementById('quotaPill').textContent)`);
}

const desc = `(() => { const rows = [...document.querySelectorAll('#quotaBody .q-row')]; const u = rows[0], c = document.querySelector('#quotaBody .q-ctx-row');
  const d = (r) => r && { win: r.querySelector('.q-win')?.className, text: r.querySelector('.q-win')?.firstChild?.textContent, right: r.querySelector('.q-win > span')?.textContent,
    head: r.querySelector('h3')?.textContent, bar: r.querySelector(':scope > .q-bar')?.className, state: r.dataset.state || null,
    fill: r.querySelector(':scope > .q-bar > i')?.style.width, level: r.querySelector(':scope > .q-bar > i')?.dataset.level || null,
    h: r.querySelector(':scope > .q-bar')?.getBoundingClientRect().height, bg: getComputedStyle(r.querySelector(':scope > .q-bar')).backgroundColor,
    n: r.querySelectorAll(':scope > .q-bar').length };
  return { usage: d(u), ctx: d(c), last: rows[rows.length - 1] === c }; })()`;

/** Open the sheet as a user does (tap the pill) with the bridge answering `reply`. */
async function sheetWith(reply, { clear = true } = {}) {
  ctxReply = reply;
  await ev(`(() => { document.getElementById('quotaSheet').hidden = true; ${clear ? "__fv.state.context = null;" : ""} document.getElementById('quotaPill').click(); return true; })()`);
  if (reply !== "hold") await until(`__fv.state.ctxState?.status !== "loading"`);
  await sleep(300);
  return ev(desc);
}

for (const [label, w, h, mobile] of [["phone", 393, 852, true], ["desktop", 1280, 800, false]]) {
  await load(w, h, mobile);
  const pill = await ev(`(() => { const p = document.getElementById('quotaPill'), b = p.getBoundingClientRect(); const top = document.elementFromPoint(b.x + b.width - 6, b.y + b.height / 2);
    return { text: p.textContent, visible: b.width > 0 && b.right <= innerWidth, onTop: p === top || p.contains(top) }; })()`);
  check(`${label}: header pill shows the context percent`, /ctx (75%|150k \/ 200k \(75%\))/.test(pill.text), JSON.stringify(pill));
  check(`${label}: header pill is not covered or cut`, pill.visible && pill.onTop, JSON.stringify(pill));

  let r = await sheetWith({ session_id: SID, context_tokens: 150000, context_window: 200000, model: "claude-sonnet-5-5" });
  check(`${label}: usage rows render bars`, r.usage?.bar === "q-bar", JSON.stringify(r.usage));
  check(`${label}: context row is the last row`, r.last, JSON.stringify(r.ctx));
  check(`${label}: one bar, same class, line and track as usage`, r.ctx?.n === 1 && r.ctx?.bar === r.usage?.bar && r.ctx?.win.split(" ").includes("q-win")
    && r.ctx?.h === r.usage?.h && r.ctx?.bg === r.usage?.bg, JSON.stringify(r.ctx));
  check(`${label}: 150k of 200k is a 75% bar`, r.ctx?.fill === "75%" && r.ctx?.level === "ok", JSON.stringify(r.ctx));
  check(`${label}: text and label`, r.ctx?.text === "75% used · 150k of 200k" && /context$/.test(r.ctx?.head || "") && r.ctx?.right === "Sonnet 5.5", JSON.stringify(r.ctx));
  if (process.env.SHOT_DIR) {
    const shot = await cdp("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(process.env.SHOT_DIR, `ctx-${label}.png`), Buffer.from(shot.result.data, "base64"));
  }
  r = await sheetWith({ session_id: SID, context_tokens: 912000, context_window: 1000000, model: "claude-opus-5-5" });
  check(`${label}: 1M window, 912k is 91% and red`, r.ctx?.fill === "91%" && r.ctx?.level === "red", JSON.stringify(r.ctx));
  r = await sheetWith({ session_id: SID, context_tokens: 170000, context_window: 200000 });
  check(`${label}: 85% is amber like usage`, r.ctx?.level === "amber", JSON.stringify(r.ctx));
  r = await sheetWith({ session_id: SID, context_tokens: 150000, context_window: null });
  check(`${label}: unknown window, empty track, tokens only`, r.ctx?.fill === "0%" && r.ctx?.level === null && r.ctx?.text === "150k used", JSON.stringify(r.ctx));
  // a session on another Mac the bridge cannot read: plain words, an empty bar, no raw error
  r = await sheetWith({ session_id: SID });
  check(`${label}: unavailable says so in plain words`, r.ctx?.text === "Context not available for this session" && r.ctx?.fill === "0%" && r.ctx?.state === "none" && r.last, JSON.stringify(r.ctx));
  // loading: the request is still out
  r = await sheetWith("hold");
  await sleep(300);
  r = await ev(desc);
  check(`${label}: loading says Checking context`, r.ctx?.text === "Checking context" && r.ctx?.state === "loading", JSON.stringify(r.ctx));
  for (const rid of held.splice(0)) fulfill(rid, { session_id: SID, context_tokens: 50000, context_window: 200000 });
  await until(`document.querySelector('#quotaBody .q-ctx-row .q-bar > i')?.style.width === "25%"`);
  r = await ev(desc);
  check(`${label}: the answer replaces loading in the open sheet`, r.ctx?.fill === "25%" && r.ctx?.text === "25% used · 50k of 200k", JSON.stringify(r.ctx));
  // no session open: no context row at all
  r = await ev(`(() => { document.getElementById('quotaSheet').hidden = true; __fv.state.activeId = null; __fv.state.context = null; document.getElementById('quotaPill').click(); return true; })()`);
  await sleep(400);
  r = await ev(desc);
  check(`${label}: no session open, no context row`, !r.ctx && r.usage?.bar === "q-bar", JSON.stringify(r));
}
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
