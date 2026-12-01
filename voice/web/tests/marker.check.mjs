// Headless check: the caught-up marker.
// Unheard replies from before the user's last message are not spoken; newer ones are. Skipped
// replies simply stay silent. The marker survives a reload and is derived from the
// transcript when storage is missing. An old "[Catch me up] ..." message (the removed
// feature) renders as an ordinary You bubble.
// Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/marker.check.mjs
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
const BASE = `http://127.0.0.1:${PORT}`;
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
await sleep(2500);
const SID = "11111111-aaaa-4bbb-8ccc-000000000001";
const tts = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
await ev(`(__fv.selectSession(${JSON.stringify(SID)}), true)`);
await sleep(1500);
// Talk-back on, the user is here; receipts are faked so the test controls arrival times.
await ev(`(() => { window.__rec = [];
  const f = window.fetch;
  window.fetch = (u, x) => {
    const s = String(u);
    if (s.endsWith('/receipts') && (!x || !x.method || x.method === 'GET')) return Promise.resolve(new Response(JSON.stringify(window.__rec), { headers: { 'content-type': 'application/json' } }));
    return f(u, x);
  };
  localStorage.setItem('fleetvoice.lastTouchAt', String(Date.now()));
  __fv.state.talkMuted = false; __fv.state.voiceOff = false; __fv.state.quiet = false; return true; })()`);
const settle = async (n0, want) => { for (let i = 0; i < 40; i++) { await sleep(250); if ((await tts()).length - n0 >= want && !(await ev(`__fv.queue.isActive`))) break; } await sleep(500); };
const mk = (id, agoS, text) => `{ turn_id: '${id}', sentences: 1, texts: ['${text}'], heard: 0, muted: false, ended: true, ts: Date.now() / 1000 - 1, t0: Date.now() / 1000 - ${agoS} }`;

// The user sent a message 60 s ago; one unheard reply came 10 s ago (after it): spoken.
await ev(`(__fv.noteSent(${JSON.stringify(SID)}, Date.now() - 60000), true)`);
await ev(`(window.__rec = [${mk("n1", 10, "Newer reply one.")}], document.querySelectorAll('#transcript .msg').forEach((m) => m.remove()), true)`);
let n0 = (await tts()).length;
await ev(`(__fv.checkUnheard('test'), true)`);
await settle(n0, 2);
let got = (await tts()).slice(n0);
check("newer unheard reply is spoken", got.includes("Newer reply one."), JSON.stringify(got));

// An unheard reply from before the user's last message (5 min ago) and a newer one (5 s ago).
await ev(`(window.__rec = [${mk("o1", 300, "Older reply skipped.")}, ${mk("n2", 5, "Newer reply two.")}], true)`);
n0 = (await tts()).length;
await ev(`(__fv.checkUnheard('test'), true)`);
await settle(n0, 2);
got = (await tts()).slice(n0);
check("older unheard reply is not spoken", !got.includes("Older reply skipped."), JSON.stringify(got));
check("newer one still is", got.includes("Newer reply two."), JSON.stringify(got));
check("no Catch me up control exists", (await ev(`!document.getElementById('catchUpBtn') && !document.querySelector('.catchup-btn')`)) === true);

// Reconnect again: still not spoken (the rule is not a one-shot).
n0 = (await tts()).length;
await ev(`(__fv.state.announcedUnheard = new Set(), __fv.checkUnheard('reconnect'), true)`);
await settle(n0, 1);
got = (await tts()).slice(n0);
check("older reply stays silent on the next check too", !got.includes("Older reply skipped."), JSON.stringify(got));

// Per session: the same receipts in another session with no message from the user are spoken.
const OTHER = "22222222-aaaa-4bbb-8ccc-000000000002";
check("marker is per session", (await ev(`__fv.readStore.sentAt(${JSON.stringify(OTHER)})`)) < (await ev(`__fv.readStore.sentAt(${JSON.stringify(SID)})`)) || (await ev(`__fv.readStore.autoSpeakable(${JSON.stringify(OTHER)}, Date.now() - 300000)`)) === true);

// An old transcript row from the removed feature: an ordinary You bubble, nothing special.
await ev(`(__fv.addMessage('user', '[Catch me up] I did not hear your recent replies.', null), true)`);
check("old [Catch me up] message renders as a You bubble", (await ev(`(() => { const u = [...document.querySelectorAll('#transcript .msg.user')].pop(); return !!u && u.textContent.includes('[Catch me up]'); })()`)) === true);
check("no catchup-row is produced", (await ev(`document.querySelectorAll('#transcript .catchup-row').length`)) === 0);

// The user sends a message now (it lands in the mock transcript), then reload: the marker persists.
await ev(`(__fv.addMessage('user', 'Quick check.', null), __fv.sendText('Quick check.'), true)`);
await sleep(1500);
const marker = await ev(`__fv.readStore.sentAt(${JSON.stringify(SID)})`);
await cdp("Page.reload");
await sleep(2500);
await ev(`(__fv.selectSession(${JSON.stringify(SID)}), true)`);
await sleep(1500);
check("marker survives reload", (await ev(`__fv.readStore.sentAt(${JSON.stringify(SID)})`)) >= marker && marker > 0);
// Marker missing (storage cleared): derived from the transcript's user rows.
await ev(`(localStorage.removeItem('fleetvoice.read.${SID}'), true)`);
await cdp("Page.reload");
await sleep(2500);
await ev(`(__fv.selectSession(${JSON.stringify(SID)}), true)`);
await sleep(1500);
const derived = await ev(`__fv.readStore.sentAt(${JSON.stringify(SID)})`);
check("marker derived from the transcript when missing", derived > Date.now() - 120000, String(derived));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
