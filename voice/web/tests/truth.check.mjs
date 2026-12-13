// Headless check: the screen says what is true (2026-11-11 state-truth batch).
//  W2  back in a session whose turn is still running: not "idle"; the reply so far and its
//      tool line are there; when the turn ends there is one reply bubble, not two
//  W3  a "Hey <agent>" message open and waiting: the bar names it, it is not red and does not
//      say "Transcribing"
//  W7  bridge unreachable: nothing for the first seconds (it retries by itself), then one
//      plain banner ("Reconnecting to the Mac"), no raw "Failed to fetch" line; it clears by
//      itself on recovery and leaves nothing behind
//  W8  typing with no session: "Pick a session first." once, the words stay in the field
//  W9  the header "..." is disabled until a session is picked
//  I4  microphone blocked: "Microphone is blocked" with where to allow it, no retry loop,
//      one retry when the app comes back to the foreground
//  W28 the pill writes "Hey" as written; I19 the controls mark the current effort and mode;
//  W39 a need of "none ..." is not drawn as blocked
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/truth.check.mjs [phone|desktop]      (SHOTS=/dir saves screenshots)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const SIZE = process.argv[2] === "desktop" ? { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false, name: "desktop" }
  : { width: 393, height: 852, deviceScaleFactor: 2, mobile: true, name: "phone" };
