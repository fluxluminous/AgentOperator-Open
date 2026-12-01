// Headless check: Settings > System voice. Defaults to bm_fable, app lines (an update notice,
// a voice command confirmation, the preview) are fetched in it, agent replies keep the
// session's voice, and the choice persists (this device and the bridge) across a reload.
// Needs Chrome and node 22 (global WebSocket); starts the mock server itself.
//   node web/tests/sysvoice.check.mjs
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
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
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "sv-"))}`,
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
const ttsLog = async () => (await fetch(`${BASE}/mock/tts-log`)).json();
const voiceOf = async (re, since) => (await ttsLog()).slice(since).filter((x) => re.test(x.text)).map((x) => x.voice);

async function open() {
  await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
  await sleep(2500);
  // The session whose own voice is am_michael, so it differs from the system voice.
  await ev(`(async()=>{const s=__fv.state.sessions.find(x=>x.voice==='am_michael');await __fv.selectSession(s.session_id);return s.session_id})()`);
  await sleep(1000);
}

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await open();

await ev(`document.getElementById('settingsBtn').click()`);
await sleep(800);
check("System voice picker in Settings", await ev(`!!document.getElementById('sysVoice') && !document.getElementById('settingsSheet').hidden`));
check("default is bm_fable", (await ev(`document.getElementById('sysVoice').value`)) === "bm_fable", await ev(`document.getElementById('sysVoice').value`));
check("same voice list as the picker (grouped)", await ev(`[...document.querySelectorAll('#sysVoice optgroup')].map(g=>g.label).join()`) === "American,British,French,Japanese,Chinese",
  await ev(`[...document.querySelectorAll('#sysVoice optgroup')].map(g=>g.label).join()`));
await ev(`document.getElementById('settingsClose').click()`);
await sleep(300);

let n = (await ttsLog()).length;
await ev(`__fv.speakSystem("From earlier:", { force: true })`);
await ev(`__fv.handleText("Hey Command, sort by name")`);
await sleep(1500);
const upd = await voiceOf(/^From earlier/, n);
const sort = await voiceOf(/^Sorted by/, n);
check("system line in the system voice", upd.length === 1 && upd[0] === "bm_fable", JSON.stringify(upd));
check("command confirmation in the system voice", sort.length === 1 && sort[0] === "bm_fable", JSON.stringify(sort));

n = (await ttsLog()).length;
await ev(`__fv.sendText("two plus two")`);
await sleep(4000);
const reply = (await ttsLog()).slice(n).map((x) => x.voice);
check("agent reply in the session's own voice", reply.length > 0 && reply.every((v) => v === "am_michael"), JSON.stringify(reply));

// Choose another system voice: it previews in it, persists here and on the bridge.
await ev(`document.getElementById('settingsBtn').click()`);
await sleep(800);
n = (await ttsLog()).length;
await ev(`(()=>{const s=document.getElementById('sysVoice');s.value='bm_george';s.dispatchEvent(new Event('change'));})()`);
await sleep(1200);
const prev = await voiceOf(/the system voice/, n);
check("choosing previews a sample in the new voice", prev.length === 1 && prev[0] === "bm_george", JSON.stringify(prev));
check("saved on this device", (await ev(`localStorage.getItem('fleetvoice.systemVoice')`)) === '"bm_george"');
check("saved on the bridge", (await (await fetch(`${BASE}/api/voices/defaults`)).json()).system_voice === "bm_george");
check("session voice untouched", (await ev(`__fv.state.sessions.find(x=>x.voice==='am_michael')?.voice`)) === "am_michael");

await open();
await ev(`document.getElementById('settingsBtn').click()`);
await sleep(800);
check("still bm_george after reload", (await ev(`document.getElementById('sysVoice').value`)) === "bm_george");
n = (await ttsLog()).length;
await ev(`__fv.speakSystem("From earlier:", { force: true })`);
await sleep(1200);
const after = await voiceOf(/^From earlier/, n);
check("system line follows the new choice", after.length === 1 && after[0] === "bm_george", JSON.stringify(after));

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
