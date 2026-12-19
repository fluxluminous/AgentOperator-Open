// Headless check: spoken attention requests (attention.js, bridge attention.py; L-125). The real
// app.js in mock mode; the bridge's /api/attention routes faked in the page:
//  1. a routine request, nothing going on: said once, in the operator's voice (not the system
//     voice), and only after a pause of ROUTINE_QUIET_MS; it then shows as a notice
//  2. an urgent request while a reply plays: said right after the reply, never in the queue
//     with it, and without waiting for the routine pause
//  3. a talk open (the app's recording): nothing said until the talk ends
//  4. setting attentionVoice off: the bridge is never asked for a line
//  5. the notice's X: the bridge is told "dismissed" and the notice goes
// Muted audio, fake media devices only, closes what it starts.
//   node web/tests/attention.check.mjs        (needs Chrome and node 22)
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

const PROFILE = checkTemp("attention");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${PROFILE}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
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

// The fake shell, visibility, the app's recordings and the roster, installed before app.js runs.
const FAKE = `(() => {
  // A phone that has used the mic before (2026-11-11: a first launch starts in Mic off and asks
  // for no mic until a touch; these checks are about the warm mic of a phone in use).
  try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}
  let vis = "visible";
  Object.defineProperty(Document.prototype, "visibilityState", { get: () => vis, configurable: true });
  Object.defineProperty(Document.prototype, "hidden", { get: () => vis !== "visible", configurable: true });
  window.__setVis = (v) => {
    vis = v;
    document.dispatchEvent(new Event("visibilitychange"));
    if (v === "visible") window.dispatchEvent(new CustomEvent("fvnative", { detail: { type: "appActive" } }));
  };
  const L = {}, calls = [];
  const F = (window.__fake = { calls, frames: false, wanted: false, amp: 2000,
    count: (m) => calls.filter((c) => c === m).length,
    fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  let seq = 0;
  const pcm = () => { const b = new Uint8Array(1024); for (let i = 0; i < 512; i++) { const v = Math.round((Math.random() - 0.5) * F.amp); b[2*i] = v & 255; b[2*i+1] = (v >> 8) & 255; } let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  setInterval(() => { if (F.frames) for (let k = 0; k < 3; k++) F.fire("frames", { pcm: pcm(), seq: ++seq, t: Date.now() }); }, 96);
  const ok = (v = {}) => Promise.resolve(v);
  window.Capacitor = { Plugins: { AgentAudio: {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    captureStart: () => (calls.push("captureStart"), new Promise((r) => setTimeout(() => { F.frames = F.wanted = true; r({ sampleRate: 16000, input: "MicrophoneBuiltIn" }); }, 50))),
    captureStop: () => (calls.push("captureStop"), F.frames = F.wanted = false, ok()),
    restart: () => (calls.push("restart"), F.frames = true, ok({ running: true })),
    resume: () => (calls.push("resume"), ok({ rebuilt: [] })),
    status: () => (calls.push("status"), ok({ running: F.frames })),
    // As AgentAudio.setOwner: WebKit takes the audio in the background, the engine is torn
    // down (captureStopped "background"); back in front, a wanted capture starts again.
    setOwner: ({ native }) => {
      calls.push("setOwner");
      if (!native && F.frames) { F.frames = false; setTimeout(() => F.fire("state", { type: "captureStopped", why: "background" }), 30); }
      if (native && F.wanted && !F.frames) { F.frames = true; F.fire("state", { type: "captureStarted", why: "foreground" }); }
      return ok();
    },
    load: () => ok({ duration: 1 }), play: () => ok({ duration: 1 }), pause: () => ok({ time: 0 }), stop: () => ok(),
    seek: () => ok(), setRate: () => ok(), setVolume: () => ok(), position: () => ok({ time: 0 }),
  } } };
  window.fvNative = { capture: { native: true } };
  // A fake native ButtonLink: one Pryme-like device (buttonmap.js), as buttons.check.mjs.
  const BL = {}, maps = [];
  window.__btn = { maps, fire: (button, phase) => (BL.button || []).forEach((f) => f({ device: "dev1", button, phase, t: Date.now() })) };
  window.Capacitor.Plugins.ButtonLink = {
    addListener: (n, f) => ((BL[n] ||= []).push(f), ok()),
    status: () => ok({ supported: true, devices: [{ id: "dev1", name: "PTT-M-Zello", connected: true, confidence: "guessed",
      buttons: [{ key: "ptt", label: "Talk", main: true }, { key: "ch_up", label: "Channel up" }, { key: "ch_down", label: "Channel down" }] }] }),
    setMap: (m) => (maps.push(m), ok()),
  };
  // The app's own recordings (PushToTalk.pending/claim/done/release) and its dictation act
  // (ButtonLink.dictation), as PushToTalkLink.swift and NativeDictation.act do them.
  const PL = {};
  const PT = (window.__ptt = { items: [], calls: [], fire: (d) => (PL.ptt || []).forEach((f) => f(d)) });
  PT.pcm = () => { const n = 24000, b = new Uint8Array(n * 2); for (let i = 0; i < n; i++) { const v = Math.round(Math.sin(i / 7) * 6000 + (Math.random() - 0.5) * 2000); b[2*i] = v & 255; b[2*i+1] = (v >> 8) & 255; } let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  PT.begin = (uid, sid) => { PT.items.push({ uid, sid, name: "", state: "recording", source: "ble", created: Date.now(), ms: 0 }); PT.fire({ type: "begin", uid, source: "ble", sid }); };
  // The button's release in the app: a recording still open is recorded and offered to the page.
  PT.end = (quiet = false) => { const it = PT.items.find((x) => x.state === "recording"); if (!it) return "nothing"; it.state = "recorded"; it.ms = 1500; if (quiet) it.quiet = true; PT.fire({ type: "offer", uid: it.uid, sid: it.sid, ms: 1500 }); return "own"; };
  window.Capacitor.Plugins.PushToTalk = {
    addListener: (n, f) => ((PL[n] ||= []).push(f), ok()),
    status: () => ok({ supported: true, enabled: true, joined: true, auto: true, state: "joined" }),
    hello: () => ok({}),
    setTarget: () => ok({}),
    pending: () => ok({ items: PT.items.map((x) => ({ ...x })) }),
    claim: ({ uid }) => { PT.calls.push(["claim", uid]); const it = PT.items.find((x) => x.uid === uid); if (!it || it.state === "recording") return ok({ ok: false }); it.state = "claimed"; return ok({ ok: true, uid, ms: 1500, pcm: PT.pcm(), quiet: Boolean(it.quiet), source: "ble" }); },
    done: ({ uid, outcome }) => (PT.calls.push(["done", uid, outcome]), (PT.items = PT.items.filter((x) => x.uid !== uid)), ok()),
    release: ({ uid }) => (PT.calls.push(["release", uid]), ok()),
  };
  window.Capacitor.Plugins.ButtonLink.dictation = ({ do: kind }) => {
    PT.calls.push(["dictation", kind]);
    const it = PT.items.find((x) => x.state === "recording");
    if (!it) return ok({ acted: "nothing" });
    if (kind === "cancel") { PT.items = PT.items.filter((x) => x !== it); PT.fire({ type: "discarded", uid: it.uid }); return ok({ acted: "own" }); }
    if (kind === "text") return ok({ acted: "cannot" });
    return ok({ acted: PT.end(kind === "quiet") });
  };
  // The bridge's attention routes (bridge/app/attention.py), faked: the check sets what is due
  // and the line the next /say returns; every /say and /close body is kept.
  const AT = (window.__attn = { due: { urgent: false, routine: false }, items: [], next: null, says: [], closes: [] });
  const of = window.fetch.bind(window);
  const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
  window.fetch = async (url, init) => {
    const full = String(url), at = full.indexOf("api/");
    const u = at >= 0 ? full.slice(at) : full;
    if (u.split("?")[0] === "api/attention") return json({ on: "on", items: AT.items, due: AT.due, now: Date.now() / 1000 });
    if (u === "api/attention/say") {
      const body = JSON.parse(init?.body || "{}");
      AT.says.push(body);
      const n = AT.next;
      if (!n || (n.tier === "routine" && !body.routine)) return json({ line: "", items: [] });
      if (Array.isArray(body.ids) && !body.ids.includes(n.id)) return json({ line: "", items: [] }); // the page's interrupt rule (Dec 17)
      AT.next = null;
      AT.due = { urgent: false, routine: false };
      AT.items = AT.items.map((x) => (x.id === n.id ? { ...x, said: (x.said || 0) + 1 } : x));
      return json({ line: n.line, items: [{ id: n.id, tier: n.tier, sid: (AT.items.find((x) => x.id === n.id) || {}).sid }] });
    }
    if (u === "api/attention/close") {
      const body = JSON.parse(init?.body || "{}");
      AT.closes.push(body);
      AT.items = AT.items.map((x) => (x.id === body.id ? { ...x, done: body.how } : x));
      return json({ ok: true });
    }
    return of(url, init);
  };
})();`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 3, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads with the fake shell", await waitFor("!!window.__fv && !!__fv.attnFacts && __fv.state.sessions.length > 3", 15000));
const [A] = await ev("__fv.state.sessions.filter((s) => s.attachable !== false && !/operator/i.test(s.name || '')).map((s) => s.session_id)");
const B = await ev(`__fv.state.sessions.find((s) => s.session_id !== ${JSON.stringify(A)} && !/operator/i.test(s.name || '') && s.name)?.session_id`);
const OPV = await ev(`__fv.state.sessions.find((s) => (s.aliases || []).includes("operator"))?.voice`);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
const inject = (e) => ev(`(__fv.onStreamEvent(${JSON.stringify(e)}, __fv.state.stream), true)`);
const inHistory = (text) => ev(`__fv.queue.history.filter((x) => x.text === ${JSON.stringify(text)}).length`);
const queued = (text) => ev(`[...(__fv.queue.playing ? [__fv.queue.playing] : []), ...__fv.queue.items, ...__fv.queue.history].some((x) => x.text === ${JSON.stringify(text)})`);
const idle = () => waitFor("!__fv.queue.isActive", 60000);
const silence = () => ev(`(() => { __fake.amp = 0; window.__fvNoVad = true; setInterval(() => __fv.segFrames(32, 0.02), 32); return true; })()`);
await silence();
await ev(`(() => {
  window.__snaps = [];
  setInterval(() => { const q = __fv.queue; const s = [...(q.playing ? [q.playing.text] : []), ...q.items.map((x) => x.text)]; if (s.length) __snaps.push(s); }, 20);
  return true;
})()`);
// The pill first, then the line (Dec 17): the first moment each line is queued, was its agent's pill on screen?
await ev(`(() => {
  window.__pillFirst = {};
  setInterval(() => {
    const q = __fv.queue;
    for (const x of [...(q.playing ? [q.playing] : []), ...q.items]) {
      if (!x?.opts && !x?.text) continue;
      const it = (__attn.items || []).find((y) => x.text && (x.text.includes(y.agent || "\u0000")));
      if (!it || x.text in __pillFirst) continue;
      __pillFirst[x.text] = !!document.querySelector('#heldChips .held-chip-wrap[data-sid="' + it.sid + '"]');
    }
  }, 20);
  return true;
})()`);
const inChat = (text) => ev(`[...document.querySelectorAll("#transcript *")].some((e) => !e.children.length && e.textContent.includes(${JSON.stringify(text)}))`);
const mixed = (line) => ev(`__snaps.filter((s) => s.includes(${JSON.stringify(line)}) && s.some((t) => t.startsWith("Reply"))).length`);
const offer = (o) => ev(`(Object.assign(__attn, ${JSON.stringify(o)}), __fv.attnLoad().then(() => true))`);
let turnN = 0;
const reply = async (texts) => {
  const tid = `at${++turnN}`;
  for (let i = 0; i < texts.length; i++) await inject({ type: "sentence", turn_id: tid, index: i, text: texts[i] });
  return tid;
};

