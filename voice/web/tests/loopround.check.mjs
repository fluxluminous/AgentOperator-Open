// Headless check: Lightning round loop items, end to end (loopround.js, loopfeed.js; setting
// "rapidLoops", default all since Dec 6, 9:47 AM). Casey, Dec 6: every loop waiting on him becomes
// an item he can answer cold, never in the notices; the bolt counts the agents with loops on him.
//  1. rapidLoops on but Lightning round off: no loop item in the round, but the bridge is asked and
//     the bolt counts DeskBot (its loops, one with no due date)
//  2. Lightning round on: he is moved to DeskBot, hears its name, then the loop's line in its voice
//  3. the bolt still counts DeskBot (by agent) and there is no notice
//  4. his typed answer goes to DeskBot as "[loop L-3] ...", and DeskBot's next loop (L-4, no due
//     date: the round's batch) follows there, no switch and no second name; his answer to it goes
//     as "[loop L-4] ..."; his bubble keeps his words, the bridge records the answers, the batch is
//     logged and nothing is offered again
//   node web/tests/loopround.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("lr")}`,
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
const getJson = async (path) => (await fetch(`${BASE}${path}`)).json();
const ttsLog = async () => (await getJson("/mock/tts-log")).map((x) => x.text);
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);

const A = "11111111-aaaa-4bbb-8ccc-000000000001";
const B = "88888888-aaaa-4bbb-8ccc-0000000000b1";
const LINE = "Pick the board finish. Closes when he picks matte or gloss.";
const LINE2 = "Order the stencil. Closes when it is ordered.";
await mockPost("/mock/session", { session_id: B, name: "DeskBot", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam" });
await mockPost("/mock/loops", { on: true, excluded: { "to-do": 32, deferred: 2 }, by_agent: {}, items: [
  { ref: "DeskBot@redmac/L-3", id: "L-3", agent: "DeskBot", machine: "redmac", sid: B, line: LINE, source: "title", sig: "s3", due: "2026-12-07", since: "2026-12-01" },
  { ref: "DeskBot@redmac/L-4", id: "L-4", agent: "DeskBot", machine: "redmac", sid: B, line: LINE2, source: "title", sig: "s4", due: "", since: "2026-11-20" }] });
// Nothing stored: the default, "all" (Casey, Dec 6, 9:47 AM; [the owner's words, omitted] from 2:08 AM until then).

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor("!!window.__fv && !!__fv.rapidSet && __fv.state.sessions.some((s) => s.session_id === " + JSON.stringify(B) + ")", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
await ev(`(document.body.click(), true)`); // a touch: replies speak (not quiet after load)
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(1200);
check("nothing stored: the default mode (all) is on", (await ev(`localStorage.getItem("fleetvoice.rapidLoops")`)) === null);

// 1. Lightning round off: no loop item in the round, but counted on the bolt (Dec 6, 9:47 AM).
await sleep(1500);
check("1: off, no loop item in the round", !(await ev(`__fv.rapidQueue().some((c) => c.kind === "loop")`)));
check("1: off, no loop-items log (the round's own)", (await clogs("loop-items")).length === 0);
const BS = B.slice(0, 8);
check("1: off, the bolt counts DeskBot's loops", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "rapid-count").slice(-1).some((e) => e.on === false && e.loops >= 1 && (e.loopSids || []).includes(${JSON.stringify(BS)}) && document.getElementById("rapidCount").textContent === String(e.n))`, 10000), JSON.stringify((await clogs("rapid-count")).slice(-2)));
// Everything else already waiting is put aside, so the check follows the loop alone.
await ev(`(__fv.rapidNow().done = __fv.rapidQueue().flatMap((c) => c.keys), true)`);

// 2. On: moved to DeskBot, its name, then the line in its voice.
const n0 = (await ttsLog()).length;
await ev(`(__fv.rapidSet(true, "tap"), true)`);
check("2: moved to the agent of the loop", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 20000), JSON.stringify(await ev(`__fv.rapidQueue().map((c) => c.sid + ":" + c.kind)`)));
check("2: the line is said", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.some((x) => x.text === ${JSON.stringify(LINE)}))`, 10000), JSON.stringify((await ttsLog()).slice(n0)));
const said = (await ttsLog()).slice(n0);
check("2: the name first, then the line", said.indexOf("DeskBot.") >= 0 && said.indexOf("DeskBot.") < said.indexOf(LINE), JSON.stringify(said));
check("2: the name said once, never twice", said.filter((t) => /DeskBot/.test(t)).length === 1, JSON.stringify(said));
const tl = (await getJson("/mock/tts-log")).slice(n0);
const voices = tl.filter((x) => x.text === LINE).map((x) => x.voice);
const nameVoice = tl.find((x) => x.text === "DeskBot.")?.voice;
check("2: in the agent's own voice (the voice its name is said in)", voices.length && nameVoice && voices.every((v) => v === nameVoice), JSON.stringify([voices, nameVoice]));
const arr = await clogs("loop-arrival");
check("2: loop-arrival logged with ids, no words", arr.length === 1 && arr[0].ref === "DeskBot@redmac/L-3" && !JSON.stringify(arr).includes("matte"), JSON.stringify(arr));
const items = await clogs("loop-items");
check("2: loop-items logged with counts per agent and reasons", items.some((e) => e.offered === 1 && e.per_agent?.DeskBot === 1 && e.excluded?.["to-do"] === 32), JSON.stringify(items.slice(-2)));
check("2: rapid-question how text, kind loop", (await clogs("rapid-question")).some((e) => e.sid === B && e.how === "text" && e.kind === "loop"));

// 3. No notice; the loop's agent is the agent he is on, so the count leaves it out (as every count).
check("3: no notice for a loop", !(await ev(`(__fv.noticeItems() || []).some((c) => c.kind === "loop")`)));
check("3: L-4 (no due date) not offered while L-3 waits", !(await ev(`__fv.rapidQueue().some((c) => c.loop?.id === "L-4")`)));

// 4. His typed answer; DeskBot's next loop follows there.
const n1 = (await ttsLog()).length;
await ev(`(document.getElementById("typeInput").value = "Matte, please.", document.getElementById("typeForm").requestSubmit(), true)`);
check("4: sent as [loop L-3] ...", await waitFor(`fetch("/mock/sends").then((r) => r.json()).then((l) => l.some((x) => String(x.text).split("\\n")[0] === "[loop L-3] Matte, please." && String(x.text).includes("\\n(App note: ")))`, 8000), JSON.stringify(await getJson("/mock/sends")));
check("4: DeskBot's next loop is said there", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.some((x) => x.text === ${JSON.stringify(LINE2)}))`, 10000), JSON.stringify((await ttsLog()).slice(n1)));
check("4: he stayed with DeskBot", (await ev(`__fv.state.activeId`)) === B);
const said2 = (await ttsLog()).slice(n1);
check("4: no second name for the follow-on", !said2.includes("DeskBot."), JSON.stringify(said2));
check("4: rapid-moved same, loop-arrival follow", (await clogs("rapid-moved")).some((e) => e.same === true && e.to === B) && (await clogs("loop-arrival")).some((e) => e.ref === "DeskBot@redmac/L-4" && e.follow === true), JSON.stringify((await clogs("loop-arrival")).slice(-2)));
const batch = await clogs("rapid-loops-batch");
check("4: the batch of loops with no due date logged", batch.some((e) => e.act === "start" && (e.refs || []).includes("DeskBot@redmac/L-4")), JSON.stringify(batch));
await ev(`(document.getElementById("typeInput").value = "Yes, order it.", document.getElementById("typeForm").requestSubmit(), true)`);
check("4: sent as [loop L-4] ...", await waitFor(`fetch("/mock/sends").then((r) => r.json()).then((l) => l.some((x) => String(x.text).split("\\n")[0] === "[loop L-4] Yes, order it." && String(x.text).includes("\\n(App note: ")))`, 8000), JSON.stringify(await getJson("/mock/sends")));
check("4: the batch is done", await waitFor(`(window.__clogData || []).some((e) => e.ev === "rapid-loops-batch" && e.act === "done")`, 5000), JSON.stringify(await clogs("rapid-loops-batch")));
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
const bub = () => ev(`[...document.querySelectorAll("#transcript .msg.user")].map((b) => b.textContent)`);
check("4: his bubble keeps his words (no [loop] tag)", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].some((b) => b.textContent.includes("Matte, please.") && !b.textContent.includes("[loop"))`, 6000), JSON.stringify(await bub()));
check("4: the bridge records the answer", await waitFor(`fetch("/mock/loop-answers").then((r) => r.json()).then((l) => l.some((x) => x.ref === "DeskBot@redmac/L-3" && x.sig === "s3" && x.sid === ${JSON.stringify(B)}))`, 5000), JSON.stringify(await getJson("/mock/loop-answers")));
check("4: loop-answered logged", (await clogs("loop-answered")).some((e) => e.ref === "DeskBot@redmac/L-3") && (await clogs("loop-answered")).some((e) => e.ref === "DeskBot@redmac/L-4"));
check("4: not offered again", !(await ev(`__fv.rapidQueue().some((c) => c.kind === "loop")`)));
check("4: kept on this device", await ev(`!!JSON.parse(localStorage.getItem("fleetvoice.loopAnswered") || "{}")["DeskBot@redmac/L-3"]`), await ev(`localStorage.getItem("fleetvoice.loopAnswered")`));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(fails ? `${fails} FAILED` : "loopround ok");
process.exit(fails ? 1 : 0);
