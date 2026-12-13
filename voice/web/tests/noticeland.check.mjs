// Headless check at 390 px: a tapped notice lands on the reply it is about (Casey, Dec 6, 12:31 AM:
// [the owner's words, omitted]
// ). Reproduces his OPERATOR case: the notice is the fleet's turn-end
// verdict ("press Enter in TideOS's terminal..."), the reply it is about is a quiet background
// reply folded in "Background: N updates", and the receipts' newest non-quiet reply is an older
// unrelated "Putting you through to PromoBot.".
//  1. the verdict's notice shows on another session
//  2. a tap opens the session with the folded group open and that reply on screen
//  3. playback starts with that reply, from its first sentence (never the unrelated one)
//  4. the log says where it landed (ids and reasons only, no words)
//  5. Lightning round's arrival lands and plays the same way
//   node web/tests/noticeland.check.mjs        (needs Chrome and node 22)
//   WEBROOT=<another web/ folder> SHOTS=before node ...   (the same steps on other code: screenshots only)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = process.env.WEBROOT || here;
const SHOTS = process.env.SHOTS || "after";
const shotDir = join(here, "..", "..", ".agent", "handoff");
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("nl")}`,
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
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(150)) if (await ev(expr)) return true;
  return false;
};
const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const ttsLog = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
const shot = async (name) => {
  const r = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 390, height: 844, scale: 2 } });
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(join(shotDir, name), Buffer.from(r.result.data, "base64"));
};

const now = Date.now();
const iso = (msAgo) => new Date(now - msAgo).toISOString();
const MIN = 60000;
const OP = "77777777-aaaa-4bbb-8ccc-0000000000c1";
const NEED = "press Enter in TideOS's terminal on bluemac (or send it a message) to continue";
const TARGET = "TideOS came back from its restart, but its \"restart done\" note is sitting typed and unsent.";
const ACK = "Putting you through to PromoBot.";
await mockPost("/mock/session", { session_id: OP, name: "OPERATOR", machine: "redmac", attachable: true, owner: null, mode: "relay",
  state: "blocked", status: "idle", need: NEED, status_at: now - 22 * MIN, last_user_active: now - 67 * MIN, last_active: now - 22 * MIN, voice: "am_michael" });
const filler = Array.from({ length: 6 }, (_, i) => [
  { role: "user", text: `Earlier question number ${i + 1}, about the store.`, ts: iso((90 - i * 3) * MIN) },
  { role: "assistant", text: `Earlier answer number ${i + 1}. The store is fine and nothing else needs doing there today.`, ts: iso((89 - i * 3) * MIN) },
]).flat();
await mockPost("/mock/transcript-add", { sid: OP, items: [
  ...filler,
  { role: "user", text: "And can you put me through with them?", ts: iso(67 * MIN) },
  { role: "assistant", text: "PromoBot. Its first box got only six characters, so Shopify rejected it, and it has a new box open on redmac.", ts: iso(66 * MIN + 50000) },
  { role: "assistant", text: ACK, ts: iso(66 * MIN + 45000) },
  { role: "user", text: "[fleet · from operator] TideOS: restart the bridge when you can.", ts: iso(40 * MIN) },
  { role: "assistant", text: "TideOS is restarting its bridge now; I will check it when it is back.", ts: iso(39 * MIN), quiet: true },
  { role: "user", text: "[fleet · from operator] check TideOS again", ts: iso(23 * MIN) },
  { role: "assistant", text: "Checked TideOS again after the restart.", ts: iso(22 * MIN + 40000), quiet: true },
  { role: "assistant", text: `${TARGET} It needs Enter pressed in its terminal on bluemac.`, ts: iso(22 * MIN + 10000), quiet: true },
] });
// The receipts know only the 11:24 PM ack (heard): the quiet turns are not in them (as on his phone).
await mockPost("/mock/receipts", { sid: OP, rows: [{ turn_id: "55ec72d27abc", texts: [ACK], sentences: 1, unheard_index: [], heard: 1, seen: null, ended: true, t0: (now - 66 * MIN - 30000) / 1000, ts: (now - 60000) / 1000 }] });

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
const A = "11111111-aaaa-4bbb-8ccc-000000000001";
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
// Everything else open in the mock is put aside: OPERATOR is the one notice and the one in the queue.
await ev(`(__fv.rapidNow().done = __fv.rapidQueue().filter((c) => c.sid !== ${JSON.stringify(OP)}).flatMap((c) => c.keys), true)`);

// 1.
const opNotice = `[...document.querySelectorAll("#heldChips .held-chip-wrap")].find((w) => w.dataset.sid === ${JSON.stringify(OP)})`;
check("1: OPERATOR's verdict has a notice", await waitFor(`!!${opNotice}`), JSON.stringify(await ev(`(__fv.noticeItems() || []).map((c) => c.sid + ":" + c.kind)`)));
const line = (await ev(`${opNotice}?.textContent || ""`)) || "";
check("1: it quotes what the verdict needs", /OPERATOR has something/.test(line) && /Press Enter in TideOS/.test(line), line);
await shot(`notice-tap-landing-390-${SHOTS}-notice-2026-12-06.png`);

// 2. The tap.
const n0 = (await ttsLog()).length;
await ev(`(window.__clogData = (window.__clogData || []).filter(() => false), true)`).catch(() => {});
const box = await ev(`(() => { const b = ${opNotice}.querySelector(".held-chip").getBoundingClientRect(); return { x: b.left + 30, y: b.top + b.height / 2 }; })()`);
await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
check("2: the tap opens OPERATOR", await waitFor(`__fv.state.activeId === ${JSON.stringify(OP)}`));
const bubble = `[...document.querySelectorAll("#transcript .msg.assistant")].find((el) => el.textContent.includes("restart done"))`;
const onScreen = `(() => { const el = ${bubble}; if (!el) return false; const t = document.getElementById("transcript").getBoundingClientRect(); const r = el.getBoundingClientRect(); return r.height > 0 && r.bottom > t.top + 4 && r.top < t.bottom - 4; })()`;
await waitFor(onScreen, 8000);
await sleep(1500);
await shot(`notice-tap-landing-390-${SHOTS}-2026-12-06.png`);
if (SHOTS !== "after") {
  console.log(`screenshots for ${SHOTS} written; on screen: ${await ev(onScreen)}; said: ${JSON.stringify((await ttsLog()).slice(n0))}`);
  process.exit(0);
}
check("2: the folded background group is open", await ev(`(() => { const el = ${bubble}; const b = el?.closest(".quiet-run-body"); return Boolean(el && b && !b.hidden); })()`));
check("2: the reply the notice is about is on screen", await ev(onScreen));
// 3.
await waitFor(`false`, 1500);
const said = (await ttsLog()).slice(n0);
check("3: playback starts with that reply, from its first sentence", said[0] === "Checked TideOS again after the restart." || said[0] === TARGET, JSON.stringify(said));
check("3: the reply's own sentence is said", said.some((t) => t.includes("restart done")), JSON.stringify(said));
check("3: never the unrelated 11:24 PM reply", !said.includes(ACK), JSON.stringify(said));
// 4.
const logs = await ev(`(window.__clogData || []).filter((e) => ["landing", "landing-missed", "verdict-arrival", "notice-open", "rapid-question"].includes(e.ev)).map((e) => ({ ...e, t: undefined }))`);
const land = logs.find((e) => e.ev === "landing");
check("4: landing logged: by notice, a verdict, its group expanded", land?.by === "notice" && land.how === "verdict" && land.expanded === true && land.inBackground === true, JSON.stringify(logs));
check("4: the verdict played from the bubbles", logs.some((e) => e.ev === "verdict-arrival" && e.play === "bubble"), JSON.stringify(logs));
check("4: no words in those logs", !JSON.stringify(logs).includes("TideOS"), JSON.stringify(logs));

// 5. Lightning round: back elsewhere, the mode on, it moves him to OPERATOR and lands the same way.
await ev(`(__fv.queue.flush(), true)`);
// The visit in 2 retired this verdict (Casey, Dec 6, 1:12 AM: it must stop pulling him back).
const retiredLogs = await ev(`(window.__clogData || []).filter((e) => e.ev === "verdict-visited" || e.ev === "verdict-retired")`);
check("2: the visit retired the verdict, logged with a hash, no words", retiredLogs.length === 2 && retiredLogs.every((e) => e.sid === OP.slice(0, 8) &&/^verdict#[0-9a-f]{8}$/.test(e.ref)) && !JSON.stringify(retiredLogs).includes("TideOS"), JSON.stringify(retiredLogs));
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(600);
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`); // the next poll: the same verdict still stands at the source
await sleep(400);
check("6: once visited, the same verdict has no notice and is not in the queue", (await ev(`!(__fv.noticeItems() || []).some((c) => c.sid === ${JSON.stringify(OP)}) && !__fv.rapidQueue().some((c) => c.sid === ${JSON.stringify(OP)})`)) === true);
// Part 5 checks the arrival itself, so it starts from a verdict he has not visited yet.
await ev(`(__fv.rapidNow().retired = [], true)`);
await ev(`(window.__clogData = [], true)`).catch(() => {});
await ev(`(__fv.rapidNow().done = __fv.rapidQueue().filter((c) => c.sid !== ${JSON.stringify(OP)}).flatMap((c) => c.keys), true)`);
const n1 = (await ttsLog()).length;
await ev(`(__fv.rapidSet(true, "tap"), true)`);
check("5: Lightning round takes him to OPERATOR", await waitFor(`__fv.state.activeId === ${JSON.stringify(OP)}`, 20000), JSON.stringify(await ev(`__fv.rapidQueue().map((c) => c.sid)`)));
await waitFor(`(window.__clogData || []).some((e) => e.ev === "landing" && e.by === "rapid")`, 10000);
await waitFor(`false`, 2500);
const said2 = (await ttsLog()).slice(n1);
check("5: its reply is on screen, its group open", await ev(onScreen), JSON.stringify(await ev(`(window.__clogData || []).filter((e) => e.ev.startsWith("landing"))`)));
check("5: after the name it says that reply, not the unrelated one", said2.some((t) => t.includes("restart done")) && !said2.includes(ACK), JSON.stringify(said2));
await ev(`(__fv.rapidSet(false, "tap"), true)`);
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(fails ? `${fails} FAILED` : "noticeland ok");
process.exit(fails ? 1 : 0);
