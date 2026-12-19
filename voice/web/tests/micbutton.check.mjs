// Headless check: the mic button's three states and the hold gestures (2026-11-11).
// His hold map: release sends,
// down to the text field, up "confirm only", left or right cancels. Swapped later that day
// up cancels, left or right
// sends "confirm only".
// On the real app.js in mock mode, phone size (and a desktop pass for the Space hint):
//  - a first launch says "Tap to start" and asks for no microphone until the first touch (W6, I15)
//  - the first tap of a first launch turns the mic on (Waiting for Hey); after that a tap is the
//    Bluetooth single press (2026-11-19): it pauses or resumes the reply, never changes the mic
//  - Mic off is retired (2026-11-19): "voice off" mutes; a stored Mic off loads Waiting for Hey
//  - each hold gesture does what the map says; a sideways drift does not arm; arm, un-arm;
//    a sideways swipe that runs into the screen edge never switches session (the hold wins)
//  - confirm only: the reply is not spoken, the done cue plays, it stays outlined unheard,
//    its play button reads it
//  - hands-free only on purpose (menu, the spoken command), announced, lapses and announces,
//    "standby" goes back to Waiting for Hey, "voice off" mutes
//  - hands-free does not survive a reload
//  - the follow-up window closing unused plays a soft cue
//  - the label never says Off while the mic is listening
// Muted, fake media devices only (no real microphone), closes what it starts.
//   node web/tests/micbutton.check.mjs            (needs Chrome and node 22)
//   SHOTS=<dir> node web/tests/micbutton.check.mjs (also saves screenshots of each state)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = process.env.SHOTS || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const __count = (arr, x) => arr.filter((t) => t === x).length;
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

// Counts every microphone request before app.js runs (the browser path).
const SPY = `(() => {
  window.__gum = 0;
  const md = navigator.mediaDevices;
  if (md && md.getUserMedia) { const f = md.getUserMedia.bind(md); md.getUserMedia = (c) => (window.__gum++, f(c)); }
})();`;

