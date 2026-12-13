// Headless check: the live handoff trial on the page (livehandoff.js, bridge livehandoff.py).
// The real app.js in mock mode; the bridge's handoff endpoints and switch claims faked in the
// page, its events injected as the session stream would carry them:
//  1. a handoff switch waits while the handing session is still speaking, then switches
//  2. arriving: the agent's name is said, and the thinking sound fills the gap
//  3. "Next." to the holder is not sent to it: the page asks the bridge to bring him back
//  4. the bridge's switch back (same handoff id) goes at once, with no gap wait
//  5. a longer sentence with "next" in it is an ordinary message to the agent
//  6. his own switch (a tap) to a third session ends the handoff quietly (api/handoff/left)
//  7. a prepared opening is said on arrival in the agent's voice, once, with no name line and
//     no thinking sound
//  8. one that comes after he arrived (still preparing) is said then, and the thinking stops
//  9. the CoinBot case (2026-11-29): no ready opening, hand_ready comes during the gap wait
// 10. a cold agent just replies: its reply plays, a later opening is not said as well
// 11. a reply written while the switch waited plays on arrival
// 12. dead air: "<name> is still getting ready.", then "<name> did not answer." and noanswer
//     (12b its late answer plays elsewhere led by "From earlier:", behind a reply that plays; 12c the 5:49 PM case: his hold
//     engages, no return; 12d a working agent keeps him; 12e the bridge's 409 keeps him)
// Muted, closes what it starts.   node web/tests/livehandoff.check.mjs   (Chrome, node 22)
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

const PROFILE = checkTemp("livehandoff");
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

// The bridge's handoff endpoints and the switch claim, faked in the page; every call recorded.
const FAKE = `(() => {
  const of = window.fetch.bind(window);
  const calls = (window.__hcalls = []);
  const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
  window.fetch = async (url, init) => {
    const u = String(url).replace(/^.*?(api\\/)/, "$1");
    const body = init?.body ? (() => { try { return JSON.parse(init.body); } catch { return null; } })() : null;
    if (/^api\\/(handoff|switch|sessions\\/[^/]+\\/send)/.test(u)) calls.push({ u, method: init?.method || "GET", body });
    if (u.split("?")[0] === "api/handoff") return json({ ok: true, on: true, active: window.__fv?.liveHandoffNow?.() || null });
    if (u === "api/handoff/noanswer" && window.__noAnswerAs) return new Response(JSON.stringify(window.__noAnswerAs), { status: 409, headers: { "content-type": "application/json" } });
    if (u === "api/handoff/next" || u === "api/handoff/heard" || u === "api/handoff/noanswer") return json({ ok: true });
    if (u === "api/handoff/left") return json({ ok: true, ended: true });
    if (u === "api/handoff/view") return json({ ok: true });
    if (u === "api/handoff/resume") return json(window.__resumeAs ? { ok: true, handoff: window.__resumeAs } : { ok: false });
    if (/^api\\/switch\\/claim\\//.test(u)) return json({ ok: true });
    if (/^api\\/switch\\/pending/.test(u)) return json({ command: null });
    return of(url, init);
  };
})();`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 3, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor("!!window.__fv && !!__fv.liveHandoffNow && __fv.state.sessions.length > 3", 15000));
const ids = await ev("__fv.state.sessions.filter((s) => s.attachable !== false && (s.name || s.summary)).map((s) => s.session_id)");
const [A, B, C] = ids;
const nameOf = (sid) => ev(`(() => { const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(sid)}); return s.name || s.summary || ""; })()`);
const NA = await nameOf(A), NB = await nameOf(B);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(1200);
const DEV = await ev("__fv.deviceId");
const inject = (e) => ev(`(__fv.onStreamEvent(${JSON.stringify(e)}, __fv.state.stream), true)`);
const calls = (re) => ev(`__hcalls.filter((c) => ${re}.test(c.u))`);
const H1 = { id: "h1", to: { session_id: B, name: NB, machine: "" }, ret: { session_id: A, name: NA, machine: "" }, topic: "the vias" };

