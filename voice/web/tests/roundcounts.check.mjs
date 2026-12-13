// Headless check: Lightning round's numbers (H-041, roundcounts.js; Casey, Dec 7, 2026, about 5:15 PM:
// [the owner's words, omitted]
//
// ; the yellow badge "it has
// today"; about 6:00 PM: [the owner's words, omitted]), at 390 px:
//  1. the bolt's yellow badge shows every stop (7 loops), on and off; the line under the name is the
//     Mac in and out of the round (no "here", no "agents"); the name and the buttons never move; then a
//     [needs you] reply (FitBot) and a permission prompt (DesignBot, no loops) make it 9
//  2. the Sessions list: everything waiting from each agent beside a small bolt (a reply and a prompt
//     count), nothing at zero, nothing for the operator (left out of the bolt too); the rows add up to
//     the bolt; rows keep their height; the bolt is a thumb-sized target clear of the text and "..."
//  3. live: a loop answered, one arriving for a new agent, one dismissed change the rows and the bolt,
//     and the rows still add up to it
//  4. a tap on the row opens the session as before (no round for one agent)
//  5. a tap on the row's bolt closes the list and starts the round for that one agent (he lands there)
//  6. an agent whose only waiting item is a reply (FitBot, its loop dismissed): its round starts on
//     that reply, said from its first sentence
//  7. an agent whose only waiting item is a permission prompt (DesignBot): its round starts there and
//     the prompt's blocked line is said
//   node web/tests/roundcounts.check.mjs        (needs Chrome and node 22)
//   SHOTS=<dir> saves round-counts-v2.png: the session page with the bolt, and the Sessions list open.
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "rc-"))}`,
  "--mute-audio", "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => { mock.kill(); chrome.kill("SIGKILL"); });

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
  if (d.method === "Fetch.requestPaused") {
    // The usage pill as in the approved mockup: the plan's 7 day share only.
    const body = JSON.stringify({ rows: [{ scope: "All models", five_hour: { pct: 12, resets_in: "3h10m" }, seven_day: { pct: 30, resets_in: "1d14h", resets_at: "2099-11-14T08:00:00+00:00" } }], account: { email: "mock@example.com", machine: "mock" }, fetched_at: null });
    cdp("Fetch.fulfillRequest", { requestId: d.params.requestId, responseCode: 200, responseHeaders: [{ name: "Content-Type", value: "application/json" }], body: Buffer.from(body).toString("base64") });
  }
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
const shots = [];
const grab = async (label) => {
  if (!process.env.SHOTS) return;
  await sleep(400);
  const r = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 390, height: 844, scale: 2 } });
  shots.push({ label, data: r.result.data });
};

const F = "99999999-aaaa-4bbb-8ccc-0000000000f1"; // ZestFX, pinned
const L = "99999999-aaaa-4bbb-8ccc-0000000000f2"; // a long name
const H = "55555555-aaaa-4bbb-8ccc-000000000005"; // FitBot (mock row)
const V = "22222222-aaaa-4bbb-8ccc-000000000002"; // Sketch2CNC (mock row, no loops at first)
const OP = "44444444-aaaa-4bbb-8ccc-000000000004"; // the operator (mock row)
const D = "99999999-aaaa-4bbb-8ccc-0000000000f3"; // DesignBot: a permission prompt, no loops
const LONG = "Retro Core (Blue Mac) lighting rig rebuild";
const row = (session_id, name, extra = {}) => ({ session_id, name, persona: name, machine: "bluemac", cwd: `/Users/me/code/${name.replace(/\W+/g, "")}`, attachable: true, owner: null, mode: "relay", live: true, state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam", model: "claude-opus-5-5", effort: "high", permission_mode: "bypassPermissions", ...extra });
await mockPost("/mock/session", row(F, "ZestFX"));
await mockPost("/mock/session", row(L, LONG));
const loop = (agent, n, sid, mac = "bluemac") => ({ ref: `${agent}@${mac}/L-${n}`, id: `L-${n}`, agent, machine: mac, sid, line: `${agent} question ${n}.`, source: "title", sig: `s${n}`, due: "", since: "2026-12-01" });
const items = [loop("ZestFX", 1, F), loop("ZestFX", 2, F), loop("ZestFX", 3, F), loop(LONG, 4, L), loop(LONG, 5, L), loop(LONG, 6, L), loop("FitBot", 7, H, "redmac"), loop("operator", 9, OP, "redmac")];
await mockPost("/mock/loops", { on: true, excluded: {}, by_agent: {}, items });

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Fetch.enable", { patterns: [{ urlPattern: "*/api/quota" }] });
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor(`!!window.__fv && !!__fv.rapidSet && __fv.state.sessions.some((s) => s.session_id === ${JSON.stringify(L)})`, 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
await ev(`__fv.selectSession(${JSON.stringify(F)}).then(() => true)`);
await ev(`__fv.loops().tick(true).then(() => true)`);
await ev(`(__fv.rapidNow().done = __fv.rapidQueue().flatMap((c) => c.keys), true)`); // the mock's other needs aside: loops only

const sub = () => ev(`document.querySelector("#activeName > .an-machine")?.textContent || ""`);
const bolt = () => ev(`(() => { const el = document.getElementById("rapidCount"); return el.hidden ? "" : el.textContent; })()`);
const geo = () => ev(`(() => {
  const r = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return [Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height)]; };
  return { name: r("activeName"), ctl: r("activeCtl"), bolt: r("rapidFireBtn"), roster: r("rosterToggle") };
})()`);
const rows = () => ev(`(() => { const o = {}; for (const li of document.getElementById("sessionList").children) { const sid = li.querySelector(":scope > button.session")?.dataset.sid; if (!sid) continue; o[sid.slice(-2)] = li.querySelector(":scope > .s-bolts > .s-loops .s-loops-n")?.textContent || ""; } return o; })()`);
const rowsSum = `[...document.querySelectorAll("#sessionList .s-loops-n")].reduce((a, e) => a + Number(e.textContent || 0), 0)`;
const sumsUp = `(${rowsSum} === Number(document.getElementById("rapidCount").textContent || 0))`;
const rowsWant = (want) => `(() => { const o = {}; for (const li of document.getElementById("sessionList").children) { const sid = li.querySelector(":scope > button.session")?.dataset.sid; if (sid) o[sid.slice(-2)] = li.querySelector(":scope > .s-bolts > .s-loops .s-loops-n")?.textContent || ""; } const w = ${JSON.stringify(want)}; return Object.keys(w).every((k) => o[k] === w[k]); })()`;

// 1. The bolt, off then on; the line under the name stays the Mac.
check("1: off, the line is the Mac", await waitFor(`/bluemac$/.test(document.querySelector("#activeName > .an-machine")?.textContent || "")`, 8000), await sub());
// The operator's own loops are left out again (Dec 8, about 9:55 AM, H-023): 7 loops of others, its 1 not counted.
check("1: off, the yellow badge shows every stop (7, the operator's own loop left out)", await waitFor(`document.getElementById("rapidCount").textContent === "7" && !document.getElementById("rapidCount").hidden`, 6000), await bolt());
const off = await geo();
await ev(`(__fv.rapidSet(true, "synced"), true)`);
await ev(`__fv.selectSession(${JSON.stringify(F)}).then(() => true)`);
await sleep(1200);
check("1: on, the badge still 7", (await bolt()) === "7", await bolt());
check("1: on, the line under the name is still the Mac (no 'here', no 'agents')", /bluemac$/.test(await sub()) && !/here|agent/.test(await sub()), await sub());
check("1: the name and the buttons where they were", JSON.stringify(await geo()) === JSON.stringify(off), JSON.stringify([off, await geo()]));
check("1: the badge is the yellow round one", await ev(`(() => { const c = getComputedStyle(document.getElementById("rapidCount")); return parseFloat(c.borderTopLeftRadius) >= 7 && c.position === "absolute" && c.backgroundColor !== "rgba(0, 0, 0, 0)"; })()`));
await ev(`(__fv.rapidSet(false, "synced"), true)`); // off again: the needs below must not move him
// A [needs you] reply on FitBot (it has a loop too) and a permission prompt on DesignBot (no loops); the operator's own prompt (left out).
const now = Date.now();
await mockPost("/mock/session", { session_id: H, last_active: now - 20000 }); // active lately: its receipts are read
await mockPost("/mock/receipts", { sid: H, rows: [{ turn_id: "hb-1", texts: ["The lab results came in.", "Should I book the follow-up for Thursday?"], declared: "needs", sentences: 2, heard: 0, seen: null, ended: true, t0: (now - 30000) / 1000, ts: (now - 30000) / 1000 }] });
await mockPost("/mock/session", row(D, "DesignBot", { machine: "redmac", state: "needs_attention", need: "Allow Bash: npm test?", need_at: Math.floor(now / 1000) }));
await mockPost("/mock/session", { session_id: OP, state: "needs_attention", need: "Allow Edit?", need_at: Math.floor(now / 1000) });
await ev(`__fv.loadSessions().then(() => true)`);
check("1: a reply and a prompt that need him (the operator's prompt still left out): the badge 9", await waitFor(`document.getElementById("rapidCount").textContent === "9"`, 15000), JSON.stringify([await bolt(), await ev(`__fv.rapidQueue().map((c) => c.kind + ":" + c.sid.slice(-2))`)]));
await grab("Session page: the bolt's badge is the total (9)");

// 2. The Sessions list.
// ZestFX pinned too (after the bridge's pins are read): a pinned row with loops shows its handle and the bolt together.
await ev(`(__fv.state.pins = [...(__fv.state.pins || []), { persona: "ZestFX", dir: "bluemac:/Users/me/code/ZestFX", name: "ZestFX" }], __fv.renderRoster(), true)`);
await ev(`(document.getElementById("rosterToggle").click(), true)`);
check("2: the list opens", await waitFor(`document.body.classList.contains("roster-open")`, 3000));
await sleep(800); // the drawer slides in
const r0 = await rows();
check("2: everything waiting from each agent: ZestFX 3, the long name 3, FitBot 2 (a loop and its reply), DesignBot 1 (a prompt)", r0.f1 === "3" && r0.f2 === "3" && r0["05"] === "2" && r0.f3 === "1", JSON.stringify(r0));
check("2: zero shows nothing (Sketch2CNC, DeskBot)", r0["02"] === "" && r0["03"] === "", JSON.stringify(r0));
check("2: the operator shows nothing (its loop and prompt left out of the bolt too)", r0["04"] === "", JSON.stringify(r0));
check("2: the rows add up to the bolt", await ev(rowsSum) === Number(await bolt()), JSON.stringify([await ev(rowsSum), await bolt()]));
const lay = () => ev(`(() => {
  const out = [];
  for (const li of document.getElementById("sessionList").children) {
    const b = li.querySelector(":scope > button.session"); if (!b) continue;
    const lb = li.querySelector(":scope > .s-bolts > .s-loops")?.getBoundingClientRect();
    const more = li.querySelector(":scope > .s-more").getBoundingClientRect();
    const top = b.querySelector(".s-top"); const kids = [...top.children].map((k) => k.getBoundingClientRect()).filter((x) => x.width);
    const textRight = Math.max(...kids.map((x) => x.right));
    out.push({ sid: b.dataset.sid.slice(-2), h: Math.round(li.getBoundingClientRect().height), lb: lb && [Math.round(lb.left), Math.round(lb.width), Math.round(lb.height), Math.round(lb.right)], moreL: Math.round(more.left), textRight: Math.round(textRight), pinned: li.classList.contains("pin-li") });
  }
  return out;
})()`);
const withN = await lay();
check("2: the pinned row keeps its handle", withN.some((x) => x.sid === "f1" && x.pinned), JSON.stringify(withN));
check("2: the bolt is a thumb-sized target (40 px or more each way)", withN.filter((x) => x.lb).every((x) => x.lb[1] >= 40 && x.lb[2] >= 40), JSON.stringify(withN));
check("2: clear of the '...' button and of the title's text", withN.filter((x) => x.lb).every((x) => x.lb[3] <= x.moreL && x.textRight <= x.lb[0] + 1), JSON.stringify(withN));
if (process.env.SHOTS) {
  // The picture: every row with a number on screen (ZestFX's row at the top of the list).
  const seen = await ev(`(() => {
    const li = document.querySelector('#sessionList button.session[data-sid=${JSON.stringify(F)}]').closest("li");
    let sp = li.parentElement;
    while (sp && !(sp.scrollHeight > sp.clientHeight && /auto|scroll/.test(getComputedStyle(sp).overflowY))) sp = sp.parentElement;
    const stick = [...sp.querySelectorAll("*")].find((e) => getComputedStyle(e).position === "sticky" && !li.contains(e));
    const top = stick ? stick.getBoundingClientRect().bottom : sp.getBoundingClientRect().top;
    sp.scrollTop += li.getBoundingClientRect().top - top - 6;
    return [...document.querySelectorAll("#sessionList .s-loops")].every((b) => { const r = b.getBoundingClientRect(); return r.top >= top && r.bottom <= innerHeight; });
  })()`);
  console.log(`     picture: every numbered row on screen: ${seen}`);
}
await grab("Sessions list: each agent's share (3 + 1 + 3 + 2 = 9)");
// The same rows with no numbers (as before this branch): the heights must match.
const bare = await ev(`(() => { const keep = __fv.state.rapid.countItems; __fv.state.rapid.countItems = null; __fv.renderRoster(); const h = {}; for (const li of document.getElementById("sessionList").children) { const b = li.querySelector(":scope > button.session"); if (b) h[b.dataset.sid.slice(-2)] = Math.round(li.getBoundingClientRect().height); } __fv.state.rapid.countItems = keep; __fv.renderRoster(); return h; })()`);
check("2: every row keeps its height", withN.every((x) => bare[x.sid] === x.h), JSON.stringify([bare, withN.map((x) => [x.sid, x.h])]));

// 3. Live.
await ev(`(__fv.loops().record(${JSON.stringify(L)}, { ref: ${JSON.stringify(items[3].ref)}, sig: "s4" }, {}, "Yes."), true)`);
check("3: answered: the long name's row 2, the bolt 8, the rows add up", await waitFor(`${rowsWant({ f2: "2", f1: "3" })} && document.getElementById("rapidCount").textContent === "8" && ${sumsUp}`, 4000), JSON.stringify([await rows(), await bolt()]));
await mockPost("/mock/loops", { on: true, excluded: {}, by_agent: {}, items: [...items, loop("Sketch2CNC", 8, V, "redmac")] });
await ev(`__fv.loops().tick(true).then(() => true)`);
check("3: a loop arrives: Sketch2CNC's row shows 1, the bolt 9, the rows add up", await waitFor(`${rowsWant({ "02": "1" })} && document.getElementById("rapidCount").textContent === "9" && ${sumsUp}`, 4000), JSON.stringify([await rows(), await bolt()]));
await ev(`(__fv.loops().hide(${JSON.stringify(items[6].ref)}, ${JSON.stringify(items[6].sig)}), true)`);
check("3: dismissed: FitBot's row shows 1 (its reply), the bolt 8, the rows add up", await waitFor(`${rowsWant({ "05": "1" })} && document.getElementById("rapidCount").textContent === "8" && ${sumsUp}`, 4000), JSON.stringify([await rows(), await bolt()]));

// 3b. Sorted by open loops (V-147; Casey, Dec 7: [the owner's words, omitted]):
// the rows' own numbers, most first after the pins; none and ties keep the Needs attention order; a
// changed number re-sorts the list.
const setSort = (v) => ev(`(() => { const s = document.getElementById("rosterSort"); s.value = ${JSON.stringify(v)}; s.dispatchEvent(new Event("change")); return s.value; })()`);
const order = () => ev(`[...document.querySelectorAll("#sessionList > li > button.session")].map((b) => ({ sid: b.dataset.sid.slice(-2), pinned: b.classList.contains("pinned"), n: Number(b.parentElement.querySelector(":scope > .s-bolts > .s-loops .s-loops-n")?.textContent || 0) }))`);
const sortWas = await ev(`document.getElementById("rosterSort").value`);
check("3b: the option is there, labelled Open loops", await ev(`document.querySelector('#rosterSort option[value="loops"]')?.textContent === "Open loops"`));
await setSort("attention");
const attn = (await order()).filter((x) => !x.pinned).map((x) => x.sid);
check("3b: chosen", (await setSort("loops")) === "loops" && await ev(`__fv.state.rosterSort === "loops"`));
const o1 = await order();
const un1 = o1.filter((x) => !x.pinned);
check("3b: pins first, then most waiting first", o1.findIndex((x) => !x.pinned) >= o1.filter((x) => x.pinned).length && un1.every((x, i) => i === 0 || un1[i - 1].n >= x.n) && un1[0]?.n === Math.max(...un1.map((x) => x.n)) && un1[0].n > 0, JSON.stringify(o1));
const keeps = (list) => [...new Set(list.map((x) => x.n))].every((n) => JSON.stringify(list.filter((x) => x.n === n).map((x) => x.sid)) === JSON.stringify(attn.filter((sid) => list.find((x) => x.sid === sid && x.n === n))));
check("3b: rows with none and ties keep the Needs attention order", keeps(un1), JSON.stringify([attn, un1]));
await mockPost("/mock/loops", { on: true, excluded: {}, by_agent: {}, items: [...items, loop("Sketch2CNC", 8, V, "redmac"), loop("Sketch2CNC", 10, V, "redmac"), loop("Sketch2CNC", 11, V, "redmac")] });
await ev(`__fv.loops().tick(true).then(() => true)`);
check("3b: a number changes: Sketch2CNC (3) moves to the top of the unpinned rows", await waitFor(`(() => { const b = [...document.querySelectorAll("#sessionList > li > button.session:not(.pinned)")][0]; return b?.dataset.sid.slice(-2) === "02" && b.parentElement.querySelector(".s-loops-n")?.textContent === "3"; })()`, 4000), JSON.stringify(await order()));
const un2 = (await order()).filter((x) => !x.pinned);
check("3b: still most first, ties in the Needs attention order", un2.every((x, i) => i === 0 || un2[i - 1].n >= x.n) && keeps(un2), JSON.stringify(un2));
await mockPost("/mock/loops", { on: true, excluded: {}, by_agent: {}, items: [...items, loop("Sketch2CNC", 8, V, "redmac")] });
await ev(`__fv.loops().tick(true).then(() => true)`);
check("3b: back to 1: Sketch2CNC leaves the top", await waitFor(`${rowsWant({ "02": "1" })} && [...document.querySelectorAll("#sessionList > li > button.session:not(.pinned)")][0]?.dataset.sid.slice(-2) !== "02"`, 4000), JSON.stringify(await order()));
await setSort(sortWas);

// 4. The row itself: opens the session, no round for one agent.
await ev(`(document.querySelector('#sessionList button.session[data-sid=${JSON.stringify(L)}]').click(), true)`);
check("4: a tap on the row opens that session", await waitFor(`__fv.state.activeId === ${JSON.stringify(L)}`, 5000), await ev(`__fv.state.activeId`));
await sleep(600);
check("4: and starts no round for one agent", await ev(`!__fv.agentRound().on() && !__fv.agentRound.starting`), JSON.stringify(await ev(`[__fv.agentRound().on(), __fv.agentRound.starting || null]`)));

// 5. The row's bolt: the list closes, the round for ZestFX alone starts, he lands there.
await ev(`(document.body.classList.contains("roster-open") || document.getElementById("rosterToggle").click(), true)`);
await waitFor(`document.body.classList.contains("roster-open")`, 3000);
await sleep(800);
await ev(`(document.querySelector('#sessionList button.session[data-sid=${JSON.stringify(F)}]').parentElement.querySelector(".s-loops").click(), true)`);
check("5: the list closes", await waitFor(`!document.body.classList.contains("roster-open")`, 3000));
check("5: a round for ZestFX alone, and he is on ZestFX", await waitFor(`__fv.agentRound().on() && __fv.agentRound().sid() === ${JSON.stringify(F)} && __fv.state.activeId === ${JSON.stringify(F)} && __fv.state.rapid.on`, 8000), JSON.stringify(await ev(`[__fv.agentRound().on(), __fv.agentRound().sid(), __fv.state.activeId, __fv.state.rapid.on]`)));
check("5: its stops are ZestFX's loops (3)", await ev(`__fv.agentRound().state.queue.length + (__fv.agentRound().state.cur ? 1 : 0) === 3 && [...__fv.agentRound().state.queue, __fv.agentRound().state.cur?.item].filter(Boolean).every((it) => it.agent === "ZestFX")`), JSON.stringify(await ev(`[__fv.agentRound().state.queue.map((x) => x.ref), __fv.agentRound().state.cur?.item?.ref]`)));
check("5: the bolt shows the one-agent '1'", await waitFor(`!document.getElementById("rapidOne").hidden`, 3000));

// 6. A reply only (FitBot, its loop dismissed in 3): its round starts on that reply.
const tts = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
const t6 = (await tts()).length;
const tapRowBolt = async (sid) => {
  await ev(`(document.body.classList.contains("roster-open") || document.getElementById("rosterToggle").click(), true)`);
  await waitFor(`document.body.classList.contains("roster-open")`, 3000);
  await sleep(800);
  return ev(`(() => { const b = document.querySelector('#sessionList button.session[data-sid=${JSON.stringify(sid)}]')?.parentElement.querySelector(".s-loops"); if (!b) return false; b.click(); return true; })()`);
};
check("6: FitBot's row has its bolt (a reply only)", await tapRowBolt(H));
check("6: a round for FitBot alone, and he is on FitBot", await waitFor(`__fv.agentRound().on() && __fv.agentRound().sid() === ${JSON.stringify(H)} && __fv.state.activeId === ${JSON.stringify(H)}`, 8000), JSON.stringify(await ev(`[__fv.agentRound().on(), __fv.agentRound().sid(), __fv.state.activeId]`)));
check("6: its first stop is that reply", await waitFor(`String(__fv.agentRound().state.cur?.turn) === "hb-1"`, 8000), JSON.stringify(await ev(`[__fv.agentRound().state.cur, __fv.agentRound().state.followups.length, __fv.agentRound().state.queue.length]`)));
check("6: said from its first sentence", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${t6}).some((x) => /lab results came in/.test(x.text)))`, 10000), JSON.stringify((await tts()).slice(t6)));

