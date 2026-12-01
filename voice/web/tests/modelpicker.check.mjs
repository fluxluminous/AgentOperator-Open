// Headless check: the per-session model menu (controls sheet) is laid out from the bridge's
// GET /api/models: one row per family (newest version) with a check on the current model, an
// Effort row, and "More models" holding older versions, open when the session is on one.
// Needs Chrome and node 22 (global WebSocket); starts the mock server itself.
//   node web/tests/modelpicker.check.mjs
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
for (let i = 0; i < 100 && !(await ev(`typeof __fv !== 'undefined'`)); i++) await sleep(300); // a loaded Mac boots slowly

const ATLAS = "55555555-aaaa-4bbb-8ccc-000000000005"; // mock relay session on Opus 4.8 (an older model)
const OPER = "44444444-aaaa-4bbb-8ccc-000000000004";   // mock relay session on the default model
async function openSheet(sid) {
  await ev(`(__fv.selectSession(${JSON.stringify(sid)}), true)`); // the mock roster hides done sessions
  await sleep(1200);
  await ev(`document.getElementById('activeCtl').click()`);
  await sleep(800);
}
const rows = (sel) => ev(`[...document.querySelectorAll('${sel}')].map(b=>b.firstChild.firstChild.textContent+(b.classList.contains('on')?'*':''))`);

