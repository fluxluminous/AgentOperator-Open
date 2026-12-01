// Headless check: a photo dragged onto the conversation joins the draft's attachment tray (the
// same tray and upload as the "+" button); the view shows "Drop to attach" while files hover;
// nothing is sent until Send, and Send carries the uploaded path. Text drags and drops outside
// the conversation do nothing; Cmd-V of an image attaches too. Desktop (1280x800) and phone.
// A photo can simply be dragged into a message thread and dropped.
// Needs Chrome and node 22; starts the mock server itself. Mock mode, muted.
//   node web/tests/filedrop.check.mjs   (SHOT_DIR=/dir saves filedrop-over.png and filedrop-tray.png)
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

/** A small solid PNG (generated, no real photo). */
function png(w, h, [r, g, b]) {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const work = mkdtempSync(join(tmpdir(), "filedrop-"));
const profile = join(work, "profile");
const PNG_PATH = join(work, "drop-test.png");
writeFileSync(PNG_PATH, png(64, 48, [230, 120, 40]));
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--window-size=1280,800", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  try { rmSync(work, { recursive: true, force: true }); } catch {}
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
async function until(expr, ms = 8000) {
  for (let t = 0; t < ms; t += 100) {
    try { if (await ev(expr)) return true; } catch {}
    await sleep(100);
  }
  return false;
}
const mockGet = async (p) => (await fetch(`http://127.0.0.1:${PORT}${p}`)).json();
const shot = async (name) => {
  if (!process.env.SHOT_DIR) return;
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(process.env.SHOT_DIR, name), Buffer.from(s.result.data, "base64"));
};

