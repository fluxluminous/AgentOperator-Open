// Headless check: unsent words in the field stay with their session (drafts.js), at phone size
// (393 x 852). Type in A, switch to B (empty), type in B, back to A; a reload keeps both; sending
// in A clears only A; the "draft" mark in the list; tray files stay with their session; a
// swipe-down whose transcription lands after a switch goes to the session it was said in; "Put
// back" for a failed message of another session goes to that session's draft.
// Needs Chrome and node 22; starts the mock server itself.   node web/tests/drafts.check.mjs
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
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "drafts-"))}`,
  "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
const waitFor = async (expr, ms = 3000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await ev(expr)) return true;
    await sleep(100);
  }
  return false;
};
const mockPost = (path, body = {}) => fetch(`${BASE}${path}`, { method: "POST", body: JSON.stringify(body) });

const A = "11111111-aaaa-4bbb-8ccc-000000000001";
const B = "22222222-aaaa-4bbb-8ccc-000000000002";
const field = () => ev(`document.getElementById('typeInput').value`);
const draftOf = (sid) => ev(`__fv.drafts.get(${JSON.stringify(sid)})`);
const select = async (sid) => {
  await ev(`__fv.selectSession(${JSON.stringify(sid)}).then(() => true)`);
  await sleep(300);
};
/** Real typing: focus the field and insert text as the keyboard does. */
const typeIn = async (text) => {
  await ev(`document.getElementById('typeInput').focus()`);
  await cdp("Input.insertText", { text });
  await sleep(100);
};
const marks = () => ev(`(__fv.renderRoster(), [...document.querySelectorAll('#sessionList button.session')].filter(b => b.querySelector('.s-draft')).map(b => b.querySelector('.s-name').textContent))`);

async function open() {
  // Pins set before (to none), so the first-run operator pin does not reorder the list.
  await fetch(`${BASE}/api/roster/pins`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ pins: [] }) });
  await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
  await waitFor(`Boolean(window.__fv && __fv.state.sessions.length)`, 8000);
  await sleep(1000);
}

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await open();

await select(A);
await typeIn("alpha draft");
check("typed in A", (await field()) === "alpha draft" && (await draftOf(A)) === "alpha draft");
await select(B);
check("B: field empty", (await field()) === "", await field());
check("focus stays in the field across a switch", await ev(`document.activeElement?.id === 'typeInput'`));
await typeIn("bravo draft");
await select(A);
check("back to A: A's words", (await field()) === "alpha draft", await field());
check("draft mark on both rows", JSON.stringify((await marks()).sort()) === JSON.stringify(["DesignBot", "voice test"]), JSON.stringify(await marks()));

// A switch by voice ("switch to X") is the same switch.
await ev(`__fv.handleText("Hey Command, switch to DesignBot")`);
await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 3000);
await sleep(300);
check("voice switch: B's words", (await field()) === "bravo draft", await field());

// Typing while a switch is in flight: the words go to the session open when typed.
await ev(`(() => { __fv.selectSession(${JSON.stringify(A)}); const f = document.getElementById('typeInput'); f.value += ' more'; f.dispatchEvent(new Event('input')); return true; })()`);
await sleep(400);
check("typed during a switch lands in the new session", (await draftOf(A)) === "alpha draft more" && (await draftOf(B)) === "bravo draft", `${await draftOf(A)} | ${await draftOf(B)}`);
await ev(`(() => { const f = document.getElementById('typeInput'); f.value = 'alpha draft'; f.dispatchEvent(new Event('input')); return true; })()`);

// Tray files stay with their session.
await ev(`(__fv.attachments.add([new File(["hello"], "note.txt", { type: "text/plain" })]), true)`);
await sleep(300);
await select(B);
check("tray: B has none", await ev(`__fv.attachments.count === 0 && document.getElementById('attachTray').hidden`));
await select(A);
check("tray: A's file is back", await ev(`__fv.attachments.count === 1 && !document.getElementById('attachTray').hidden`));
await ev(`(__fv.attachments.remove(__fv.attachments.items[0].id), true)`);

// Reload: both kept.
await open();
check("reload: A open with its words", (await ev(`__fv.state.activeId`)) === A && (await field()) === "alpha draft", await field());
await select(B);
check("reload: B's words", (await field()) === "bravo draft", await field());
await select(A);

// Sending clears only that session.
await ev(`document.getElementById('typeForm').requestSubmit()`);
await sleep(600);
check("send in A clears A", (await field()) === "" && (await draftOf(A)) === "", await draftOf(A));
check("B kept", (await draftOf(B)) === "bravo draft");
check("mark only on B", JSON.stringify(await marks()) === JSON.stringify(["DesignBot"]), JSON.stringify(await marks()));

// Swipe down to text, then a switch before the transcription lands.
await fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text: "dictated for alpha" }) });
await ev(`(() => { const fld = __fv.placeLiveInField("dictated"); const pcm = new Float32Array(16000); for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i / 7) * 0.2;
  __fv.handleUtterance(pcm, { uid: 'dr-' + Date.now(), intoField: true, field: fld }); __fv.selectSession(${JSON.stringify(B)}); return true; })()`);
await waitFor(`__fv.drafts.get(${JSON.stringify(A)}) === "dictated for alpha"`, 6000);
check("dictation lands in A's draft after the switch", (await draftOf(A)) === "dictated for alpha", await draftOf(A));
check("B's field untouched", (await field()) === "bravo draft" && (await draftOf(B)) === "bravo draft", await field());

// "Put back" for a failed message of A, pressed while B is open.
await select(A);
await ev(`(() => { const f = document.getElementById('typeInput'); f.value = ''; f.dispatchEvent(new Event('input')); return true; })()`);
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0, fail: "404", fail_count: 1 });
await typeIn("nobody home");
await ev(`document.getElementById('typeForm').requestSubmit()`);
const failed = await waitFor(`(() => { const b = [...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("nobody home")); window.__pb = b?.querySelector(".dlv-put"); return Boolean(window.__pb); })()`, 6000);
check("failed message offers Put back", failed);
await select(B);
await ev(`(window.__pb.click(), true)`);
await sleep(200);
check("put back goes to A's draft, not B's field", (await draftOf(A)) === "nobody home" && (await field()) === "bravo draft", `${await draftOf(A)} | ${await field()}`);
const fl = await ev(`document.getElementById('statusFlash')?.textContent || ""`);
check("and says where", /voice test's text field, not this one/.test(fl), fl);
await select(A);
check("A shows it", (await field()) === "nobody home", await field());

// Sort "My latest interaction": hidden until the bridge gives last_user_active; then the owner's
// latest first, sessions the owner never addressed after.
check("sort option hidden on an older bridge", await ev(`document.querySelector('#rosterSort option[value=mine]').hidden`));
await mockPost("/mock/session", { session_id: "55555555-aaaa-4bbb-8ccc-000000000005", last_user_active: Date.now() - 1000 });
await mockPost("/mock/session", { session_id: B, last_user_active: Date.now() });
await ev(`__fv.loadSessions().then(() => true)`);
await ev(`(() => { const s = document.getElementById('rosterSort'); s.value = 'mine'; s.dispatchEvent(new Event('change')); return true; })()`);
const order = await ev(`[...document.querySelectorAll('#sessionList button.session .s-name')].map(n => n.textContent)`);
check("sorted by my latest interaction", !(await ev(`document.querySelector('#rosterSort option[value=mine]').hidden`)) && order[0] === "DesignBot" && order[1] === "AtlasBot", JSON.stringify(order));

console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
