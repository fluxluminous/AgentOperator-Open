// Headless check: the conversation holds the conversation (W23 W24 W25 W32 I26).
// - momentary confirmations (cancelled, voice-command results) show in the status pill for
//   about 2 s and never enter the transcript;
// - "Compacting context..." becomes the compaction row in place;
// - tool events make one activity line, updated in place, gone at the end of the turn, and
//   no reply bubble exists before the reply has words;
// - every bubble carries its time; no "typed" tag.
// Needs Chrome and node 22; starts the mock server itself. Muted, no microphone.
//   node web/tests/chatter.check.mjs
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "chatter-"))}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await sleep(2500);
const ATLAS = "55555555-aaaa-4bbb-8ccc-000000000005";
await ev(`(__fv.selectSession(${JSON.stringify(ATLAS)}), true)`);
await sleep(1500);
await ev("__fv.state.stream.notifySend = () => {}; window.__fvNoVad = true; true");

const lines = () => ev(`[...document.querySelectorAll('#transcript .line')].map(e => e.textContent)`);
const flashNow = () => ev(`(() => { const f = document.getElementById('statusFlash'); return f.hidden ? null : f.textContent; })()`);

// 1. Momentary confirmations: the pill, not the transcript.
const before = await lines();
await ev(`document.getElementById('cancelBtn').click(), true`);
const f1 = await flashNow();
check("cancel: 'Cancelled' in the pill", f1 === "Cancelled", f1);
const pillWord = await ev(`getComputedStyle(document.getElementById('statusText')).display`);
check("the state word steps aside while it shows", pillWord === "none", pillWord);
await ev(`__fv.handleText("Hey Command, speak faster"), true`);
await sleep(300);
const f2 = await flashNow();
check("a voice command's result in the pill", /^Speed /.test(f2 || ""), f2);
await ev(`__fv.handleText("Hey Command, mute"), true`);
await sleep(200);
check("muted (mic and voice) in the pill", (await flashNow()) === "Muted: mic and voice off");
await ev(`__fv.handleText("Hey Command, unmute"), true`);
await sleep(2400);
check("the pill goes back by itself in about 2 s", (await flashNow()) === null && (await ev(`getComputedStyle(document.getElementById('statusText')).display`)) !== "none");
const after = await lines();
check("none of them entered the transcript", JSON.stringify(after) === JSON.stringify(before), JSON.stringify(after));

// 2. Compaction: in progress, then finished in place.
await ev(`__fv.runControl(${JSON.stringify(ATLAS)}, "compact")`);
await sleep(300);
const ing = await ev(`(() => { const l = document.querySelector('#transcript .line[data-key="compact"]'); return l ? [l.textContent, [...l.parentNode.children].indexOf(l)] : null; })()`);
check("'Compacting context...' while it runs", ing?.[0] === "Compacting context...", JSON.stringify(ing));
await ev(`(__fv.state.stream.onEvent({ type: "compaction", text: "This session is being continued from a previous conversation. Live.", ts: Date.now(), pre_tokens: 120000, post_tokens: 18000 }), true)`);
await sleep(200);
const done = await ev(`(() => { const n = [...document.querySelectorAll('#transcript .compact-note')].pop(); return n ? [n.textContent, [...n.parentNode.children].indexOf(n)] : null; })()`);
check("it becomes the compaction row in the same place", /^Context compacted/.test(done?.[0] || "") && done?.[1] === ing?.[1], JSON.stringify(done));
check("no 'Compacting' left behind", !(await lines()).some((t) => /Compacting/.test(t)));

// 3. A long turn: six tools, then the reply.
await ev(`(() => { const i = document.getElementById('typeInput'); i.value = 'do a long task'; document.getElementById('typeForm').requestSubmit(); return true; })()`);
await sleep(400);
await ev(`(__fv.state.stream.onEvent({ type: "turn_start", turn_id: "c1" }), true)`);
check("no reply bubble at turn start", (await ev(`document.querySelectorAll('#transcript .msg.live').length`)) === 0);
for (const n of ["Bash", "Read", "Grep", "Edit", "Bash", "mcp__x__y"]) await ev(`(__fv.state.stream.onEvent({ type: "tool", turn_id: "c1", name: ${JSON.stringify(n)} }), true)`);
const act = await ev(`[...document.querySelectorAll('#transcript .line.activity')].map(e => e.textContent)`);
check("six tools make one activity line", act.length === 1, JSON.stringify(act));
check("it says the latest in plain words with the count", act[0] === "Working · 6 steps", act[0]);
check("no raw 'tool:' lines", !(await lines()).some((t) => /^tool:/.test(t)));
check("still no empty bubble", (await ev(`document.querySelectorAll('#transcript .msg.live').length`)) === 0);
await ev(`(__fv.state.stream.onEvent({ type: "tool", turn_id: "c1", name: "Bash" }), true)`);
check("updated in place", (await ev(`document.querySelector('#transcript .line.activity').textContent`)) === "Working: running a command · 7 steps");
await ev(`(() => { const s = __fv.state.stream; s.onEvent({ type: "delta", turn_id: "c1", text: "Done with it." }); return true; })()`);
const order = await ev(`(() => { const b = document.querySelector('#transcript .msg.live'), a = document.querySelector('#transcript .line.activity'); return b && a ? Boolean(b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING) : null; })()`);
check("the reply bubble comes with its words, above the activity line", order === true, String(order));
await ev(`(__fv.state.stream.onEvent({ type: "turn_end", turn_id: "c1", text: "Done with it." }), true)`);
await sleep(200);
check("the activity line goes at turn end", (await ev(`document.querySelectorAll('#transcript .line.activity').length`)) === 0);
await ev(`(__fv.state.stream.onEvent({ type: "turn_start", turn_id: "c2" }), __fv.state.stream.onEvent({ type: "turn_end", turn_id: "c2" }), true)`);
check("a turn with no words leaves nothing", (await ev(`[...document.querySelectorAll('#transcript .msg.assistant')].filter(e => !e.textContent.trim()).length`)) === 0);

// 4. Times and tags.
const noTime = await ev(`[...document.querySelectorAll('#transcript .msg.user, #transcript .msg.assistant')].filter(e => !e.querySelector(':scope > .ts')).map(e => e.textContent.slice(0, 30))`);
check("every bubble carries its time (history, his, live)", noTime.length === 0, JSON.stringify(noTime));
check("no 'typed' tag", (await ev(`[...document.querySelectorAll('#transcript .who')].some(w => /typed/.test(w.textContent))`)) === false);
const copied = await ev(`(() => { const b = [...document.querySelectorAll('#transcript .msg.assistant')].pop(); return b.dataset.text; })()`);
check("the time is not part of the reply's text", copied === "Done with it.", copied);

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
