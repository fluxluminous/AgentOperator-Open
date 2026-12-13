// Headless check: the answer to his message is said on the device he sent it from, even when another
// device took the floor meanwhile (replyfloor.js; Casey, Dec 6, 2026, about 5:27 PM: [the owner's words, omitted]
//
// ). The 5:21 PM sequence from his phone's client.log, replayed on the real
// app.js against the mock bridge:
//   he sends; the quick line is spoken; the agent's headline is shown, not spoken (the bridge held it);
//   two tool calls; the Mac's page takes the floor (POST /api/device/active, seen at the phone's next
//   4 s read); the answer arrives with a [needs you] marker and ends.
//  1. the answer is spoken here, from its first sentence, and lit (the old code: nothing, no log line)
//  2. logged owed-speak-here (why another-device, the device's name); it closes heard
//  3. a turn he did not ask for here stays with the device holding the floor (speak-elsewhere)
//   node web/tests/replyfloor.check.mjs        (needs Chrome and node 22)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("rf")}`,
  "--mute-audio", "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => { mock.kill(); chrome.kill(); });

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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
  return r.result?.result?.value;
};
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
  return false;
};
const ttsLog = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
const logs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const stream = (o) => ev(`(__fv.state.stream.onEvent(${JSON.stringify(o)}), true)`);
const saidSince = async (n, text) => (await ttsLog()).slice(n).some((t) => t.includes(text));

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
const A = "11111111-aaaa-4bbb-8ccc-000000000001";
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await waitFor("!!__fv.state.stream", 5000);
await sleep(800);
// His tap: this device holds the floor (claimDevice), quiet mode is over.
const tb = await ev(`(() => { const b = document.getElementById("transcript").getBoundingClientRect(); return { x: b.left + 20, y: b.top + 20 }; })()`);
await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: tb.x, y: tb.y, button: "left", clickCount: 1 });
await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: tb.x, y: tb.y, button: "left", clickCount: 1 });
await sleep(300);
await ev("(__fv.queue.flush(), __fv.state.quiet = false, __fv.state.talkMuted = false, true)");

// 5:21:13 his message (the mock writes no reply of its own to a "meanwhile" message).
const before = (await logs("answer-expected")).length;
await ev(`__fv.sendText("meanwhile, I am not seeing it on remote control yet.").then(() => true)`);
check("his message is owed an answer (answer-expected)", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "answer-expected").length > ${before}`, 8000));
const T = (await logs("answer-expected")).slice(-1)[0]?.turn;

// 5:21:14.8 the quick line, spoken here.
const LINE = "Checking why remote control isn't showing it.";
let n = (await ttsLog()).length;
await stream({ type: "turn_start", turn_id: T });
await stream({ type: "fast_ack", text: LINE, for_turn: T, ms: 1501, floor_ms: 1500, ready_ms: 1007 });
check("the quick line is spoken", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n}).some((x) => x.text.includes("remote control isn")))`, 10000));
await waitFor("!__fv.queue.isActive", 10000);

// 5:21:22.6 the headline: held by the bridge (headline-suppressed, turn continues), shown only; tools.
await stream({ type: "delta", turn_id: T, text: "Looking at SproutBot's session.\n\n" });
await stream({ type: "tool", turn_id: T, name: "Bash" });
await stream({ type: "tool", turn_id: T, name: "Bash" });

// About 5:21:30 the Mac's page takes the floor (the phone's next 4 s read brings it).
await ev(`(__fv.state.activeDevice = { id: "dev-the-mac", name: "Mac", t: Date.now() / 1000 }, true)`);

// 5:21:39.5 the answer, [needs you] (the bridge strips the marker line and sends declared), and its end.
const ANSWER = ["Found it.", "The sign-in worked, and SproutBot answered from the phone.", "Remote Control shows it after a reload.", "Want me to reload it for you?"];
n = (await ttsLog()).length;
for (const [i, text] of ANSWER.entries()) await stream({ type: "sentence", turn_id: T, index: i + 1, text, declared: "needs" });
await stream({ type: "turn_end", turn_id: T, text: `Looking at SproutBot's session.\n\n${ANSWER.join(" ")}`, declared: "needs" });

// 1.
check("1: the answer starts being spoken here", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n}).some((x) => x.text.includes("Found it")))`, 10000), JSON.stringify((await ttsLog()).slice(n)));
const lit = await waitFor(`!!document.querySelector('#transcript .msg.assistant[data-turn-id="${T}"] mark')`, 8000);
check("1: shown and lit while it plays", lit);
await waitFor(`(window.__clogData || []).some((e) => e.ev === "answer-closed" && e.turn === ${JSON.stringify(T)})`, 30000);
await sleep(500);
const said = (await ttsLog()).slice(n);
check("1: all of it, once each", ANSWER.every((a) => said.filter((t) => t.includes(a)).length === 1), JSON.stringify(said));
check("1: the held headline is not said", !said.some((t) => t.includes("Looking at SproutBot")), JSON.stringify(said));

// 2.
const why = await logs("owed-speak-here");
check("2: logged owed-speak-here once, why another-device, the Mac named", why.length === 1 && why[0].turn === T && why[0].why === "another-device" && why[0].device === "Mac", JSON.stringify(why));
check("2: no clip refused or unbound", !(await logs("speak-without-highlight")).length && !(await logs("speech-backward-blocked")).length);
check("2: it closes heard", (await logs("answer-closed")).some((e) => e.turn === T && e.how === "heard"), JSON.stringify(await logs("answer-closed")));

// 3. A turn he did not ask for here, the Mac still holding the floor: shown, said there, not here.
n = (await ttsLog()).length;
await stream({ type: "turn_start", turn_id: "ext-routine1", external: true, source: "routine" });
await stream({ type: "sentence", turn_id: "ext-routine1", index: 0, text: "The nightly backup finished.", external: true });
await stream({ type: "turn_end", turn_id: "ext-routine1", text: "The nightly backup finished.", external: true, declared: "news" });
await sleep(2500);
check("3: a reply he did not ask here is not said here", !(await saidSince(n, "nightly backup")), JSON.stringify((await ttsLog()).slice(n)));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(fails ? `${fails} FAILED` : "replyfloor ok");
process.exit(fails ? 1 : 0);
