// Headless check (V-133): files dropped onto a session's row in the sidebar. A real file drag
// (CDP) over a row that is not open lights that row (the selected row's look; the thread's "Drop to
// attach" does not show); the drop opens that session with the file in its message box, uploaded
// to it and not sent; the unsent text of the session he left stays there. The sidebar scrolls by
// itself near its bottom edge during a drag, and the wheel is tried too (what it does is printed).
// With the mirror on, a drop onto another session turns it off.
// Needs Chrome and node 22; starts the mock server itself. Mock mode, muted.
//   node web/tests/sidedrop.check.mjs   (SHOT_DIR=/dir saves sidedrop-over.png)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { rmSync, writeFileSync } from "node:fs";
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

const work = checkTemp("sidedrop");
const PNG_PATH = join(work, "row-drop.png");
writeFileSync(PNG_PATH, png(64, 48, [40, 160, 220]));
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${join(work, "profile")}`,
  "--window-size=1280,800", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => {
  mock.kill();
  chrome.kill();
  try { rmSync(work, { recursive: true, force: true }); } catch {}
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
const center = (sel) => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()`);
const DATA = { items: [], files: [PNG_PATH], dragOperationsMask: 1 };
const tray = `[...document.querySelectorAll('#attachTray .att-item')].map((d) => d.dataset.status)`;
const row = (sid) => `.session[data-sid="${sid}"]`;
const lit = () => ev(`[...document.querySelectorAll('.session.drop-over')].map((b) => b.dataset.sid)`);
/** Keep a resting drag alive (dragover every 150 ms, as a browser repeats it) until stop(). */
function hold(x, y) {
  let on = true;
  const done = (async () => {
    while (on) {
      await cdp("Input.dispatchDragEvent", { type: "dragOver", x, y, data: DATA });
      await sleep(150);
    }
  })();
  return { stop: async () => ((on = false), await done) };
}
const threadOver = () => ev(`document.querySelector('main.main').classList.contains('file-over')`);

const S1 = "11111111-aaaa-4bbb-8ccc-000000000001";
const S2 = "22222222-aaaa-4bbb-8ccc-000000000002";
const S4 = "44444444-aaaa-4bbb-8ccc-000000000004";
const S5 = "55555555-aaaa-4bbb-8ccc-000000000005";

