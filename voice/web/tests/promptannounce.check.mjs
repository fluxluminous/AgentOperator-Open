// Headless check: a prompt in his way announces itself (promptannounce.js; Casey, Dec 6, 10:32 AM:
// [the owner's words, omitted]
// ). The real app.js against the mock bridge in
// delivery mode, the session's terminal faked (a choice prompt on /screen, answers taken):
//  1. the 10:30 AM replay: he speaks to the session he is in while its terminal shows a menu; his
//     message is held (code menu): logged send-held-by-prompt, the needs knock once (the send's own
//     bell 5 s later is skipped), the wait line and the prompt's line said at once, the card up for
//     that session, never over the talk button or the text field; one press answers it and his
//     held message goes by itself (send-released-after-prompt)
//  2. a prompt comes up in the session he is in (no message of his waiting): announced once
//  3. mid-hold: the knock at once, the words only at his release
//  4. the roster says the session he is in is blocked (no card read, as with the phone locked)
//  5. a spoken option answers the card on screen, never sent as a message
//  6. muted: nothing said, nothing knocked
//  7. the keyboard up (a short viewport): the card still ends above the controls
// Cues and speech are recorded, never played (headless, muted). Closes what it starts.
//   node web/tests/promptannounce.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("pan")}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const sends = async () => (await fetch(`${BASE}/mock/sends`)).json();
const mark = () => ev("(window.__clogData || []).length");
const clogs = (name, from = 0) => ev(`(window.__clogData || []).slice(${from}).filter((e) => e.ev === ${JSON.stringify(name)})`);

const A = "44444444-aaaa-4bbb-8ccc-000000000004"; // Agent Operator in the mock roster
const prompt = (fp) => ({ state: "none", kind: "choice", numbered: true, name: "Agent Operator", machine: "redmac", fingerprint: fp, needs_mac: false,
  question: "Do you want to proceed?", context: ["Bash command", "touch made.txt", "Do you want to proceed?"], lines: ["Do you want to proceed?"],
  options: [{ n: 1, index: 0, label: "Yes", detail: "", selected: true }, { n: 2, index: 1, label: "No", detail: "", selected: false }] });

