// Headless check: Rename in the session's "..." menu at phone size (393 x 852). The menu has
// Rename beside Nicknames; the sheet says a live session is renamed in Claude too; Save renames
// (the list follows, the bridge is told which device asked); a bad name cannot be saved; a
// session that is working shows the bridge's plain reason and offers "Rename when it is idle";
// the waiting rename shows in the sheet and the menu and can be cancelled.
// Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/rename.check.mjs        (NAME_SHOT=/path.png saves screenshots)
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
const profile = mkdtempSync(join(tmpdir(), "rename-"));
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
const ttsLog = async () => (await fetch(`${BASE}/mock/tts-log`)).json();



const rowNames = () => ev(`[...document.querySelectorAll('#sessionList button.session .s-name')].map(n=>n.textContent)`);
const openSheet = async (name) => {
  await ev(`(()=>{const b=[...document.querySelectorAll('#sessionList li')].find(li=>li.querySelector('.s-name')?.textContent===${JSON.stringify(name)});b.querySelector('.s-more').click()})()`);
  await sleep(300);
};
const type = async (id, value) => {
  await ev(`(()=>{const i=document.getElementById('${id}');i.value=${JSON.stringify(value)};i.dispatchEvent(new Event('input'))})()`);
  await sleep(100);
};
const msgs = () => ev(`[...document.querySelectorAll('#nameMsgs li')].map(l=>l.className+': '+l.textContent)`);
const stt = (text) => fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) });
const renames = async () => (await fetch(`${BASE}/mock/renames`)).json();
const shot = async (suffix) => {
  if (!process.env.NAME_SHOT) return;
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  (await import("node:fs")).writeFileSync(process.env.NAME_SHOT.replace(/\.png$/, `${suffix}.png`), Buffer.from(r.result.data, "base64"));
};

async function open() {
  await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
  await sleep(2500);
  await ev(`document.body.classList.add('roster-open')`);
  await sleep(300);
}

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
const claudeRenames = async () => (await fetch(`${BASE}/mock/claude-renames`)).json();
const busy = (sid, on) => fetch(`${BASE}/mock/rename-busy`, { method: "POST", body: JSON.stringify({ sid, on }) });
const rmsgs = () => ev(`[...document.querySelectorAll('#renameMsgs li')].map(l=>l.className+': '+l.textContent)`);
await open();
check("TrailBot listed", (await rowNames()).includes("TrailBot"));
await openSheet("TrailBot");
check("menu has Rename beside Nicknames", (await ev(`[...document.querySelectorAll('#ctlName .ctl-row button')].map(b=>b.textContent).join()`)) === "Rename,Nicknames");
await shot("-menu");
await ev(`document.getElementById('ctlRename').click()`);
await sleep(300);
check("rename sheet open, menu closed", await ev(`Boolean(document.getElementById('renameSheet')) && !document.getElementById('ctlSheet')`));
check("field holds the current name", (await ev(`document.getElementById('renameInput').value`)) === "TrailBot");
check("live session: says it renames in Claude too", /^Renames it in Claude too\./.test(await ev(`document.getElementById('renameNote').textContent`)), await ev(`document.getElementById('renameNote').textContent`));
check("same name: nothing to save", await ev(`document.getElementById('renameSave').disabled`));
await type("renameInput", "/exit");
check("a bad name cannot be saved", (await ev(`document.getElementById('renameSave').disabled`)) && (await rmsgs()).some((x) => x.startsWith("name-err") && /cannot start with/.test(x)), JSON.stringify(await rmsgs()));
check("text is selectable", (await ev(`getComputedStyle(document.querySelector('#renameMsgs li')).userSelect`)) !== "none");
check("no sideways scroll", await ev(`document.documentElement.scrollWidth <= window.innerWidth`));
await shot("-bad");

// Busy: the plain reason, and the offer to wait.
const sid = await ev(`__fv.state.sessions.find(s=>s.name==='TrailBot').session_id`);
await busy(sid, true);
await type("renameInput", "Map Buddy");
await ev(`document.getElementById('renameSave').click()`);
await sleep(700);
check("busy: the plain reason is shown", (await ev(`document.getElementById('renameWhy')?.textContent`)) === "TrailBot cannot be renamed right now: it is working.", JSON.stringify(await rmsgs()));
check("busy: offers Rename when it is idle", (await ev(`(()=>{const b=document.getElementById('renameLater');return !b.hidden && b.textContent})()`)) === "Rename when it is idle");
check("busy: nothing renamed", (await rowNames()).includes("TrailBot") && (await claudeRenames()).length === 0);
await shot("-busy");
await ev(`document.getElementById('renameLater').click()`);
await sleep(900);
let m = await rmsgs();
check("queued: the sheet says it is waiting, with a 12-hour time", m.some((x) => /Waiting to rename it to "Map Buddy": it is working\. Gives up at \d{1,2}:\d{2} (AM|PM)\./.test(x)), JSON.stringify(m));
check("queued: the bridge got it with the device", (await claudeRenames()).at(-1)?.queued === true && /^dev-/.test((await claudeRenames()).at(-1)?.by || ""), JSON.stringify(await claudeRenames()));
check("queued: Cancel is offered", !(await ev(`document.getElementById('renameCancel').hidden`)));
await shot("-waiting");
await ev(`document.querySelector('#renameSheet .ctl-close').click()`);
await sleep(200);
await openSheet("TrailBot");
check("queued: the menu shows it too", /Waiting to rename it to "Map Buddy"/.test((await ev(`document.getElementById('ctlRenameWait')?.textContent`)) || ""));
await ev(`document.getElementById('ctlRename').click()`);
await sleep(300);
await ev(`document.getElementById('renameCancel').click()`);
await sleep(900);
check("cancelled: no longer waiting", (await ev(`document.getElementById('renameCancel').hidden`)) && !(await rmsgs()).some((x) => /Waiting/.test(x)), JSON.stringify(await rmsgs()));

