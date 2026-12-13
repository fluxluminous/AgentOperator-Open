// Headless check: a loop's question is shown as it is said (loopbubble.js; Casey, Dec 6 about 3:49
// PM, CoinBot L-69: [the owner's words, omitted]
// ). At 393 px:
//  1. Lightning round moves him to DeskBot for loop L-3: its question is said, and at once DeskBot's
//     transcript shows it as its own bubble at the bottom, on the agent's side, in the quiet look,
//     the header "L-3 · <title> · due ... · <age>", a play button, selectable, lit while said,
//     never unread or unheard; logged loop-question-shown and loop-question-spoken (kind, loop id)
//  2. his typed answer goes as "[loop L-3] ..." and his bubble lands under it
//  3. L-4 follows there; his next marks its bubble "skipped"; both stay through a switch away and
//     back (history redrawn); a page reload drops them (neither is current)
//  4. a round for one agent: Flex's loop L-9 is shown the same way as it is said
//  In both rounds the clip check (clipbind.js) finds the bubble shown and lit: no speak-without-highlight
//   node web/tests/loopbubble.check.mjs        (needs Chrome and node 22)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHOTS = process.env.SHOTS || join(root, "../../.agent/handoff");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const W = 393;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("lb")}`,
  "--mute-audio", "--autoplay-policy=no-user-gesture-required", `--window-size=${W},852`, "--no-first-run", "about:blank"], { stdio: "ignore" });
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
const shot = async (name) => {
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  mkdirSync(SHOTS, { recursive: true });
  const p = join(SHOTS, `loop-question-bubble-${name}-2026-12-06.png`);
  writeFileSync(p, Buffer.from(r.result.data, "base64"));
  console.log(`     shot ${p}`);
};