// 1. Routine: only after a real pause, said once, in the operator's voice; then a notice.
const R1 = "FitBot would like to talk about the daily check-in.";
await idle();
await ev("(__fv.attnBusy.busyAt = Date.now(), true)"); // he was just busy: the pause starts now
const t1 = Date.now();
await offer({ due: { urgent: false, routine: true }, next: { id: "A-1", tier: "routine", line: R1 },
  items: [{ id: "A-1", sid: B, agent: "FitBot", tier: "routine", headline: "the daily check-in", important: "high", said: 0, done: "", status: "due" }] });
await sleep(10000);
check("1: not said before the pause", (await inHistory(R1)) === 0 && !(await queued(R1)));
check("1: said after the pause", await waitFor(`__fv.queue.history.some((x) => x.text === ${JSON.stringify(R1)})`, 40000));
const waited = Date.now() - t1;
check("1: waited about 30 s", waited >= 28000, String(waited));
const v1 = await ev(`__fv.queue.history.find((x) => x.text === ${JSON.stringify(R1)})?.opts?.voice`);
check("1: in the operator's voice", OPV && v1 === OPV, JSON.stringify({ v1, OPV }));
check("1: its pill was on screen before the line", (await ev(`__pillFirst[${JSON.stringify(R1)}]`)) === true, JSON.stringify(await ev("__pillFirst")));
check("1: nothing written into the chat on screen (Dec 17)", !(await inChat(R1)));
await idle();
await sleep(3000);
check("1: said once", (await inHistory(R1)) === 1);
await ev("__fv.attnLoad().then(() => true)");
check("1: a notice shows it", await waitFor(`!!document.querySelector("#heldChips .held-chip-wrap[data-attn] .held-chip") && /would like to talk/.test(document.querySelector("#heldChips .held-chip-wrap[data-attn]").textContent)`, 5000));