// Idle: Save renames it in Claude and the list follows.
await busy(sid, false);
await type("renameInput", "  Map   Buddy ");
await ev(`document.getElementById('renameSave').click()`);
await sleep(1200);
const rn = (await claudeRenames()).at(-1);
check("saved: renamed on the bridge with the device", rn?.old === "TrailBot" && rn?.name === "Map Buddy" && rn.queued === false && /^dev-/.test(rn.by || ""), JSON.stringify(rn));
check("saved: the sheet closed", !(await ev(`Boolean(document.getElementById('renameSheet'))`)));
check("saved: the list shows the new name", (await rowNames()).includes("Map Buddy") && !(await rowNames()).includes("TrailBot"), JSON.stringify(await rowNames()));
await open();
check("after a reload: still the new name", (await rowNames()).includes("Map Buddy"));
await openSheet("Map Buddy");
check("menu shows the new name", (await ev(`document.querySelector('#ctlName .name-now')?.textContent`)) === "Hey Map Buddy");
await shot("-done");

// Done keeps what was typed (a new name typed, then Done tapped, once did nothing).
await ev(`document.getElementById('ctlRename').click()`);
await sleep(300);
await type("renameInput", "Map Pal");
await ev(`document.querySelector('#renameSheet .ctl-close').click()`);
await sleep(1200);
check("Done saves a typed name", (await claudeRenames()).at(-1)?.name === "Map Pal" && (await rowNames()).includes("Map Pal"), JSON.stringify((await claudeRenames()).at(-1)));
check("Done: the sheet closed", !(await ev(`Boolean(document.getElementById('renameSheet'))`)));
const before = (await claudeRenames()).length;
await openSheet("Map Pal");
await ev(`document.getElementById('ctlRename').click()`);
await sleep(300);
await ev(`document.querySelector('#renameSheet .ctl-close').click()`);
await sleep(500);
check("Done with nothing changed just closes", (await claudeRenames()).length === before && !(await ev(`Boolean(document.getElementById('renameSheet'))`)));

// Closed while saving: the refusal is said in the status line, not lost in a closed sheet.
await busy(sid, true);
await fetch(`${BASE}/mock/rename-busy`, { method: "POST", body: JSON.stringify({ delay_ms: 1500 }) });
await openSheet("Map Pal");
await ev(`document.getElementById('ctlRename').click()`);
await sleep(300);
await type("renameInput", "Map Later");
await ev(`document.getElementById('renameSave').click()`);
await sleep(100);
check("saving: Save says so and cannot be pressed twice", await ev(`(()=>{const b=document.getElementById('renameSave');return b.disabled && b.textContent==='Saving'})()`));
await ev(`document.querySelector('#renameSheet .ctl-close').click()`);
await sleep(200);
check("saving: Done closes the sheet", !(await ev(`Boolean(document.getElementById('renameSheet'))`)));
await sleep(1800);
const fl = await ev(`(()=>{const f=document.getElementById('statusFlash');return f && !f.hidden ? f.textContent : ''})()`);
check("closed while saving: the refusal shows in the status line", fl === 'Not renamed to "Map Later". Map Pal cannot be renamed right now: it is working.', JSON.stringify(fl));
check("closed while saving: one request, nothing renamed", (await claudeRenames()).length === before && (await rowNames()).includes("Map Pal"));
await fetch(`${BASE}/mock/rename-busy`, { method: "POST", body: JSON.stringify({ sid, on: false, delay_ms: 0 }) });

// A waiting rename that gave up is said once.
await fetch(`${BASE}/mock/rename-failed`, { method: "POST", body: JSON.stringify({ sid, name: "Map Wait", reason: "never idle in 15 minutes: it is working" }) });
await ev(`__fv.loadSessions({quiet:true})`);
await sleep(300);
const gave = await ev(`document.getElementById('statusFlash')?.textContent`);
check("gave up: said in the status line", gave === 'Map Pal: Not renamed to "Map Wait". Never idle in 15 minutes: it is working.', JSON.stringify(gave));
await ev(`(()=>{const f=document.getElementById('statusFlash');f.textContent=''})()`);
await ev(`__fv.loadSessions({quiet:true})`);
await sleep(300);
check("gave up: said only once", (await ev(`document.getElementById('statusFlash')?.textContent`)) === "");
await shot("-failed");

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