const TAG = process.env.TAG || "after";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("tr")}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
  "--window-size=1280,800", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); };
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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 600));
  return r.result?.result?.value;
};
const shot = async (name) => {
  if (!process.env.SHOTS) return;
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  if (s.result?.data) writeFileSync(join(process.env.SHOTS, `${name}-${TAG}-${SIZE.name}.png`), Buffer.from(s.result.data, "base64"));
};
const until = async (expr, ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await ev(expr)) return true;
    await sleep(100);
  }
  return false;
};
const hear = (text) => fetch(`http://127.0.0.1:${PORT}/mock/stt`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", SIZE);
await cdp("Emulation.setTouchEmulationEnabled", { enabled: SIZE.mobile, maxTouchPoints: 5 });
// Network control from the test: __net.down fails every api/ call as a dropped link does;
// __net.patch rewrites the roster; __gum counts microphone requests (I4).
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
  // The page only: injected scripts run in every frame, and the usage sheet's sandboxed frame
  // (index.html tokenPageFrame since Dec 9, no allow-same-origin) throws on sessionStorage.
  if (window !== window.top) return;
  const N = (window.__net = { down: false, patch: null });
  const real = window.fetch.bind(window);
  window.fetch = async (url, opts) => {
    const u = String(url);
    if (N.down && u.includes("api/")) throw new TypeError(navigator.userAgent.includes("iPhone") ? "Load failed" : "Failed to fetch");
    const r = await real(url, opts);
    if (N.patch && /api\\/sessions$/.test(u.split("?")[0])) {
      const rows = await r.clone().json();
      return new Response(JSON.stringify(N.patch(rows)), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return r;
  };
  window.__gum = 0;
  if (sessionStorage.getItem("tr.blockMic")) {
    navigator.mediaDevices.getUserMedia = () => { window.__gum++; return Promise.reject(new DOMException("Permission denied", "NotAllowedError")); };
  }
})()` });
const URL_ = `http://127.0.0.1:${PORT}/?mock=1`;
await cdp("Page.navigate", { url: URL_ });
await sleep(2500);
const HEALTH = "55555555-aaaa-4bbb-8ccc-000000000005";
const OPER = "44444444-aaaa-4bbb-8ccc-000000000004";
const statusOf = () => ev(`({ s: document.getElementById("status").dataset.state, t: document.getElementById("statusText").textContent })`);
// Every place a message can be on screen: transcript lines and toasts.
const seen = (re) => ev(`[...document.querySelectorAll("#transcript .line, .toast")].filter((e) => ${re}.test(e.textContent)).map((e) => e.className + ": " + e.textContent)`);

// ---- W9: no session, the header "..." does nothing; it must say so (disabled). ----
const ctl = await ev(`(() => { const b = document.getElementById("activeCtl"); return { disabled: b.disabled || b.getAttribute("aria-disabled") === "true", hidden: b.hidden || getComputedStyle(b).display === "none" }; })()`);
check("W9 header controls button unavailable with no session", ctl.disabled || ctl.hidden, JSON.stringify(ctl));
await shot("W9");

// ---- W8: typed with no session ----
await ev(`(() => { const i = document.getElementById("typeInput"); i.value = "hello"; document.getElementById("typeForm").requestSubmit(); return true; })()`);
await sleep(600);
const w8 = await seen("/session|Heard/i");
check("W8 one plain message, not speech wording", w8.length === 1 && /Pick a session first\./.test(w8[0]) && !/Heard/.test(w8[0]), JSON.stringify(w8));
check("W8 the typed words stay in the field", (await ev(`document.getElementById("typeInput").value`)) === "hello");
await shot("W8");
await ev(`(document.querySelectorAll(".toast").forEach((t) => t.remove()), document.getElementById("typeInput").value = "", true)`);

// ---- W7: the bridge cannot be reached, then comes back ----
await ev(`(__net.down = true, document.getElementById("refreshRoster").click(), true)`);
await sleep(3000);
const quiet = await ev(`(() => { const b = document.getElementById("linkBanner"); return !b || b.hidden; })()`);
check("W7 a short drop shows nothing yet", quiet);
// Down only on sustained evidence (linkjudge.js, 2026-11-19): failed checks spanning 10 s.
await sleep(5500);
check("W7 a drop under 10 s still shows nothing (ridden out quietly)", await ev(`(() => { const b = document.getElementById("linkBanner"); return !b || b.hidden; })()`));
await until(`(() => { const b = document.getElementById("linkBanner"); return !!b && !b.hidden; })()`, 8000);
const down = await ev(`(() => { const b = document.getElementById("linkBanner");
  const vis = (e) => !!e && !e.hidden && getComputedStyle(e).display !== "none" && e.getBoundingClientRect().height > 0;
  return { banner: vis(b) ? b.textContent : null, dot: vis(document.getElementById("health")), pill: vis(document.getElementById("netPill")) }; })()`);
const rawDown = await seen("/fetch|Load failed|Could not load/i");
check("W7 down: one plain banner", down.banner === "Reconnecting to the Mac", JSON.stringify(down));
check("W7 down: no unlabelled dot or second pill", !down.dot && !down.pill, JSON.stringify(down));
check("W7 down: no raw error line", rawDown.length === 0, JSON.stringify(rawDown));
await shot("W7-down");
await ev(`(__net.down = false, true)`);
const cleared = await until(`(() => { const b = document.getElementById("linkBanner"); return !b || b.hidden; })()`, 8000);
check("W7 recovery: the banner clears by itself", cleared);
await sleep(500);
const rawUp = await seen("/fetch|Load failed|Could not load|Couldn't load/i");
check("W7 recovery: nothing stale left behind", rawUp.length === 0, JSON.stringify(rawUp));
await shot("W7-recovered");

// ---- I25: no raw technical errors on screen ----
await ev(`(__net.patch404 = true, true)`);
await ev(`(() => { const real = window.fetch; window.fetch = (u, o) => /api\\/(machines|voices)/.test(String(u)) && __net.patch404
  ? Promise.resolve(new Response(JSON.stringify({ detail: "not found" }), { status: 404, headers: { "Content-Type": "application/json" } })) : real(u, o); return true; })()`);
await ev(`(document.getElementById("settingsBtn").click(), true)`);
await sleep(1200);
const i25 = await ev(`[...document.querySelectorAll("#machineList, #transcript .line, .toast")].map((e) => e.textContent).filter((t) => t.trim())`);
check("I25 no status codes, paths or raw errors", i25.length > 0 && !i25.some((t) => /api\/|\(\d{3}\)|failed \(|Failed to fetch|Load failed|not found/.test(t)), JSON.stringify(i25));
await shot("I25");
await ev(`(__net.patch404 = false, document.getElementById("settingsClose").click(), true)`);
await sleep(300);

// ---- W28: the pill writes "Hey" as written ----
const pill = await ev(`(() => { const st = __fv.state, keep = { micOn: st.micOn, standby: st.standby, voiceOff: st.voiceOff };
  st.micOn = true; st.standby = true; st.voiceOff = false; __fv.renderStatus();
  const el = document.getElementById("statusText"); const out = { text: el.innerText };
  Object.assign(st, keep); __fv.renderStatus(); return out; })()`);
check("W28 the pill keeps Hey capitalised", /Hey/.test(pill.text), JSON.stringify(pill));
const relay = await ev(`(() => { const st = __fv.state, out = {};
  for (const r of ["waiting", "queued"]) { st.awaitingReply = true; st.relayStatus = r; __fv.renderStatus(); out[r] = document.getElementById("statusText").innerText; }
  st.awaitingReply = false; st.relayStatus = null; __fv.renderStatus(); return out; })()`);
check("W28 relay states in plain words", relay.waiting === "Waiting for the terminal" && relay.queued === "Queued for next turn", JSON.stringify(relay));

// ---- W39: a need that is "none ..." is not blocked ----
await ev(`(__net.patch = (rows) => rows.map((r) => r.session_id === ${JSON.stringify(HEALTH)} ? { ...r, state: "blocked", need: "none, the assistant only reports logged items" } : r), true)`);
await ev(`__fv.loadSessions().then(() => true)`);
const w39 = await ev(`(() => { const s = __fv.state.sessions; const h = s.find((x) => x.session_id === ${JSON.stringify(HEALTH)}); const v = s.find((x) => x.name === "Sketch2CNC");
  return { health: h.state, vector: v.state, dots: [...document.querySelectorAll('.state-dot[data-state="blocked"]')].length }; })()`);
check("W39 'none' need is not blocked; a real need still is", w39.health !== "blocked" && w39.vector === "blocked" && w39.dots === 1, JSON.stringify(w39));
if (SIZE.mobile) await ev(`(document.getElementById("rosterToggle").click(), true)`);
await sleep(400);
await shot("W39");
if (SIZE.mobile) await ev(`(document.getElementById("scrim").click(), true)`);
await ev(`(__net.patch = null, true)`);
await ev(`__fv.loadSessions().then(() => true)`);

// ---- W2: back in a session whose turn is still running ----
await ev(`(__fv.selectSession(${JSON.stringify(HEALTH)}), true)`);
await sleep(1500);
await ev(`(__fv.state.talkMuted = true, __fv.sendText("slow reply please"), true)`); // shown, not spoken
await until(`[...document.querySelectorAll("#transcript .line")].some((e) => /Read|reading/i.test(e.textContent + (e.title || "")))`, 8000);
await sleep(800);
const so = await ev(`document.querySelector("#transcript .msg.assistant.live")?.textContent || ""`);
await ev(`(__fv.selectSession(${JSON.stringify(OPER)}), true)`);
await sleep(1500);
const other = await statusOf();
check("W2 (W1) the other session is not thinking", other.s !== "thinking", JSON.stringify(other));
await ev(`(__fv.selectSession(${JSON.stringify(HEALTH)}), true)`);
await sleep(300); // before the next word of the reply (one every 400 ms)
const back = await statusOf();
const bubble = await ev(`document.querySelector("#transcript .msg.assistant.live")?.textContent || ""`);
const tool = await ev(`[...document.querySelectorAll("#transcript .line")].some((e) => /Read|reading/i.test(e.textContent + (e.title || "")))`);
check("W2 back mid-turn: not idle", back.s === "thinking", JSON.stringify(back));
check("W2 back mid-turn: the reply so far is there", so.length > 10 && bubble.includes(so.trim().slice(0, 20)), JSON.stringify({ so, bubble }));
check("W2 back mid-turn: its tool line is there", tool);
await shot("W2-back");
const ended = await until(`!document.querySelector("#transcript .msg.assistant.live") && document.getElementById("status").dataset.state === "idle"`, 20000);
const copies = await ev(`[...document.querySelectorAll("#transcript .msg.assistant")].filter((e) => /help with that/.test(e.textContent)).length`);
check("W2 turn end: idle, one reply bubble", ended && copies === 1, JSON.stringify({ ended, copies }));
await shot("W2-ended");
// A session the roster says is working, with no turn on the stream yet: not "idle".
const busy = await ev(`(async () => { const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(OPER)}); s.state = "working";
  await __fv.selectSession(${JSON.stringify(OPER)}); await new Promise((r) => setTimeout(r, 300));
  const out = document.getElementById("status").dataset.state; s.state = "done"; return out; })()`);
check("W2 roster says working: the pill says so", busy === "thinking", busy);
await ev(`(__fv.state.talkMuted = false, __fv.selectSession(${JSON.stringify(HEALTH)}), true)`);
await sleep(1200);

// ---- I19: controls mark the current effort and mode ----
await ev(`(() => { const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(HEALTH)}); s.effort = "medium"; s.permission_mode = "acceptEdits"; document.getElementById("activeCtl").click(); return true; })()`);
await sleep(800);
const i19 = await ev(`(() => { const cur = [...document.querySelectorAll('#ctlSheet [aria-current="true"], #ctlSheet [aria-checked="true"]')].map((e) => e.textContent.trim());
  const eff = [...document.querySelectorAll("#ctlSheet .ctl-group")].find((g) => /Effort/.test(g.textContent));
  return { cur, effort: eff ? [...eff.querySelectorAll("button")].map((b) => b.textContent.trim()) : [] }; })()`);
check("I19 current effort and mode are marked", i19.cur.some((t) => /Medium/.test(t)) && i19.cur.some((t) => /Accept edits/.test(t)), JSON.stringify(i19.cur));
check("I19 effort words capitalised", i19.effort.slice(0, 3).map((t) => t.replace(/^\W+/, "")).join() === "Low,Medium,High", JSON.stringify(i19.effort));
await ev(`(document.querySelector('#ctlSheet .ctl-btn[aria-current="true"]')?.scrollIntoView({ block: "center" }), true)`);
await sleep(300);
await shot("I19");
await ev(`(document.getElementById("ctlScrim")?.click(), true)`);

// ---- W3: a "Hey" message open, waiting for more words ----
await ev(`(async () => { if (!__fv.state.micOn) await __fv.startHandsFree(); await new Promise((r) => setTimeout(r, 800)); if (!__fv.state.standby) await __fv.enterStandby("test"); return true; })()`);
await sleep(1500);
await hear("Hey fit bot, check the export");
await ev(`(__fv.inject(1.5, { endedAt: Date.now() + 5000 }), true)`);
// Sample the bar while the message is open and nothing is being heard or transcribed.
let w3 = null;
const t3 = Date.now();
const tl = [];
while (Date.now() - t3 < 8000) {
  const v = await ev(`(() => { const b = document.getElementById("cancelBtn"), st = __fv.state;
    return { open: !!st.dict, seg: !!st.seg, tr: !!st.transcribingUtterance, counting: document.getElementById("micBtn").dataset.counting === "true",
      shown: b.classList.contains("show"), text: b.textContent, border: getComputedStyle(b).borderTopColor }; })()`);
  tl.push(`${Date.now() - t3}:${v.open ? "open" : "-"}${v.seg ? "+seg" : ""}${v.tr ? "+tr" : ""}${v.counting ? "+cd" : ""}:${v.shown ? v.text : "(hidden)"}`);
  if (v.open && !v.seg && !v.tr && !v.counting) { w3 = v; break; }
  await sleep(50);
}
if (process.env.VERBOSE) console.log(tl.join("\n"));
check("W3 the message is open and waiting (the case ran)", !!w3, tl.slice(-3).join(" | "));
w3 ||= {};
check("W3 the bar names the message, not transcribing", w3.shown && /^Message to FitBot/.test(w3.text) && !/Transcrib/.test(w3.text), JSON.stringify(w3));
check("W3 the bar is not an error colour", w3.border && w3.border !== "rgb(255, 107, 107)", w3.border);
await shot("W3");
await ev(`(document.getElementById("cancelBtn").click(), true)`);
await sleep(500);

// ---- I4: microphone permission denied ----
await ev(`(sessionStorage.setItem("tr.blockMic", "1"), true)`);
await cdp("Page.navigate", { url: URL_ });
await sleep(2500);
// A first launch is Mic off (2026-11-11): the mic is asked for when he turns it on.
await ev(`(__fv.state.voiceOff ? __fv.voiceOn("test") : __fv.startHandsFree().catch(() => {}), true)`);
await sleep(3000);
const i4 = await ev(`({ label: document.getElementById("micLabel").textContent, sub: document.getElementById("micSub").textContent, gum: __gum })`);
check("I4 says the microphone is blocked", i4.label === "Microphone is blocked", JSON.stringify(i4));
check("I4 says where to allow it", /Allow/.test(i4.sub) && !/Trying again/.test(i4.sub), JSON.stringify(i4));
await shot("I4");
await sleep(15000);
const i4b = await ev(`({ label: document.getElementById("micLabel").textContent, gum: __gum })`);
check("I4 no retry loop while blocked", i4b.gum === i4.gum && i4b.label === "Microphone is blocked", JSON.stringify({ before: i4.gum, after: i4b.gum, label: i4b.label }));
await ev(`(() => { Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true }); document.dispatchEvent(new Event("visibilitychange"));
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true }); document.dispatchEvent(new Event("visibilitychange")); return true; })()`);
await sleep(4000);
const i4c = await ev(`({ label: document.getElementById("micLabel").textContent, gum: __gum })`);
check("I4 retries once on return to the foreground", i4c.gum > i4b.gum && i4c.label === "Microphone is blocked", JSON.stringify(i4c));
await ev(`(sessionStorage.removeItem("tr.blockMic"), true)`);

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `SOME FAILED (${fails})` : "ALL PASS");
cleanup();
process.exit(fails ? 1 : 0);
