// Headless check: a round for one agent (agentround.js, H-034, Dec 6 2026), end to end, with a fake
// agent that answers late. Casey, Dec 6: one agent's questions back to back with no wait; a
// follow-up comes next, not last; a second tap on the bolt within 2 s is this mode, a "1" at the
// bolt's bottom left says so.
//  A. the three taps: one tap turns the regular round on and holds any move for 2 s (Flex has a loop
//     and waits), then the move goes; a later tap is the selected round (never chosen: the agent on
//     screen alone, the badge 1; Dec 8, H-048); a third tap turns it off
//  B. a full pass with DeskBot (3 loops; Flex's loop waits): each next question at once after his
//     typed answer, while the agent's reply is still to come; L-1's late reply (a question) is held and
//     comes NEXT (led by "From earlier:"); his answer to it goes as "[loop L-1] ..."; L-2's news waits
//     for the end; L-3's declared [ack] stays silent; no thinking sound for his answers; he never
//     leaves DeskBot; the end is silent, the badge goes, the mode goes off
//  C. a reload in the mode: the badge is back and the round goes on after his first touch
//  Screenshots of the bolt (390 px) in each state go to .agent/handoff/.
//   node web/tests/agentround.check.mjs        (needs Chrome and node 22)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BADGE } from "../agentround.js"; // the pill's text for one: "1 🤖" (Dec 9)

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHOTS = join(root, "..", "..", ".agent", "handoff");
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("ar")}`,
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
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(120)) if (await ev(expr)) return true;
  return false;
};
const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const getJson = async (path) => (await fetch(`${BASE}${path}`)).json();
const ttsLog = async () => (await getJson("/mock/tts-log")).map((x) => x.text);
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const said = (text) => `fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.some((x) => String(x.text).includes(${JSON.stringify(text)})))`;
const sent = (text) => `fetch("/mock/sends").then((r) => r.json()).then((l) => l.some((x) => String(x.text).split("\\n")[0] === ${JSON.stringify(text)}))`; // the first line: an app note may follow (H-040)
const type = (text) => ev(`(document.getElementById("typeInput").value = ${JSON.stringify(text)}, document.getElementById("typeForm").requestSubmit(), true)`);
const tapBolt = () => ev(`(document.getElementById("rapidFireBtn").click(), true)`);
const badge = () => ev(`(() => { const e = document.getElementById("rapidOne"); return e && !e.hidden && getComputedStyle(e).display !== "none" ? e.textContent : ""; })()`);
async function shot(name) {
  const r = await ev(`(() => { const b = document.getElementById("rapidFireBtn").getBoundingClientRect(); return { x: b.x - 60, y: Math.max(0, b.y - 12), w: b.width + 120, h: b.height + 24 }; })()`);
  const s = await cdp("Page.captureScreenshot", { format: "png", clip: { x: Math.max(0, r.x), y: r.y, width: r.w, height: r.h, scale: 3 } });
  writeFileSync(join(SHOTS, `agent-round-bolt-390-${name}-2026-12-06.png`), Buffer.from(s.result.data, "base64"));
}

const A = "11111111-aaaa-4bbb-8ccc-000000000001";
const B = "88888888-aaaa-4bbb-8ccc-0000000000b1";
const F = "99999999-aaaa-4bbb-8ccc-0000000000f1";
const Q1 = "Which board finish do you want?";
const Q2 = "Should I order the stencil now?";
const Q3 = "Is the Monday ship date fine?";
const Q9 = "Flex wants the logo color.";
const FOLLOW = "Matte or satin matte?";
const NEWS = "Ordered. The stencil ships Monday and arrives Wednesday, and the tracking number is in the sheet.";
const ref = (a, i) => `${a}@redmac/${i}`;
const loop = (agent, sid, i, line, extra = {}) => ({ ref: ref(agent, i), id: i, agent, machine: "redmac", sid, line, source: "question", sig: `s-${i}`, due: "", since: "2026-12-01", ...extra });
await mockPost("/mock/session", { session_id: B, name: "DeskBot", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam" });
await mockPost("/mock/session", { session_id: F, name: "Flex", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "bf_emma" });
const feed = (items) => mockPost("/mock/loops", { on: true, excluded: {}, by_agent: {}, items });
await feed([loop("Flex", F, "L-9", Q9, { due: "2026-12-06" })]);

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor("!!window.__fv && !!__fv.boltTapped && __fv.state.sessions.some((s) => s.session_id === " + JSON.stringify(B) + ")", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
await ev(`(document.body.click(), true)`);
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
await sleep(1500);
await ev(`(__fv.rapidNow().done = __fv.rapidQueue().flatMap((c) => c.keys), true)`); // the mock's own items aside: Flex's loop alone waits
await shot("off");

// A. The three taps, and the move held for 2 s after the first.
await tapBolt();
check("A: one tap: regular round on", await waitFor(`__fv.rapidNow().on === true`, 3000));
check("A: rapid-toggle regular tap", (await clogs("rapid-toggle")).some((e) => e.mode === "regular" && e.how === "tap"));
await sleep(1000);
check("A: within 2 s nobody moves him (Flex's loop waits)", (await ev(`__fv.state.activeId`)) === B, await ev(`__fv.state.activeId`));
check("A: decide says second-tap-window", (await clogs("rapid-decide")).some((e) => e.why === "second-tap-window"), JSON.stringify((await clogs("rapid-decide")).slice(-3)));
await shot("regular");
check("A: after the window, the regular move goes (to Flex)", await waitFor(`__fv.state.activeId === ${JSON.stringify(F)}`, 8000), await ev(`__fv.state.activeId`));
await ev(`(__fv.rapidNow().modeAt = Date.now() - 3000, true)`); // within the bolt's 10 s (Dec 9, 1:20 PM; section D): still the next step
await tapBolt();
check("A: a later tap: the selected round, never chosen, the agent on screen alone (Dec 8, H-048)", await waitFor(`(window.__clogData || []).some((e) => e.ev === "rapid-toggle" && e.mode === "select")`, 3000) && await waitFor(`(() => { const e = document.getElementById("rapidOne"); return e && !e.hidden && e.textContent === ${JSON.stringify(BADGE)}; })()`, 4000), JSON.stringify(await clogs("rapid-toggle")));
await tapBolt();
check("A: a third tap: off", await waitFor(`__fv.rapidNow().on === false`, 3000));
check("A: rapid-toggle off tap", (await clogs("rapid-toggle")).some((e) => e.mode === "off" && e.how === "tap"));
check("A: no badge with the mode off", (await badge()) === "");

// B. A full pass with DeskBot, its agent answering late.
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
await sleep(800);
await ev(`(window.__mockReplies = [
  { match: "Satin", text: "Satin matte it is.", delayMs: 300, declared: "ack" },
  { match: "[loop L-1]", text: ${JSON.stringify("Got it. " + FOLLOW)}, delayMs: 3500 },
  { match: "[loop L-2]", text: ${JSON.stringify(NEWS)}, delayMs: 300, declared: "news" },
  { match: "[loop L-3]", text: "Noted.", delayMs: 300, declared: "ack" },
], true)`);
await feed([loop("DeskBot", B, "L-1", Q1, { due: "2026-12-06" }), loop("DeskBot", B, "L-2", Q2), loop("DeskBot", B, "L-3", Q3, { since: "2026-12-03" }), loop("Flex", F, "L-9", Q9, { due: "2026-12-06" })]);
await ev(`(window.__fv.rapidNow().onAt = 0, true)`);
const t0 = (await ttsLog()).length;
await tapBolt();
await sleep(400);
await tapBolt();
check("B: tap, tap: the selected round, one agent (rapid-toggle select)", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "rapid-toggle" && e.mode === "select").length >= 2`, 3000), JSON.stringify(await clogs("rapid-toggle")));
check("B: the badge says 1 🤖 (Dec 9, 12:50 PM)", await waitFor(`(() => { const e = document.getElementById("rapidOne"); return e && !e.hidden && e.textContent === ${JSON.stringify(BADGE)}; })()`, 3000));
check("B: the badge sits at the bolt's bottom left, the count at its top right", await ev(`(() => { const b = document.getElementById("rapidFireBtn").getBoundingClientRect(); const o = document.getElementById("rapidOne").getBoundingClientRect(); return o.left - b.left < b.width / 2 && o.bottom > b.top + b.height / 2; })()`));
check("B: the label names the agent", /One agent: DeskBot\./.test(await ev(`document.getElementById("rapidFireBtn").getAttribute("aria-label")`)), await ev(`document.getElementById("rapidFireBtn").getAttribute("aria-label")`));
check("B: the setting is the session", (await ev(`JSON.parse(localStorage.getItem("fleetvoice.rapidAgent") || "null")`)) === B || (await ev(`localStorage.getItem("fleetvoice.rapidAgent")`))?.includes(B), await ev(`localStorage.getItem("fleetvoice.rapidAgent")`));
check("B: agent-round-start with 3 loops (Flex's not among them)", (await clogs("agent-round-start")).some((e) => e.loops === 3 && !(e.refs || []).includes(ref("Flex", "L-9"))), JSON.stringify(await clogs("agent-round-start")));
await shot("single");
check("B: L-1 asked in DeskBot's voice", await waitFor(said(Q1), 10000), JSON.stringify((await ttsLog()).slice(t0)));