async function load(w, h) {
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await cdp("Input.setInterceptDrags", { enabled: false });
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await until("Boolean(window.__fv && __fv.state.sessions.length)");
}
const setField = (t) => ev(`(() => { const f = document.getElementById('typeInput'); f.value = ${JSON.stringify(t)}; f.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);

await cdp("Page.enable");
await load(1280, 800);
await ev(`__fv.selectSession(${JSON.stringify(S1)}, { by: "row" }).then(() => true)`);
await until(`document.querySelectorAll('#transcript .msg').length > 0`);
await setField("half a thought for voice test");
const sends0 = (await mockGet("/mock/sends")).length;
const ups0 = (await mockGet("/mock/uploads")).length;

// 1. A real file drag over a row that is not open: that row lights; the thread's banner does not.
const [x, y] = await center(row(S2));
await cdp("Input.dispatchDragEvent", { type: "dragEnter", x, y, data: DATA });
for (let i = 0; i < 3; i++) {
  await cdp("Input.dispatchDragEvent", { type: "dragOver", x: x + i, y, data: DATA });
  await sleep(30);
}
check("the row under the pointer lights", JSON.stringify(await lit()) === JSON.stringify([S2]), JSON.stringify(await lit()));
check("it looks like the selected row (same colours)", await ev(`(() => { const a = getComputedStyle(document.querySelector('${row(S1)}')), b = getComputedStyle(document.querySelector('${row(S2)}')); return a.backgroundColor === b.backgroundColor && a.borderTopColor === b.borderTopColor; })()`));
check("the thread does not say \"Drop to attach\"", !(await threadOver()));
// A real drag repeats dragover while the pointer rests; the light holds 1.2 s without one, and a
// screenshot on this shared Mac can take longer: keep the drag alive while it is taken.
const held = hold(x, y);
await shot("sidedrop-over.png");
await held.stop();
const [x4, y4] = await center(row(S4));
await cdp("Input.dispatchDragEvent", { type: "dragOver", x: x4, y: y4, data: DATA });
check("moving to another row moves the light", JSON.stringify(await lit()) === JSON.stringify([S4]));

// 2. The drop on S2: it opens with the file in its box, uploaded to it, nothing sent.
await cdp("Input.dispatchDragEvent", { type: "dragOver", x, y, data: DATA });
await cdp("Input.dispatchDragEvent", { type: "drop", x, y, data: DATA });
check("the dropped-on session opens", await until(`__fv.state.activeId === ${JSON.stringify(S2)}`));
check("the file is in its message box, uploaded", await until(`JSON.stringify(${tray}) === '["done"]'`), JSON.stringify(await ev(tray)));
const ups = await mockGet("/mock/uploads");
check("uploaded once, to that session", ups.length === ups0 + 1 && ups.at(-1).session_id === S2 && ups.at(-1).name === "row-drop.png", JSON.stringify(ups.at(-1)));
check("nothing sent", (await mockGet("/mock/sends")).length === sends0);
check("no row stays lit", (await lit()).length === 0);
check("its field shows its own draft (empty), not the text he left", (await ev(`document.getElementById('typeInput').value`)) === "");
check("the text he left is kept with voice test", (await ev(`__fv.drafts.get(${JSON.stringify(S1)})`)) === "half a thought for voice test");
await ev(`__fv.selectSession(${JSON.stringify(S1)}, { by: "row" }).then(() => true)`);
check("back at voice test: his text is in the field, and no file there", (await ev(`document.getElementById('typeInput').value`)) === "half a thought for voice test" && (await ev(`(${tray}).length`)) === 0);
await ev(`__fv.selectSession(${JSON.stringify(S2)}, { by: "row" }).then(() => true)`);
check("back at Sketch2CNC: the file still waits in its box", (await ev(`JSON.stringify(${tray})`)) === '["done"]');

// 3. A drop on the open session's own row: the file joins its box, it stays open.
const [xa, ya] = await center(row(S2));
await cdp("Input.dispatchDragEvent", { type: "dragEnter", x: xa, y: ya, data: DATA });
await cdp("Input.dispatchDragEvent", { type: "dragOver", x: xa, y: ya, data: DATA });
await cdp("Input.dispatchDragEvent", { type: "drop", x: xa, y: ya, data: DATA });
check("a drop on the open row adds a second file there", await until(`(${tray}).length === 2 && (${tray}).every((t) => t === 'done')`) && (await ev("__fv.state.activeId")) === S2);

// 4. Mirror on (the phone on S4), then a drop on S5: it is his choice here, the mirror goes off.
await fetch(`http://127.0.0.1:${PORT}/mock/phone-view`, { method: "POST", body: JSON.stringify({ device: "phone-1", session_id: S4, at: 1 }) });
await ev(`(document.getElementById('mirrorBtn').click(), true)`);
await until(`__fv.state.activeId === ${JSON.stringify(S4)}`);
const [x5, y5] = await center(row(S5));
await cdp("Input.dispatchDragEvent", { type: "dragEnter", x: x5, y: y5, data: DATA });
await cdp("Input.dispatchDragEvent", { type: "dragOver", x: x5, y: y5, data: DATA });
await cdp("Input.dispatchDragEvent", { type: "drop", x: x5, y: y5, data: DATA });
check("mirroring: a drop on another row opens it", await until(`__fv.state.activeId === ${JSON.stringify(S5)}`));
check("and turns the mirror off", (await ev(`document.getElementById('mirrorBtn').getAttribute('aria-pressed')`)) === "false");
await fetch(`http://127.0.0.1:${PORT}/mock/phone-view`, { method: "POST", body: "{}" });

// 5. A short window: the sidebar scrolls. Near its bottom edge during a drag it scrolls by itself.
await load(1280, 420);
const scrollable = await ev(`(() => { const r = document.getElementById('roster'); return r.scrollHeight > r.clientHeight + 40; })()`);
check("short window: the sidebar has more than it shows", scrollable);
const box = await ev(`(() => { const r = document.getElementById('roster').getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.bottom)]; })()`);
await ev(`(document.getElementById('roster').scrollTop = 0, true)`);
await cdp("Input.dispatchDragEvent", { type: "dragEnter", x: box[0], y: box[1] - 24, data: DATA });
await cdp("Input.dispatchDragEvent", { type: "dragOver", x: box[0], y: box[1] - 24, data: DATA });
await sleep(400);
// Read at once, in one go (no further dragover): the scroll and the row the scroll put under the pointer.
const after = await ev(`({ top: document.getElementById('roster').scrollTop, lit: [...document.querySelectorAll('.session.drop-over')].map((b) => b.dataset.sid),
  under: document.elementFromPoint(${box[0]}, ${box[1] - 24})?.closest('.session')?.dataset.sid || '' })`);
check("near the bottom edge it scrolls by itself", after.top > 40, `scrollTop ${after.top}`);
check("the row the scroll brought under the pointer is the lit one", after.lit.length === 1 && after.lit[0] === after.under, JSON.stringify(after));
// The wheel during the drag (Chrome's CDP drag; the Mac app's WebKit could not be driven here).
const mid = await ev(`(() => { const r = document.getElementById('roster').getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.top + r.height / 2)]; })()`);
await cdp("Input.dispatchDragEvent", { type: "dragOver", x: mid[0], y: mid[1], data: DATA });
const w0 = await ev(`document.getElementById('roster').scrollTop`);
await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: mid[0], y: mid[1], deltaX: 0, deltaY: -200 });
await sleep(400);
const w1 = await ev(`document.getElementById('roster').scrollTop`);
console.log(`info wheel during a CDP drag in headless Chrome: scrollTop ${w0} -> ${w1}${w1 !== w0 ? " (the wheel scrolls)" : " (no wheel scroll)"}`);
await cdp("Input.dispatchDragEvent", { type: "dragCancel", x: mid[0], y: mid[1], data: DATA });
await sleep(100);
check("a cancelled drag leaves nothing lit and nothing attached", await until(`document.querySelectorAll('.session.drop-over').length === 0`, 3000) && (await ev(`(${tray}).length`)) === 0);

ws.close();
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