async function browser({ width = 393, height = 852, mobile = true, fake = "" } = {}) {
  const PORT = await freePort();
  const DBG = await freePort();
  const mock = await startMock(root, PORT);
  const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("mb")}`,
    "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
    `--window-size=${width},${height}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
  const close = () => { try { mock.kill(); } catch {} try { chrome.kill(); } catch {} };
  process.on("exit", close);
  let url = null;
  for (let i = 0; i < 60 && !url; i++) {
    try { url = (await (await fetch(`http://127.0.0.1:${DBG}/json`)).json()).find((t) => t.type === "page")?.webSocketDebuggerUrl; } catch {}
    if (!url) await sleep(200);
  }
  const ws = new WebSocket(url);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  const errors = [];
  const reqs = [];
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) pending.get(d.id)(d);
    if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails?.exception?.description || d.params.exceptionDetails?.text);
    if (d.method === "Network.requestWillBeSent") reqs.push({ url: d.params.request.url, body: d.params.request.postData || "" });
  };
  const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => {
    const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
    return r.result?.result?.value;
  };
  const waitFor = async (expr, ms = 15000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr).catch(() => false)) return true;
    return false;
  };
  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await cdp("Network.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile });
  if (mobile) await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await cdp("Page.addScriptToEvaluateOnNewDocument", { source: SPY + fake });
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await waitFor("!!window.__fv", 15000);
  const b = {
    PORT, ev, waitFor, cdp, errors, reqs, close,
    stt: (text) => fetch(`http://127.0.0.1:${PORT}/mock/stt`, { method: "POST", body: JSON.stringify({ text }) }).catch(() => {}),
    tts: async () => (await (await fetch(`http://127.0.0.1:${PORT}/mock/tts-log`)).json()).map((x) => x.text),
    sends: () => reqs.filter((r) => /\/send$/.test(r.url.split("?")[0])).map((r) => { try { return JSON.parse(r.body).text; } catch { return null; } }),
    async center() { return ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`); },
    async touch(type, x, y) {
      if (mobile) return cdp("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
      const t = { touchStart: "mousePressed", touchMove: "mouseMoved", touchEnd: "mouseReleased" }[type];
      return cdp("Input.dispatchMouseEvent", { type: t, x: x ?? b._at.x, y: y ?? b._at.y, button: "left", buttons: t === "mouseReleased" ? 0 : 1, clickCount: 1, pointerType: "mouse" });
    },
    async tap() { const p = await b.center(); b._at = p; await b.touch("touchStart", p.x, p.y); await sleep(80); await b.touch("touchEnd"); await sleep(300); },
    async press() { const p = await b.center(); b._at = p; await b.touch("touchStart", p.x, p.y); },
    async move(dx, dy, steps = 6) { const p = b._at; for (let i = 1; i <= steps; i++) { await b.touch("touchMove", p.x + (dx * i) / steps, p.y + (dy * i) / steps); await sleep(30); } },
    async release() { await b.touch("touchEnd"); },
    /** A whole hold: press, wait, optional moves (each [dx, dy] from the press point), release. */
    async hold({ ms = 1200, moves = [], probe = null } = {}) {
      await b.press();
      await sleep(Math.max(600, ms - moves.length * 250));
      let seen = null;
      for (const [dx, dy] of moves) { await b.move(dx, dy); await sleep(150); }
      if (probe) seen = await probe();
      await b.release();
      return seen;
    },
    label: () => ev(`[document.getElementById("micLabel").textContent, document.getElementById("micSub").textContent, document.getElementById("statusText").textContent]`),
    mode: () => ev("__fv.micMode()"),
    chimes: () => ev("(window.__chimes || []).slice()"),
    async shot(name) {
      if (!SHOTS) return;
      mkdirSync(SHOTS, { recursive: true });
      const r = await cdp("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(r.result.data, "base64"));
    },
    async ready() {
      await ev(`(()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false' && /Sketch2CNC/.test(b.textContent)) || [...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click(); return !!b})()`);
      await sleep(1500);
      await ev(`(()=>{ window.__chimes=[]; const f=__fv.cues.chime.bind(__fv.cues); __fv.cues.chime=(n,o)=>{__chimes.push(n); return f(n,o)}; return true })()`);
    },
  };
  return b;
}

// Never "Off" (or "Mic off") on the button while the mic is listening.
const truthful = (b) => b.ev(`(() => { const l = document.getElementById("micLabel").textContent; return !(__fv.state.micOn && /^(Off|Mic off)$/.test(l)); })()`);

// ---------- phone, browser path, first launch ----------
{
  const b = await browser();
  await b.ready();
  await sleep(1500);
  let l = await b.label();
  check("first launch: \"Tap to start\", pill says the same", l[0] === "Tap to start" && l[2] === "Tap to start", JSON.stringify(l));
  check("first launch: no microphone asked for before a touch (W6, I15)", (await b.ev("window.__gum")) === 0 && !(await b.ev("__fv.vad.running")), String(await b.ev("window.__gum")));
  check("phone: no \"(or Space)\" in the help line (W29)", !/Space/.test(l[1]), l[1]);
  await b.shot("01-mic-off");

  // Tap: Waiting for Hey (the permission is asked now).
  await b.tap();
  check("the first tap: Waiting for Hey, the mic asked for now", await b.waitFor("__fv.state.micOn && __fv.state.standby && window.__gum > 0", 10000));
  await sleep(800);
  l = await b.label();
  check("Waiting for Hey: label, help, pill", l[0] === "Waiting for Hey" && /Hey/.test(l[1]) && l[2] === "Waiting for Hey", JSON.stringify(l));
  check("Waiting for Hey: never labelled Off while listening (W4 I2 I3 I17)", await truthful(b));
  await b.shot("02-waiting-for-hey");

  // A tap never changes the mic any more. Nothing speaking or paused: it plays the latest message
  // (2026-11-30: unheard replies at the end in order, else the newest reply), from its start, wherever
  // the view is scrolled; with no reply, the single press's thud.
  await b.ev("(__fv.queue.flush?.(), true)");
  await b.ev("(document.getElementById('transcript').scrollTop = 0, true)"); // the newest reply is off screen
  await sleep(300);
  const plan = await b.ev(`(() => { const p = __fv.latestPlan(); const els = [...document.querySelectorAll("#transcript .msg.assistant")].filter((e) => (e.dataset.text || e.textContent).trim() && e.getClientRects().length);
    return p ? { kind: p.kind, n: p.els.length, last: p.els[p.els.length - 1] === els[els.length - 1], first: (p.els[0].dataset.text || p.els[0].textContent).trim().slice(0, 30) } : null; })()`);
  const pt0 = await b.ev("(window.__clogData || []).filter((e) => e.ev === 'play-latest').length");
  await b.tap();
  check("nothing speaking or paused: a tap plays the latest message (ending on the newest reply), not the topmost one",
    plan != null && plan.last && (await b.waitFor(`(window.__clogData || []).filter((e) => e.ev === 'play-latest').length > ${pt0} && __fv.queue.isActive`, 4000)) && (await b.mode()) === "hey",
    JSON.stringify([plan, await b.mode()]));
  check("it reads the plan's first reply, from its start (the reply's own bubble)", await b.ev(`(() => { const p = __fv.latestPlan(); const all = [__fv.queue.playing, ...(__fv.queue.items || [])].filter(Boolean);
    return Boolean(p) && all.some((x) => x.meta?.replay?.el === p.els[0] && x.meta.replay.start === 0); })()`),
    JSON.stringify(await b.ev("({ playing: __fv.queue.playing?.text, start: __fv.queue.playing?.meta?.replay?.start })")));
  // Pause on a tap and resume on the next are the same single press rule as above (unchanged).
  await b.ev("(__fv.stopPlayback(), true)");
  await sleep(600);
  // A reply the app set aside away (a switch, decision 8) counts as paused: a single tap plays it
  // (before any topmost reply), from its FIRST sentence since Dec 5, 10:45 PM
  // until then from where it stopped).
  {
    const sid = await b.ev("__fv.state.activeId");
    const P3 = ["Parked one is the first sentence.", "Parked two is where it stopped.", "Parked three comes after it."];
    await b.ev(`(() => { for (let i = 0; i < 3; i++) (__fv.state.turnSentences["tpark"] ||= [])[i] = ${JSON.stringify(P3)}[i]; return true; })()`);
    await b.ev(`(__fv.parkedFromApp({ sid: ${JSON.stringify(sid)}, turn_id: "tpark", index: 1, by: "swap" }), true)`);
    await b.tap();
    check("a parked reply of this agent: a tap plays it from its first sentence", await b.waitFor(`__fv.queue.isActive && __fv.queue.playing?.text === ${JSON.stringify(P3[0])}`, 4000),
      JSON.stringify(await b.ev("({ text: __fv.queue.playing?.text, parked: (window.__clogData || []).filter((e) => e.ev === 'play-parked') })")));
    await b.ev("(__fv.stopPlayback(), true)");
    await sleep(600);
  }
  // Away (no screen) the app plays the same latest message: recorded for it, ending where the newest reply starts.
  await b.ev("(__fv.recordTopReply('check'), true)");
  const rec = await b.ev("__fv.topReplyNow()");
  check("the latest message is recorded for the app (away): its sentences, a page turn id, where the newest starts",
    rec && rec.texts.length > 0 && /^latest-/.test(rec.turn_id) && rec.latest_from >= 0 && rec.latest_from < rec.texts.length, JSON.stringify(rec)?.slice(0, 300));
  await b.ev("(document.querySelectorAll('#transcript .msg.assistant').forEach((e) => (e.style.display = 'none')), true)");
  const modes = [];
  const nothing0 = await b.ev("(window.__clogData || []).filter((e) => e.ev === 'press-sound' && e.nothing === 'single press').length");
  for (let i = 0; i < 3; i++) {
    await b.tap();
    await sleep(900);
    modes.push(await b.mode());
    if (!(await truthful(b))) check("label truthful during taps", false, String(i));
  }
  await b.ev("(document.querySelectorAll('#transcript .msg.assistant').forEach((e) => (e.style.display = '')), true)");
  check("taps never change the mic (Waiting for Hey stays), never hands-free", modes.join(",") === "hey,hey,hey", modes.join(","));
  check("no reply on screen: each tap is the single press's thud", (await b.ev("(window.__clogData || []).filter((e) => e.ev === 'press-sound' && e.nothing === 'single press').length")) - nothing0 === 3);
  check("taps: no tap watchdog reset", !(await b.ev("(window.__clog || []).includes('tap-no-reaction')")));
  // A hold records and sends.
  await b.stt("What is the board status?");
  let n0 = b.sends().length;
  const seen = await b.hold({ ms: 1300, probe: async () => (await b.shot("04-holding-from-mic-off"), b.label()) });
  check("holding: four options on the button", seen && seen[0] === "Holding" && /Down: text/.test(seen[1]) && /Up: cancel/.test(seen[1]) && /Sideways: confirm only/.test(seen[1]), JSON.stringify(seen));
  await b.waitFor(`document.querySelectorAll('#transcript .msg.user').length && ${n0} < 999`, 3000);
  await sleep(2500);
  check("a hold: sent once", b.sends().length === n0 + 1, JSON.stringify(b.sends().slice(n0)));
  check("a hold: still Waiting for Hey", (await b.mode()) === "hey");
  await sleep(6000); // the reply plays out

  // Gestures, from Waiting for Hey.
  await b.ev("(__fv.voiceOn('test'), true)");
  await b.waitFor("__fv.state.micOn && __fv.state.standby", 8000);
  await sleep(800);
  const tryHold = async (name, moves, text) => {
    await b.stt(text);
    await b.ev("document.getElementById('typeInput').value=''; window.__chimes.length=0; true");
    const s0 = b.sends().length;
    const mid = await b.hold({ ms: 1400, moves, probe: async () => (await b.shot(`04-hold-${name}`), b.ev(`[document.getElementById("micLabel").textContent, document.getElementById("micBtn").dataset.gesture]`)) });
    await sleep(2500);
    return { mid, sent: b.sends().slice(s0), field: await b.ev("document.getElementById('typeInput').value"), chimes: await b.chimes() };
  };
  let r = await tryHold("down", [[0, 90]], "Put this in the field");
  check("swipe down: words in the text field, not sent", r.mid?.[0] === "Release for text" && r.sent.length === 0 && r.field === "Put this in the field", JSON.stringify(r));
  await b.ev("document.getElementById('typeInput').value=''; document.activeElement?.blur?.(); true");
  r = await tryHold("up", [[0, -95]], "This must never be sent");
  check("swipe up: cancelled, nothing sent, cancel cue", r.mid?.[0] === "Release to cancel" && r.mid?.[1] === "cancel" && r.sent.length === 0 && r.chimes.includes("cancel"), JSON.stringify(r));
  r = await tryHold("left", [[-95, 0]], "Send this one silently");
  check("swipe left: confirm only, sent once", r.mid?.[0] === "Release: confirm only" && r.mid?.[1] === "quiet" && r.sent.length === 1, JSON.stringify(r));
  await sleep(4000);
  // A sideways swipe that runs into the right screen edge: still the hold's, never a session switch.
  const sid0 = await b.ev("__fv.state.activeId");
  const edge = await b.ev("innerWidth") - (await b.center()).x - 4;
  r = await tryHold("edge", [[edge / 2, 0], [edge, 0]], "All the way to the edge");
  check("a hold swiped into the screen edge: confirm only, no session switch", r.mid?.[1] === "quiet" && r.sent.length === 1 && (await b.ev("__fv.state.activeId")) === sid0, JSON.stringify({ r, sid0, now: await b.ev("__fv.state.activeId") }));
  await sleep(4000);
  r = await tryHold("drift", [[30, 10], [55, 25], [70, 20]], "A long hold that drifts sideways");
  check("a sideways drift (70 px, not clearly sideways) arms nothing: sent", r.mid?.[1] === "" && r.sent.length === 1, JSON.stringify(r));
  r = await tryHold("unarm", [[0, 0], [0, -95], [0, -20]], "Armed then slid back");
  check("arm cancel then slide back: un-armed, sent", r.mid?.[1] === "" && r.sent.length === 1, JSON.stringify(r));
  await sleep(6000);

  // Confirm only (swipe right).
  await b.stt("Check the export quietly");
  const tts0 = (await b.tts()).length;
  await b.ev("window.__chimes.length=0; if (window.__clog) window.__clog.length = 0; true");
  const s0 = b.sends().length;
  await b.press();
  await sleep(700);
  await b.move(95, 0);
  await sleep(200);
  const armed = await b.label();
  await b.shot("06-hold-armed-confirm-only");
  await b.release();
  await b.waitFor("(window.__clog||[]).includes('quiet-reply-done')", 15000);
  await sleep(1500);
  const said = (await b.tts()).slice(tts0);
  const last = await b.ev(`(()=>{const a=[...document.querySelectorAll('#transcript .msg.assistant')].pop(); return { cls: a.className, text: a.dataset.text || a.textContent } })()`);
  check("swipe right: armed shows \"Release: confirm only\"", armed[0] === "Release: confirm only", JSON.stringify(armed));
  check("confirm only: sent once", b.sends().length === s0 + 1, JSON.stringify(b.sends().slice(s0)));
  check("confirm only: the reply is not spoken", !said.some((t) => last.text && last.text.includes(t)) && said.length === 0, JSON.stringify(said));
  check("confirm only: the done cue plays, no thinking sound", (await b.chimes()).includes("typed") && !(await b.ev("__fv.cues.ambientPlaying")), JSON.stringify(await b.chimes()));
  check("confirm only: the reply stays outlined unheard", /\bunheard\b/.test(last.cls), last.cls);
  await b.shot("07-confirm-only-reply");
  await b.ev(`(()=>{const a=[...document.querySelectorAll('#transcript .msg.assistant')].filter((x) => x.querySelector(':scope > .replay-rail > .replay-btn')).pop(); a.querySelector('.replay-btn').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true})); a.querySelector('.replay-btn').dispatchEvent(new PointerEvent('pointerup',{bubbles:true})); a.querySelector('.replay-btn').click(); return true})()`);
  check("confirm only: its play button reads it", await b.waitFor(`(async () => (await (await fetch('/mock/tts-log')).json()).length > ${tts0})()`, 8000));
  await sleep(6000);
  await b.ev("__fv.queue.flush?.(); true");

  // Arm confirm only, slide back: a normal send, the reply spoken.
  await b.stt("Armed sideways then slid back");
  const tts1 = (await b.tts()).length;
  const s1 = b.sends().length;
  await b.hold({ ms: 1500, moves: [[95, 0], [15, 0]] });
  await b.waitFor(`(async () => (await (await fetch('/mock/tts-log')).json()).length > ${tts1})()`, 12000);
  check("arm confirm only, slide back: sent and the reply is spoken", b.sends().length === s1 + 1 && (await b.tts()).length > tts1);
  await sleep(6000);

  // Hands-free only on purpose: the session menu.
  await b.ev("window.__chimes.length=0; true");
  const t2 = (await b.tts()).length;
  await b.ev("document.getElementById('activeCtl').click(), true");
  await sleep(500);
  await b.shot("08-session-menu");
  await b.ev("document.querySelector('#ctlSheet .ctl-close')?.click(), true");
  await sleep(300);
  await b.ev("document.getElementById('settingsBtn').click(), true");
  await sleep(600);
  await b.ev("(() => { const h = [...document.querySelectorAll('#settingsSheet h3')].find((x) => x.textContent === 'Listening'); h.scrollIntoView(); return true })()");
  await sleep(300);
  await b.shot("08b-settings-listening");
  // "Hands-free for now" left Settings on Dec 12 (the owner); it is in the session menu (below).
  check("Settings: one pause slider for hands-free and Hey messages, no \"Hands-free for now\" button",
    await b.ev("!document.getElementById('handsFreeSettings') && ![...document.querySelectorAll('#settingsSheet button')].some((x) => /Hands-free for now/.test(x.textContent)) && /^Send after a pause/.test(document.querySelector('label[for=pauseRange]').textContent) && !document.getElementById('wakeSendPause')"));
  await b.ev("document.getElementById('settingsClose').click(), true");
  await sleep(300);
  await b.ev("(window.__sidKeep = __fv.state.activeId, true)");
  // Back to the session; drawn again, or "..." stays disabled from a roster drawn meanwhile
  // (the session list refreshes on its own) and the click below opens nothing.
  await b.ev("(document.getElementById('settingsClose').click(), __fv.state.activeId = window.__sidKeep, __fv.renderRoster(), true)");
  await sleep(300);
  await b.ev("document.getElementById('activeCtl').click(), true");
  await sleep(500);
  await b.ev("[...document.querySelectorAll('#ctlSheet .ctl-btn')].find((x) => /Hands-free for now/.test(x.textContent)).click(), true");
  await b.waitFor("__fv.micMode() === 'handsfree' && __fv.state.micOn", 8000);
  await sleep(1200);
  // While "Hands-free on." is fetched or spoken the pill shows that ("Getting audio"): read it after.
  await b.waitFor("!__fv.queue.isActive", 10000);
  l = await b.label();
  check("menu: Hands-free, one help line, pill the same", l[0] === "Hands-free" && l[1] === "Sends when you pause. Two-finger tap to stop." && l[2] === "Hands-free", JSON.stringify(l));
  check("hands-free on: its own cue and \"Hands-free on.\"", (await b.chimes()).includes("handsfree_on") && (await b.tts()).slice(t2).includes("Hands-free on."), JSON.stringify([await b.chimes(), (await b.tts()).slice(t2)]));
  await b.shot("05-hands-free");
  await b.ev("window.__chimes.length=0; true");
  const tTap = (await b.tts()).length;
  await b.tap();
  await sleep(1500);
  check("tap in hands-free: still hands-free (a tap is the single press now), no cue, no words", (await b.mode()) === "handsfree" && !(await b.chimes()).includes("handsfree_off") && !(await b.tts()).slice(tTap).includes("Hands-free off."), JSON.stringify([await b.mode(), await b.chimes(), (await b.tts()).slice(tTap)]));

  // The spoken command, then "standby": back to Waiting for Hey, the mic still listening.
  await b.stt("Hey Command, hands-free");
  await b.hold({ ms: 1200 });
  check("spoken \"hands-free\": hands-free", await b.waitFor("__fv.micMode() === 'handsfree'", 8000));
  await sleep(1500);
  const tStandby = (await b.tts()).length;
  await b.stt("Hey Command, standby");
  await b.hold({ ms: 1200 });
  check("spoken \"standby\": Waiting for Hey, the mic still listening for Hey (never Mic off)", await b.waitFor("__fv.micMode() === 'hey' && __fv.state.micOn && __fv.vad.running", 8000), await b.mode());
  await sleep(1500);
  check("spoken \"standby\": no \"Hands-free off.\" (he asked; the cue says it)", !(await b.tts()).slice(tStandby).includes("Hands-free off."), JSON.stringify((await b.tts()).slice(tStandby)));
  const t3 = (await b.tts()).length;
  await b.ev("window.__chimes.length=0; true");
  await b.stt("Hey Command, voice off");
  await b.hold({ ms: 1200 });
  check("spoken \"voice off\": muted (Mic off is retired: mute is the one off)", await b.waitFor("__fv.state.talkMuted && !__fv.state.micOn", 8000));
  await sleep(800);
  {
    const lm = await b.label();
    check("muted: the button says Muted, no \"Mic off\" anywhere", lm[0] === "Muted" && !lm.some((x) => /Mic off/.test(x)), JSON.stringify(lm));
  }
  await b.ev("(document.getElementById('muteBtn').click(), true)"); // unmute
  check("unmuted: Waiting for Hey again", await b.waitFor("!__fv.state.talkMuted && __fv.state.micOn && __fv.state.standby", 8000));

  // Lapse (the 3 minutes shortened through the dev hook).
  await b.ev("(__fv.voiceOn('test'), true)");
  await b.waitFor("__fv.state.micOn && __fv.state.standby", 8000);
  await b.ev("__fv.enterHandsFree('test').then(() => true)");
  await b.waitFor("__fv.micMode() === 'handsfree'", 5000);
  await b.ev("window.__chimes.length=0; __fv.setHandsFreeLapse(2500); true");
  const t4 = (await b.tts()).length;
  check("hands-free lapses by itself after the quiet time", await b.waitFor("__fv.micMode() === 'hey' && (window.__clog||[]).includes('handsfree-lapse')", 9000));
  await sleep(1200);
  check("the lapse is announced: closing cue and \"Hands-free off.\"", (await b.chimes()).includes("handsfree_off") && (await b.tts()).slice(t4).includes("Hands-free off."), JSON.stringify([await b.chimes(), (await b.tts()).slice(t4)]));
  await b.ev("__fv.setHandsFreeLapse(0); true");

  // Reload in hands-free: back Waiting for Hey.
  await b.ev("__fv.enterHandsFree('test').then(() => true)");
  await b.waitFor("__fv.micMode() === 'handsfree' && __fv.state.micOn", 5000);
  await b.cdp("Page.reload");
  await sleep(1000);
  await b.waitFor("!!window.__fv", 15000);
  check("hands-free does not survive a reload: back Waiting for Hey", await b.waitFor("__fv.micMode() === 'hey' && __fv.state.micOn", 12000), await b.mode().catch(() => "?"));
  await b.ready();
  // A stored Mic off (an older build left it; unmuted): the load comes up Waiting for Hey.
  await b.ev("__fv.voiceOff('test').then(() => true)");
  await b.waitFor("__fv.micMode() === 'off'", 4000);
  await b.cdp("Page.reload");
  await sleep(1000);
  await b.waitFor("!!window.__fv", 15000);
  check("a stored Mic off loads Waiting for Hey", await b.waitFor("__fv.micMode() === 'hey' && __fv.state.micOn", 12000), await b.mode().catch(() => "?"));
  await b.ready();

  // The follow-up window after a Hey message closes with a soft cue when unused.
  await b.waitFor("__fv.state.micOn && __fv.state.standby", 8000);
  await sleep(1000);
  await b.stt("Hey fit bot, check the export");
  await b.ev("window.__fvNoVad = true; true"); // the fake mic's beeps must not open a follow-up
  await b.ev("__fv.inject(1.5); true");
  check("Hey message opens", await b.waitFor("!!__fv.state.dict", 8000));
  await b.stt(null);
  await sleep(600);
  await b.shot("09-message-to-fitbot");
  check("the message is sent after the pause, the follow-up window opens", await b.waitFor("!__fv.state.dict && !!__fv.state.followUp", 12000));
  await b.ev("window.__chimes.length=0; true");
  await b.shot("10-follow-up-window");
  check("the window closes unused with the soft cue", await b.waitFor("!__fv.state.followUp", 8000) && (await b.waitFor("(window.__chimes||[]).includes('listen_stop')", 2000)), JSON.stringify(await b.chimes()));

  check("no page exceptions", b.errors.length === 0, b.errors.slice(0, 2).join(" | "));
  b.close();
}

// ---------- a tap is the Bluetooth talk key's press: one tap, and press counts ----------
// and the tap matches the Bluetooth single press: the reply speaking
// pauses, a paused one resumes where it stopped, otherwise the soft thud. Two or more quick taps
// are the talk key's press counts from the one map ("Double, triple, quadruple, et cetera, taps
// should be custom actions that are defined in settings").
{
  const b = await browser();
  await b.ready();
  await sleep(800);
  const quickTap = async () => { const p = await b.center(); b._at = p; await b.touch("touchStart", p.x, p.y); await sleep(60); await b.touch("touchEnd"); };
  // Quick taps: 60 ms down, 120 ms between. Each event carries the time a finger would have made
  // it (never later than now), so a slow test machine does not stretch the gap.
  const taps = async (n) => {
    const p = await b.center();
    b._at = p;
    let ts = 0;
    const at = (gapMs) => (ts = ts ? Math.min(Date.now() / 1000, ts + gapMs / 1000) : Date.now() / 1000);
    for (let i = 0; i < n; i++) {
      await b.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }], timestamp: at(i ? 120 : 0) });
      await b.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], timestamp: at(60) });
    }
  };
  const tapActs = async (n0) => (await b.ev("(window.__clogData || []).filter((e) => e.ev === 'mic-tap')")).slice(n0).map((e) => e.act || `n${e.n}`);
  const tapCount = () => b.ev("(window.__clogData || []).filter((e) => e.ev === 'mic-tap').length");
  await b.ev("(window.__resets = 0, (() => { const f = __fv.vad.reset.bind(__fv.vad); __fv.vad.reset = () => (window.__resets++, f()); })(), true)");

  // A first launch: the first tap turns the mic on (the permission flow, W6, I15).
  check("first launch: \"Tap to start\"", (await b.mode()) === "off" && (await b.label())[0] === "Tap to start", JSON.stringify(await b.label()));
  await quickTap();
  check("first launch: the first tap is Waiting for Hey", await b.waitFor("__fv.state.micOn && __fv.state.standby", 10000), await b.mode());
  await sleep(900);

  // A reply speaking: a tap pauses it where it is, a second tap (later) resumes it there.
  const LONG = "The boards ship Friday after the fixtures invoice clears. FABCO moved the order to production this morning. The stencil is in the same box.";
  await b.ev(`(__fv.speak(${JSON.stringify(LONG)}, __fv.state.activeId, { force: true }), true)`);
  check("a reply is speaking", await b.waitFor("__fv.queue.isActive && !__fv.queue.paused && __fv.queue.audible", 10000));
  await sleep(400);
  let n0 = await tapCount();
  await quickTap();
  await sleep(150);
  const atPause = await b.ev("({ text: __fv.queue.playing?.text, at: Number(__fv.queue.audio?.currentTime) || 0 })");
  check("tap while speaking: paused at once, the mic unchanged", (await b.ev("__fv.queue.isActive && __fv.queue.paused")) && (await b.mode()) === "hey" && (await tapActs(n0)).join() === "pause",
    JSON.stringify([await tapActs(n0), await b.mode()]));
  await sleep(900);
  check("paused: it stays paused (no resume of its own)", await b.ev("__fv.queue.isActive && __fv.queue.paused"));
  n0 = await tapCount();
  await quickTap();
  check("tap while paused: resumed from the same sentence and spot (after the press gap)", await b.waitFor(`__fv.queue.audible && __fv.queue.playing?.text === ${JSON.stringify(atPause.text)} && (Number(__fv.queue.audio?.currentTime) || 0) >= ${atPause.at}`, 3000) && (await tapActs(n0)).join() === "resume",
    JSON.stringify([await tapActs(n0), atPause, await b.ev("({ text: __fv.queue.playing?.text, at: Number(__fv.queue.audio?.currentTime) || 0 })")]));
  check("pause and resume: no tap watchdog reset", !(await b.ev("(window.__clog || []).includes('tap-no-reaction')")) && (await b.ev("window.__resets")) === 0);
  await b.ev("(__fv.queue.flush?.(), true)");
  await sleep(500);
  {
    const l = await b.label();
    check("Waiting for Hey help line: the tap", /Tap: pause or resume/.test(l[1]) && !/Double/.test(l[1]), l[1]);
    await b.shot("17-waiting-for-hey-help");
    const lines = await b.ev(`(() => { const e = document.getElementById("micSub"); const r = document.createRange(); r.selectNodeContents(e); const ys = new Set([...r.getClientRects()].map((x) => Math.round(x.top))); return ys.size; })()`);
    check("Waiting for Hey help line fits in three lines on a 393 px phone", lines <= 3, String(lines));
  }

  // Since Dec 15 Flow is the default (flow.js flowOn): the round's moves are on, so a double tap is the
  // round's next agent whatever it is set to (buttonmap.js talkPressAction). The press map below is
  // his own with no round on, so Flow is turned off here, as in Settings.
  check("fresh install: Flow is on, a double tap would be the round's next", await b.ev("__fv.state.rapid?.on === true"));
  await b.ev(`(localStorage.setItem("fleetvoice.flowDefault", "false"), __fv.state.rapid.on = false, true)`);
  // Press counts: a fresh install, no pins: a double tap is pinned agent 1, and there is none.
  n0 = await tapCount();
  await taps(2);
  check("fresh install, double tap: the next agent (Next most urgent agent), the mic unchanged", await b.waitFor("(window.__clogData || []).some((e) => e.ev === 'button-presses' && e.n === 2 && e.action === 'nextUrgent')", 6000) && (await b.mode()) === "hey",
    JSON.stringify([await tapActs(n0), await b.ev("document.getElementById('statusFlash').textContent")]));
  check("double tap: counted as one run of 2 (no single tap acted)", (await b.ev("(window.__clogData || []).filter((e) => e.ev === 'mic-run').map((e) => e.n)")).slice(-1)[0] === 2);
  // The map changed in Settings (or by an agent): the mic's taps follow it, the same as the talk key.
  const HB = await b.ev("__fv.state.sessions.find((s) => /FitBot/.test(s.name) && s.session_id !== __fv.state.activeId)?.session_id || __fv.state.sessions.find((s) => s.session_id !== __fv.state.activeId).session_id");
  const before = await b.ev("__fv.state.activeId");
  await b.ev(`(localStorage.setItem("fleetvoice.buttonMap", JSON.stringify({ target: "screen", gapMs: 450, pv: 2, devices: { dev1: { name: "PTT", buttons: { ptt: { press: null, hold: "talk", presses: { 2: "agent:" + ${JSON.stringify(HB)} } } } } } })), __fv.buttonMap.reload(), true)`);
  const t0 = (await b.tts()).length;
  await sleep(1800);
  await taps(2);
  check("double tap set to one agent: switched to it", await b.waitFor(`__fv.state.activeId === ${JSON.stringify(HB)}`, 5000), JSON.stringify([before, await b.ev("__fv.state.activeId")]));
  check("double tap: its name said", await b.waitFor(`(async () => (await (await fetch('/mock/tts-log')).json()).length > ${t0})()`, 5000));
  await b.shot("16-double-tap-agent");
  await b.ev(`(__fv.selectSession(${JSON.stringify(before)}, { by: "row" }), true)`);
  await sleep(1500);

  // Two fingers (2026-11-19): hands-free on, the same again off. Two synthetic touch points:
  // both on the button, then one on it and one beside it; never a tap, a count or a hold.
  const two = async ({ dx = 0, holdMs = 90, gap = 40 } = {}) => {
    const p = await b.center();
    const t0 = Date.now() / 1000;
    await b.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x - 8, y: p.y, id: 1 }], timestamp: t0 });
    await b.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x - 8, y: p.y, id: 1 }, { x: p.x + 8 + dx, y: p.y, id: 2 }], timestamp: t0 + gap / 1000 });
    await sleep(holdMs);
    await b.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], timestamp: Math.min(Date.now() / 1000, t0 + (gap + holdMs) / 1000) });
  };
  const tf = async (n0) => (await b.ev("(window.__clogData || []).filter((e) => e.ev === 'two-finger')")).slice(n0).map((e) => e.act);
  const tfCount = () => b.ev("(window.__clogData || []).filter((e) => e.ev === 'two-finger').length");
  await b.ev("window.__chimes.length=0; true");
  let tf0 = await tfCount();
  let tc0 = await tapCount();
  const s2 = b.sends().length;
  await two();
  check("two fingers on the button: hands-free on, its cue", await b.waitFor("__fv.micMode() === 'handsfree' && __fv.state.micOn", 6000) && (await b.chimes()).includes("handsfree_on"),
    JSON.stringify([await b.mode(), await tf(tf0), await b.chimes()]));
  await sleep(1200);
  check("two fingers: no tap, no press count, no hold, nothing sent", (await tapCount()) === tc0 && !(await b.ev("__fv.state.hold")) && b.sends().length === s2 && (await tf(tf0)).join() === "start,tap",
    JSON.stringify([await tf(tf0), await tapCount() - tc0]));
  {
    const l = await b.label();
    check("hands-free help line: the two-finger tap stops it", l[1] === "Sends when you pause. Two-finger tap to stop.", l[1]);
  }
  await b.ev("window.__chimes.length=0; true");
  tf0 = await tfCount();
  const w = await b.ev(`document.getElementById("micBtn").getBoundingClientRect().width`);
  await two({ dx: w / 2 + 20 }); // the second thumb beside the button, not on it
  check("one finger on it, one beside it: hands-free off, its cue", await b.waitFor("__fv.micMode() === 'hey'", 6000) && (await b.chimes()).includes("handsfree_off"),
    JSON.stringify([await b.mode(), await tf(tf0), await b.chimes()]));
  await sleep(1200);
  tf0 = await tfCount();
  await two({ holdMs: 1100 });
  await sleep(800);
  check("two fingers held (not a tap): nothing changes, nothing recorded", (await b.mode()) === "hey" && (await tf(tf0)).join() === "start,held" && !(await b.ev("__fv.state.hold")) && b.sends().length === s2,
    JSON.stringify([await b.mode(), await tf(tf0)]));
  {
    const l = await b.label();
    check("Waiting for Hey help line names the two-finger tap", /Two\sfingers:\shands-free/.test(l[1]), l[1]);
  }

  // Taps right after a mic hold is let go (decision 5): one sends it silently, two or more
  // cancel it, none: it goes after the moment (0.5 s).
  // Quiet at the lift (the fake mic's beeps read as speech would give the release a grace tail,
  // where a new press continues the message instead: releasetail.js).
  await b.ev("(window.__quietLift = setInterval(() => (__fv.state.lastVoicedAt = 0), 5), true)");
  const afterHold = async (text, n) => {
    await b.stt(text);
    const s0 = b.sends().length;
    const p = await b.center();
    b._at = p;
    await b.touch("touchStart", p.x, p.y);
    await sleep(1300);
    await b.touch("touchEnd");
    await sleep(60);
    if (n) await taps(n);
    await sleep(3500);
    return b.sends().slice(s0);
  };
  let sent = await afterHold("After the hold, no tap", 0);
  check("mic hold, no tap after: sent after the moment", sent.length === 1 && /no tap/i.test(sent[0] || ""), JSON.stringify(sent));
  await sleep(4000);
  sent = await afterHold("After the hold, one tap", 1);
  check("mic hold, one tap after: sent silently (confirm only)", sent.length === 1 && (await b.ev("[...__fv.deliveries.items.values()].some((x) => x.confirmOnly && /one tap/i.test(x.text || ''))")),
    JSON.stringify(sent));
  await sleep(4000);
  sent = await afterHold("After the hold, two taps", 2);
  check("mic hold, two taps after: cancelled, nothing sent", sent.length === 0, JSON.stringify(sent));
  sent = await afterHold("After the hold, four taps", 4);
  check("mic hold, four taps after (mashing): cancelled, nothing sent", sent.length === 0, JSON.stringify(sent));
  await b.ev("(clearInterval(window.__quietLift), true)");
  check("taps after a hold: no press count ran", !(await b.ev("(window.__clogData || []).some((e) => e.ev === 'mic-run' && e.n >= 2 && e.t > 0)")));
  await sleep(1500);

  check("taps: no page exceptions", b.errors.length === 0, b.errors.slice(0, 2).join(" | "));
  b.close();
}

