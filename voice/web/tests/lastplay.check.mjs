// Headless check: the newest agent reply always has its play button once it has words
// (the newest agent message often lacked its play button). The button used to come only at turn_end, so a
// reply whose turn was still running (the agent writes, then works on: tools, "Working"), a
// reply restored mid-turn after a switch or reconnect (turn_open), and a background or terminal
// turn still being followed all showed their newest words with no button, and a turn_end that
// never came (a missed one, an interrupted follower turn) left it so for good.
// Needs Chrome and node 22; starts the mock server itself. Muted, no microphone.
//   node web/tests/lastplay.check.mjs
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync } from "node:fs";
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
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const PROFILE = mkdtempSync(join(tmpdir(), "lastplay-"));
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${PROFILE}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); try { rmSync(PROFILE, { recursive: true, force: true }); } catch {} };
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
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await sleep(2500);
const ATLAS = "55555555-aaaa-4bbb-8ccc-000000000005";
await ev(`(__fv.selectSession(${JSON.stringify(ATLAS)}), true)`);
await sleep(1500);
await ev("__fv.state.stream.notifySend = () => {}; window.__fvNoVad = true; true");

const on = (e) => ev(`(__fv.state.stream.onEvent(${JSON.stringify(e)}), true)`);
const send = (t) => ev(`(() => { const i = document.getElementById('typeInput'); i.value = ${JSON.stringify(t)}; document.getElementById('typeForm').requestSubmit(); return true; })()`);
// The newest agent reply with words: its turn, whether it is live, its play buttons, its words.
const newest = () => ev(`(() => {
  const all = [...document.querySelectorAll('#transcript .msg.assistant')].filter((b) => b.textContent.trim());
  const b = all[all.length - 1];
  if (!b) return null;
  const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const btns = [...b.querySelectorAll(':scope > .replay-rail > .replay-btn')];
  return { turn: b.dataset.turnId || null, live: b.classList.contains('live'), buttons: btns.length, shown: btns.some(vis) };
})()`);
const has = async (name, turn) => {
  const n = await newest();
  check(name, n && n.turn === turn && n.buttons === 1 && n.shown, JSON.stringify(n));
  return n;
};

// 1. The user's turn, still working: words, then a tool. No turn_end yet.
await send("check the logs");
await sleep(300);
await on({ type: "turn_start", turn_id: "w1" });
await on({ type: "delta", turn_id: "w1", text: "Looking at the logs now." });
await on({ type: "sentence", turn_id: "w1", index: 0, text: "Looking at the logs now." });
await on({ type: "tool", turn_id: "w1", name: "Bash" });
await sleep(250);
await has("a reply whose turn still runs has its play button", "w1");
// More words stream in: still one button, and the bubble's words are all of them (not frozen).
await on({ type: "delta", turn_id: "w1", text: " Found two errors." });
await sleep(150);
const words = await ev(`(() => { const b = document.querySelector('#transcript .msg.assistant[data-turn-id="w1"]'); return [b.querySelectorAll('.replay-btn').length, b.dataset.text ?? null, (() => { const c = b.cloneNode(true); c.querySelectorAll('.who, .src-tag, .replay-rail, .ts').forEach((x) => x.remove()); return c.textContent.trim(); })()]; })()`);
check("more words: one button, the text and play text grow", words[0] === 1 && words[1] === "Looking at the logs now. Found two errors." && words[2] === "Looking at the logs now. Found two errors.", JSON.stringify(words));
await on({ type: "turn_end", turn_id: "w1", text: "Looking at the logs now. Found two errors." });
await sleep(250);
const done = await has("at turn_end: still exactly one play button", "w1");
const txt = await ev(`document.querySelector('#transcript .msg.assistant[data-turn-id="w1"]').dataset.text`);
check("at turn_end: its play text is the whole reply", txt === "Looking at the logs now. Found two errors.", JSON.stringify(txt));

// 2. Back in a session whose turn still runs (a switch, a reload, a reconnect): turn_open.
await send("and the build");
await sleep(300);
await on({ type: "turn_open", turn_id: "o1", text: "Started the build. It takes a minute.", tools: ["Bash"], status: "thinking" });
await sleep(250);
await has("a reply restored mid-turn (turn_open) has its play button", "o1");
// The same turn reconnects again with more words (rewritten from scratch): the button stays.
await on({ type: "turn_open", turn_id: "o1", text: "Started the build again. It takes a minute.", tools: [], status: "thinking" });
await sleep(250);
await has("rewritten by a later turn_open: still its play button", "o1");
await on({ type: "turn_end", turn_id: "o1", text: "Started the build again. It takes a minute." });
await sleep(250);
await has("turn_open then turn_end: one play button", "o1");

