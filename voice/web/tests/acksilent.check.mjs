// Headless check: acknowledgements are shown, never spoken, also outside Lightning round (Dec 6,
// 2026; Casey: "Yes, to both."). A declared [ack] is always silent; a guessed one (short, no
// question) only when it is not the reply to his own message. The real app.js, mock bridge.
// Closes what it starts.   node web/tests/acksilent.check.mjs   (needs Chrome and node 22)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { rmSync } from "node:fs";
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
const profile = checkTemp("ak");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
  "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) if (await ev(expr)) return true;
  return false;
};
const micPoint = () => ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const press = async () => { const p = await micPoint(); await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] }); };
const lift = () => cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
const sttSays = (text) => mockPost("/mock/stt", { text });
/** The mock agent's reply arrives a sentence at a time: wait for 3 s with nothing spoken. */
const replyDone = async (ms = 30000) => {
  const t0 = Date.now();
  for (let idle = 0; idle < 30 && Date.now() - t0 < ms; await sleep(100)) idle = (await ev("__fv.queue.isActive")) ? 0 : idle + 1;
};

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0 });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
const A = await ev("__fv.state.sessions.find((s) => s.attachable !== false && s.mode !== 'relay')?.session_id || __fv.state.sessions[0].session_id");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
check("a session is open", await waitFor("!!__fv.state.activeId && !!__fv.state.stream", 8000));
await sleep(1500);
await ev("(__fv.queue.flush(), __fv.state.quiet = false, __fv.state.talkMuted = false, true)");
check("Lightning round is off", (await ev("!!__fv.state.rapid?.on")) === false);

const stream = (o) => ev(`(__fv.onStreamEvent(${JSON.stringify(o)}, __fv.state.stream), true)`);
const ttsLog = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
const ackLogs = () => ev("(window.__clogData || []).filter((e) => e.ev === 'ack-silent')");
const said = async (n, re) => (await ttsLog()).slice(n).some((t) => re.test(t));
const turn = async (id, texts, extra = {}) => {
  await stream({ type: "turn_start", turn_id: id, ...extra });
  const all = texts.join(" ");
  await stream({ type: "delta", turn_id: id, text: all, ...extra });
  for (let i = 0; i < texts.length; i++) await stream({ type: "sentence", turn_id: id, index: i, text: texts[i], ...extra });
  await stream({ type: "turn_end", turn_id: id, text: all, ...extra });
};
const settle = async () => { await sleep(600); await waitFor("!__fv.queue.isActive", 15000); await sleep(300); };

// 1) A declared [ack] in the session on screen, outside Lightning round: shown, never spoken.
let n = (await ttsLog()).length;
await turn("a-decl", ["Got it, deferred to Monday."], { declared: "ack" });
await settle();
check("1: a declared [ack] is not spoken outside Lightning round", !(await said(n, /deferred to Monday/)), JSON.stringify((await ttsLog()).slice(n)));
check("1: it is shown", await ev(`[...document.querySelectorAll('#transcript .msg.assistant')].some((b) => /deferred to Monday/.test(b.textContent))`));
check("1: logged ack-silent, declared", (await ackLogs()).some((e) => e.turn === "a-decl" && e.silent === true && e.how === "declared" && e.why === "declared" && e.sid));

// 2) An unlabeled short reply to his own message (the turn his send started): spoken as before.
n = (await ttsLog()).length;
await turn("a-his", ["Yes, it is deployed."]);
check("2: a guessed ack answering his message is spoken", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n}).some((x) => /it is deployed/.test(x.text)))`, 10000));
await settle();
check("2: logged ack-silent, guessed, not silent, reply-to-his-message", (await ackLogs()).some((e) => e.turn === "a-his" && e.silent === false && e.how === "guessed" && e.why === "reply-to-his-message"), JSON.stringify(await ackLogs()));

// 3) Another agent's short "done" in a turn he did not start, on screen: shown, never spoken.
n = (await ttsLog()).length;
await turn("a-agent", ["Done, the cache is cleared."], { external: true, origin: "agent" });
await settle();
check("3: a guessed ack in a turn he did not start is not spoken", !(await said(n, /cache is cleared/)), JSON.stringify((await ttsLog()).slice(n)));
check("3: logged ack-silent, guessed, not-his-message", (await ackLogs()).some((e) => e.turn === "a-agent" && e.silent === true && e.how === "guessed" && e.why === "not-his-message"), JSON.stringify(await ackLogs()));

// 4) The same kind of turn with real news: held while short, then said in order.
n = (await ttsLog()).length;
await turn("a-news", ["The deploy finished.", "All checks are green.", "The new page is live on both hosts."], { external: true, origin: "agent" });
check("4: news in a turn he did not start is spoken, from its first sentence", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n}).some((x) => /deploy finished/.test(x.text)))`, 10000));
await settle();
check("4: no ack-silent for news", !(await ackLogs()).some((e) => e.turn === "a-news"));

// 4b) A short line marked for him ([attention], or the bridge's needs-him lift): spoken, never an ack.
n = (await ttsLog()).length;
await turn("a-att", ["FitBot needs you to pick a vendor."], { external: true, origin: "agent", attention: true });
check("4b: a short [attention] line is spoken", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n}).some((x) => /pick a vendor/.test(x.text)))`, 10000));
await settle();

// 5) A short reply in a turn he started from the Mac (origin "him"): his answer, spoken.
n = (await ttsLog()).length;
await turn("a-mac", ["Yes, the branch is merged."], { external: true, origin: "him" });
check("5: a short reply to his Mac message is spoken", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n}).some((x) => /branch is merged/.test(x.text)))`, 10000));
await settle();

// 6) Away (the reply to what he said in another session), outside Lightning round.
const other = await ev("__fv.state.sessions.find((s) => s.session_id !== __fv.state.activeId && s.attachable !== false)?.session_id");
const holdIn = (turnId, text, declared) => ev(`(__fv.holdForSession(${JSON.stringify(other)}, ${JSON.stringify(text)}, { turn_id: ${JSON.stringify(turnId)}, index: 0, at: Date.now() ${declared ? `, declared: ${JSON.stringify(declared)}` : ""} }), true)`);
const heldHeard = (turnId) => ev(`(__fv.state.sessionHeld[${JSON.stringify(other)}] || []).filter((x) => x.meta.turn_id === ${JSON.stringify(turnId)}).map((x) => !!x.heard)`);
await holdIn("w-ack", "Okay, noted.", null);
await ev(`(__fv.rapidAckHeld(${JSON.stringify(other)}, "w-ack", "ack"), true)`);
check("6: a declared [ack] held away counts heard (never spoken on return)", JSON.stringify(await heldHeard("w-ack")) === "[true]", JSON.stringify(await heldHeard("w-ack")));
await holdIn("w-short", "Yes, it is done.", null);
await ev(`(__fv.rapidAckHeld(${JSON.stringify(other)}, "w-short"), true)`);
check("6: an unlabeled short reply to his message there waits to be heard (outside Lightning round)", JSON.stringify(await heldHeard("w-short")) === "[false]", JSON.stringify(await heldHeard("w-short")));
check("6: logged", (await ackLogs()).some((e) => e.turn === "w-short" && e.silent === false && e.why === "reply-to-his-message" && e.where === "away"));

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `SOME FAILED (${fails})` : "ALL PASS");
cleanup();
setTimeout(() => process.exit(fails ? 1 : 0), 200);
