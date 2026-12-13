// Headless check: compact Sessions list rows (V-159; Casey, Dec 9, 2026, about 7:35 PM: [the owner's words, omitted]
//
// ).
// No folder, model or context on any row; the name alone on its line, state, age, Mac and chip on
// the one under it; what needs him (the red dot, the need line, bolts) stays; rows are short but
// never under the tap size; nothing runs under the "..." button; a pinned row keeps its number
// below "..."; the "..." sheet still shows the folder, context and model. Phone (390) and wide (1280).
// Needs Chrome and node 22 (global WebSocket); starts the mock server itself.
//   node web/tests/compactrows.check.mjs     (ROWS_SHOT=/path.png saves -phone and -wide screenshots)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileSync } from "node:fs";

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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("rows")}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=1280,900", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => { mock.kill(); chrome.kill(); });

let wsUrl = null;
for (let i = 0; i < 50 && !wsUrl; i++) {
  try { wsUrl = (await (await fetch(`http://127.0.0.1:${DBG}/json`)).json()).find((t) => t.type === "page")?.webSocketDebuggerUrl; } catch {}
  if (!wsUrl) await sleep(200);
}
const ws = new WebSocket(wsUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) pending.get(d.id)(d); };
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};

const rows = () => ev(`[...document.querySelectorAll('#sessionList li')].filter((li) => li.querySelector(':scope > button.session')).map((li) => {
  const b = li.querySelector(':scope > button.session');
  const r = li.getBoundingClientRect(), br = b.getBoundingClientRect();
  const more = li.querySelector(':scope > .s-more').getBoundingClientRect();
  const grip = li.querySelector(':scope > .s-grip')?.getBoundingClientRect();
  const meta = b.querySelector(':scope > .s-meta');
  const metaRight = meta ? Math.max(0, ...[...meta.querySelectorAll('*')].map((k) => k.getBoundingClientRect()).filter((x) => x.width).map((x) => x.right)) : 0;
  return {
    name: b.querySelector('.s-name').textContent, text: b.textContent, h: Math.round(br.height), pinned: li.classList.contains('pin-li'),
    lines: [...b.children].map((c) => c.className.split(' ')[0]),
    old: Boolean(b.querySelector('.s-cwd, .s-model, .s-ctx')),
    tagInTop: Boolean(b.querySelector('.s-top .machine-tag, .s-top .badge')), tagInMeta: Boolean(meta?.querySelector('.machine-tag, .badge')),
    metaClear: !meta || metaRight <= more.left + 1,
    grip: grip ? { inRow: grip.bottom <= br.bottom + 1, belowMore: grip.top >= more.bottom - 1, h: Math.round(grip.height) } : null,
    dot: b.querySelector('.state-dot')?.dataset.state, need: b.querySelector('.s-need')?.textContent || "",
    chips: [...b.querySelectorAll('.badge')].map((c) => c.textContent),
  };
})`);

// A relay with nothing to say (no state, no Mac, no age): the usual case, so no "relay" chip and
// one line (Casey, Dec 9, about 8:55 PM, on dropping [the owner's words, omitted] from the rows: [the owner's words, omitted]).
await fetch(`${BASE}/mock/session`, { method: "POST", body: JSON.stringify({ session_id: "66666666-aaaa-4bbb-8ccc-000000000006",
  name: "QuietRelay", cwd: "/Users/sam/code/QuietRelay", live: true, owner: null, mode: "relay", attachable: true, pane: "%7" }) });
