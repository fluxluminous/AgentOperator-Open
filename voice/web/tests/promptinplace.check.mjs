// Headless check: another agent's terminal prompt is answered where he is (Casey, Dec 8: [the owner's words, omitted]
//
// ). On a real page with one session open:
//  - the prompt alert's banner tapped: the card for that agent over the open conversation, no switch;
//  - its notice tapped, and a Lightning round stop for it: the same, no switch, the round's stop done;
//  - one press answers and the card goes at once; the page stays usable (talk button, text field);
//  - a pane_prompt "waiting" event brings the card without the 20 s roster read.
// Fakes only, as blockedpopup.check.mjs. Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/promptinplace.check.mjs        (SHOTS=/dir saves PNGs)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const SHOTS = process.env.SHOTS || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const profile = checkTemp("pip");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, "--mute-audio",
  "--window-size=430,932", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {}
};
process.on("exit", cleanup);

async function connect() {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DBG}/json`)).json();
      const pg = list.find((t) => t.type === "page");
      if (pg) return pg.webSocketDebuggerUrl;
    } catch {}
    await sleep(300);
  }
  throw new Error("no chrome");
}
const ws = new WebSocket(await connect());
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) pending.get(d.id)(d);
};
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};
async function shot(name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(s.result.data, "base64"));
}
async function tap(sel) { // a real mouse click at the element's center
  const r = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: r.x, y: r.y, button: "left", clickCount: 1 });
}

const OPEN = "44444444-aaaa-4bbb-8ccc-000000000004"; // the session he is in, talking
const BLOCKED = "55555555-aaaa-4bbb-8ccc-000000000005"; // another agent, stopped at its folder trust question
const TRUST = { state: "none", kind: "choice", numbered: true, name: "FitBot", machine: "goldmac", fingerprint: "fp-trust-1", needs_mac: false,
  screen_id: "trust_folder", gate: true, owner_only: true,
  question: "Do you trust the files in this folder?", context: ["Do you trust the files in this folder?"], lines: ["Do you trust the files in this folder?"],
  options: [{ n: 1, index: 0, label: "No, exit" }, { n: 2, index: 1, label: "Yes, I trust this folder" }] };

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 430, height: 932, deviceScaleFactor: 3, mobile: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await sleep(3000);
await ev(`(localStorage.setItem("agentoperator.deviceToken", "tok-fake"), true)`);
await ev(`(() => {
  window.__calls = []; window.__screen = ${JSON.stringify(TRUST)};
  const real = window.fetch.bind(window);
  const j = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
  window.fetch = async (u, init = {}) => {
    const url = String(u);
    if (!/api\\/sessions\\/[^/]+\\/(screen|answer)/.test(url)) return real(u, init);
    window.__calls.push({ url, method: init.method || "GET" });
    if (/\\/answer$/.test(url)) { const was = window.__screen; window.__screen = { state: "empty", kind: "box" }; return j({ taken: true, label: "Yes", screen: { state: "empty", kind: "box" }, was: was.fingerprint }); }
    return j(/${BLOCKED}/.test(url) ? window.__screen : { state: "empty", kind: "box" });
  };
  return true;
})()`);
await ev(`__fv.selectSession(${JSON.stringify(OPEN)}).then(() => true)`);
await sleep(500);
const active = () => ev(`__fv.state.activeId`);
const cardFor = () => ev(`(() => { const c = document.getElementById('needsYou'); return c.hidden ? '' : c.dataset.sid + '|' + c.dataset.popup; })()`);
const posts = () => ev(`__calls.filter(c => c.method === 'POST').length`);
check("he is in his own conversation", (await active()) === OPEN);
// The roster has not caught up with the new question yet (Dec 8: 7 to 33 s): its row reads idle.
await ev(`(() => { const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(BLOCKED)}); s.state = "idle"; return true; })()`);

// 1. the prompt alert's banner, tapped
const alert = { type: "phone_alert", id: "fake-prompt-1", ts: Date.now() / 1000, priority: 2, text: "FitBot is stopped at a prompt (asks if you trust this folder). Tap to answer.", sid: BLOCKED, from: "", kind: "prompt" };
await ev(`(__phoneAlerts.onEvent(${JSON.stringify(alert)}), true)`);
await sleep(200);
check("the prompt alert shows its banner", await ev(`!document.getElementById('alertBanner').hidden && document.getElementById('alertBanner').dataset.kind === 'prompt'`));
await tap("#alertBanner");
await sleep(600);
check("banner tap: the card is up over his conversation", (await cardFor()) === `${BLOCKED}|1`, await cardFor());
check("banner tap: no session switch", (await active()) === OPEN, await active());
check("banner tap: it names the agent", /FitBot/.test(await ev(`document.querySelector('#needsYou .ny-who')?.textContent || ''`)));
// 2. it stays while its prompt stands, though the roster still says idle
await ev(`__needsYou.checkNow().then(() => true)`);
await ev(`__needsYou.checkNow().then(() => true)`);
check("it stays up before the roster knows", (await cardFor()) === `${BLOCKED}|1`);
// 3. the page stays usable: the talk button and the text field are not covered
check("the talk button is not covered", await ev(`(() => { const b = document.getElementById('micBtn').getBoundingClientRect(); const e = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return !!e && !!e.closest('#micBtn'); })()`));
check("the text field is not covered", await ev(`(() => { const b = document.getElementById('typeInput').getBoundingClientRect(); const e = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return !!e && !!e.closest('#typeInput'); })()`));
await shot("prompt-in-place");
// 4. one press answers, the card goes at once, he stays
await sleep(800); // past the tap guard
await tap("#needsYou .ny-btn[data-choice='2']");
check("one press: the card is gone at once", (await cardFor()) === "");
await sleep(400);
check("one press: one answer sent", (await posts()) === 1, String(await posts()));
await tap("#micBtn").catch(() => {});
check("one press: no second answer", (await posts()) === 1);
check("answering did not move him", (await active()) === OPEN);
await ev(`__needsYou.checkNow().then(() => true)`);
check("the answered prompt's card does not come back", (await cardFor()) === "");

// 5. its notice tapped (a new question)
await ev(`(__screen = { ...${JSON.stringify(TRUST)}, fingerprint: "fp-browser-1", question: "Use Claude in Chrome?", context: ["Use Claude in Chrome?"], lines: ["Use Claude in Chrome?"] }, true)`);
await ev(`__fv.openNotice({ sid: ${JSON.stringify(BLOCKED)}, kind: "prompt", needs: true, key: "prompt:${BLOCKED}:on", turn: "prompt#x" }).then(() => true)`);
await sleep(300);
check("notice tap: the card is up, no switch", (await cardFor()) === `${BLOCKED}|1` && (await active()) === OPEN, `${await cardFor()} ${await active()}`);
// Close: put away to answer later; still nothing answered
await sleep(800);
await tap("#needsYou .ny-close");
await sleep(200);
check("Close hides it and answers nothing", (await cardFor()) === "" && (await posts()) === 1);

// 6. a Lightning round stop for it: in place, the stop done
await ev(`(() => { const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(BLOCKED)}); s.state = "needs_attention"; s.mode = "relay"; return true; })()`);
await ev(`__fv.rapidMove({ sid: ${JSON.stringify(BLOCKED)}, kind: "prompt", kinds: ["prompt"], key: "prompt:${BLOCKED}:on", at: Date.now() }).then(() => true)`);
await sleep(400);
check("round stop: the card is up, no switch", (await cardFor()) === `${BLOCKED}|1` && (await active()) === OPEN, `${await cardFor()} ${await active()}`);
check("round stop: done, so the round goes on", await ev(`__fv.rapidNow().done.some((k) => String(k).startsWith("prompt:${BLOCKED}"))`));

// 7. a pane_prompt "waiting" event (the bridge found a new prompt): the card without a tap
await sleep(800);
await tap("#needsYou .ny-btn[data-choice='2']");
await sleep(300);
await ev(`(__screen = { ...${JSON.stringify(TRUST)}, fingerprint: "fp-trust-2" }, true)`);
// The roster now says it waits (the bridge probed at the alert): the event reloads it, then the card.
await ev(`(() => {
  const prev = window.fetch;
  window.fetch = async (u, init) => {
    const r = await prev(u, init);
    if (!String(u).split("?")[0].endsWith("api/sessions")) return r;
    const rows = await r.json();
    for (const x of rows) if (x.session_id === ${JSON.stringify(BLOCKED)}) Object.assign(x, { state: "needs_attention", mode: "relay" });
    return new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json" } });
  };
  const s = __fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(BLOCKED)}); s.state = "idle";
  return true;
})()`);
await ev(`(__fv.onStreamEvent({ type: "pane_prompt", session_id: ${JSON.stringify(BLOCKED)}, event: "waiting" }, __fv.state.stream), true)`);
await sleep(900);
check("pane_prompt waiting: the roster is read again at once", (await ev(`__fv.state.sessions.find((x) => x.session_id === ${JSON.stringify(BLOCKED)})?.state`)) === "needs_attention");
await ev(`__needsYou.checkNow().then(() => true)`); // the mock page's own check is off (needsyou.js mock): its look, by hand
check("pane_prompt waiting: the card is up, no switch", (await cardFor()) === `${BLOCKED}|1` && (await active()) === OPEN, `${await cardFor()} ${await active()}`);

ws.close();
cleanup();
console.log(fails ? `\n${fails} FAILED` : "\nall ok");
process.exit(fails ? 1 : 0);
