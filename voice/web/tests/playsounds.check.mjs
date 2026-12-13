// Headless check: an agent's play_sounds (playsounds.js, L-192) on the real app.js in mock mode.
//  1. the three round end sounds with labels: answered "playing", each label asked of the voice in
//     the calling agent's voice, each sound played by the cue player in order, then "done" with all three
//  2. another device's command: nothing at all
//  3. muted: refused "muted", nothing played
//  4. a stale command (a page that slept through it): nothing at all
//   node web/tests/playsounds.check.mjs        (needs Chrome and node 22)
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

const PROFILE = checkTemp("playsounds");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${PROFILE}`,
  "--mute-audio", "--autoplay-policy=no-user-gesture-required", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
const waitFor = async (expr, ms = 20000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) if (await ev(expr)) return true;
  return false;
};
const acks = async () => (await fetch(`${BASE}/mock/play-acks`)).json();
// The event as the bridge sends it, on the page's own (mock) stream.
const send = (sid, e) => ev(`import(new URL("./dev/mock_stream.js", document.querySelector('script[src*="app.js"]').src).href).then((m) => (m.mockEmit(${JSON.stringify(sid)}, ${JSON.stringify(e)}), true))`);

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
const [A, B] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false).slice(0, 2).map((s) => s.session_id)");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await waitFor("__fv.state.activeId && !__fv.queue.isActive", 8000);
await sleep(1500);
const dev = await ev(`localStorage.getItem("fleetvoice.deviceId")`);
await ev(`(() => {
  window.__chimes = [];
  const c = __fv.cues.chime.bind(__fv.cues);
  __fv.cues.chime = (n, o) => (__chimes.push({ n, force: Boolean(o?.force), t: performance.now() }), c(n, o));
  return true;
})()`);
const tts0 = (await (await fetch(`${BASE}/mock/tts-log`)).json()).length;
const THREE = [{ sound: "round_end_a", label: "Option A" }, { sound: "round_end_b", label: "Option B" }, { sound: "round_end_c", label: "Option C" }];

// 1. The three round end sounds.
await send(A, { type: "play_sounds", id: "p1", device: dev, items: THREE, sid: B, by: "agent:Tester", at: Date.now() });
check("1: answered playing", await (async () => { for (let i = 0; i < 60; i++) { if ((await acks()).some((a) => a.id === "p1" && a.status === "playing")) return true; await sleep(100); } return false; })());
let done = null;
for (let i = 0; i < 200 && !done; i++) { done = (await acks()).find((a) => a.id === "p1" && a.status === "done"); if (!done) await sleep(100); }
check("1: done with all three", JSON.stringify(done?.played) === JSON.stringify(["round_end_a", "round_end_b", "round_end_c"]), JSON.stringify(done));
const ch = (await ev("__chimes")).filter((c) => c.n.startsWith("round_end_"));
check("1: each sound through the cue player, forced, in order", JSON.stringify(ch.map((c) => c.n)) === JSON.stringify(["round_end_a", "round_end_b", "round_end_c"]) && ch.every((c) => c.force), JSON.stringify(ch));
const tts = (await (await fetch(`${BASE}/mock/tts-log`)).json()).slice(tts0).map((x) => x.text);
check("1: each label asked of the voice", ["Option A", "Option B", "Option C"].every((l) => tts.some((t) => String(t).includes(l))), JSON.stringify(tts));
const logs = await ev(`(window.__clogData || []).filter((e) => e.ev === "play-sounds" || e.ev === "play-sounds-done").map((e) => ({ ev: e.ev, by: e.by, sounds: e.sounds, played: e.played }))`);
check("1: logged who asked and which sounds", logs.some((l) => l.ev === "play-sounds" && l.by === "agent:Tester" && l.sounds?.length === 3) && logs.some((l) => l.ev === "play-sounds-done" && l.played?.length === 3), JSON.stringify(logs));
const spoken = await ev(`(window.__spoken || []).filter((r) => r.kind === "sound" || r.kind === "sound-label").map((r) => r.kind + ":" + (r.text || ""))`);
check("1: in the spoken log", spoken.some((s) => s.startsWith("sound:[sound round_end_a]")) && spoken.some((s) => s.startsWith("sound-label:Option A")), JSON.stringify(spoken));

// 2. Another device's command: nothing.
const n0 = (await ev("__chimes")).length;
await send(A, { type: "play_sounds", id: "p2", device: "dev-other", items: THREE, sid: B, by: "agent:Tester", at: Date.now() });
await sleep(1500);
check("2: another device's command does nothing", (await ev("__chimes")).length === n0 && !(await acks()).some((a) => a.id === "p2"));

// 3. Muted: refused.
await ev("(__fv.state.talkMuted = true, true)");
await send(A, { type: "play_sounds", id: "p3", device: dev, items: THREE, sid: B, by: "agent:Tester", at: Date.now() });
await sleep(1200);
check("3: muted is refused", (await acks()).some((a) => a.id === "p3" && a.status === "refused" && a.why === "muted") && (await ev("__chimes")).length === n0);
await ev("(__fv.state.talkMuted = false, true)");

// 4. Stale: nothing.
await send(A, { type: "play_sounds", id: "p4", device: dev, items: THREE, sid: B, by: "agent:Tester", at: Date.now() - 60000 });
await sleep(1200);
check("4: a stale command does nothing", !(await acks()).some((a) => a.id === "p4") && (await ev("__chimes")).length === n0);

check("no page errors", errors.length === 0, errors.join(" | "));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