// 2. Urgent while a reply plays: right after it, never queued with it.
const U2 = "Urgent: CoinBot would like to talk about the order. The order closes at 5 PM.";
const R2 = ["Reply two, first sentence of a longer answer.", "Reply two, second sentence keeps going.", "Reply two, third and last sentence."];
await reply(R2);
check("2: the reply plays", await waitFor("__fv.queue.isActive", 4000));
await offer({ due: { urgent: true, routine: false }, next: { id: "A-2", tier: "urgent", line: U2 },
  items: [...(await ev("__attn.items")), { id: "A-2", sid: B, agent: "CoinBot", tier: "urgent", headline: "the order", why: "The order closes at 5 PM", important: "high", said: 0, done: "", status: "due" }] });
await sleep(1500);
check("2: not queued while the reply plays", !(await queued(U2)));
const tEnd = await (async () => { await idle(); return Date.now(); })();
check("2: said right after the reply", await waitFor(`__fv.queue.history.some((x) => x.text === ${JSON.stringify(U2)})`, 15000));
check("2: well before a routine pause", Date.now() - tEnd < 20000, String(Date.now() - tEnd));
const hist = await ev("__fv.queue.history.map((x) => x.text)");
check("2: after every sentence of the reply", hist.indexOf(U2) > hist.indexOf(R2[2]), JSON.stringify(hist.slice(-5)));
check("2: never in the queue together with a reply", (await mixed(U2)) === 0);
await idle();