await openSheet(ATLAS);
if (process.env.SHOT) { // SHOT=/path/to.png saves what the sheet looks like
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(process.env.SHOT, Buffer.from(shot.result.data, "base64"));
}
const top = await rows("#ctlModels .ctl-list > .ctl-item:not(.ctl-more)");
check("one top row per family, newest, tier order", JSON.stringify(top) === JSON.stringify(["Fable 5.2", "Opus 5.5", "Sonnet 5.5", "Haiku 5.5"]), JSON.stringify(top));
check("a More models row follows the families", await ev(`!!document.querySelector('#ctlModels .ctl-list > .ctl-more')`));
check("Effort row sits right after the models", await ev(`document.getElementById('ctlModels').nextElementSibling.querySelector('.ctl-label').textContent === 'Effort'`));
check("submenu open because the session is on an older model", (await ev(`document.getElementById('ctlMoreModels').hidden`)) === false);
const sub = await rows("#ctlMoreModels .ctl-item");
check("submenu lists the older versions", sub.includes("Fable 5.1") && sub.includes("Haiku 4.5") && sub.length >= 8, JSON.stringify(sub));
check("current older model is checked inside the submenu", sub.filter((x) => x.endsWith("*")).join() === "Opus 4.8*", JSON.stringify(sub));
check("no top row checked", top.every((x) => !x.endsWith("*")));
check("check mark drawn", (await ev(`document.querySelector('#ctlMoreModels .ctl-item.on .ctl-check').textContent`)) === "\u2713");
check("More models row names the current older model", (await ev(`document.querySelector('#ctlModels .ctl-more').firstChild.textContent`)) === "More models \u00b7 Opus 4.8");
const off = await ev(`(() => { const b = document.querySelector('#ctlModels .ctl-item[data-model="claude-haiku-5-5"]'); return b && { off: b.classList.contains('off'), aria: b.getAttribute('aria-disabled'), note: b.querySelector('.ctl-note-inline')?.textContent }; })()`);
check("a model this session cannot use is dimmed with the reason", off?.off && off.aria === "true" && off.note === "Restart this session to use it", JSON.stringify(off));
const before = (await ev(`fetch('/mock/controls').then(r=>r.json())`)).length;
await ev(`document.querySelector('#ctlModels .ctl-item[data-model="claude-haiku-5-5"]').click()`);
await sleep(400);
check("tapping it sends nothing", (await ev(`fetch('/mock/controls').then(r=>r.json())`)).length === before);
const toastOff = await ev(`[...document.querySelectorAll('.toast')].map(t=>t.textContent).pop() || ''`);
check("and says why in one sentence", /^AtlasBot can't switch to Haiku 5\.5 until it restarts\.$/.test(toastOff) || / can't switch to Haiku 5\.5 until it restarts\.$/.test(toastOff), toastOff);
await ev(`document.querySelectorAll('.toast').forEach(t=>t.remove())`);
await ev(`document.querySelector('#ctlMoreModels .ctl-item[data-model="claude-sonnet-5"]').click()`);
await sleep(800);
const toastErr = await ev(`document.querySelector('#ctlSheet .ctl-status')?.textContent || ''`);
check("a refused switch reads as one plain sentence on the sheet, no POST line", / does not offer Sonnet 5\.$/.test(toastErr) && !/POST|failed \(/.test(toastErr) && !toastErr.startsWith("This session"), toastErr);

await ev(`document.querySelector('#ctlModels .ctl-item[data-model="claude-fable-5-2"]').click()`);
await sleep(800);
const ctl = await ev(`fetch('/mock/controls').then(r=>r.json())`);
const last = ctl[ctl.length - 1] || {};
check("tapping a family sends its model id as before (action model)", last.action === "model" && last.value === "claude-fable-5-2" && last.session_id === ATLAS, JSON.stringify(last));
check("sheet closes after the switch", !(await ev(`!!document.getElementById('ctlSheet')`)));

await sleep(2500); // the roster reloads two seconds after a switch
await openSheet(OPER);
check("default-model session: submenu starts closed", (await ev(`document.getElementById('ctlMoreModels').hidden`)) === true);
check("default-model session: More models row is plain", (await ev(`document.querySelector('#ctlModels .ctl-more').firstChild.textContent`)) === "More models");
check("default-model session: nothing dimmed", (await ev(`document.querySelectorAll('#ctlModels .ctl-item.off').length`)) === 0);
await ev(`document.querySelector('#ctlModels .ctl-more').click()`);
await sleep(200);
check("More models opens the submenu", (await ev(`document.getElementById('ctlMoreModels').hidden`)) === false);
await ev(`document.querySelector('#ctlMoreModels .ctl-item[data-model="claude-sonnet-4-6"]').click()`);
await sleep(800);
const ctl2 = await ev(`fetch('/mock/controls').then(r=>r.json())`);
check("a submenu model is sent by id", ctl2[ctl2.length - 1]?.value === "claude-sonnet-4-6", JSON.stringify(ctl2[ctl2.length - 1]));

// While a switch is under way (seconds on a loaded Mac) the sheet stays solid: the transcript
// must never show through it (opacity 0.5 on the whole sheet once read as "garbled").
// It says what it is doing, and a refusal stays on the sheet in plain words.
await sleep(2500);
await cdp("Emulation.setDeviceMetricsOverride", { width: 430, height: 932, deviceScaleFactor: 2, mobile: true });
await sleep(300);
await ev(`(() => {
  const real = window.__realFetch || (window.__realFetch = window.fetch.bind(window));
  window.__hold = null;
  window.fetch = (u, init = {}) => /\\/control$/.test(String(u)) && window.__holdNext
    ? new Promise((res) => (window.__hold = (status, body) => res(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }))))
    : real(u, init);
  window.__holdNext = true;
  return true;
})()`);
await openSheet(OPER);
check("switching: the sheet is open on a model it is not on", await ev(`!!document.querySelector('#ctlModels .ctl-item[data-model="claude-sonnet-5-5"]:not(.on)')`),
  await ev(`JSON.stringify({ sheet: !!document.getElementById('ctlSheet'), items: [...document.querySelectorAll('#ctlModels .ctl-item')].map(b => b.dataset.model + (b.classList.contains('on') ? '*' : '')) })`));
await ev(`document.getElementById('ctlModels').scrollIntoView({ block: "end" })`);
await ev(`document.querySelector('#ctlModels .ctl-item[data-model="claude-sonnet-5-5"]').click()`);
await sleep(400);
const SHOTS = process.env.SHOTS || "";
const save = async (name) => {
  if (!SHOTS) return;
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, name), Buffer.from(s.result.data, "base64"));
};
await save("sheet-switching.png");
const solid = await ev(`(() => { for (let e = document.getElementById('ctlSheet'); e; e = e.parentElement) if (getComputedStyle(e).opacity !== '1') return false;
  const bg = getComputedStyle(document.getElementById('ctlSheet')).backgroundColor; return !/rgba\\(.*, 0(\\.\\d+)?\\)$/.test(bg) && bg !== 'transparent'; })()`);
check("switching: the sheet stays solid (nothing shows through it)", solid);
check("switching: it says what it is doing", /^Switching to Sonnet 5\.5/.test(await ev(`document.querySelector('#ctlSheet .ctl-status')?.textContent || ''`)),
  await ev(`document.querySelector('#ctlSheet .ctl-status')?.textContent || 'no status'`));
check("switching: Done still closes it", await ev(`getComputedStyle(document.querySelector('#ctlSheet .ctl-close')).pointerEvents !== 'none'`));
await ev(`(__hold(400, { detail: "could not confirm the change" }), true)`);
await sleep(400);
check("a failed switch stays on the sheet, in plain words", /could not confirm the change/i.test(await ev(`document.querySelector('#ctlSheet .ctl-status')?.textContent || ''`))
  && await ev(`!document.getElementById('ctlSheet').classList.contains('busy')`), await ev(`document.querySelector('#ctlSheet .ctl-status')?.textContent || 'no sheet'`));
await save("sheet-failed.png");
await ev(`(window.__holdNext = false, true)`);
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