// 7. A permission prompt only (DesignBot): its round starts there and the blocked line is said.
const t7 = (await tts()).length;
check("7: DesignBot's row has its bolt (a prompt only)", await tapRowBolt(D));
check("7: a round for DesignBot alone, and he is on DesignBot", await waitFor(`__fv.agentRound().on() && __fv.agentRound().sid() === ${JSON.stringify(D)} && __fv.state.activeId === ${JSON.stringify(D)}`, 8000), JSON.stringify(await ev(`[__fv.agentRound().on(), __fv.agentRound().sid(), __fv.state.activeId]`)));
check("7: the prompt's blocked line is said", await waitFor(`fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.slice(${t7}).some((x) => /DesignBot/.test(x.text) && /needs you/.test(x.text)))`, 10000), JSON.stringify((await tts()).slice(t7)));
check("7: the one-agent '1' stays on (it waits for DesignBot's next reply)", await ev(`!document.getElementById("rapidOne").hidden`));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

// The handoff picture: the two screens side by side, drawn by this same Chrome.
if (process.env.SHOTS && shots.length) {
  const html = `<html><body style="margin:0;background:#eef0f3;font:600 22px -apple-system,Helvetica,sans-serif;color:#1d2330">
    <div style="padding:28px 36px 8px;font-size:30px">Round counts v2: the total on the bolt, each agent's share in the Sessions list (they add up)</div>
    <div style="display:flex;gap:40px;padding:16px 36px 36px">${shots.map((s) => `<div><div style="margin:8px 0 14px">${s.label}</div><img src="data:image/png;base64,${s.data}" style="width:780px;height:1688px;border-radius:28px;box-shadow:0 4px 18px rgba(0,0,0,.25)"></div>`).join("")}</div></body></html>`;
  const W = 36 * 2 + shots.length * 780 + (shots.length - 1) * 40;
  await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: 1900, deviceScaleFactor: 1, mobile: false });
  await cdp("Page.navigate", { url: `data:text/html;base64,${Buffer.from(html).toString("base64")}` });
  await sleep(1200);
  const r = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: W, height: 1900, scale: 1 } });
  const out = join(process.env.SHOTS, "round-counts-v2.png");
  writeFileSync(out, Buffer.from(r.result.data, "base64"));
  console.log(`     saved ${out}`);
}

console.log(fails ? `${fails} failed` : "all ok");
process.exit(fails ? 1 : 0);