// ---------- a short hold ended by a swipe is not an ignored tap (2026-11-11) ----------
// All three "tap-ignored" outages on Nov 11 (client.log) were holds under 1 s ended by a
// swipe (two cancels on the Mac, one on the phone): the 1 s tap watchdog found the hold gone,
// called it a tap with no reaction, reset the audio and went to Waiting for Hey (from Mic off
// it turned the mic on).
{
  const b = await browser();
  await b.ready();
  await sleep(800);
  await b.ev("(window.__resets = 0, (() => { const f = __fv.vad.reset.bind(__fv.vad); __fv.vad.reset = () => (window.__resets++, f()); })(), true)");
  // Released about 0.55 s after the press, before the 1 s watchdog (the page's own press
  // time is checked: a slow machine that releases later proves nothing).
  const shortSwipe = async (dx, dy, name) => {
    const t0 = Date.now();
    await b.press();
    await b.move(dx, dy, 2);
    await sleep(Math.max(0, 550 - (Date.now() - t0)));
    await b.release();
    await sleep(1400); // past the watchdog
    const ms = await b.ev("(() => { const a = (window.__clogData || []).filter((e) => e.ev === 'action' && e.kind && e.ms != null).pop(); return a ? a.ms : null })()");
    check(`${name}: the press was shorter than the 1 s watchdog`, ms != null && ms < 950, String(ms));
  };
  const watchdogFired = () => b.ev("(window.__clog || []).filter((e) => e === 'tap-no-reaction').length");
  // From Mic off: cancelled, stays Mic off, the mic let go.
  check("short swipe: starts before the first touch (Tap to start, the mic released)", (await b.mode()) === "off");
  let w0 = await watchdogFired();
  await shortSwipe(0, -95, "swipe up before the first touch");
  check("short hold swiped up before the first touch: no tap-no-reaction, the mic still released",
    (await watchdogFired()) === w0 && (await b.mode()) === "off" && !(await b.ev("__fv.state.micOn")) && (await b.waitFor("!__fv.vad.running", 4000)),
    JSON.stringify([await watchdogFired() - w0, await b.mode(), await b.ev("__fv.state.micOn")]));
  // From Waiting for Hey: cancelled, the mic not reset, still Waiting for Hey.
  await b.tap();
  await b.waitFor("__fv.state.micOn && __fv.state.standby", 10000);
  await sleep(1500);
  w0 = await watchdogFired();
  const r0 = await b.ev("window.__resets");
  await shortSwipe(0, -95, "swipe up in Waiting for Hey");
  const l = await b.label();
  check("short hold swiped up in Waiting for Hey: no tap-no-reaction, no mic reset, still Waiting for Hey",
    (await watchdogFired()) === w0 && (await b.ev("window.__resets")) === r0 && (await b.mode()) === "hey" && l[0] === "Waiting for Hey",
    JSON.stringify([await watchdogFired() - w0, (await b.ev("window.__resets")) - r0, await b.mode(), l]));
  // Sideways (confirm only, a send): sent once, no watchdog.
  await b.stt("A short quiet one");
  const s0 = b.sends().length;
  w0 = await watchdogFired();
  await shortSwipe(-95, 0, "swipe sideways");
  check("short hold swiped sideways: sent once, no tap-no-reaction", b.sends().length === s0 + 1 && (await watchdogFired()) === w0,
    JSON.stringify([b.sends().slice(s0), await watchdogFired() - w0]));
  check("short swipe: no outage logged as tap-ignored", !(await b.ev("(window.__clogData || []).some((e) => e.ev === 'mic-outage' && e.kind === 'tap-ignored')")));
  check("short swipe: no page exceptions", b.errors.length === 0, b.errors.slice(0, 2).join(" | "));
  b.close();
}

