// Headless check: Lightning round caught up (H-046; Casey, Dec 8, 2026, about 2:40 AM: [the owner's words, omitted]
//
//
// ).
// The real app.js against the mock bridge, round on, one loop agent waiting:
//  1. the next-agent button shows, the bolt is not green
//  2. his press takes him there; nobody after: the button vacant, its place kept (no shift)
//  3. answered and gone: caught up, the bolt's green outline, the round stays on
//  4. next at the end: the end sound every press by every path (a, then b and c by the setting),
//     off and muted silent; the edge swipe too
//  5. a new item: brought and spoken by itself; the outline goes
//  6. off: hidden, no outline, no sound
//   node web/tests/roundend.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("re")}`,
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
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const ttsLog = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
const active = () => ev("__fv.state.activeId");
const last = () => ev("JSON.stringify(__fv.rapidNow().last)");


const A = "11111111-aaaa-4bbb-8ccc-000000000001";
const L = ["L1", "L2"].map((n, i) => ({ sid: `99999999-aaaa-4bbb-8ccc-00000000000${i + 1}`, name: `LoopBot${i + 1}` }));
for (const l of L) await mockPost("/mock/session", { session_id: l.sid, name: l.name, machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam" });
const loopOf = (l, i) => ({ ref: `${l.name}@redmac/L-${i + 1}`, id: `L-${i + 1}`, agent: l.name, machine: "redmac", sid: l.sid, line: `Loop ${i + 1} of ${l.name}. Closes when he says so.`, source: "title", sig: `s${i + 1}`, due: "", since: "2026-11-20" });
const setLoops = (items) => mockPost("/mock/loops", { on: true, excluded: {}, by_agent: {}, items });
await setLoops([loopOf(L[0], 0)]);

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor(`!!window.__fv && !!__fv.roundEndNext && ${JSON.stringify(L.map((l) => l.sid))}.every((s) => __fv.state.sessions.some((x) => x.session_id === s))`, 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
await ev(`(document.body.click(), true)`);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(1200);
check("the loop is read", await waitFor(`(window.__clogData || []).filter((e) => e.ev === "rapid-count").slice(-1).some((e) => e.loops === 1)`, 15000), JSON.stringify((await clogs("rapid-count")).slice(-2)));
await ev(`(__fv.rapidNow().done = __fv.rapidQueue().flatMap((c) => c.keys || [c.key]), true)`); // the mock's own replies: dealt with
// Spy on the cue player: the end sounds it is asked for.
// Since Dec 10 the press sounds play on the cue player's own element (cues.sfx); chime kept for an older page.
await ev(`(() => { const c = __fv.cues; window.__endChimes = []; const spy = (k) => { const o = c[k].bind(c); c[k] = (n, opt) => (String(n).startsWith("round_end_") && __endChimes.push(n), o(n, opt)); }; spy("chime"); if (c.sfx) spy("sfx"); return true; })()`);
const chimes = () => ev("window.__endChimes.slice()");
const atEnd = () => clogs("rapid-next-at-end");
const btn = `document.querySelector("#transport .tp-agent")`;
const bolt = `document.getElementById("rapidFireBtn")`;
const rect = (sel) => ev(`(() => { const r = ${sel}.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width)]; })()`);

// On, the flood guard's batch done, he is on A by his own choice; LoopBot1 waits.
await ev(`(__fv.rapidSet(true, "tap"), __fv.loops().state.batch = { refs: [], done: true }, __fv.rapidNow().firstAction = null,
  __fv.rapidNow().visit = { sid: ${JSON.stringify(A)}, by: "manual", at: Date.now(), answeredAt: 0 }, true)`);

// 1. Somebody to go to: the next-agent button there and pressable; the bolt not green.
check("1: next-agent button shown (a loop agent waits)", await waitFor(`!${btn}.hidden && !${btn}.classList.contains("vacant") && !${btn}.disabled && getComputedStyle(${btn}).visibility === "visible"`, 6000));
check("1: the bolt has no green outline", !(await ev(`${bolt}.classList.contains("caught-up")`)));
const nextRect0 = await rect(`document.querySelector("#transport .tp-next")`);
const agentRect0 = await rect(btn);

// 2. His press goes there; nobody after it: the button vacant, its place kept.
await ev(`(${btn}.click(), true)`);
check("2: the press takes him to LoopBot1", await waitFor(`__fv.state.activeId === ${JSON.stringify(L[0].sid)}`, 10000), String(await active()));
check("2: no end sound for a press that went somewhere", (await atEnd()).length === 0 && (await chimes()).length === 0, JSON.stringify(await atEnd()));
check("2: nobody after him: the next-agent button is vacant (not visible, not pressable)", await waitFor(`${btn}.classList.contains("vacant") && getComputedStyle(${btn}).visibility === "hidden" && ${btn}.disabled && !${btn}.hidden`, 6000),
  await ev(`${btn}.className + " " + ${btn}.hidden`));
check("2: logged (rapid-next-shown false)", (await clogs("rapid-next-shown")).some((e) => e.shown === false), JSON.stringify(await clogs("rapid-next-shown")));
check("2: nothing beside it moved (Next and its own place unchanged)", JSON.stringify(await rect(`document.querySelector("#transport .tp-next")`)) === JSON.stringify(nextRect0) && JSON.stringify(await rect(btn)) === JSON.stringify(agentRect0),
  JSON.stringify({ before: [nextRect0, agentRect0], after: [await rect(`document.querySelector("#transport .tp-next")`), await rect(btn)] }));
check("2: at the last stop, its question open: not yet caught up", !(await ev(`${bolt}.classList.contains("caught-up")`)));

// 3. The question answered and the loop gone from the feed: caught up. The round stays on.
await setLoops([]);
await ev(`(__fv.rapidNow().visit && (__fv.rapidNow().visit.sentAt = Date.now(), __fv.rapidNow().visit.answeredAt = Date.now()), __fv.loops().tick(true)).then(() => true)`);
check("3: caught up: the bolt gets its green outline", await waitFor(`${bolt}.classList.contains("caught-up")`, 15000), JSON.stringify((await clogs("rapid-count")).slice(-1)));
check("3: the green is the one defined (--round-caught-up)", (await ev(`getComputedStyle(${bolt}).borderTopColor`)) === "rgb(60, 207, 142)", await ev(`getComputedStyle(${bolt}).borderTopColor`));
check("3: logged entered", (await clogs("rapid-caught-up")).some((e) => e.state === "entered"), JSON.stringify(await clogs("rapid-caught-up")));
check("3: the round is still on", await ev("__fv.rapidNow().on === true && document.getElementById('rapidFireBtn').getAttribute('aria-pressed') === 'true'"));

// 4. Next at the end: the end sound (a by default), every press, by every path; never the thud.
const n4 = (await chimes()).length;
const r4a = await ev(`__fv.buttonStepAgent("next")`);
const r4b = await ev(`__fv.buttonStepAgent("next")`);
const r4c = await ev(`Promise.resolve(__fv.buttonNextUrgent()).then((x) => x)`);
await ev(`(__fv.roundEndNext("button-presses"), true)`);
check("4: the Next agent action answers round-end each time", r4a === "round-end" && r4b === "round-end" && r4c === "round-end", JSON.stringify([r4a, r4b, r4c]));
check("4: a every press (four presses, four sounds)", JSON.stringify((await chimes()).slice(n4)) === JSON.stringify(["round_end_a", "round_end_a", "round_end_a", "round_end_a"]), JSON.stringify(await chimes()));
check("4: each logged, with how", (await atEnd()).filter((e) => e.played && e.which === "a").map((e) => e.how).join(",") === "button-step,button-step,next-urgent,button-presses", JSON.stringify(await atEnd()));
for (const x of ["b", "c"]) {
  await ev(`(localStorage.setItem("fleetvoice.roundEndSound", JSON.stringify("${x}")), true)`);
  await ev(`__fv.buttonStepAgent("next")`);
}
check("4: the setting picks b and c", JSON.stringify((await chimes()).slice(-2)) === JSON.stringify(["round_end_b", "round_end_c"]), JSON.stringify(await chimes()));
await ev(`(localStorage.setItem("fleetvoice.roundEndSound", JSON.stringify("off")), true)`);
const n4off = (await chimes()).length;
const r4off = await ev(`__fv.buttonStepAgent("next")`);
check("4: off: no sound, the old answer (none: the press's thud)", r4off === "none" && (await chimes()).length === n4off && (await atEnd()).slice(-1)[0]?.why === "off", JSON.stringify([r4off, (await atEnd()).slice(-1)]));
await ev(`(localStorage.removeItem("fleetvoice.roundEndSound"), __fv.state.talkMuted = true, true)`);
const r4m = await ev(`__fv.buttonStepAgent("next")`);
check("4: muted: no sound, logged why", r4m === "none" && (await chimes()).length === n4off && (await atEnd()).slice(-1)[0]?.why === "muted", JSON.stringify([r4m, (await atEnd()).slice(-1)]));
await ev(`(__fv.state.talkMuted = false, true)`);
const swipes = (await atEnd()).length;
await ev(`(__fv.rapidSkip(null, "swipe"), true)`);
check("4: the edge swipe at the end too", (await atEnd()).length === swipes + 1 && (await atEnd()).slice(-1)[0]?.how === "swipe", JSON.stringify((await atEnd()).slice(-1)));
check("4: still caught up and still on", await ev(`__fv.rapidNow().on && ${bolt}.classList.contains("caught-up")`));

// 5. Something new comes: brought and spoken at once, as mid-round; the green goes.
const n5 = (await ttsLog()).length;
const pre5 = (await atEnd()).length;
await setLoops([loopOf(L[1], 1)]);
await ev(`__fv.loops().tick(true).then(() => true)`);
check("5: a new loop elsewhere: the round brings him there by itself", await waitFor(`__fv.state.activeId === ${JSON.stringify(L[1].sid)}`, 20000), JSON.stringify({ active: await active(), last: await ev("JSON.stringify(__fv.rapidNow().last)") }));
check("5: and its question is spoken", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${n5}).some((x) => /Loop 2 of LoopBot/.test(x.text)))`, 15000), JSON.stringify((await ttsLog()).slice(n5)));
check("5: the green outline is gone, logged left", !(await ev(`${bolt}.classList.contains("caught-up")`)) && (await clogs("rapid-caught-up")).some((e) => e.state === "left" && e.why === "waiting"), JSON.stringify(await clogs("rapid-caught-up")));
check("5: no end sound on the way (nobody pressed)", (await atEnd()).length === pre5);

// 6. The round off: no outline, the button hidden as before.
await ev(`(__fv.rapidSet(false, "tap"), true)`);
check("6: off: the button hidden, no outline", await waitFor(`${btn}.hidden && !${bolt}.classList.contains("caught-up")`, 4000));
check("6: off: a next press is no end sound", !(await ev(`__fv.roundEndNext("screen")`)) && (await atEnd()).length === pre5);
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(fails ? `${fails} FAILED` : "roundend ok");
process.exit(fails ? 1 : 0);