// Before app.js: a paired device, the terminal's screen and answers faked, the roster's blocked rows.
const FAKE = `(() => {
  try { localStorage.setItem("agentoperator.deviceToken", "tok-check"); } catch {}
  window.__screen = {}; window.__calls = []; window.__blocked = {};
  const of = window.fetch.bind(window);
  const j = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  window.fetch = async (url, init = {}) => {
    const u = String(url);
    const m = u.match(/api\\/sessions\\/([^/?]+)\\/(screen|answer)/);
    if (m) {
      const sid = decodeURIComponent(m[1]);
      window.__calls.push({ what: m[2], sid, body: init.body || "" });
      if (m[2] === "answer") { window.__screen[sid] = null; return j({ taken: true, screen: { state: "empty", kind: "box" } }); }
      return j(window.__screen[sid] || { state: "empty", kind: "box", name: "Agent Operator" });
    }
    const r = await of(url, init);
    if (!/api\\/sessions(\\?|$)/.test(u.replace(/^.*?(api\\/)/, "$1")) || (init.method && init.method !== "GET")) return r;
    let rows;
    try { rows = await r.clone().json(); } catch { return r; }
    if (!Array.isArray(rows)) return r;
    for (const row of rows) if (row.session_id in window.__blocked) { row.state = "needs_attention"; row.need_at = window.__blocked[row.session_id]; }
      else if (row.state === "needs_attention" || row.state === "blocked") row.state = "idle";
    return j(rows);
  };
})();`;
// Record cues and speech instead of playing them.
const SPY = `(() => {
  const c = window.__fv.cues;
  window.__chimes = [];
  c.chime = (name) => (window.__chimes.push([name, Date.now()]), Promise.resolve());
  window.__spoken = [];
  const q = window.__fv.queue;
  const enq = q.enqueue.bind(q);
  q.enqueue = (t, o, m) => (window.__spoken.push([String(t), Date.now()]), enq(t, o, m));
  return true;
})()`;
const knocks = (since) => ev(`window.__chimes.filter((x) => x[1] >= ${since} && x[0] === "needs").length`);
const spoken = (since) => ev(`window.__spoken.filter((x) => x[1] >= ${since}).map((x) => x[0])`);
const now = () => ev("Date.now()");
const freshKnock = () => ev("(__fv.promptAnn.knockAt = -Infinity, true)");
const cardUp = (sid) => ev(`(() => { const c = document.getElementById("needsYou"); return !!c && !c.hidden && c.dataset.sid === ${JSON.stringify(sid)}; })()`);
// The card ends above the controls, and the talk button and the text field get their own taps.
const clear = () => ev(`(() => {
  const card = document.getElementById("needsYou").getBoundingClientRect();
  const ctl = document.querySelector(".controls").getBoundingClientRect();
  const free = (id) => { const e = document.getElementById(id); if (!e || !e.getClientRects().length) return true; const b = e.getBoundingClientRect(); const x = b.x + b.width / 2, y = b.y + b.height / 2; const hit = document.elementFromPoint(x, y); return !!hit && (hit === e || e.contains(hit)); };
  return { ok: card.bottom <= ctl.top + 0.5 && free("micBtn") && free("typeInput"), card: [card.top, card.bottom], ctl: ctl.top, mic: free("micBtn"), field: free("typeInput") };
})()`);

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0 });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
check("on Agent Operator", await waitFor(`__fv.state.activeId === ${JSON.stringify(A)} && !!__fv.state.stream`, 8000));
await ev(SPY);
await sleep(1500);
const NA = await ev(`(() => { const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(A)}); return s.nickname || s.name || s.summary || "Agent Operator"; })()`);
const said = (text, since) => spoken(since).then((l) => l.filter((x) => x === text).length);
const lineOf = () => `${NA} is blocked and needs you.`;
// Dec 9: the held line in plain words, with the proper name (the persona when it is one).
const PN = await ev(`(() => { const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(A)}); return s.persona && /[A-Z]/.test(s.persona) ? s.persona : null; })()`);
const waitLine = `Not delivered yet: ${PN || NA} is waiting for an answer to a question on its screen. Answer it above and this sends itself.`;

// 1. The 10:30 AM replay.
await ev(`(__screen[${JSON.stringify(A)}] = ${JSON.stringify(prompt("6049c1c48ca5"))}, true)`);
await mockPost("/mock/delivery", { hold: "menu", deliver_ms: 0, fail: null, fail_count: 0 });
const m1 = await mark();
const t1 = await now();
const sent0 = (await sends()).length;
await ev(`(__fv.handleText("Can you check why the voice app did not tell me about the menu, and fix it.", { uid: "babcc3b9-0000-c9d4-b431-0ccb999c5639", talk: "hold" }), true)`);
check("1: held by the prompt, logged", await waitFor(`(window.__clogData || []).slice(${m1}).some((e) => e.ev === "send-held-by-prompt" && e.code === "menu")`, 5000),
  JSON.stringify(await clogs("send-held-by-prompt", m1)));
const both = `${waitLine} ${lineOf()}`;
check("1: said at once: the wait line and the prompt's line", await waitFor(`window.__spoken.some((x) => x[1] >= ${t1} && x[0] === ${JSON.stringify(both)})`, 4000),
  JSON.stringify(await spoken(t1)));
const a1 = (await clogs("prompt-announced", m1)).filter((e) => e.why === "held");
check("1: prompt-announced held, sound and spoken", a1.length === 1 && a1[0].how === "sound,spoken" && a1[0].key === "fp:6049c1c48ca5", JSON.stringify(await clogs("prompt-announced", m1)));
check("1: the card is up for the session he is in", await cardUp(A));
await sleep(6500); // past the send's own 5 s needs-you bell
check("1: one knock only (the send's bell skipped)", (await knocks(t1)) === 1 && (await clogs("cue-skipped", m1)).some((e) => e.name === "needs" && e.why === "announced"),
  JSON.stringify({ k: await knocks(t1), c: await clogs("cue-skipped", m1), d: await clogs("delivery-needs-you", m1) }));