// 1. The handing session is still speaking its line: the switch waits for the gap.
await ev(`(__fv.speakSystem("Sketch to CNC has a question about the vias, putting you through.", { force: true }), true)`);
check("the handing line is playing", await waitFor("__fv.queue.isActive", 5000));
await inject({ type: "handoff", active: H1 });
check("the page knows the handoff", (await ev("__fv.liveHandoffNow()?.id")) === "h1");
await inject({ type: "switch_session", id: "c1", session_id: B, device: DEV, by: "agent:operator", name: NB, machine: "", handoff: "h1", ttl_ms: 60000 });
await sleep(700);
check("no switch while it speaks", (await ev("__fv.state.activeId")) === A);
check("switched once the line ended", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 20000));
check("claimed the switch", (await calls("/^api\\/switch\\/claim\\/c1/")).length === 1);
// 2. Arrival: the name in the agent's voice, then the thinking sound until its reply.
check("the agent's name is said", await waitFor(`__fv.queue.history.concat(__fv.queue.playing ? [__fv.queue.playing] : [], __fv.queue.items).some((x) => x.text === ${JSON.stringify(NB + ".")})`, 5000));
check("the thinking sound fills the gap", (await ev("__fv.thinking.since > 0")) === true);

// 5 (first, while the handoff is live): a sentence with "next" in it is a message.
const sendsBefore = (await calls("/\\/send$/")).length;
await ev(`__fv.handleText("next we route the ground pour").then(() => true)`);
await sleep(600);
check("a longer sentence goes to the agent", (await calls("/\\/send$/")).length === sendsBefore + 1);
check("and is not a return", (await calls("/^api\\/handoff\\/next/")).length === 0);

// 3. "Next." brings him back: not sent, the bridge asked.
const sends = (await calls("/\\/send$/")).length;
await ev(`__fv.handleText("Next.").then(() => true)`);
await sleep(400);
const nx = await calls("/^api\\/handoff\\/next/");
check("asked the bridge to bring him back", nx.length === 1 && nx[0].body?.session_id === B && nx[0].body?.device === DEV, JSON.stringify(nx));
check("\"Next.\" was not sent to the agent", (await calls("/\\/send$/")).length === sends);
check("the page dropped the handoff", (await ev("__fv.liveHandoffNow()")) === null);

// 4. The bridge's switch back for that handoff goes at once.
await ev(`(__fv.speakSystem("A last word from the agent that should not hold the return.", { force: true }), true)`);
await inject({ type: "handoff", active: null });
const t0 = Date.now();
await inject({ type: "switch_session", id: "c2", session_id: A, device: DEV, by: "agent:live-handoff", name: NA, machine: "", handoff: "h1", ttl_ms: 60000 });
check("back with the session that handed him over", await waitFor(`__fv.state.activeId === ${JSON.stringify(A)}`, 5000));
check("without waiting for a gap", Date.now() - t0 < 1500, `${Date.now() - t0} ms`);

// 6. His own tap to a third session ends a live handoff quietly.
await inject({ type: "handoff", active: { ...H1, id: "h2" } });
await inject({ type: "switch_session", id: "c3", session_id: B, device: DEV, by: "agent:operator", name: NB, machine: "", handoff: "h2", ttl_ms: 60000 });
check("put through again", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 20000));
await ev(`__fv.selectSession(${JSON.stringify(C)}, { by: "tap" }).then(() => true)`);
await sleep(300);
const left = await calls("/^api\\/handoff\\/left/");
check("his tap away ended it", left.length === 1 && left[0].body?.session_id === C && left[0].body?.by === "tap", JSON.stringify(left));
check("and the page dropped it", (await ev("__fv.liveHandoffNow()")) === null);