await cdp("Page.enable");
for (const [w, h, mobile, tag] of [[390, 844, true, "phone"], [1280, 900, false, "wide"]]) {
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 2, mobile });
  await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
  await sleep(2500);
  if (mobile) (await ev(`document.body.classList.add('roster-open')`), await sleep(400));
  const R = await rows();
  const by = Object.fromEntries(R.map((r) => [r.name, r]));
  check(`${tag}: the mock's rows are drawn`, R.length >= 5 && by.FitBot && by.Sketch2CNC && by["voice test"], JSON.stringify(R.map((r) => r.name)));
  check(`${tag}: no folder, model or context line on any row`, R.every((r) => !r.old), JSON.stringify(R.filter((r) => r.old).map((r) => r.name)));
  check(`${tag}: no folder, model or context text on any row`, R.every((r) => !/code\/|\.agentoperator|scratch\/|Sonnet|Opus|Haiku|ctx /.test(r.text)), JSON.stringify(R.map((r) => r.text)));
  check(`${tag}: the Mac and its chip sit on the line under the name, not beside it`, R.every((r) => !r.tagInTop) && by.FitBot.tagInMeta, JSON.stringify(R.map((r) => [r.name, r.lines])));
  check(`${tag}: the name has its line; state and age under it`, by.FitBot.lines.join() === "s-top,s-meta" && /done/.test(by.FitBot.text), JSON.stringify(by.FitBot));
  check(`${tag}: an idle row with nothing to say is one line`, by["voice test"].lines.join() === "s-top", JSON.stringify(by["voice test"]));
  check(`${tag}: no row shows a "relay" chip; the exceptions keep theirs ("terminal")`, R.every((r) => !r.chips.includes("relay")) && by.DeskBot?.chips.includes("terminal"), JSON.stringify(R.map((r) => [r.name, r.chips])));
  check(`${tag}: an idle relay with nothing to say is one line`, by.QuietRelay?.lines.join() === "s-top", JSON.stringify(by.QuietRelay));
  check(`${tag}: what needs him stays (the red dot and the need line, under the state)`, by.Sketch2CNC.dot === "blocked" && by.Sketch2CNC.need.startsWith("Pay the") && by.Sketch2CNC.lines.join() === "s-top,s-meta,s-need", JSON.stringify(by.Sketch2CNC));
  check(`${tag}: every row at least the tap size (48 px)`, R.every((r) => r.h >= 48), JSON.stringify(R.map((r) => [r.name, r.h])));
  check(`${tag}: a two-line row is short (66 px or less; was 97)`, by.FitBot.h <= 66, String(by.FitBot.h));
  check(`${tag}: a one-line row is the tap size (was 96)`, by["voice test"].h <= 50, String(by["voice test"].h));
  check(`${tag}: no state, Mac or chip text runs under the "..." button`, R.every((r) => r.metaClear), JSON.stringify(R.map((r) => [r.name, r.metaClear])));
  const pinned = R.filter((r) => r.pinned);
  check(`${tag}: a pinned row keeps its number under "...", inside the row, a thumb's height`, pinned.length >= 1 && pinned.every((r) => r.grip?.inRow && r.grip.belowMore && r.grip.h >= 30), JSON.stringify(pinned));
  check(`${tag}: a pinned row stays compact (84 px or less; was 121)`, pinned.every((r) => r.h <= 84), JSON.stringify(pinned.map((r) => r.h)));
  if (process.env.ROWS_SHOT) {
    const s = await cdp("Page.captureScreenshot", { format: "png" });
    writeFileSync(process.env.ROWS_SHOT.replace(/\.png$/, `-${tag}.png`), Buffer.from(s.result.data, "base64"));
  }
}

// The details stay reachable: the "..." sheet names the model in its title and shows the folder and context.
await ev(`[...document.querySelectorAll('#sessionList li')].find((li) => li.querySelector('.s-name')?.textContent === 'FitBot').querySelector('.s-more').click()`);
await sleep(300);
const sheet = await ev(`({ title: document.querySelector('#ctlSheet .ctl-title')?.textContent || '', details: document.getElementById('ctlDetails')?.textContent || '' })`);
check("the sheet's title names the model", /Opus/.test(sheet.title), JSON.stringify(sheet));
check("the sheet shows the full folder and the context", sheet.details.includes("/code/FitBot") && /ctx \S+ \(\d+%\)/.test(sheet.details), JSON.stringify(sheet));
check("the sheet says a relay runs in a terminal (its row has no chip)", sheet.details.startsWith("Runs in a terminal"), JSON.stringify(sheet));
await ev(`document.getElementById('ctlScrim')?.click()`);
await sleep(200);
await ev(`[...document.querySelectorAll('#sessionList li')].find((li) => li.querySelector('.s-name')?.textContent === 'QuietRelay').querySelector('.s-more').click()`);
await sleep(300);
const quiet = await ev(`({ details: document.getElementById('ctlDetails')?.textContent || '', sel: getComputedStyle(document.getElementById('ctlDetails')).userSelect })`);
check("the sheet names its tmux pane, selectable", quiet.details.startsWith("Runs in a terminal (tmux %7)") && quiet.sel === "text", JSON.stringify(quiet));
await ev(`document.getElementById('ctlScrim')?.click()`);

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