// 3. A turn the user did not start (terminal or background), still being followed: no turn_end yet.
await on({ type: "turn_start", turn_id: "x1", external: true, source: "terminal" });
await on({ type: "delta", turn_id: "x1", external: true, text: "Deploy finished on all three Macs." });
await sleep(250);
await has("a followed terminal turn still running has its play button", "x1");
await on({ type: "turn_end", turn_id: "x1", external: true, text: "Deploy finished on all three Macs." });
await sleep(250);
await has("the followed turn ended: one play button", "x1");

// 4. The play button of a reply still being written reads it.
await send("one more");
await sleep(300);
await on({ type: "turn_start", turn_id: "p1" });
await on({ type: "delta", turn_id: "p1", text: "Working on it. Two files left." });
await on({ type: "tool", turn_id: "p1", name: "Edit" });
await sleep(250);
const played = await ev(`(() => { const b = document.querySelector('#transcript .msg.assistant[data-turn-id="p1"]'); const p = b?.querySelector('.replay-btn'); if (!p) return 'no play button'; p.click(); return __fv.state.replay ? __fv.state.replay.group.length + ':' + (__fv.state.replay.group[0] === b) : 'no replay'; })()`);
check("tapping it reads that reply", played === "1:true", played);
await on({ type: "turn_end", turn_id: "p1", text: "Working on it. Two files left." });
await sleep(200);

// 5. Markdown in a reply still being written (it once showed as raw markdown while its first
// sentence was spoken): bold, lists and tables drawn as the finished card
// draws them, while it streams, while a sentence of it is lit, and after it ends.
const md = (turn) => ev(`(() => {
  const b = document.querySelector('#transcript .msg.assistant[data-turn-id="${turn}"]');
  if (!b) return null;
  const c = b.cloneNode(true); c.querySelectorAll('.who, .src-tag, .replay-rail, .ts').forEach((x) => x.remove());
  return { body: !!b.querySelector(':scope > .md-body'), strong: b.querySelectorAll('strong').length, li: b.querySelectorAll('li').length,
    td: b.querySelectorAll('td').length, raw: /\\*\\*|^\\s*- /m.test(c.innerText), buttons: b.querySelectorAll('.replay-btn').length,
    lit: [...b.querySelectorAll('mark.speaking')].map((m) => m.textContent).join(''), text: b.dataset.text ?? null };
})()`);
await ev("__fv.queue.flush(); true");
await send("which trail maps");
await sleep(300);
const MD1 = "Nine trail maps are scanned. ";
const MD2 = "**By region**\n- **North:** the ridge loops.\n- **River:** the flat walks along the bank.\n";
const MD3 = "\n| Map | Kind |\n| --- | --- |\n| River loop | easy |\n";
await on({ type: "turn_start", turn_id: "m1" });
await on({ type: "delta", turn_id: "m1", text: MD1 });
await on({ type: "sentence", turn_id: "m1", index: 0, text: "Nine trail maps are scanned." });
await on({ type: "delta", turn_id: "m1", text: MD2 });
await on({ type: "tool", turn_id: "m1", name: "Bash" });
let m = await md("m1");
check("streaming: bold and list drawn, no raw ** or - lines", m && m.body && m.strong >= 2 && m.li === 2 && !m.raw, JSON.stringify(m));
check("streaming: its play text is the source, its play button there", m && m.text === MD1 + MD2 && m.buttons === 1, JSON.stringify(m));
for (let i = 0; i < 60 && !(await md("m1"))?.lit; i++) await sleep(100);
m = await md("m1");
check("its sentence lit while spoken, the rest still drawn", m && m.lit === "Nine trail maps are scanned." && m.strong >= 2 && !m.raw, JSON.stringify(m));
await on({ type: "delta", turn_id: "m1", text: MD3 });
m = await md("m1");
check("more words (a table): drawn, the lit sentence kept", m && m.td === 2 && !m.raw && (m.lit === "Nine trail maps are scanned." || m.lit === ""), JSON.stringify(m));
await on({ type: "turn_end", turn_id: "m1", text: MD1 + MD2 + MD3 });
await sleep(250);
m = await md("m1");
check("ended: drawn, one play button, its play text whole", m && m.body && m.td === 2 && m.li === 2 && !m.raw && m.buttons === 1 && m.text === MD1 + MD2 + MD3, JSON.stringify(m));
// Back in a session mid-turn with markdown so far (turn_open).
await ev("__fv.queue.flush(); true");
await on({ type: "turn_open", turn_id: "m2", text: "Two left.\n\n- **Ridge:** the north trail.\n", tools: [], status: "thinking" });
await sleep(200);
m = await md("m2");
check("turn_open with markdown: drawn, with its play button", m && m.body && m.strong === 1 && m.li === 1 && !m.raw && m.buttons === 1, JSON.stringify(m));
await on({ type: "turn_end", turn_id: "m2", text: "Two left.\n\n- **Ridge:** the north trail.\n" });
await sleep(150);

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