// 7. A prepared opening: said in the agent's voice the moment he arrives, no name line, no
//    thinking sound. The bridge's "handoff_ready" first (the page fetches the clip).
const OPENING = "Sketch to CNC here. Should I pay for the via fill, or re-lay the mic area?";
const queued = () => `__fv.queue.history.concat(__fv.queue.playing ? [__fv.queue.playing] : [], __fv.queue.items)`;
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
await inject({ type: "handoff_ready", session_id: B, opening: OPENING });
const before = await ev(`${queued()}.length`);
await inject({ type: "handoff", active: { ...H1, id: "h3", opening: OPENING } });
await inject({ type: "switch_session", id: "c4", session_id: B, device: DEV, by: "agent:operator", name: NB, machine: "", handoff: "h3", ttl_ms: 60000 });
check("put through to the prepared agent", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 20000));
check("its opening is said on arrival", await waitFor(`${queued()}.some((x) => x.text === ${JSON.stringify(OPENING)})`, 5000));
const after = await ev(`${queued()}.slice(${before}).map((x) => x.text)`);
check("no name line before it", !after.includes(NB + "."), JSON.stringify(after));
check("in the agent's own voice", await ev(`${queued()}.find((x) => x.text === ${JSON.stringify(OPENING)})?.opts?.voice === __fv.voiceFor(${JSON.stringify(B)}).voice`));
check("no thinking sound", (await ev("__fv.thinking.since")) === 0);
await inject({ type: "handoff", active: { ...H1, id: "h3", opening: OPENING } }); // the same handoff again
await sleep(300);
const saidN = await ev(`[...new Set(${queued()})].filter((x) => x.text === ${JSON.stringify(OPENING)}).length`); // the playing item is in history too
check("said once", saidN === 1, `${saidN} ${JSON.stringify(await ev("__fv.queue.history.map((x) => x.text).slice(-4)"))} playing=${JSON.stringify(await ev("__fv.queue.playing?.text || null"))}`);
// What he hears is what he sees (Nov 30, 8b7079015f60): the newest visible bubble is the opening.
const newest = `(() => { const v = [...document.querySelectorAll("#transcript .msg.assistant")].filter((el) => el.offsetParent !== null && el.textContent.trim()); const el = v[v.length - 1]; return el ? { tid: el.dataset.turnId || "", text: el.dataset.text ?? el.textContent, opening: el.dataset.handoffOpening === "1" } : null; })()`;
const nb7 = await ev(newest);
check("the newest visible bubble is the opening he hears", nb7?.tid === "handoff-h3" && nb7.text.includes(OPENING) && nb7.opening, JSON.stringify(nb7));
check("tagged as the handoff opening", await ev(`document.querySelector('#transcript .msg.assistant[data-turn-id="handoff-h3"] > .src-tag')?.textContent === "live handoff"`));
// The bridge then says it as a reply too (a stale or unheard path catching up): one bubble, said once.
await inject({ type: "turn_start", turn_id: "handoff-h3", external: true, source: "live-handoff", followup: true });
await inject({ type: "delta", turn_id: "handoff-h3", text: OPENING, external: true });
await inject({ type: "sentence", turn_id: "handoff-h3", index: 0, text: OPENING, external: true });
await inject({ type: "turn_end", turn_id: "handoff-h3", text: OPENING, session_id: B, external: true, priority: 1 });
await sleep(400);
check("shown once after the bridge's copy", (await ev(`document.querySelectorAll('#transcript .msg.assistant[data-turn-id="handoff-h3"]').length`)) === 1);
check("still the newest visible bubble", (await ev(newest))?.tid === "handoff-h3");
check("and still said once", (await ev(`[...new Set(${queued()})].filter((x) => x.text === ${JSON.stringify(OPENING)}).length`)) === 1);