// ---------- desktop: the Space hint, and the states at desktop size ----------
{
  const b = await browser({ width: 1280, height: 800, mobile: false });
  await b.ready();
  await sleep(800);
  const l = await b.label();
  check("desktop (mouse): the help line mentions Space", /Hold \(or Space\) to talk/.test(l[1]), l[1]);
  await b.shot("11-desktop-mic-off");
  await b.tap();
  await b.waitFor("__fv.state.micOn && __fv.state.standby", 8000);
  await sleep(800);
  await b.shot("12-desktop-waiting-for-hey");
  // Space goes through the same press path: one Space is a tap, a double Space a press count.
  const space = async (type, timestamp) => b.cdp("Input.dispatchKeyEvent", { type, code: "Space", key: " ", windowsVirtualKeyCode: 32, ...(timestamp ? { timestamp } : {}) });
  let ts = 0;
  const at = (gapMs) => (ts = ts ? Math.min(Date.now() / 1000, ts + gapMs / 1000) : Date.now() / 1000);
  await b.ev(`(localStorage.setItem("fleetvoice.flowDefault", "false"), __fv.state.rapid.on = false, true)`); // no round: his own map (Flow off)
  for (const [type, gap] of [["keyDown", 0], ["keyUp", 60], ["keyDown", 120], ["keyUp", 60]]) await space(type, at(gap));
  check("desktop: double Space is the double press (the next agent), the mic unchanged", await b.waitFor("(window.__clogData || []).some((e) => e.ev === 'button-presses' && e.n === 2 && e.action === 'nextUrgent')", 4000) && (await b.mode()) === "hey", await b.mode());
  await b.ev("__fv.enterHandsFree('test').then(() => true)");
  await sleep(1500);
  await space("keyDown"); await sleep(60); await space("keyUp");
  await sleep(900);
  check("desktop: one Space is the tap rule, hands-free stays", (await b.mode()) === "handsfree", await b.mode());
  await b.ev("__fv.leaveHandsFree('test').then(() => true)");
  await sleep(800);
  // Enter on the focused mic button: the same tap rule (at once, never counted), the mic unchanged.
  const th0 = await b.ev("(window.__clogData || []).filter((e) => e.ev === 'mic-tap').length");
  await b.ev("(document.getElementById('micBtn').focus(), true)");
  await b.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  await b.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await sleep(600);
  const keyTaps = (await b.ev("(window.__clogData || []).filter((e) => e.ev === 'mic-tap')")).slice(th0);
  check("desktop: Enter on the mic is the tap rule, the mic unchanged", keyTaps.length === 1 && keyTaps[0].why === "key" && ["nothing", "resume", "pause"].includes(keyTaps[0].act) && (await b.mode()) === "hey", JSON.stringify([keyTaps, await b.mode()]));
  await sleep(1500);
  await b.ev("__fv.enterHandsFree('test').then(() => true)");
  await sleep(1500);
  await b.shot("13-desktop-hands-free");
  await b.press();
  await sleep(700);
  await b.shot("14-desktop-holding");
  await b.release();
  await sleep(1500);
  check("desktop: no page exceptions", b.errors.length === 0, b.errors.slice(0, 2).join(" | "));
  b.close();
}

