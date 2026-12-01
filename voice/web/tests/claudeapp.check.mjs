// Headless check: a session the fleet says is not in the Claude app shows that as a small plain
// note in its "..." menu (Name group), at phone size (393 x 852); a session without the note
// shows none. The note text is the bridge's remote_control_note (bridge claudeapp.py).
// Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/claudeapp.check.mjs        (NOTE_SHOT=/path.png saves a screenshot)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync } from "node:fs";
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
const profile = mkdtempSync(join(tmpdir(), "claudeapp-"));
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); try { rmSync(profile, { recursive: true, force: true }); } catch {} };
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
const openSheet = async (name) => {
  await ev(`(()=>{const b=[...document.querySelectorAll('#sessionList li')].find(li=>li.querySelector('.s-name')?.textContent===${JSON.stringify(name)});b.querySelector('.s-more').click()})()`);
  await sleep(300);
};
const closeSheet = () => ev(`(()=>{document.getElementById('ctlSheet')?.remove();document.getElementById('ctlScrim')?.remove()})()`);

const NOTE = "Not in the Claude app: this persona is set to the long-lived token (auth: token), which cannot open Remote Control.";
// for mock sessions while the mock server is up
for (let i = 0; i < 50; i++) {
  try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {}
  await sleep(100);
}
await fetch(`${BASE}/mock/session`, { method: "POST", body: JSON.stringify({ session_id: "55555555-aaaa-4bbb-8ccc-000000000005", in_claude_app: false, remote_control_note: NOTE }) });

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
await sleep(2500);
await ev(`document.body.classList.add('roster-open')`);
await sleep(300);

await openSheet("AtlasBot");
const txt = await ev(`document.getElementById('ctlClaudeApp')?.textContent || ""`);
check("note shown in the session's menu", txt === NOTE, JSON.stringify(txt));
check("note sits in the Name group", await ev(`Boolean(document.querySelector('#ctlName #ctlClaudeApp'))`));
check("note is plain small text, selectable", await ev(`(()=>{const n=document.getElementById('ctlClaudeApp');const cs=getComputedStyle(n);return n.className==='ctl-note' && cs.userSelect!=='none' && !n.querySelector('button,a')})()`));
check("no sideways scroll", await ev(`document.documentElement.scrollWidth <= window.innerWidth`));
if (process.env.NOTE_SHOT) {
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  (await import("node:fs")).writeFileSync(process.env.NOTE_SHOT, Buffer.from(r.result.data, "base64"));
}
await closeSheet();
await sleep(200);
await openSheet("TrailBot");
check("a session in the Claude app: no note", !(await ev(`Boolean(document.getElementById('ctlClaudeApp'))`)));

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