// 8. Still preparing when he arrives: the thinking sound, then the late opening is said.
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
const LATE = "Sketch to CNC here. One more: tented vias?";
await inject({ type: "handoff", active: { ...H1, id: "h4", awaiting: true } });
await inject({ type: "switch_session", id: "c5", session_id: B, device: DEV, by: "agent:operator", name: NB, machine: "", handoff: "h4", ttl_ms: 60000 });
check("put through while it prepares", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 20000));
check("the thinking sound waits for it", (await ev("__fv.thinking.since > 0")) === true, JSON.stringify(await ev(`({ q: ${queued()}.slice(-4).map((x) => x.text), a: __fv.handoffArrivalNow(), h: __fv.liveHandoffNow() })`)));
await inject({ type: "handoff", active: { ...H1, id: "h4", opening: LATE, awaiting: false } });
check("the late opening is said", await waitFor(`${queued()}.some((x) => x.text === ${JSON.stringify(LATE)})`, 5000));
check("and the thinking sound stops", (await ev("__fv.thinking.since")) === 0);
check("the bridge is told it was heard", await waitFor(`__hcalls.some((c) => c.u === "api/handoff/heard" && c.body?.id === "h4" && c.body?.what === "opening")`, 5000), JSON.stringify(await ev(`(window.__clogData || []).filter((x) => /handoff|thinking|speak|play/.test(x.ev)).slice(-14)`)));

// 9. The 2026-11-29 CoinBot case: hand_to with no ready opening (still preparing), and its
//    hand_ready comes while the switch waits for the gap. It is said on arrival, once, in its
//    voice, with no thinking sound, and heard is posted.
const stopAll = () => ev(`(__fv.queue.flush?.(), __fv.stopPlayback?.(), true)`);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
const PB = "CoinBot here. Do you want me to keep a running reserve log?";
await ev(`(__fv.speakSystem("CoinBot has questions, putting you through.", { force: true }), true)`);
await inject({ type: "handoff", active: { ...H1, id: "h5", awaiting: true } });
await inject({ type: "switch_session", id: "c6", session_id: B, device: DEV, by: "agent:operator", name: NB, machine: "", handoff: "h5", ttl_ms: 60000 });
await inject({ type: "handoff", active: { ...H1, id: "h5", opening: PB, awaiting: false } }); // hand_ready during the gap
check("put through after the gap", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 20000));
check("the late opening is said on arrival", await waitFor(`${queued()}.some((x) => x.text === ${JSON.stringify(PB)})`, 5000));
check("in its voice", await ev(`${queued()}.find((x) => x.text === ${JSON.stringify(PB)})?.opts?.voice === __fv.voiceFor(${JSON.stringify(B)}).voice`));
check("no thinking sound over it", (await ev("__fv.thinking.since")) === 0);
check("heard posted for it", await waitFor(`__hcalls.some((c) => c.u === "api/handoff/heard" && c.body?.id === "h5")`, 8000));
await inject({ type: "handoff", active: { ...H1, id: "h5", opening: PB, awaiting: false } });
await sleep(300);
check("said once", (await ev(`[...new Set(${queued()})].filter((x) => x.text === ${JSON.stringify(PB)}).length`)) === 1);

// 10. No opening at all (a cold agent): it just replies. Its first sentence plays and ends the
//     thinking sound; an opening that turns up after that is not said as well.
await stopAll();
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
await inject({ type: "handoff", active: { ...H1, id: "h6" } });
await inject({ type: "switch_session", id: "c7", session_id: B, device: DEV, by: "agent:operator", name: NB, machine: "", handoff: "h6", ttl_ms: 60000 });
check("put through to a cold agent", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 20000));
check("the thinking sound waits for its reply", (await ev("__fv.thinking.since > 0")) === true);
const REPLY = "Sketch to CNC here. Should the ground pour reach the edge?";
await inject({ type: "turn_start", turn_id: "r6" });
await inject({ type: "sentence", turn_id: "r6", index: 0, text: REPLY });
check("its reply is spoken", await waitFor(`${queued()}.some((x) => x.text === ${JSON.stringify(REPLY)})`, 5000));
check("heard posted as a reply", await waitFor(`__hcalls.some((c) => c.u === "api/handoff/heard" && c.body?.id === "h6" && c.body?.what === "reply")`, 8000));
await inject({ type: "handoff", active: { ...H1, id: "h6", opening: "Sketch to CNC here. A second opening?" } });
await sleep(400);
check("a later opening is not said too", !(await ev(`${queued()}.some((x) => x.text === "Sketch to CNC here. A second opening?")`)));
check("no guard after it was heard", (await ev("__fv.handoffArrivalNow()")) === null);

