// Headless check: the quick acknowledgement is shown in the transcript as it is spoken (Casey, Dec 6
// about 2:40 AM: "it's annoying that you don't actually see the text for the fast spoken text that
// should be in the transcript"). The real app.js, mock bridge, phone 390 px. A spoken line: its own
// bubble in the quieter reply look, the reading highlight on it while it plays, never unread or
// unheard; the agent's first line then comes in its own bubble, untouched. A line the page does not
// say shows nothing. SHOTS=dir saves the 390 px screenshot.
//   node web/tests/fastack.check.mjs   (needs Chrome and node 22)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { rmSync, writeFileSync } from "node:fs";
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

setTimeout(() => { console.log(`FAIL timed out (${fails} failed before)`); process.exit(2); }, 300000); // never hang
const profile = checkTemp("fa");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
  "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch {} }, 0);
};
process.on("exit", () => { mock.kill(); chrome.kill(); try { rmSync(profile, { recursive: true, force: true }); } catch {} });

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
const errors = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) pending.get(d.id)(d);
  if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails?.exception?.description || d.params.exceptionDetails?.text);
};
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 600));
  return r.result?.result?.value;
};
const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(30)) if (await ev(expr)) return true;
  return false;
};
const shot = async (name) => {
  if (!process.env.SHOTS) return;
  const s = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 390, height: 844, scale: 1 } });
  writeFileSync(join(process.env.SHOTS, `${name}.png`), Buffer.from(s.result.data, "base64"));
};

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0 });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
const A = await ev("__fv.state.sessions.find((s) => s.attachable !== false && s.mode !== 'relay')?.session_id || __fv.state.sessions[0].session_id");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
check("a session is open", await waitFor("!!__fv.state.activeId && !!__fv.state.stream", 8000));
await sleep(1500);
await ev("(__fv.queue.flush(), __fv.state.quiet = false, __fv.state.talkMuted = false, true)");

const stream = (o) => ev(`(__fv.onStreamEvent(${JSON.stringify(o)}, __fv.state.stream), true)`);
const logs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const ackEls = () => ev(`[...document.querySelectorAll('#transcript .msg.assistant[data-fast-ack="1"]')].map((b) => ({ text: b.textContent, quiet: b.classList.contains("quiet"), unread: b.classList.contains("unplayed"), unheard: b.classList.contains("unheard"), turn: b.dataset.fastAckFor }))`);
const LINE = "On it, checking the via sizes.";

// 1) His message, then the quick line released by the bridge: shown and spoken, highlighted while it plays.
await ev(`(__fv.addMessage("user", "can you check the via sizes against the FABCO limits", Date.now()), true)`);
await stream({ type: "turn_start", turn_id: "fa-1" });
await stream({ type: "fast_ack", text: LINE, for_turn: "fa-1", ms: 1520, floor_ms: 1500, ready_ms: 900 });
const shown = await ackEls();
check("1: shown at once as its own bubble", shown.length === 1 && shown[0].text.includes(LINE) && shown[0].turn === "fa-1", JSON.stringify(shown));
check("1: in the quieter reply look, never unread or unheard", shown[0]?.quiet && !shown[0].unread && !shown[0].unheard, JSON.stringify(shown));
check("1: logged fast-ack-shown with the turn", (await logs("fast-ack-shown")).some((e) => e.turn === "fa-1"));
check("1: logged fast-ack spoken with the floor", (await logs("fast-ack")).some((e) => e.turn === "fa-1" && e.why === "spoken" && e.floor_ms === 1500 && e.ready_ms === 900));
const lit = await waitFor(`!!document.querySelector('#transcript .msg.assistant[data-fast-ack="1"] mark')`, 10000);
check("1: the reading highlight follows it while spoken", lit);
await shot("fast-ack-shown-390");
await waitFor("!__fv.queue.isActive", 15000);
await sleep(300);

// 2) The agent's real first line arrives: its own bubble, untouched, the quick line still above it.
await stream({ type: "delta", turn_id: "fa-1", text: "The via sizes pass. Two are at the limit." });
await stream({ type: "turn_end", turn_id: "fa-1", text: "The via sizes pass. Two are at the limit." });
await sleep(500);
const order = await ev(`[...document.querySelectorAll('#transcript .msg')].slice(-3).map((b) => (b.dataset.fastAck ? "ack" : b.classList.contains("user") ? "you" : b.dataset.turnId === "fa-1" ? "reply" : "other"))`);
check("2: his message, the quick line, then the agent's reply", JSON.stringify(order) === JSON.stringify(["you", "ack", "reply"]), JSON.stringify(order));
const reply = await ev(`(() => { const b = document.querySelector('#transcript .msg.assistant[data-turn-id="fa-1"]'); return b ? b.dataset.text || b.textContent : ""; })()`);
check("2: the reply is whole, nothing of the quick line in it", /via sizes pass/.test(reply) && !reply.includes("On it"), reply);
check("2: still one quick line", (await ackEls()).length === 1);
await ev("(__fv.refreshUnread('check'), true)");
const after = await ackEls();
check("2: after a refresh still never unread or unheard", !after[0].unread && !after[0].unheard, JSON.stringify(after));
await shot("fast-ack-then-reply-390");

// 3) A line the page does not say (the agent's text already here) shows nothing.
await stream({ type: "turn_start", turn_id: "fa-2" });
await stream({ type: "sentence", turn_id: "fa-2", index: 0, text: "Checking now." });
await stream({ type: "fast_ack", text: "Got it, looking at the logs.", for_turn: "fa-2", ms: 1500 });
await sleep(200);
check("3: a dropped line is never shown", !(await ackEls()).some((x) => /looking at the logs/.test(x.text)));
check("3: and no fast-ack-shown for it", !(await logs("fast-ack-shown")).some((e) => e.turn === "fa-2"));

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `SOME FAILED (${fails})` : "ALL PASS");
cleanup();
setTimeout(() => process.exit(fails ? 1 : 0), 200);