check("1: not said twice (the card's own shown is the same prompt)", (await said(both, t1)) === 1 && (await said(lineOf(), t1)) === 0, JSON.stringify(await spoken(t1)));
const c1 = await clear();
check("1: the card never covers the talk button or the text field", c1.ok, JSON.stringify(c1));
check("1: nothing delivered yet", (await ev(`__fv.deliveries.pending(${JSON.stringify(A)}).length`)) === 1);
await sleep(800); // past the card's first-moment tap guard
await ev(`(document.querySelector('#needsYou [data-choice="1"]').click(), true)`);
check("1: one press answers it", await waitFor(`__calls.some((c) => c.what === "answer" && JSON.parse(c.body).choice === 1)`, 3000) && !(await cardUp(A)));
await mockPost("/mock/delivery/release");
check("1: his held message goes by itself, logged", await waitFor(`(window.__clogData || []).slice(${m1}).some((e) => e.ev === "send-released-after-prompt" && e.code === "menu" && e.waitedMs > 5000)`, 8000),
  JSON.stringify(await clogs("send-released-after-prompt", m1)));
check("1: sent once, delivered", (await sends()).length === sent0 + 1 && (await ev(`__fv.deliveries.pending(${JSON.stringify(A)}).length`)) === 0);
await mockPost("/mock/delivery", { hold: null });
await sleep(1500);

// 2. A prompt comes up in the session he is in, nothing of his waiting: announced once.
await freshKnock();
const t2 = await now();
const m2 = await mark();
await ev(`(__fv.needsYou().show(${JSON.stringify(A)}, ${JSON.stringify(prompt("fp-two"))}, false), true)`);
check("2: the knock and the line at once", await waitFor(`window.__spoken.some((x) => x[1] >= ${t2} && x[0] === ${JSON.stringify(lineOf())})`, 3000) && (await knocks(t2)) === 1,
  JSON.stringify({ s: await spoken(t2), k: await knocks(t2), a: await clogs("prompt-announced", m2) }));
check("2: logged active, sound and spoken", (await clogs("prompt-announced", m2)).some((e) => e.why === "active" && e.how === "sound,spoken" && e.key === "fp:fp-two"));
await ev(`(__fv.needsYou().close(), __fv.needsYou().show(${JSON.stringify(A)}, ${JSON.stringify(prompt("fp-two"))}, false), true)`);
await sleep(1200);
check("2: the same prompt shown again: not said again", (await said(lineOf(), t2)) === 1);
// fp-two was put away without his answer moments ago: a new fingerprint now would be the same
// block (promptannounce.js SAME_BLOCK_MS, Dec 12). He answered it, so fp-three is a new prompt.
await ev(`(__fv.needsYou().close(), __fv.promptAnn.settle(${JSON.stringify(A)}), true)`);

// 3. Mid-hold: the knock now, the words at his release.
await freshKnock();
const t3 = await now();
const m3 = await mark();
await ev(`(__fv.nativeTalks.event({ type: "begin", uid: "hold-3" }), true)`);
check("3: his talk is open", await ev("__fv.talkOpen()"));
await ev(`(__fv.needsYou().show(${JSON.stringify(A)}, ${JSON.stringify(prompt("fp-three"))}, false), true)`);
await sleep(300);
check("3: the knock at once, while he talks", (await knocks(t3)) === 1);
check("3: logged sound, deferred until release", (await clogs("prompt-announced", m3)).some((e) => e.how === "sound,deferred-until-release" && e.key === "fp:fp-three"),
  JSON.stringify(await clogs("prompt-announced", m3)));
await sleep(3000);
check("3: no words over his talk", (await said(lineOf(), t3)) === 0, JSON.stringify(await spoken(t3)));
const r3 = await now();
await ev(`(__fv.nativeTalks.event({ type: "discarded", uid: "hold-3" }), true)`);
check("3: said the moment he lets go", await waitFor(`window.__spoken.some((x) => x[1] >= ${r3} && x[0] === ${JSON.stringify(lineOf())})`, 2000), JSON.stringify(await spoken(t3)));
check("3: logged spoken, deferred", (await clogs("prompt-announced", m3)).some((e) => e.how === "spoken" && e.deferred === true && e.waitedMs >= 3000));
await ev("(__fv.needsYou().close(), true)");