// 11. A reply it wrote while the switch still waited (held for its chip) plays on arrival.
await stopAll();
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
const started = Math.floor(Date.now() / 1000) - 1;
await inject({ type: "handoff", active: { ...H1, id: "h7", started } });
const HELD = "Sketch to CNC here. Tented vias or plugged?";
await ev(`(__fv.otherSessionReply({ sid: ${JSON.stringify(B)}, turn_id: "r7", index: 0, text: ${JSON.stringify(HELD)} }), true)`);
await inject({ type: "switch_session", id: "c8", session_id: B, device: DEV, by: "agent:operator", name: NB, machine: "", handoff: "h7", ttl_ms: 60000 });
check("put through after it replied", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 20000));
check("the reply it wrote meanwhile plays", await waitFor(`${queued()}.some((x) => x.text === ${JSON.stringify(HELD)})`, 5000));
check("heard posted for h7", await waitFor(`__hcalls.some((c) => c.u === "api/handoff/heard" && c.body?.id === "h7")`, 8000));

// 12. Dead air: nothing at all from it. A line says it is still getting ready (system voice),
//     then that it did not answer, and the bridge is asked to bring him back (no_answer).
await stopAll();
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
await ev(`(Object.assign(__fv.handoffGuard(), { nudge: 1500, giveUp: 4000 }), true)`);
await inject({ type: "handoff", active: { ...H1, id: "h8" } });
await inject({ type: "switch_session", id: "c9", session_id: B, device: DEV, by: "agent:operator", name: NB, machine: "", handoff: "h8", ttl_ms: 60000 });
check("put through to a silent agent", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 20000));
const READY = `${NB} is still getting ready.`, NONE = `${NB} did not answer.`;
check("the getting-ready line", await waitFor(`${queued()}.some((x) => x.text === ${JSON.stringify(READY)})`, 5000));
check("in the system voice", await ev(`${queued()}.find((x) => x.text === ${JSON.stringify(READY)})?.meta?.sysVoice === true`));
check("then the did-not-answer line", await waitFor(`${queued()}.some((x) => x.text === ${JSON.stringify(NONE)})`, 8000));
const na = await calls("/^api\\/handoff\\/noanswer/");
check("the bridge is asked first, then to bring him back", na.length === 2 && na[0].body?.check === true && !na[1].body?.check
  && na[1].body?.id === "h8" && na[1].body?.session_id === B, JSON.stringify(na));
check("no heard for h8", !(await ev(`__hcalls.some((c) => c.u === "api/handoff/heard" && c.body?.id === "h8")`)));

