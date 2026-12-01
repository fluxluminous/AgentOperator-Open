// Headless check: a context compaction shows as one small collapsed row ("Context compacted
// · 169k to 20k tokens · 12:28 PM"), from history and from the live stream; tap expands the
// summary; never a You bubble, never unread, nothing spoken.
// Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/compaction.check.mjs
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "as-"))}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await sleep(2500);

const ATLAS = "55555555-aaaa-4bbb-8ccc-000000000005";
await fetch(`http://127.0.0.1:${PORT}/mock/compact/${ATLAS}`, { method: "POST" });
await ev(`(__fv.selectSession(${JSON.stringify(ATLAS)}), true)`);
await sleep(1500);
if (process.env.SHOT) {
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(process.env.SHOT, Buffer.from(shot.result.data, "base64"));
}
const note = await ev(`(() => { const n = document.querySelector('#transcript .compact-note'); if (!n) return null;
  const h = n.querySelector('.compact-head'), b = n.querySelector('.compact-body');
  return { head: h.textContent, hidden: b.hidden, expanded: h.getAttribute('aria-expanded'), isMsg: n.classList.contains('msg') }; })()`);
check("history: one compaction row", (await ev(`document.querySelectorAll('#transcript .compact-note').length`)) === 1, JSON.stringify(note));
check("label has tokens and time", /^Context compacted \u00b7 169k to 20k tokens \u00b7 \d{1,2}:28 [AP]M$/.test(note?.head || ""), note?.head);
check("collapsed by default", note?.hidden === true && note?.expanded === "false");
check("not a message bubble", note?.isMsg === false);
check("no You bubble carries the summary", (await ev(`[...document.querySelectorAll('#transcript .msg.user')].some(e => e.textContent.includes('being continued'))`)) === false);
check("never unread", (await ev(`!!document.querySelector('.compact-note.unplayed, .compact-note .unplayed')`)) === false);
await ev(`document.querySelector('#transcript .compact-head').click()`);
await sleep(200);
const open = await ev(`(() => { const b = document.querySelector('#transcript .compact-body'); return { hidden: b.hidden, text: b.textContent.slice(0, 40), exp: document.querySelector('#transcript .compact-head').getAttribute('aria-expanded') }; })()`);
check("tap expands the full summary", open.hidden === false && open.exp === "true" && open.text.startsWith("This session is being continued"), JSON.stringify(open));
await ev(`document.querySelector('#transcript .compact-head').click()`);
await sleep(100);
check("tap again collapses", (await ev(`document.querySelector('#transcript .compact-body').hidden`)) === true);

// Live: the bridge's "compaction" stream event.
const msgsBefore = await ev(`document.querySelectorAll('#transcript .msg').length`);
await ev(`(__fv.state.stream.onEvent({ type: "compaction", text: "This session is being continued from a previous conversation that ran out of context. Live.", ts: Date.now(), pre_tokens: 120000, post_tokens: 18000 }), true)`);
await sleep(300);
const live = await ev(`[...document.querySelectorAll('#transcript .compact-note .compact-head')].map(h => h.textContent)`);
check("live event adds a second collapsed row", live.length === 2 && /^Context compacted \u00b7 120k to 18k tokens/.test(live[1]), JSON.stringify(live));
check("live event adds no message bubble", (await ev(`document.querySelectorAll('#transcript .msg').length`)) === msgsBefore);
check("nothing queued to speak", (await ev(`__fv.queue.items.length === 0 && __fv.queue.playing === null`)) === true);
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