let away = false;
const watch = setInterval(async () => { try { if ((await ev(`__fv.state.activeId`)) !== B) away = true; } catch {} }, 250);

// His answer to L-1; the agent answers only 3.5 s later.
const d1 = (await ttsLog()).length;
const think0 = (await clogs("thinking-start")).length;
const moved0 = (await clogs("rapid-moved")).length;
const sentAt = Date.now();
await type("Matte.");
check("B: L-2 asked at once after his answer", await waitFor(said(Q2), 2500), JSON.stringify((await ttsLog()).slice(d1)));
const askMs = Date.now() - sentAt;
check("B: ... before the agent's reply came (no wait on it)", !(await ev(said(FOLLOW))) && askMs < 3000, `${askMs} ms`);
check("B: his answer went as [loop L-1]", await waitFor(sent("[loop L-1] Matte."), 6000), JSON.stringify(await getJson("/mock/sends")));
check("B: no thinking sound for it (thinking-skipped agent-round)", await waitFor(`(window.__clogData || []).some((e) => e.ev === "thinking-skipped" && e.why === "agent-round")`, 5000));
check("B: no thinking-start in the round", (await clogs("thinking-start")).length === think0, `${(await clogs("thinking-start")).length} vs ${think0}`);
// The late reply: held while he is asked L-2, placed next.
check("B: the late reply is held", await waitFor(`(window.__clogData || []).some((e) => e.ev === "agent-round-held")`, 8000));
check("B: agent-round-followup inserted next", await waitFor(`(window.__clogData || []).some((e) => e.ev === "agent-round-followup" && e.inserted === "next" && e.position === 0 && e.loop === "L-1")`, 6000), JSON.stringify(await clogs("agent-round-followup")));
await sleep(800);
check("B: the follow-up is not said over L-2 (it waits for his answer)", !(await ev(said(FOLLOW))), JSON.stringify(await ev(`(window.__clogData || []).filter((e) => /autoplay|unheard|agent-round|kept|answer-|ack|catch|parked|held/.test(e.ev)).slice(-25)`)));