// 12b. Its answer after all, once he is elsewhere (5:49 PM, CoinBot's answer waited 22 min in a
//      chip): it plays at the next gap, led by the approved "From earlier:" preface; only its first
//      reply, and only the first sentence carries the preface.
await stopAll();
check("the guard remembers whom it took him from", (await ev("__fv.handoffLateNow()?.sid")) === B);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(600);
const LATE1 = "CoinBot here. The M1 Mini is the closest match.", LATE2 = "It is under budget.";
// A reply of the agent he is with is playing, and more of it comes after: the late answer waits
// whole behind it, never between its sentences.
const OWN1 = "Operator here, first part.", OWN2 = "And the second part.";
await ev(`(__fv.speak(${JSON.stringify(OWN1)}, ${JSON.stringify(A)}, { turn_id: "own1", index: 0 }), true)`);
await ev(`(__fv.speak(${JSON.stringify(LATE1)}, ${JSON.stringify(B)}, { turn_id: "late1", index: 0 }), __fv.speak(${JSON.stringify(LATE2)}, ${JSON.stringify(B)}, { turn_id: "late1", index: 1 }), true)`);
await ev(`(__fv.speak(${JSON.stringify(OWN2)}, ${JSON.stringify(A)}, { turn_id: "own1", index: 1 }), true)`);
check("its late answer plays here", await waitFor(`${queued()}.some((x) => x.text === ${JSON.stringify(LATE1)})`, 15000));
const order = await ev(`${queued()}.map((x) => x.text)`);
check("after the reply that was playing, not inside it", order.indexOf(OWN2) >= 0 && order.indexOf(OWN2) < order.indexOf(LATE1), JSON.stringify(order.slice(-5)));
check("led by \"From earlier:\"", await ev(`${queued()}.find((x) => x.text === ${JSON.stringify(LATE1)})?.opts?.lead === "From earlier:"`));
check("in its own voice", await ev(`${queued()}.find((x) => x.text === ${JSON.stringify(LATE1)})?.opts?.voice === __fv.voiceFor(${JSON.stringify(B)}).voice`));
check("the next sentence follows with no preface", await waitFor(`${queued()}.some((x) => x.text === ${JSON.stringify(LATE2)} && !x.opts?.lead)`, 5000));
await ev(`(__fv.speak("A different reply later.", ${JSON.stringify(B)}, { turn_id: "late2", index: 0 }), true)`);
await sleep(300);
check("a later reply waits in its chip as before", !(await ev(`${queued()}.some((x) => x.text === "A different reply later.")`)));
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
check("going back to it himself ends the late watch", (await ev("__fv.handoffLateNow()")) === null);

// 12c. The 5:49 PM case: he holds to talk to the agent for a moment and lets go before his words
//      are sent; the agent's turn is running. Past the give-up time he is NOT taken back.
const setWorking = (on) => ev(`(() => { const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(B)}); s.state = ${on ? '"working"' : '"idle"'}; __fv.state.rosterAt = Date.now(); return true; })()`);
await stopAll();
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
await inject({ type: "handoff", active: { ...H1, id: "h9" } });
await inject({ type: "switch_session", id: "c10", session_id: B, device: DEV, by: "agent:operator", name: NB, machine: "", handoff: "h9", ttl_ms: 60000 });
check("put through for the 5:49 case", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 20000));
await setWorking(true);
const none9 = await ev(`${queued()}.filter((x) => x.text === ${JSON.stringify(NONE)}).length`);
await ev(`(__fv.state.hold = { confirmed: true, released: false, frames: [] }, true)`); // his hold
await sleep(1200);
await ev(`(__fv.state.hold = null, true)`); // released; nothing sent yet
await sleep(4500);
check("never taken back after his talk", (await calls("/^api\\/handoff\\/noanswer/")).filter((c) => c.body?.id === "h9").length === 0);
check("still with the agent", (await ev("__fv.state.activeId")) === B);
check("no did-not-answer line", (await ev(`${queued()}.filter((x) => x.text === ${JSON.stringify(NONE)}).length`)) === none9);
check("engaged from his hold", (await ev("__fv.handoffArrivalNow()")) === null);

