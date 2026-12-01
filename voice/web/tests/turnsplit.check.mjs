// Headless check: a reply still running when the user sends a message goes on BELOW that message
// (turnsplit.js). The defect: a send while a long turn ran left the rest of that
// reply growing the bubble above the message, so one bubble became a stack of replies.
// Now: the reply so far stays above, finished; its later words (and its activity line) come
// in a new bubble of the same turn under the user's message; turn_end fills in only the rest; no
// words are shown twice and each sentence is queued for speech once.
// Needs Chrome and node 22; starts the mock server itself. Muted, no microphone.
//   node web/tests/turnsplit.check.mjs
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const PROFILE = mkdtempSync(join(tmpdir(), "turnsplit-"));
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

// The conversation as the user sees it: the user's bubbles, turn s1's bubbles and the activity line, in order.
const order = (turn) => ev(`[...document.querySelectorAll('#transcript .msg.user, #transcript .msg.assistant[data-turn-id="${turn}"], #transcript .line.activity')]
  .map((e) => e.classList.contains("activity") ? "activity"
    : e.classList.contains("user") ? "you"
    : "reply:" + (e.dataset.text ?? [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("")).trim())`);
const send = (t) => ev(`(() => { const i = document.getElementById('typeInput'); i.value = ${JSON.stringify(t)}; document.getElementById('typeForm').requestSubmit(); return true; })()`);
const on = (e) => ev(`(__fv.state.stream.onEvent(${JSON.stringify(e)}), true)`);
const spokenBefore = await ev(`(__fv.state.recentSpoken || []).length`);
const tail = (a, n) => JSON.stringify(a.slice(-n));

await send("check the new arrivals");
await sleep(400);
await on({ type: "turn_start", turn_id: "s1" });
await on({ type: "delta", turn_id: "s1", text: "Checking the new arrivals." });
await on({ type: "sentence", turn_id: "s1", index: 0, text: "Checking the new arrivals." });
await on({ type: "tool", turn_id: "s1", name: "Bash" });
await sleep(200);
let o = await order("s1");
check("before he sends: his message, the reply, its activity line", tail(o, 3) === JSON.stringify(["you", "reply:Checking the new arrivals.", "activity"]), JSON.stringify(o));

await send("and a second thing");
await sleep(400);
await on({ type: "delta", turn_id: "s1", text: "\n\n" });
await on({ type: "delta", turn_id: "s1", text: "Shelf 2 holds 5 new arrivals." });
await on({ type: "sentence", turn_id: "s1", index: 1, text: "Shelf 2 holds 5 new arrivals." });
await on({ type: "tool", turn_id: "s1", name: "Bash" });
await sleep(200);
o = await order("s1");
check("his message, then the reply's later words under it, then the activity line",
  tail(o, 5) === JSON.stringify(["you", "reply:Checking the new arrivals.", "you", "reply:Shelf 2 holds 5 new arrivals.", "activity"]), JSON.stringify(o));
const live = await ev(`[...document.querySelectorAll('#transcript .msg.assistant[data-turn-id="s1"]')].map((b) => b.classList.contains("live"))`);
check("two bubbles of the turn: the first finished, the newest live", JSON.stringify(live) === "[false,true]", JSON.stringify(live));

await on({ type: "turn_end", turn_id: "s1", text: "Checking the new arrivals.\n\nShelf 2 holds 5 new arrivals." });
await sleep(300);
o = await order("s1");
check("turn_end fills in only the rest, no words twice, activity gone",
  tail(o, 4) === JSON.stringify(["you", "reply:Checking the new arrivals.", "you", "reply:Shelf 2 holds 5 new arrivals."]), JSON.stringify(o));
const texts = await ev(`[...document.querySelectorAll('#transcript .msg.assistant[data-turn-id="s1"]')].map((e) => e.dataset.text)`);
check("each bubble's play text is its own part", JSON.stringify(texts) === JSON.stringify(["Checking the new arrivals.", "Shelf 2 holds 5 new arrivals."]), JSON.stringify(texts));
const spoken = await ev(`(__fv.state.recentSpoken || []).slice(${spokenBefore}).map((r) => r.text)`);
check("each sentence queued for speech once", JSON.stringify(spoken) === JSON.stringify(["Checking the new arrivals.", "Shelf 2 holds 5 new arrivals."]), JSON.stringify(spoken));

// A turn with no new words after the user's message stays one bubble.
await send("third");
await sleep(300);
await on({ type: "turn_start", turn_id: "s2" });
await on({ type: "delta", turn_id: "s2", text: "One block." });
await send("fourth");
await sleep(300);
await on({ type: "turn_end", turn_id: "s2", text: "One block." });
await sleep(200);
const s2 = await ev(`[...document.querySelectorAll('#transcript .msg.assistant[data-turn-id="s2"]')].map((e) => e.dataset.text)`);
check("no new words after his message: one bubble, unchanged", JSON.stringify(s2) === JSON.stringify(["One block."]), JSON.stringify(s2));

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