// His answer to L-2: the follow-up comes next, before L-3.
const d2 = (await ttsLog()).length;
await type("Yes, order it.");
check("B: the follow-up is said next", await waitFor(said(FOLLOW), 6000), JSON.stringify((await ttsLog()).slice(d2)));
const after2 = (await ttsLog()).slice(d2);
check("B: ... before L-3", after2.findIndex((t) => t.includes(FOLLOW)) >= 0 && !after2.some((t) => t.includes(Q3)), JSON.stringify(after2));
check("B: ... led by \"From earlier:\"", after2.some((t) => t.startsWith("From earlier:") && /Got it/.test(t)), JSON.stringify(after2));
check("B: L-2 went as [loop L-2]", await waitFor(sent("[loop L-2] Yes, order it."), 6000));
await sleep(1500); // the news reply to L-2 comes and is held for the end
check("B: L-2's news is not said yet", !(await ev(said("The stencil ships Monday"))));
// His answer to the follow-up: tagged with the loop it was about; then L-3.
const d3 = (await ttsLog()).length;
await type("Satin.");
check("B: his answer to the follow-up goes as [loop L-1]", await waitFor(sent("[loop L-1] Satin."), 6000), JSON.stringify((await getJson("/mock/sends")).slice(-3)));
check("B: then L-3", await waitFor(said(Q3), 6000), JSON.stringify((await ttsLog()).slice(d3)));
const d4 = (await ttsLog()).length;
await type("Fine.");
check("B: L-3 went as [loop L-3]", await waitFor(sent("[loop L-3] Fine."), 6000));
check("B: the round ends (agent-round-end done)", await waitFor(`(window.__clogData || []).some((e) => e.ev === "agent-round-end" && e.why === "done")`, 6000), JSON.stringify(await clogs("agent-round-end")));
check("B: the news it held is said at the end", await waitFor(said("The stencil ships Monday"), 8000), JSON.stringify((await ttsLog()).slice(d4)) + JSON.stringify(await ev(`(() => { const d = window.__clogData || []; const i = d.findIndex((e) => e.ev === "agent-round-end"); return d.slice(i - 3).filter((e) => !/rapid-count|rapid-decide|open-items|loop-items|playback|tts/.test(e.ev)).slice(0, 40); })()`)));
await sleep(1500);
check("B: the [ack] to L-3 stays silent", !(await ev(said("Noted."))));
check("B: no completion line spoken", !(await ttsLog()).slice(d4).some((t) => /Lightning round complete/.test(t)));
check("B: the badge goes, the mode is off, the setting off", !(await badge()) && (await ev(`__fv.rapidNow().on`)) === false && !String(await ev(`localStorage.getItem("fleetvoice.rapidAgent")`)).includes(B), String(await ev(`localStorage.getItem("fleetvoice.rapidAgent")`)));
clearInterval(watch);
check("B: he never left DeskBot", !away && (await ev(`__fv.state.activeId`)) === B);
check("B: never moved to Flex", !(await clogs("rapid-moved")).slice(moved0).some((e) => e.to === F));
check("B: the answers were recorded", await waitFor(`fetch("/mock/loop-answers").then((r) => r.json()).then((l) => ["L-1", "L-2", "L-3"].every((i) => l.some((x) => x.ref === "DeskBot@redmac/" + i)))`, 4000), JSON.stringify(await getJson("/mock/loop-answers")));
check("B: the loop timers recorded each loop", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "loop-timer-stop" && e.source === "round").length >= 3`, 4000), JSON.stringify(await clogs("loop-timer-stop")));
const items = await clogs("agent-round-item");
check("B: agent-round-item for each (3 loops and 1 follow-up)", items.filter((e) => e.type === "loop").length === 3 && items.filter((e) => e.type === "followup").length === 1, JSON.stringify(items));

// C. A reload in the mode: the badge is back, the round goes on after his first touch.
await feed([loop("DeskBot", B, "L-5", "Pick the box size."), loop("Flex", F, "L-9", Q9, { due: "2026-12-06" })]);
await ev(`(window.__fv.rapidNow().onAt = 0, true)`);
await tapBolt();
await sleep(300);
await tapBolt();
check("C: one agent again", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "agent-round-start").length >= 2`, 5000));
await sleep(800);
await cdp("Page.reload");
await sleep(500);
check("C: reloaded", await waitFor("!!window.__fv && !!__fv.boltTapped && __fv.state.bootRestored", 20000));
check("C: the badge is back after the reload", await waitFor(`(() => { const e = document.getElementById("rapidOne"); return e && !e.hidden; })()`, 8000));
await ev(`(document.body.click(), true)`);
check("C: the round is taken up (agent-round-start reload)", await waitFor(`(window.__clogData || []).some((e) => e.ev === "agent-round-start" && e.how === "reload")`, 10000), JSON.stringify(await clogs("agent-round-end")));
check("C: it asks the loop", await waitFor(said("Pick the box size."), 15000), JSON.stringify((await ttsLog()).slice(-6)) + JSON.stringify(await ev(`(window.__clogData || []).filter((e) => /agent-round|rapid-toggle|speak-|loop-fetch|tts|unheard/.test(e.ev)).slice(-20)`)));
await tapBolt();
check("C: a tap turns it off: badge gone", await waitFor(`(() => { const e = document.getElementById("rapidOne"); return e && e.hidden; })()`, 4000));
// D. The bolt more than 10 s after the round last changed mode by his press: off (Casey, Dec 9,
// about 1:20 PM: [the owner's words, omitted]
// ).
await feed([loop("DeskBot", B, "L-6", "Pick the label colour."), loop("DeskBot", B, "L-7", "Pick the font."), loop("Flex", F, "L-9", Q9, { due: "2026-12-06" })]);
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
await sleep(500);
const toggles = async () => await clogs("rapid-toggle");
let tg0 = (await toggles()).length;
await tapBolt();
check("D: a tap: the full round on", await waitFor(`__fv.rapidNow().on === true`, 3000));
await ev(`(__fv.rapidNow().modeAt = Date.now() - 11000, true)`); // on for 11 s
await tapBolt();
check("D: 11 s in the full round, a tap: off (not the group)", await waitFor(`__fv.rapidNow().on === false`, 3000) && !(await toggles()).slice(tg0).some((e) => e.mode === "select"), JSON.stringify((await toggles()).slice(tg0)));
check("D: logged off, past-10s, about 11 s", (await toggles()).slice(tg0).some((e) => e.mode === "off" && e.why === "past-10s" && e.secs >= 11 && e.secs < 13), JSON.stringify((await toggles()).slice(tg0)));
tg0 = (await toggles()).length;
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
await tapBolt();
await sleep(300);
await ev(`(__fv.rapidNow().modeAt = Date.now() - 3000, true)`); // on for 3 s
await tapBolt();
check("D: 3 s in the full round, a tap: the group (as before)", await waitFor(`(window.__clogData || []).slice(-60).some((e) => e.ev === "rapid-toggle" && e.mode === "select" && e.why === "cycle")`, 3000) && (await ev(`__fv.rapidNow().on`)) === true, JSON.stringify((await toggles()).slice(tg0)));
check("D: the step to the group starts a fresh 10 s", (await ev(`Date.now() - __fv.rapidNow().modeAt`)) < 2000, String(await ev(`Date.now() - __fv.rapidNow().modeAt`)));
await ev(`(__fv.rapidNow().modeAt = Date.now() - 11000, true)`); // in the group for 11 s
await tapBolt();
check("D: 11 s in the group, a tap: off", await waitFor(`__fv.rapidNow().on === false`, 3000) && (await toggles()).slice(tg0).some((e) => e.mode === "off" && e.why === "past-10s"), JSON.stringify((await toggles()).slice(tg0)));
tg0 = (await toggles()).length;
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
await tapBolt();
await sleep(300);
await tapBolt();
await waitFor(`(window.__clogData || []).slice(-60).some((e) => e.ev === "rapid-toggle" && e.mode === "select")`, 3000);
await ev(`(__fv.rapidNow().modeAt = Date.now() - 3000, true)`); // in the group for 3 s
await tapBolt();
check("D: 3 s in the group, a tap: today's next step (off, by the cycle)", await waitFor(`__fv.rapidNow().on === false`, 3000) && (await toggles()).slice(tg0).some((e) => e.mode === "off" && e.why === "cycle"), JSON.stringify((await toggles()).slice(tg0)));

// The forward-only gate (forwardgate.js) with the round: the app's question, the agent's follow-up and
// the news at the end are never held back as playback going backwards.
const backward = await clogs("speech-backward-blocked");
check("no reply of the round blocked as backward", backward.length === 0, JSON.stringify(backward.slice(0, 3)));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(fails ? `${fails} FAILED` : "agentround ok");
process.exit(fails ? 1 : 0);