// ---------- the iPhone shell (faked): no capture at launch before any touch ----------
{
  const FAKE = `(() => {
    const L = {}, calls = [];
    const F = (window.__fake = { calls, frames: false, count: (m) => calls.filter((c) => c === m).length, fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
    let seq = 0;
    const pcm = () => { const b = new Uint8Array(1024); let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
    setInterval(() => { if (F.frames) for (let k = 0; k < 3; k++) F.fire("frames", { pcm: pcm(), seq: ++seq, t: Date.now() }); }, 96);
    const ok = (v = {}) => Promise.resolve(v);
    window.Capacitor = { Plugins: { AgentAudio: {
      addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
      captureStart: () => (calls.push("captureStart"), new Promise((r) => setTimeout(() => { F.frames = true; r({ sampleRate: 16000, input: "MicrophoneBuiltIn" }); }, 300))),
      captureStop: () => (calls.push("captureStop"), F.frames = false, ok()),
      restart: () => (calls.push("restart"), ok({ running: true })), resume: () => ok({}), status: () => ok({ running: F.frames }), setOwner: () => ok(),
      load: () => ok({ duration: 1 }), play: () => ok({ duration: 1 }), pause: () => ok({ time: 0 }), stop: () => ok(),
      seek: () => ok(), setRate: () => ok(), setVolume: () => ok(), position: () => ok({ time: 0 }),
    } } };
    window.fvNative = { capture: { native: true } };
  })();`;
  const b = await browser({ fake: FAKE });
  await sleep(3000);
  check("iPhone shell, first launch: no capture before any touch (I15)", (await b.ev("__fake.count('captureStart')")) === 0 && (await b.mode()) === "off", String(await b.ev("__fake.count('captureStart')")));
  await b.tap();
  check("iPhone shell: the first tap starts capture, Waiting for Hey", await b.waitFor("__fake.count('captureStart') >= 1 && __fv.state.micOn && __fv.state.standby", 10000));
  check("iPhone shell: no page exceptions", b.errors.length === 0, b.errors.slice(0, 2).join(" | "));
  b.close();
}

console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