// 3. A talk open: nothing until it ends.
const U3 = "Still urgent: CoinBot would like to talk about the order. The order closes at 5 PM.";
await ev(`(__ptt.begin("at3", ${JSON.stringify(A)}), true)`);
check("3: the talk is open", await waitFor("__fv.talkOpen()", 3000));
const says3 = await ev("__attn.says.length");
await offer({ due: { urgent: true, routine: false }, next: { id: "A-2", tier: "urgent", line: U3 } });
await sleep(5000);
check("3: the bridge is not asked while he talks", (await ev("__attn.says.length")) === says3 && !(await queued(U3)));
await ev(`(__ptt.items = __ptt.items.filter((x) => x.uid !== "at3"), __ptt.fire({ type: "discarded", uid: "at3" }), true)`);
check("3: the talk ended: said", await waitFor(`__fv.queue.history.some((x) => x.text === ${JSON.stringify(U3)})`, 20000));
await idle();

// 4. Setting off: the bridge is never asked.
await ev(`(localStorage.setItem("fleetvoice.attentionVoice", JSON.stringify("off")), true)`);
const says4 = await ev("__attn.says.length");
await offer({ due: { urgent: true, routine: true }, next: { id: "A-2", tier: "urgent", line: U3 } });
await sleep(4000);
check("4: off: never asked, nothing said", (await ev("__attn.says.length")) === says4 && (await inHistory(U3)) === 1);
check("4: off: no notices", await waitFor(`!document.querySelector("#heldChips .held-chip-wrap[data-attn]")`, 3000));
await ev(`(localStorage.removeItem("fleetvoice.attentionVoice"), __attn.next = null, __attn.due = { urgent: false, routine: false }, true)`);
await ev("__fv.attnLoad().then(() => true)");

// 5. The X on a notice: dismissed, and it goes.
check("5: the notice is back", await waitFor(`!!document.querySelector("#heldChips .held-chip-wrap[data-attn] .notice-x")`, 5000));
await ev(`(document.querySelector("#heldChips .held-chip-wrap[data-attn] .notice-x").click(), true)`);
check("5: the bridge is told dismissed", await waitFor(`__attn.closes.some((c) => c.how === "dismissed")`, 3000), JSON.stringify(await ev("__attn.closes")));
// Both requests are the same agent's: one pill (one stack, one pill per session, Dec 6, 2:26 PM), so
// its one X closes both.
check("5: one pill for the agent's two requests, one press closes both", await waitFor(`["A-1", "A-2"].every((id) => __attn.closes.some((c) => c.id === id && c.how === "dismissed"))`, 3000), JSON.stringify(await ev("__attn.closes")));