// 4. The roster says the session he is in is blocked (no card read, as with the phone locked).
await freshKnock();
await ev("(__fv.promptAnn.done.clear(), true)");
const t4 = await now();
const m4 = await mark();
await ev(`(__blocked[${JSON.stringify(A)}] = 4001, true)`);
await ev("__fv.loadSessions().then(() => true)");
check("4: announced from the roster at once", await waitFor(`(window.__clogData || []).slice(${m4}).some((e) => e.ev === "prompt-announced" && e.key === "at:4001" && e.how === "sound,spoken")`, 3000),
  JSON.stringify(await clogs("prompt-announced", m4)));
check("4: the line said once, not again in a gap", await waitFor(`window.__spoken.filter((x) => x[1] >= ${t4} && x[0] === ${JSON.stringify(lineOf())}).length === 1`, 2000));
await sleep(4000);
check("4: still once after the blocked line's gap", (await said(lineOf(), t4)) === 1 && (await clogs("blocked-voice-say", m4)).length === 0, JSON.stringify(await spoken(t4)));
await ev(`(delete __blocked[${JSON.stringify(A)}], true)`);
await ev("__fv.loadSessions().then(() => true)");

// 5. A spoken option answers the card on screen, and is not sent.
await ev(`(__fv.needsYou().show(${JSON.stringify(A)}, ${JSON.stringify(prompt("fp-five"))}, false), true)`);
await sleep(300);
const sent5 = (await sends()).length;
const n5 = await ev("__calls.length");
const m5 = await mark();
await ev(`(__fv.handleText("two", { uid: "voice-5", talk: "hold" }), true)`);
check("5: answered by voice (option 2)", await waitFor(`__calls.slice(${n5}).some((c) => c.what === "answer" && JSON.parse(c.body).choice === 2)`, 3000),
  JSON.stringify(await ev(`({ calls: __calls.slice(${n5}), cur: __fv.needsYou().current && { sid: __fv.needsYou().current.sid, kind: __fv.needsYou().current.model.kind, sending: __fv.needsYou().current.sending }, hidden: __fv.needsYou().card.hidden, vis: document.visibilityState, active: __fv.state.activeId, log: (window.__clogData || []).slice(${m5}).map((e) => e.ev).slice(0, 30) })`)));
check("5: logged, and not sent as a message", (await clogs("prompt-voice-answer", m5)).length === 1 && (await sends()).length === sent5);

// 6. Muted: nothing said, nothing knocked.
await freshKnock();
await ev("(__fv.state.talkMuted = true, true)");
const t6 = await now();
const m6 = await mark();
await ev(`(__fv.needsYou().show(${JSON.stringify(A)}, ${JSON.stringify(prompt("fp-six"))}, false), true)`);
await sleep(1200);
check("6: muted: logged, no knock, no words", (await clogs("prompt-announced", m6)).some((e) => e.how === "muted") && (await knocks(t6)) === 0 && (await spoken(t6)).length === 0,
  JSON.stringify({ a: await clogs("prompt-announced", m6), k: await knocks(t6), s: await spoken(t6) }));
await ev("(__fv.state.talkMuted = false, __fv.needsYou().close(), true)");

// 7. The keyboard up (a short viewport): the card still ends above the controls.
await ev(`(__fv.needsYou().show(${JSON.stringify(A)}, ${JSON.stringify({ ...prompt("fp-seven"), context: Array.from({ length: 40 }, (_, i) => "line " + i) })}, false), true)`);
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 420, deviceScaleFactor: 2, mobile: true });
await sleep(800);
const c7 = await clear();
check("7: a short viewport: the card ends above the controls", c7.ok, JSON.stringify(c7));

check("no page errors", errors.length === 0, errors.join(" | "));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
