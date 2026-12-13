// Headless check: the open loops list (the bolt held) and the list round, over a fixture feed, with
// no extension (the mock is started with AO_EXTENSIONS=off). Casey, Dec 6: the bolt held opens [the owner's words, omitted]
// ;
// the lists as sections; sort by priority, agent, time; the list round speaks each item and takes
// one answer.
//  1. a tap still toggles Lightning round; held, the list opens (screenshots at 390 px, 3 sorts)
//  2. picking a row takes him to that agent and closes the list
//  4. to-dos: a typed answer goes as one answer
//  5. loop timers: the list round's time is not counted
//   node voice/web/tests/listround.check.mjs [screenshot-dir]        (needs Chrome and node 22)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHOTS = process.argv[2] || "";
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

process.env.AO_EXTENSIONS = "off"; // the product alone: the mock serves no extension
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
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, name), Buffer.from(r.result.data, "base64"));
};

const A = "11111111-aaaa-4bbb-8ccc-000000000001";
const B = "88888888-aaaa-4bbb-8ccc-0000000000b1";
const F = "88888888-aaaa-4bbb-8ccc-0000000000f1";
await mockPost("/mock/session", { session_id: B, name: "DeskBot", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam" });
await mockPost("/mock/session", { session_id: F, name: "ZestFX", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 90000, voice: "am_adam" });
const day = (k) => { const d = new Date(); d.setDate(d.getDate() + k); return d.toISOString().slice(0, 10); };
await mockPost("/mock/loops-all", { at: Date.now() / 1000, items: [
  { ref: "DeskBot@redmac/L-44", id: "L-44", agent: "DeskBot", machine: "redmac", sid: B, line: "Holiday rollout critique: review it?", due: day(-4), overdue: true, since: day(-10), estimate_min: 15, why: "" },
  { ref: "ZestFX@redmac/L-9", id: "L-9", agent: "ZestFX", machine: "redmac", sid: F, line: "Matte or gloss for the boards?", due: "", since: day(-3), estimate_min: 2, why: "" },
  { ref: "DeskBot@redmac/L-47", id: "L-47", agent: "DeskBot", machine: "redmac", sid: B, line: "Pocket Portal orders: shipping plan", due: day(1), since: day(-1), estimate_min: null, why: "" },
  { ref: "ZestFX@redmac/L-12", id: "L-12", agent: "ZestFX", machine: "redmac", sid: F, line: "Talk through the cube wiring plan", due: "", since: day(-20), estimate_min: null, why: "deferred" }] });
const todo = (id, title, est, kind = "quick") => ({ feed: "todos", id, title, line: kind === "quick" ? `${title}, about ${est} minutes. Do it now?` : `${title}. Still on, park it with a date, or drop it?`, estimate_min: est, kind, not_before: "" });
await mockPost("/mock/listround", { on: true, mode: "all",
  todos: { ok: true, items: [todo("water-plants", "Water the plants", 10), todo("shop-cleanup", "Shop cleanup", null, "project")], weekend: true },
  feeds: ["todos"] });

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor("!!window.__fv && !!__fv.openLoopsList && __fv.state.sessions.some((s) => s.session_id === " + JSON.stringify(B) + ")", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
await ev(`(document.body.click(), true)`);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(1000);

// 1. A tap toggles Lightning round as before; a hold opens the list.
const tap = (holdMs) => ev(`(async () => {
  const b = document.getElementById("rapidFireBtn");
  const r = b.getBoundingClientRect();
  const o = { bubbles: true, clientX: r.x + 5, clientY: r.y + 5, pointerId: 1, pointerType: "touch" };
  b.dispatchEvent(new PointerEvent("pointerdown", o));
  await new Promise((s) => setTimeout(s, ${holdMs}));
  b.dispatchEvent(new PointerEvent("pointerup", o));
  b.click();
  return true;
})()`);
const on0 = await ev(`__fv.rapidNow().on`);
await tap(50);
check("1: a tap toggles Lightning round", (await ev(`__fv.rapidNow().on`)) === !on0);
await ev(`(__fv.rapidSet(${JSON.stringify(on0)}, "tap"), true)`); // back (since Dec 8 the bolt steps on, the selected agents, off: H-048)
check("1: and back", (await ev(`__fv.rapidNow().on`)) === on0);
await tap(750);
check("1: held, the list opens", await waitFor(`!!document.getElementById("loopsSheet") && document.querySelectorAll("#loopsSheet .loops-row").length >= 4`, 8000));
check("1: the tap that ended the hold did not toggle the mode", (await ev(`__fv.rapidNow().on`)) === on0);
const rowsText = () => ev(`[...document.querySelectorAll("#loopsSheet .loops-list")][0] ? [...[...document.querySelectorAll("#loopsSheet .loops-list")][0].querySelectorAll(".loops-line")].map((e) => e.textContent) : []`);
const pr = await rowsText();
check("1: priority order (overdue, due, then oldest)", pr[0].startsWith("Holiday") && pr[1].startsWith("Pocket") && pr[2].startsWith("Talk") && pr[3].startsWith("Matte"), JSON.stringify(pr));
const heads = await ev(`[...document.querySelectorAll("#loopsSheet .loops-section .ctl-label")].map((e) => e.textContent)`);
check("1: the to-dos section with its count (no extension: no other list)", JSON.stringify(heads) === JSON.stringify(["To-dos · 2"]), JSON.stringify(heads));
check("1: row text is selectable", (await ev(`getComputedStyle(document.querySelector("#loopsSheet .loops-row .ctl-item-text")).userSelect`)) === "text");
check("1: loops-list-open logged", (await clogs("loops-list-open")).some((e) => e.loops === 4 && e.todos === 2));
await shot("open-loops-list-390-priority-2026-12-06.png");
await ev(`([...document.querySelectorAll("#loopsSheet .loops-sort button")][1].click(), true)`);
await sleep(200);
const ag = await ev(`[...document.querySelectorAll("#loopsSheet .loops-group")].map((e) => e.textContent)`);
check("1: agent order: grouped, the most urgent agent first", JSON.stringify(ag) === JSON.stringify(["DeskBot", "ZestFX"]), JSON.stringify(ag));
check("1: the sort is remembered (synced setting)", (await ev(`localStorage.getItem("fleetvoice.loopsSort")`))?.includes("agent"));
await shot("open-loops-list-390-agent-2026-12-06.png");
await ev(`([...document.querySelectorAll("#loopsSheet .loops-sort button")][2].click(), true)`);
await sleep(200);
const tm = await rowsText();
check("1: time order: shortest estimate first, none last", tm[0].startsWith("Matte") && tm[1].startsWith("Holiday"), JSON.stringify(tm));
check("1: loops-list-sort logged", (await clogs("loops-list-sort")).length === 2);
await shot("open-loops-list-390-time-2026-12-06.png");
await ev(`(document.querySelector("#loopsSheet").scrollTop = 9999, true)`);
await sleep(150);
await shot("open-loops-list-390-sections-2026-12-06.png");
await ev(`([...document.querySelectorAll("#loopsSheet .loops-sort button")][0].click(), true)`);

// 2. A row takes him to its agent.
await ev(`([...document.querySelectorAll("#loopsSheet .loops-row[role=button]")].find((r) => r.textContent.includes("Matte")).click(), true)`);
check("2: to that agent", await waitFor(`__fv.state.activeId === ${JSON.stringify(F)}`, 6000));
check("2: the list closed", !(await ev(`!!document.getElementById("loopsSheet")`)));
check("2: loops-list-pick logged with agent and loop id", (await clogs("loops-list-pick")).some((e) => e.agent === "ZestFX" && e.id === "L-9"));
check("2: the loop's timer starts (loop timers)", (await clogs("loop-timer-start")).some((e) => e.agent === "ZestFX" && e.id === "L-9" && e.source === "list"));
const timerFrom = Date.now();
await ev(`(__fv.renderRapidCount(__fv.rapidQueue()), true)`);
const bolt = await ev(`(() => {
  const needs = __fv.rapidQueue().filter((c) => c.kind !== "unseen" && c.kind !== "loop");
  const names = new Set(needs.map((c) => { const s = __fv.state.sessions.find((x) => x.session_id === c.sid); return ((s?.persona || s?.name || c.sid) + "@" + (s?.machine || "")).toLowerCase(); }));
  return [document.getElementById("rapidCount")?.textContent || "", names.size ? String(names.size) : "", needs.length];
})()`);
check("2: the bolt counts agents that need him, never loops or list items", bolt[0] === bolt[1], JSON.stringify(bolt));

// 4. To-dos: typed answers work too.
await ev(`__fv.listRound().stop("check")`);
await ev(`(__fv.listRound().start("todos"), true)`);
check("4: the to-do's ready line", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.some((x) => x.text === "Water the plants, about 10 minutes. Do it now?"))`, 8000));
await waitFor(`["answer","reading"].includes(__fv.listRound().state.phase)`, 4000);
await sleep(6000); // the list round holds him a while: its time must not count for the loop (5)
await ev(`(document.getElementById("typeInput").value = "drop it", document.getElementById("typeForm").requestSubmit(), true)`);
check("4: drop goes as one answer", await waitFor(`fetch("/mock/listround-answers").then((r) => r.json()).then((l) => l.some((x) => x.feed === "todos" && x.id === "water-plants" && x.decision === "drop"))`, 6000));
// 5. Loop timers: leaving that agent stops the timer started in 2 and posts the visit, with no words;
// the list round's time (4) is not counted.
await ev(`__fv.listRound().stop("check")`);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
check("5: leaving stops it and posts the visit", await waitFor(`fetch("/mock/loop-times").then((r) => r.json()).then((l) => l.length === 1 && l[0].reason === "left" && l[0].loop_id === "L-9" && l[0].agent === "ZestFX" && l[0].source === "list")`, 8000), JSON.stringify(await getJson("/mock/loop-times")));
const lt = (await getJson("/mock/loop-times"))[0] || {};
check("5: only the time in front, the list round left out", lt.active_s >= 0 && lt.active_s < (Date.now() - timerFrom) / 1000 - 5, JSON.stringify([lt.active_s, (Date.now() - timerFrom) / 1000]));
check("5: no words in the visit", !JSON.stringify(lt).includes("Water the plants") && !("text" in lt));
check("5: loop-timer-stop logged with the reason", (await clogs("loop-timer-stop")).some((e) => e.id === "L-9" && e.reason === "left"));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(fails ? `${fails} FAILED` : "listround ok");
process.exit(fails ? 1 : 0);