const A = "11111111-aaaa-4bbb-8ccc-000000000001";
const B = "88888888-aaaa-4bbb-8ccc-0000000000b1";
const F = "99999999-aaaa-4bbb-8ccc-0000000000f1";
const Q3 = "Matte or gloss for the board finish?";
const Q4 = "Should I order the stencil today?";
const Q9 = "Do you want the Flex demo on Tuesday or Thursday?";
await mockPost("/mock/session", { session_id: B, name: "DeskBot", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam" });
await mockPost("/mock/session", { session_id: F, name: "Flex", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "bf_emma" });
// Due dates relative to today (they were fixed to Dec 6 and 7, 2026, so the labels changed with the
// calendar and the check failed from Dec 7 on): L-3 is due tomorrow ("due <Mon> <D>"), L-9 today.
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const TODAY = new Date();
const TOMORROW = new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate() + 1);
const TOMORROW_LABEL = TOMORROW.toLocaleDateString("en-US", { month: "short", day: "numeric" });
const loop = (agent, sid, i, line, extra = {}) => ({ ref: `${agent}@redmac/${i}`, id: i, agent, machine: "redmac", sid, line, source: "question", sig: `s-${i}`, due: "", since: "2026-12-01", ...extra });
await mockPost("/mock/loops", { on: true, excluded: {}, by_agent: {}, items: [
  loop("DeskBot", B, "L-3", Q3, { title: "Pick the board finish", due: isoDay(TOMORROW) }),
  loop("DeskBot", B, "L-4", Q4, { title: "Order the stencil", since: "2026-11-20" })] });

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor("!!window.__fv && !!__fv.loopQ && __fv.state.sessions.some((s) => s.session_id === " + JSON.stringify(B) + ")", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
await ev(`(document.body.click(), true)`); // a touch: replies speak (not quiet after load)
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(2500);
await ev(`(__fv.rapidNow().done = __fv.rapidQueue().flatMap((c) => c.keys), true)`); // the mock's own items aside
// Watch for the lit look on a loop bubble while it is said (the playing class or the sentence mark).
await ev(`(window.__lit = {}, new MutationObserver(() => { for (const b of document.querySelectorAll("#transcript [data-loop-q]")) if (b.classList.contains("playing") || b.querySelector("mark")) window.__lit[b.dataset.loopQ] = true; }).observe(document.getElementById("transcript"), { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] }), true)`);

// 1. Lightning round to DeskBot's L-3.
const n0 = (await ttsLog()).length;
await ev(`(__fv.rapidSet(true, "tap"), true)`);
check("1: moved to DeskBot", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 20000));
check("1: the question is said", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.some((x) => x.text === ${JSON.stringify(Q3)}))`, 10000), JSON.stringify((await ttsLog()).slice(n0)));
const bub = (lid) => `document.querySelector('#transcript .msg.assistant[data-loop-q="${lid}"]')`;
check("1: shown as its own bubble on the agent's side", await waitFor(`!!${bub("L-3")}`, 5000));
const info = await ev(`(() => { const b = ${bub("L-3")}; const t = document.getElementById("transcript"); const msgs = [...t.querySelectorAll(":scope > .msg")];
  return { text: b.dataset.text, tag: b.querySelector(":scope > .src-tag")?.textContent, quiet: b.classList.contains("quiet"), play: !!b.querySelector(".replay-btn"), last: msgs[msgs.length - 1] === b,
    who: b.querySelector(":scope > .who")?.textContent || "", sel: getComputedStyle(b).userSelect, unread: b.classList.contains("unplayed") || b.classList.contains("unheard"), left: b.getBoundingClientRect().left < t.getBoundingClientRect().width / 3 }; })()`);
check("1: its text is the question", info.text === Q3, JSON.stringify(info));
check("1: header: id, title, due and age (the Open loops list's labels)", new RegExp(`^L-3 · Pick the board finish · due ${TOMORROW_LABEL} · \\d+d$`).test(info.tag || ""), info.tag);
check("1: the quiet look, a play button, the bottom, the left", info.quiet && info.play && info.last && info.left, JSON.stringify(info));
check("1: selectable text", info.sel !== "none", info.sel);
check("1: never unread or unheard", !info.unread);
check("1: lit while said", await waitFor(`!!window.__lit["L-3"]`, 8000));
check("1: loop-question-shown (session, loop id)", (await clogs("loop-question-shown")).some((e) => e.sid === B.slice(0, 8) && e.loop === "L-3" && e.round === "lightning"), JSON.stringify(await clogs("loop-question-shown")));
check("1: rapid-question carries the loop id", (await clogs("rapid-question")).some((e) => e.how === "text" && e.kind === "loop" && e.loop === "L-3"));
check("1: loop-question-spoken (kind, loop id) at the speech start", await waitFor(`(window.__clogData || []).some((e) => e.ev === "loop-question-spoken" && e.kind === "loop" && e.loop === "L-3" && e.shown === true)`, 8000), JSON.stringify(await clogs("loop-question-spoken")));
const unlit = () => ev(`[...(__fv.unboundClips || [])].filter((r) => r.kind === "line").length + (window.__clogData || []).filter((e) => e.ev === "speak-without-highlight" && e.kind === "line").length`);
check("1: the clip check found it shown and lit (no speak-without-highlight)", (await unlit()) === 0, JSON.stringify(await clogs("speak-without-highlight")));
check("1: not in the history the bridge holds", !(await getJson(`/api/sessions/${B}/transcript?limit=200`).then((d) => JSON.stringify(d)).catch(() => "")).includes(Q3));
await sleep(600);
await shot("1-shown");

// 2. His answer lands under it.
await ev(`(document.getElementById("typeInput").value = "Matte, please.", document.getElementById("typeForm").requestSubmit(), true)`);
check("2: sent as [loop L-3] ...", await waitFor(`fetch("/mock/sends").then((r) => r.json()).then((l) => l.some((x) => String(x.text).split("\\n")[0] === "[loop L-3] Matte, please." && String(x.text).includes("\\n(App note: ")))`, 8000), JSON.stringify(await getJson("/mock/sends")));
check("2: his bubble under it", await waitFor(`(() => { const b = ${bub("L-3")}; const u = [...document.querySelectorAll("#transcript .msg.user")].find((x) => x.textContent.includes("Matte, please.")); return b && u && (b.compareDocumentPosition(u) & Node.DOCUMENT_POSITION_FOLLOWING); })()`, 6000));
check("2: only his words went, never the question (the question rides only in the app note, H-040)", !(await getJson("/mock/sends")).some((x) => String(x.text).split("\n(App note: ")[0].includes(Q3)));

// 3. L-4 follows; his next marks it skipped.
check("3: L-4 shown as it is said", await waitFor(`!!${bub("L-4")}`, 10000));
await sleep(800);
await ev(`(__fv.rapidSkip(null, "next"), true)`);
check("3: L-4 stays, marked skipped", await waitFor(`/ · skipped$/.test(${bub("L-4")}?.querySelector(":scope > .src-tag")?.textContent || "")`, 4000), await ev(`${bub("L-4")}?.outerHTML?.slice(0, 300)`));
await ev(`(__fv.rapidSet(false, "tap"), true)`);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
check("3: a switch away and back keeps both (history redrawn)", await waitFor(`!!${bub("L-3")} && !!${bub("L-4")}`, 6000));
await shot("2-answered-skipped");
await cdp("Page.reload");
check("3: page back after a reload", await waitFor("!!window.__fv && !!__fv.loopQ", 20000));
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
await sleep(1500);
check("3: a reload drops them (none is current)", !(await ev(`!!document.querySelector("#transcript [data-loop-q]")`)));

// 4. A round for one agent: Flex's L-9.
await mockPost("/mock/loops", { on: true, excluded: {}, by_agent: {}, items: [loop("Flex", F, "L-9", Q9, { title: "Flex demo day", due: isoDay(TODAY) })] });
await ev(`(document.body.click(), true)`);
await ev(`__fv.startAgentRound(${JSON.stringify(F)}, "list").then(() => true)`);
check("4: one agent's round shows L-9", await waitFor(`!!${bub("L-9")}`, 10000), JSON.stringify(await clogs("agent-round-start")));
check("4: header", /^L-9 · Flex demo day · due today · \d+d$/.test(await ev(`${bub("L-9")}?.querySelector(":scope > .src-tag")?.textContent || ""`)), await ev(`${bub("L-9")}?.querySelector(":scope > .src-tag")?.textContent`));
check("4: logged for the agent round", (await clogs("loop-question-shown")).some((e) => e.loop === "L-9" && e.round === "agent"));
check("4: said and lit", await waitFor(`!!window.__lit?.["L-9"] || (window.__clogData || []).some((e) => e.ev === "loop-question-spoken" && e.loop === "L-9" && e.round === "agent")`, 10000));
check("4: spoken shown (loop-question-spoken shown true)", await waitFor(`(window.__clogData || []).some((e) => e.ev === "loop-question-spoken" && e.loop === "L-9" && e.round === "agent" && e.shown === true)`, 10000), JSON.stringify(await clogs("loop-question-spoken")));
check("4: the clip check found it shown and lit (no speak-without-highlight)", (await unlit()) === 0, JSON.stringify(await clogs("speak-without-highlight")));
await sleep(600);
await shot("3-agent-round");
await ev(`(__fv.endAgentRound("off"), true)`);

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} FAILED` : "loopbubble ok");
process.exit(fails ? 1 : 0);