// 6. This page on that agent's session while he uses another device: not "opened" (the Mac
// page left on FitBot never stops the request he has not heard); on the device he uses: opened.
// (A new request: the two above were dismissed for good.)
await ev(`(__attn.items = [...__attn.items.map((x) => ({ ...x, said: 1, done: "" })), { id: "A-3", sid: ${JSON.stringify(B)}, agent: "FitBot", tier: "routine", headline: "a new question", said: 1, done: "", status: "said" }], __fv.attnLoad().then(() => true))`);
const closes6 = await ev("__attn.closes.length");
await ev(`(__fv.state.activeDevice = { id: "another-device", name: "iPhone", t: Date.now() }, true)`);
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
await sleep(3000);
check("6: another device in use: not opened", (await ev(`__attn.closes.slice(${closes6}).filter((c) => c.how === "opened").length`)) === 0,
  JSON.stringify(await ev(`__attn.closes.slice(${closes6})`)));
await ev(`(__fv.state.activeDevice = null, true)`);
check("6: this device in use: opened", await waitFor(`__attn.closes.slice(${closes6}).some((c) => c.how === "opened")`, 5000));

// 7. Who may interrupt (interrupt.js, Dec 17): not Important high and not started by him: a pill only,
// never said; once he has started with that agent himself, said.
const [C] = await ev(`__fv.state.sessions.filter((s) => ![${JSON.stringify(A)}, ${JSON.stringify(B)}].includes(s.session_id) && s.attachable !== false && !/operator/i.test(s.name || "") && !(s.aliases || []).includes("operator") && s.name).map((s) => s.session_id)`);
const D = B; // the mock has three agents the app can open: B's requests above are closed by now
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await idle();
const U7 = "Urgent: HouseKit is blocked and needs you.";
const says7 = await ev("__attn.says.length");
await offer({ due: { urgent: true, routine: false }, next: { id: "A-7", tier: "urgent", line: U7 },
  items: [{ id: "A-7", sid: C, agent: "HouseKit", tier: "urgent", hard_block: true, headline: "", important: "", said: 0, done: "", status: "due" }] });
check("7: its pill shows at once, red", await waitFor(`!!document.querySelector('#heldChips .held-chip-wrap[data-sid="${C}"][data-blocked]')`, 5000));
await sleep(6000);
check("7: not started by him, not high: never said", !(await queued(U7)) && (await ev(`__attn.says.slice(${says7}).every((b) => !(b.ids || []).includes("A-7"))`)));
check("7: logged as held", await ev(`(window.__clogData || []).some((e) => e.ev === "interrupt-held" && e.by === "attention")`));
// Merely answered: he came by its notice (the agent's call) and sent: not a start.
await ev(`__fv.selectSession(${JSON.stringify(D)}, { by: "chip" }).then(() => (__fv.noteSent(${JSON.stringify(D)}), true))`);
const starts = () => ev(`JSON.parse(localStorage.getItem("fleetvoice.startedByHim") || "{}")`);
check("7: an agent he merely answered is not a start", !(await starts())[D], JSON.stringify(await starts()));
// Started by him: his own tap on its row, nothing open there, then his message.
await ev(`__fv.selectSession(${JSON.stringify(C)}, { by: "tap" }).then(() => true)`);
await ev(`(__attn.items = [], __fv.attnLoad().then(() => true))`);
await ev(`__fv.selectSession(${JSON.stringify(D)}, { by: "tap" }).then(() => (__fv.noteSent(${JSON.stringify(D)}), true))`);
check("7: an agent he went to himself and wrote to is a start", Number((await starts())[D]) > 0, JSON.stringify({ starts: await starts(), D, arrival: await ev("__fv.startedBy.arrival"), open: await ev(`__fv.openForHim(${JSON.stringify(D)})`), active: await ev("__fv.state.activeId"), C }));
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await idle();
const U8 = "Urgent: DeskBot is blocked and needs you.";
await offer({ due: { urgent: true, routine: false }, next: { id: "A-8", tier: "urgent", line: U8 },
  items: [{ id: "A-8", sid: D, agent: "DeskBot", tier: "urgent", hard_block: true, headline: "", important: "", said: 0, done: "", status: "due" }] });
check("7: started by him within the hour: said", await waitFor(`__fv.queue.history.some((x) => x.text === ${JSON.stringify(U8)})`, 15000));
check("7: its pill first", (await ev(`__pillFirst[${JSON.stringify(U8)}]`)) === true, JSON.stringify(await ev("__pillFirst")));
check("7: not in the chat on screen", !(await inChat(U8)));

check("no page errors", errors.length === 0, errors.join(" | "));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