await cdp("Page.enable");
const SID = "11111111-aaaa-4bbb-8ccc-000000000001";
const tray = `[...document.querySelectorAll('#attachTray .att-item')].map((d) => ({ status: d.dataset.status, img: Boolean(d.querySelector('img')) }))`;
const center = (sel) => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()`);
const over = `document.querySelector('main.main').classList.contains('file-over')`;

/** A real drag of a file from disk (CDP Input.dispatchDragEvent): enter, over, then drop or cancel. */
async function dragFile([x, y], end = "drop", shotName = null, data = { items: [], files: [PNG_PATH], dragOperationsMask: 1 }) {
  await cdp("Input.dispatchDragEvent", { type: "dragEnter", x, y, data });
  for (let i = 0; i < 3; i++) {
    await cdp("Input.dispatchDragEvent", { type: "dragOver", x: x + i, y, data });
    await sleep(30);
  }
  const mid = await ev(`${over} && getComputedStyle(document.querySelector('main.main'), '::after').content`);
  if (shotName) await shot(shotName);
  if (end === "drop") await cdp("Input.dispatchDragEvent", { type: "drop", x: x + 2, y, data });
  else if (end === "cancel") await cdp("Input.dispatchDragEvent", { type: "dragCancel", x: x + 2, y, data });
  return mid;
}

async function load(w, h, mobile) {
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile });
  await cdp("Input.setInterceptDrags", { enabled: false });
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await until("Boolean(window.__fv && __fv.state.sessions.length)");
  await ev(`(__fv.selectSession(${JSON.stringify(SID)}), true)`);
  await until(`document.querySelectorAll('#transcript .msg').length > 0`);
}

for (const [label, w, h, mobile] of [["desktop", 1280, 800, false], ["phone", 393, 852, true]]) {
  await load(w, h, mobile);
  const sends0 = (await mockGet("/mock/sends")).length;
  const ups0 = (await mockGet("/mock/uploads")).length;
  const url0 = await ev("location.href");

  // 1. A real file drag over the thread: highlight while over, chip after the drop.
  const hl = await dragFile(await center("#transcript"), "none", label === "desktop" ? "filedrop-over.png" : null);
  check(`${label}: files over the thread show "Drop to attach"`, hl === '"Drop to attach"', String(hl));
  await cdp("Input.dispatchDragEvent", { type: "drop", x: (await center("#transcript"))[0], y: (await center("#transcript"))[1], data: { items: [], files: [PNG_PATH], dragOperationsMask: 1 } });
  const gotChip = await until(`(${tray}).length === 1 && (${tray})[0].status === 'done' && (${tray})[0].img`);
  check(`${label}: the dropped photo is a chip in the tray, uploaded`, gotChip, JSON.stringify(await ev(tray)));
  check(`${label}: the highlight goes away after the drop`, !(await ev(over)));
  const ups = await mockGet("/mock/uploads");
  check(`${label}: uploaded once, to this session, as the image it is`, ups.length === ups0 + 1 && ups.at(-1).session_id === SID && ups.at(-1).name === "drop-test.png"
    && ups.at(-1).type === "image/png" && ups.at(-1).size > 50, JSON.stringify(ups.at(-1)));
  check(`${label}: nothing sent, the page did not navigate to the file`, (await mockGet("/mock/sends")).length === sends0 && (await ev("location.href")) === url0);

  // 2. Dropped on the text field: a second chip.
  await dragFile(await center("#typeInput"));
  check(`${label}: a drop on the text field attaches too`, await until(`(${tray}).length === 2 && (${tray}).every((t) => t.status === 'done')`), JSON.stringify(await ev(tray)));

  // 3. Synthetic drops (what Safari and the Mac app's WebKit deliver): two at once; text ignored.
  await ev(`(() => { const dt = new DataTransfer();
    for (const n of ['a.png', 'b.png']) dt.items.add(new File([new Uint8Array([137,80,78,71,1,2,3,4])], n, { type: 'image/png' }));
    const t = document.querySelector('#transcript'); t.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
    return t.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); })()`);
  check(`${label}: two files dropped at once are two chips`, await until(`(${tray}).length === 4`), JSON.stringify(await ev(tray)));
  const textDrop = await ev(`(() => { const dt = new DataTransfer(); dt.setData('text/plain', 'hello');
    const t = document.querySelector('#transcript'); const o = t.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
    return { overDefaultKept: o, over: document.querySelector('main.main').classList.contains('file-over') }; })()`);
  await sleep(150);
  check(`${label}: dragged text is not a file drop (no highlight, no chip)`, textDrop.overDefaultKept && !textDrop.over && (await ev(`(${tray}).length`)) === 4, JSON.stringify(textDrop));
  const outside = await ev(`(() => { const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array([1,2,3])], 'c.png', { type: 'image/png' }));
    const t = document.getElementById('sessionList') || document.body; return t.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); })()`);
  await sleep(150);
  check(`${label}: a file dropped outside the conversation is swallowed (not opened), not attached`, outside === false && (await ev(`(${tray}).length`)) === 4);

  // 4. Cmd-V of an image on the page.
  await ev(`(() => { const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array([137,80,78,71,9,9])], 'image.png', { type: 'image/png' }));
    document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return true; })()`);
  check(`${label}: a pasted image is a chip too`, await until(`(${tray}).length === 5`), JSON.stringify(await ev(tray)));
  await until(`(${tray}).every((t) => t.status === 'done')`);
  if (label === "desktop") await shot("filedrop-tray.png");
  check(`${label}: still nothing sent before Send`, (await mockGet("/mock/sends")).length === sends0);

  // 5. Remove one, then Send with text: the paths go with the message.
  await ev(`(document.querySelector('#attachTray .att-item .att-remove').click(), true)`);
  await ev(`(() => { const f = document.getElementById('typeInput'); f.value = 'look at this'; f.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('typeForm').requestSubmit(); return true; })()`);
  const sent = await until(`fetch('/mock/sends').then((r) => r.json()).then((s) => s.length === ${sends0 + 1})`);
  const last = (await mockGet("/mock/sends")).at(-1);
  check(`${label}: Send sends the text with the 4 uploaded paths`, sent && last.text === "look at this" && last.attachments.length === 4
    && last.attachments.every((p) => p.includes("/uploads/" + SID + "/")), JSON.stringify(last));
  check(`${label}: the tray is empty after Send`, await until(`(${tray}).length === 0 && document.getElementById('attachTray').hidden`));
}

ws.close();
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