// 12d. He never talked, its turn runs: past the give-up time he stays and hears the getting-ready
//      line once more (no new wording); once it is idle and silent the guard returns him as before.
await stopAll();
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
await inject({ type: "handoff", active: { ...H1, id: "h11" } });
await inject({ type: "switch_session", id: "c11", session_id: B, device: DEV, by: "agent:operator", name: NB, machine: "", handoff: "h11", ttl_ms: 60000 });
check("put through to a working agent", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 20000));
await setWorking(true);
const readies = () => ev(`${queued()}.filter((x) => x.text === ${JSON.stringify(READY)}).length`);
const r0 = await readies();
await sleep(5500);
check("working: the getting-ready line again, and he stays", (await readies()) >= r0 + 2 && (await ev("__fv.state.activeId")) === B);
check("working: the bridge is not asked", (await calls("/^api\\/handoff\\/noanswer/")).filter((c) => c.body?.id === "h11").length === 0);
await setWorking(false);
check("idle and silent: then he goes back", await waitFor(`__hcalls.some((c) => c.u === "api/handoff/noanswer" && c.body?.id === "h11" && !c.body?.check)`, 5000));

// 12e. An older roster here, but the bridge knows its turn runs: it refuses (409), and nothing
//      says the agent did not answer.
await stopAll();
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
await ev(`(window.__noAnswerAs = { ok: false, code: "working" }, true)`);
await inject({ type: "handoff", active: { ...H1, id: "h12" } });
await inject({ type: "switch_session", id: "c12", session_id: B, device: DEV, by: "agent:operator", name: NB, machine: "", handoff: "h12", ttl_ms: 60000 });
check("put through, bridge says it works", await waitFor(`__fv.state.activeId === ${JSON.stringify(B)}`, 20000));
const nones = await ev(`${queued()}.filter((x) => x.text === ${JSON.stringify(NONE)}).length`);
check("the bridge is asked (check only)", await waitFor(`__hcalls.some((c) => c.u === "api/handoff/noanswer" && c.body?.id === "h12" && c.body?.check)`, 8000));
await sleep(800);
check("refused: no did-not-answer line, no return", (await ev(`${queued()}.filter((x) => x.text === ${JSON.stringify(NONE)}).length`)) === nones
  && (await calls("/^api\\/handoff\\/noanswer/")).filter((c) => c.body?.id === "h12" && !c.body?.check).length === 0);
await ev(`(window.__noAnswerAs = null, __fv.queue.flush?.(), true)`);

// 13. Coming back (Nov 30, 8b7079015f60): he left the agent by a tap, came back by hand and
//     talked to it. The page tells the bridge what it shows; his words resume the handoff
//     first, so the agent's reply is spoken and "next" works again.
await stopAll();
await ev(`__fv.selectSession(${JSON.stringify(C)}, { by: "tap" }).then(() => true)`);
await sleep(300);
const H10 = { ...H1, id: "h10" };
await inject({ type: "handoff", active: null, resumable: { ...H10, how: "switched_away" } });
await ev(`__fv.selectSession(${JSON.stringify(B)}, { by: "tap" }).then(() => true)`);
await sleep(300);
check("the page says what it shows", await waitFor(`__hcalls.some((c) => c.u === "api/handoff/view" && c.body?.session_id === ${JSON.stringify(B)})`, 3000));
await ev(`(window.__resumeAs = ${JSON.stringify({ ...H10, resumed: 1 })}, true)`);
const sends13 = (await calls("/\\/send$/")).length;
await ev(`__fv.handleText("Look back through your old logs for the paybacks.").then(() => true)`);
await sleep(500);
const rs = await calls("/^api\\/handoff\\/resume/");
check("his words resume the handoff", rs.length === 1 && rs[0].body?.session_id === B && rs[0].body?.id === "h10", JSON.stringify(rs));
check("the page holds it again", (await ev("__fv.liveHandoffNow()?.id")) === "h10");
check("and his words still go to the agent", (await calls("/\\/send$/")).length === sends13 + 1);
const nexts13 = (await calls("/^api\\/handoff\\/next/")).length;
await ev(`__fv.handleText("Next.").then(() => true)`);
await sleep(400);
check("\"next\" works again", (await calls("/^api\\/handoff\\/next/")).length === nexts13 + 1);

check("no page errors", errors.length === 0, errors.join(" | ").slice(0, 400));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
