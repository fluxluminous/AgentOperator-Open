// Headless check: the offline round trip (2026-11-13, driving through areas with no service).
// The real app.js in mock mode, the network faked in the page (every /api request fails while
// "down"), receipts faked per session, the clock moved forward for the long outage. Muted.
//  1. 30 s, app open, mid-reply: the next sentences fetched while online play through the drop,
//     the ones whose audio never came are kept; two messages typed offline are kept. Back: the
//     two messages go once each, in order; one line "Back online, 2 messages sent, 1 reply.";
//     the cut reply is NOT gone on with (he had heard three sentences of it and sent messages
//     after the cut: it is over, 2026-12-03, catchUpPlan sentDuring); the reply that came
//     meanwhile, never heard, is said (the exception, as before 2026-12-03); nothing twice (a
//     later check finds nothing more to say)
//  2. 15 minutes (fake clock), phone locked (hidden), he was waiting for a reply: not quiet,
//     the reply that came meanwhile is spoken, the line says so; another session he was talking
//     to (FitBot) replied too: its notice, its name in the line, its words never spoken
//  3. 15 minutes, locked, nothing of his going on: nothing spoken, the reply outlined unheard
//  4. a short blip with nothing missed: nothing said; a deploy restart: no line
//   node web/tests/outage.check.mjs        (needs Chrome and node 22)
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
const only = (process.env.ONLY || "").split(",").filter(Boolean);
const run = (n) => !only.length || only.includes(String(n));

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("og")}`,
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
const waitFor = async (expr, ms = 20000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(150)) if (await ev(expr)) return true;
  return false;
};

// The network (down: every /api request fails as on a phone with no service), visibility, the
// receipts per session, and the clock (skew: the page's Date.now runs ahead, a long outage).
const FAKE = `(() => {
  let vis = "visible";
  Object.defineProperty(Document.prototype, "visibilityState", { get: () => vis, configurable: true });
  Object.defineProperty(Document.prototype, "hidden", { get: () => vis !== "visible", configurable: true });
  window.__setVis = (v) => { vis = v; document.dispatchEvent(new Event("visibilitychange")); };
  const realNow = Date.now.bind(Date);
  window.__skew = 0;
  Date.now = () => realNow() + window.__skew;
  const N = (window.__net = { down: false, rec: {} });
  const of = window.fetch.bind(window);
  window.fetch = async (url, init) => {
    const u = String(url);
    if (N.down && /(^|\\/)api\\//.test(u)) throw new TypeError("Load failed");
    const m = /(?:^|\\/)api\\/sessions\\/([^/]+)\\/receipts$/.exec(u);
    if (m) {
      if (init?.method && init.method !== "GET") return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify(N.rec[decodeURIComponent(m[1])] || []), { headers: { "content-type": "application/json" } });
    }
    return of(url, init);
  };
})();`;

const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const ttsLog = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);
const sends = async () => (await fetch(`${BASE}/mock/sends`)).json();
const clogSince = (n) => ev(`(window.__clogData || []).slice(${n})`);
const clogN = () => ev(`(window.__clogData || []).length`);
const typeSend = (text) => ev(`(() => { document.getElementById("typeInput").value = ${JSON.stringify(text)}; document.getElementById("typeForm").requestSubmit(); return true; })()`);
const inject = (e) => ev(`(__fv.onStreamEvent(${JSON.stringify(e)}, __fv.state.stream), true)`);
const drop = () => ev(`(__net.down = true, __fv.onStreamStatus("closed", { code: 1006, reason: "", wasClean: false }), __fv.setLinkDown(true, "health"), true)`);
const back = () => ev(`(__net.down = false, __fv.setLinkDown(false), __fv.onStreamStatus("open"), true)`);
const idle = async (ms = 60000) => {
  // the queue done and nothing more said for 2 s
  const t0 = Date.now();
  let last = (await ttsLog()).length, still = Date.now();
  while (Date.now() - t0 < ms) {
    await sleep(400);
    const n = (await ttsLog()).length;
    if (n !== last) (last = n), (still = Date.now());
    if (!(await ev("__fv.queue.isActive || __fv.state.catchingUp")) && Date.now() - still > 2500) return true;
  }
  return false;
};
const pad = (s) => `${s} ${"and it goes on with more words so the sentence is long ".repeat(3)}here.`; // about 190 characters
const count = (arr, s) => arr.filter((x) => x === s || x.endsWith(" " + s)).length;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0 });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
const A = "11111111-aaaa-4bbb-8ccc-000000000001";
const H = "55555555-aaaa-4bbb-8ccc-000000000005";
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(1500);
// What was actually said, in the order it played (the mock's TTS log is request order, and the
// queue asks for clips ahead of the one playing).
await ev(`(() => { window.__played = []; const q = __fv.queue, p = q.onPlay;
  q.onPlay = (it) => { if (it) window.__played.push(it.opts?.lead ? it.opts.lead + " " + it.text : it.text); return p(it); }; return true; })()`);
const playedLog = () => ev("window.__played || []");
// The spoken line is off by default since 2026-12-05/06 (catchup.js); these checks turn it on to
// test the opt-in line (logged reconnect-quiet when off).
const here = () => ev(`(localStorage.setItem("fleetvoice.backOnlineSayOff1", "true"), localStorage.setItem("fleetvoice.backOnlineSay", "true"), localStorage.setItem("fleetvoice.lastTouchAt", String(Date.now())), __fv.state.talkMuted = false, __fv.state.voiceOff = false, __fv.state.quiet = false, true)`);
await here();

// 1. 30 s, app open, mid-reply.
if (run(1)) {
  const S = [0, 1, 2, 3, 4].map((i) => pad(`Cut reply sentence ${["zero", "one", "two", "three", "four"][i]}`));
  await inject({ type: "turn_start", turn_id: "r1" });
  for (let i = 0; i < 5; i++) await inject({ type: "sentence", turn_id: "r1", index: i, text: S[i] });
  check("1: the reply starts speaking", await waitFor(`__fv.queue.audible`, 10000));
  await sleep(1200); // the next ones are fetched while the first plays (a small budget of words)
  const before = await ttsLog();
  check("1: two sentences ahead fetched while online, not all", count(before, S[1]) === 1 && count(before, S[2]) === 1 && count(before, S[3]) === 0, JSON.stringify(before.slice(-4).map((x) => x.slice(0, 30))));
  const n0 = (await ttsLog()).length;
  await drop();
  const outAt = await ev("Date.now()");
  check("1: what was fetched ahead plays through the drop", await waitFor(`__fv.spokenKeys.has("r1:2")`, 30000));
  check("1: the sentences whose audio never came are kept", await waitFor(`__fv.linkCuts.forSid(${JSON.stringify(A)}).map((x) => x.index).join() === "3,4"`, 10000), JSON.stringify(await ev(`__fv.linkCuts.items`)));
  // Typed once the reply has played out: a message sent over a playing reply ends it (sendends.check.mjs).
  await typeSend("First typed while out of service");
  await sleep(300);
  await typeSend("Second typed while out of service");
  check("1: nothing asked of the Mac while down", (await ttsLog()).length === n0);
  check("1: the offline messages are kept, not sent", (await sends()).filter((s) => /typed while out of service/.test(s.text || "")).length === 0);
  const rest = await ev("Date.now()");
  await sleep(Math.max(0, 30000 - (rest - outAt))); // 30 s out of service
  // What the Mac has meanwhile: the cut reply (3 and 4 unheard) and a new reply.
  await ev(`(__net.rec[${JSON.stringify(A)}] = [
    { turn_id: "r1", texts: ${JSON.stringify(S)}, unheard_index: [3, 4], heard: 3, t0: ${outAt} / 1000 - 20, ts: Date.now() / 1000, ended: true },
    { turn_id: "r2", texts: ["Meanwhile one.", "Meanwhile two."], unheard_index: [0, 1], heard: 0, t0: ${outAt} / 1000 + 10, ts: ${outAt} / 1000 + 12, ended: true },
  ], true)`);
  const n1 = (await playedLog()).length;
  const c1 = await clogN();
  await back();
  check("1: the way back runs", await waitFor(`(window.__clogData || []).slice(${c1}).some((e) => e.ev === "catch-up")`, 20000));
  await idle();
  const said = (await playedLog()).slice(n1);
  const sent = (await sends()).filter((s) => /typed while out of service/.test(s.text || "") && !s.duplicate);
  check("1: both offline messages sent once, in order", sent.length === 2 && /First/.test(sent[0].text) && /Second/.test(sent[1].text), JSON.stringify(sent.map((s) => s.text)));
  check("1: one line first", said[0] === "Back online, 2 messages sent, 1 reply.", JSON.stringify(said));
  check("1: the cut reply he had started hearing is over (his messages came after the cut): not gone on with", count(said, S[3]) + count(said, S[4]) === 0 && !said.some((x) => /^From earlier/.test(x)), JSON.stringify(said.map((x) => x.slice(0, 40))));
  check("1: then the reply that came meanwhile, never heard", said[1] === "Meanwhile one." && said[2] === "Meanwhile two.", JSON.stringify(said));
  // (After these the mock answers his two messages, live, as the bridge would.)
  check("1: nothing twice", ["Meanwhile one.", "Meanwhile two."].every((s) => count(said, s) === 1) && count(said, S[0]) + count(said, S[1]) + count(said, S[2]) === 0 && said.filter((x) => /^Back online/.test(x)).length === 1,
    JSON.stringify(said.map((x) => x.slice(0, 30))));
  const n2 = (await ttsLog()).length;
  await ev(`(__fv.checkUnheard("reconnect"), true)`);
  await sleep(2500);
  check("1: a later check finds nothing more to say", (await ttsLog()).length === n2, JSON.stringify((await ttsLog()).slice(n2)));
  check("1: the cuts are done with", (await ev(`__fv.linkCuts.forSid(${JSON.stringify(A)}).length`)) === 0);
}

// 2. 15 minutes, locked, waiting for a reply; FitBot replied too.
if (run(2)) {
  await here();
  await ev(`(__fv.noteSent(${JSON.stringify(H)}, Date.now() - 120000), __fv.state.awaitingReply = true, true)`); // he talked to FitBot a moment ago, and waits for a reply here
  await ev(`(__setVis("hidden"), true)`);
  await drop();
  const outAt = await ev("Date.now()");
  await sleep(3000);
  await ev("(__skew += 15 * 60 * 1000, true)"); // 15 minutes out of service
  await ev(`(__net.rec[${JSON.stringify(A)}] = [{ turn_id: "r3", texts: ["Your answer from the drive."], unheard_index: [0], heard: 0, t0: ${outAt} / 1000 + 300, ts: ${outAt} / 1000 + 301, ended: true }],
    __net.rec[${JSON.stringify(H)}] = [{ turn_id: "h1", texts: ["Health words that stay on screen.", "The scale synced this morning.", "Nothing else changed."], unheard_index: [0, 1, 2], heard: 0, t0: ${outAt} / 1000 + 400, ts: ${outAt} / 1000 + 401, ended: true }], true)`);
  const n1 = (await playedLog()).length;
  const c1 = await clogN();
  await back();
  check("2: the way back runs", await waitFor(`(window.__clogData || []).slice(${c1}).some((e) => e.ev === "catch-up")`, 20000));
  await idle();
  const said = (await playedLog()).slice(n1);
  const log = await clogSince(c1);
  check("2: locked but his business: not quiet", !log.some((e) => e.ev === "quiet-until-touch"), JSON.stringify(log.filter((e) => e.ev === "quiet-until-touch")));
  check("2: the line names the reply and FitBot", said[0] === "Back online, 1 reply, FitBot replied.", JSON.stringify(said));
  check("2: the reply that came while away is spoken", said.includes("Your answer from the drive."), JSON.stringify(said));
  check("2: FitBot's words are never spoken here", !said.some((x) => /Health words/.test(x)), JSON.stringify(said));
  check("2: FitBot's notice is up", await waitFor(`[...document.querySelectorAll(".held-chip")].some((b) => b.dataset.sid === ${JSON.stringify(H)})`, 5000));
  const cu = log.find((e) => e.ev === "catch-up");
  check("2: the outage measured 15 minutes", cu && cu.ms >= 15 * 60 * 1000, JSON.stringify(cu));
  await ev(`(__setVis("visible"), true)`);
  await sleep(500);
}

// 3. 15 minutes, locked, nothing of his going on: quiet, outlined.
if (run(3)) {
  await ev(`(localStorage.setItem("fleetvoice.lastTouchAt", "0"), __fv.state.awaitingReply = false, __fv.linkSound.lastActive = -Infinity, __fv.state.lastVoiceSendAt = 0, __fv.state.quiet = false, true)`);
  await ev(`(__setVis("hidden"), true)`);
  await drop();
  const outAt = await ev("Date.now()");
  await sleep(2500);
  await ev("(__skew += 15 * 60 * 1000, true)");
  await ev(`(__net.rec[${JSON.stringify(A)}] = [{ turn_id: "r4", texts: ["A routine report nobody waited for."], unheard_index: [0], heard: 0, t0: ${outAt} / 1000 + 200, ts: ${outAt} / 1000 + 201, ended: true, origin: "him" }],
    __net.rec[${JSON.stringify(H)}] = [], true)`);
  const n1 = (await playedLog()).length;
  const c1 = await clogN();
  await back();
  check("3: the way back runs", await waitFor(`(window.__clogData || []).slice(${c1}).some((e) => e.ev === "catch-up")`, 20000));
  await idle(15000);
  const said = (await playedLog()).slice(n1);
  const cu = (await clogSince(c1)).find((e) => e.ev === "catch-up");
  check("3: not his business: nothing spoken", said.length === 0, JSON.stringify(said));
  check("3: judged not his", cu && cu.his === false, JSON.stringify(cu));
  await ev(`(__setVis("visible"), true)`);
  await here();
}

// 4. A short blip with nothing missed: nothing said. A deploy restart: no line.
if (run(4)) {
  await here();
  await ev(`(__net.rec[${JSON.stringify(A)}] = [], true)`);
  let n1 = (await ttsLog()).length;
  await drop();
  await sleep(1500);
  await back();
  await sleep(4000);
  check("4: a blip with nothing missed says nothing", (await ttsLog()).length === n1, JSON.stringify((await ttsLog()).slice(n1)));
  await ev(`(__fv.state.restartingAt = Date.now(), true)`);
  await drop();
  const outAt = await ev("Date.now()");
  await typeSend("Typed during a deploy restart");
  await sleep(4000);
  await ev(`(__net.rec[${JSON.stringify(A)}] = [{ turn_id: "r5", texts: ["Reply during the restart."], unheard_index: [0], heard: 0, t0: ${outAt} / 1000 + 2, ts: ${outAt} / 1000 + 3, ended: true }], true)`);
  n1 = (await playedLog()).length;
  const c1 = await clogN();
  await back();
  await waitFor(`(window.__clogData || []).slice(${c1}).some((e) => e.ev === "catch-up")`, 20000);
  await idle(15000);
  const said = (await playedLog()).slice(n1);
  check("4: a deploy restart: no line, the reply still said", !said.some((x) => /^Back online/.test(x)) && said.includes("Reply during the restart."), JSON.stringify(said));
  await ev(`(__fv.state.restartingAt = 0, true)`);
}

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
