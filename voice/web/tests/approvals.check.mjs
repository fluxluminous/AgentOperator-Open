// Headless check: fleet approval cards (approvals.js). No default button, Enter and Space do
// nothing, a tap right after a card appears is ignored, a real tap sends the answer with the
// device token in the Authorization header only, the countdown runs out to "Expired, no answer",
// a request answered elsewhere says where, and an unpaired device gets a Pair button instead of
// Allow. Needs Chrome and node 22; starts the mock server itself; the bridge is stubbed in-page.
//   node web/tests/approvals.check.mjs            (SHOTS=/dir saves PNGs per state and size)
import { spawn } from "node:child_process";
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

const mock = await startMock(root, PORT);
const profile = checkTemp("ap");
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=1280,900", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); try { rmSync(profile, { recursive: true, force: true }); } catch {} };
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
  const r = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: "nearest" }); const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: r.x, y: r.y, button: "left", clickCount: 1 });
}
async function key(k) {
  const p = k === "Enter" ? { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" } : { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " };
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...p });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...p });
}

const STUB = `(() => {
  window.__calls = []; window.__answerStatus = 200;
  window.__toasts = []; const t0 = window.fvToast; window.fvToast = (m, k) => (window.__toasts.push(m), t0 && t0(m, k));
  const real = window.fetch.bind(window);
  const j = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  window.fetch = async (u, init = {}) => {
    const url = String(u);
    if (!/api\\/(approvals|devices)/.test(url)) return real(u, init);
    window.__calls.push({ url, method: init.method, headers: init.headers || {}, body: init.body || "" });
    if (/\\/answer$/.test(url)) return j({ ok: true }, window.__answerStatus);
    if (/devices\\/pair$/.test(url)) return j({ pair_id: "p1", claim: "claim-1", code: "4821", name: "iPhone", expires_in: 300, machine: "redmac", macs: ["redmac", "bluemac"], first: true }, 202);
    if (/devices\\/pair\\//.test(url)) return j(window.__pairState || { state: "pending", code: "4821" });
    if (/api\\/devices$/.test(url)) return j({ devices: [{ id: "d1", name: "iPhone" }], self: "d1" });
    return j({ approvals: [] });
  };
  // The strip is closed until tapped; these checks look at the cards, so open it with the first one.
  if (window.__approvals) { // (absent when this runs before the page's own scripts)
    const oe = window.__approvals.onEvent;
    window.__approvals.onEvent = (e) => { oe(e); if (!window.__approvals.isOpen()) window.__approvals.setOpen(true); };
    window.__rawEvent = oe;
  }
  return true;
})()`;
const REQ = (id, extra = {}) => JSON.stringify({ type: "approval", id, kind: "create_persona", title: "create persona OperatorLab on redmac",
  question: "Create persona 'OperatorLab' on redmac in /Users/sam/code/AgentOperator? (requested by 'operator')",
  machine: "redmac", requested_by: "operator", timeout: 300, remaining: 292, state: "pending", ...extra });

async function load(paired) {
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await sleep(2500);
  await ev(paired ? `(localStorage.setItem("agentoperator.deviceToken", "tok-secret-123"), localStorage.setItem("agentoperator.pairedDevice", JSON.stringify({ id: "d1", name: "iPhone" })), true)`
    : `(localStorage.removeItem("agentoperator.deviceToken"), localStorage.removeItem("agentoperator.pairedDevice"), true)`);
  await ev(`(localStorage.removeItem("agentoperator.pairing"), true)`);
  await ev(STUB);
}

await cdp("Page.enable");
for (const [w, h, mobile] of [[393, 852, true], [1280, 800, false]]) {
  const tag = `${w}x${h}`;
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: mobile ? 3 : 1, mobile });
  await load(true);

  // pending, paired
  await ev(`(__approvals.onEvent(${REQ("a1")}), true)`);
  await sleep(150);
  check(`${tag} card shows with Deny and Allow`, (await ev(`[...document.querySelectorAll('#approvals .appr-card[data-id="a1"] .appr-btn')].map(b => b.textContent).join()`)) === "Deny,Allow");
  check(`${tag} the layer is up`, (await ev(`!document.getElementById('approvals').hidden`)) === true);
  check(`${tag} no default: nothing focused, no autofocus`, await ev(`!document.activeElement?.closest?.('#approvals') && !document.querySelector('#approvals [autofocus]')`));
  check(`${tag} both buttons weigh the same`, await ev(`(() => { const [d, a] = document.querySelectorAll('.appr-btn'); const s = (e) => getComputedStyle(e); return s(d).backgroundColor === s(a).backgroundColor && s(d).fontWeight === s(a).fontWeight && d.getBoundingClientRect().width === a.getBoundingClientRect().width; })()`));
  check(`${tag} spoken line`, (await ev(`__approvals.lastAnnounce`)) === "Approval needed: create persona OperatorLab on redmac.", await ev(`__approvals.lastAnnounce`));
  const left = await ev(`document.querySelector('.appr-card[data-id="a1"] .appr-left').textContent`);
  check(`${tag} countdown`, /^4:5\d left$/.test(left), left);
  await shot(`${tag}-pending`);

  // Enter and Space do nothing, even with Allow focused
  await sleep(800);
  await ev(`document.querySelector('.appr-card[data-id="a1"] .appr-allow').focus()`);
  await key("Enter");
  await key(" ");
  await ev(`document.activeElement.blur()`);
  await key("Enter");
  await sleep(300);
  check(`${tag} Enter and Space are inert`, (await ev(`__calls.filter(c => /answer/.test(c.url)).length`)) === 0);

  // a tap right as a card appears is ignored
  await ev(`(__approvals.onEvent(${REQ("a2")}), true)`);
  await tap('.appr-card[data-id="a2"] .appr-allow');
  await sleep(200);
  check(`${tag} a tap in the first moment is ignored`, (await ev(`__calls.filter(c => /a2\\/answer/.test(c.url)).length`)) === 0);
  await ev(`(__approvals.onEvent({ type: "approval_resolved", id: "a2", outcome: "deny", via: "dialog", machine: "redmac" }), true)`);

  // a real tap answers, token only in the header
  await tap('.appr-card[data-id="a1"] .appr-allow');
  await sleep(300);
  const calls = await ev(`__calls.filter(c => /answer/.test(c.url))`);
  check(`${tag} a tap sends one answer`, calls.length === 1 && JSON.parse(calls[0].body).decision === "allow", JSON.stringify(calls));
  check(`${tag} token in the Authorization header, not the URL`, calls[0]?.headers?.Authorization === "Device tok-secret-123" && !calls[0].url.includes("tok-secret"));
  // One press (Casey, Dec 6): the answered card is gone at once, no card with Close.
  check(`${tag} one tap: the answered card is gone at once`, (await ev(`!document.querySelector('.appr-card[data-id="a1"]')`)) === true);
  await ev(`(__approvals.onEvent(${REQ("a1")}), true)`); // the next poll still lists it (the Mac had not caught up)
  await sleep(150);
  check(`${tag} one tap: it stays gone across the next poll`, (await ev(`!document.querySelector('.appr-card[data-id="a1"]')`)) === true);
  check(`${tag} one tap: still one answer sent`, (await ev(`__calls.filter(c => /a1\\/answer/.test(c.url)).length`)) === 1);

  // a double tap sends one answer
  await ev(`(__approvals.clear(), __approvals.onEvent(${REQ("a6")}), true)`);
  await sleep(800);
  await ev(`(() => { const b = document.querySelector('.appr-card[data-id="a6"] .appr-allow'); b.click(); b.click(); return true; })()`);
  await sleep(300);
  check(`${tag} a double tap sends one answer`, (await ev(`__calls.filter(c => /a6\\/answer/.test(c.url)).length`)) === 1);

  // an answer that did not reach the Mac: the card comes back with the reason on it
  await ev(`(__approvals.clear(), window.__answerStatus = 503, __approvals.onEvent(${REQ("a7")}), true)`);
  await sleep(800);
  await tap('.appr-card[data-id="a7"] .appr-allow');
  await sleep(300);
  check(`${tag} a lost answer brings the card back with its reason`, (await ev(`document.querySelector('.appr-card[data-id="a7"] .appr-status')?.textContent`)) === "Couldn't reach the Mac. Try again."
    && (await ev(`document.querySelectorAll('.appr-card[data-id="a7"] .appr-btn:not([disabled])').length`)) === 2);
  await ev(`(window.__answerStatus = 200, true)`);

  // answered on the Mac's screen
  await ev(`(__approvals.clear(), __approvals.onEvent(${REQ("a3", { title: "let workbot message planbot", kind: "grant", question: "Allow 'workbot' to message 'planbot'?" })}), true)`);
  await ev(`(__approvals.onEvent({ type: "approval_resolved", id: "a3", outcome: "allow", via: "dialog", machine: "redmac" }), true)`);
  check(`${tag} resolved elsewhere says where`, (await ev(`document.querySelector('.appr-card[data-id="a3"] .appr-status').textContent`)) === "Allowed on redmac's screen.");
  check(`${tag} resolved card has no answer buttons`, (await ev(`document.querySelectorAll('.appr-card[data-id="a3"] .appr-btn').length`)) === 0);
  await shot(`${tag}-resolved-elsewhere`);

  // countdown runs out: no answer, never a denial
  await ev(`(__approvals.clear(), __approvals.onEvent(${REQ("a4", { remaining: 2 })}), true)`);
  await sleep(3200);
  check(`${tag} expiry reads "Expired, no answer."`, (await ev(`document.querySelector('.appr-card[data-id="a4"] .appr-status').textContent`)) === "Expired, no answer.");
  check(`${tag} expired card cannot be answered`, (await ev(`document.querySelectorAll('.appr-card[data-id="a4"] .appr-btn').length`)) === 0);
  check(`${tag} nothing was sent on expiry`, (await ev(`__calls.filter(c => /a4/.test(c.url)).length`)) === 0);
  await shot(`${tag}-expired`);

  // 409: already answered elsewhere
  await ev(`(__approvals.clear(), window.__answerStatus = 409, __approvals.onEvent(${REQ("a5")}), true)`);
  await sleep(800);
  await tap('.appr-card[data-id="a5"] .appr-deny');
  await sleep(300);
  check(`${tag} a late answer says so in one line, the card gone`, (await ev(`(window.__toasts || []).includes("Too late: it was already answered or expired.")`)) === true
    && (await ev(`!document.querySelector('.appr-card[data-id="a5"]')`)) === true);
  await ev(`(window.__answerStatus = 200, true)`);

  // unpaired device
  await load(false);
  await ev(`(__approvals.onEvent(${REQ("b1")}), true)`);
  await sleep(150);
  check(`${tag} unpaired: no Allow or Deny`, (await ev(`document.querySelectorAll('.appr-card[data-id="b1"] .appr-btn').length`)) === 0);
  check(`${tag} unpaired: Pair button and why`, (await ev(`!!document.querySelector('.appr-card[data-id="b1"] .appr-pair') && /not paired/.test(document.querySelector('.appr-card[data-id="b1"] .appr-note').textContent)`)) === true);
  await shot(`${tag}-unpaired`);
  await sleep(600);
  await tap('.appr-card[data-id="b1"] .appr-pair');
  await sleep(500);
  check(`${tag} pairing shows the code`, (await ev(`document.querySelector('.appr-pairing .appr-title').textContent`)) === "Code 4821");
  const pairCall = await ev(`__calls.find(c => /devices\\/pair\\//.test(c.url))`);
  await sleep(2200);
  const poll = await ev(`__calls.find(c => /devices\\/pair\\/p1/.test(c.url))`);
  check(`${tag} pairing claim goes in a header, not the URL`, poll && poll.headers["X-Pair-Claim"] === "claim-1" && !poll.url.includes("claim-1"), JSON.stringify(poll || pairCall));
  check(`${tag} pairing says to confirm on the Mac, by name`, /^Confirm on a Mac: a window asking to pair this device is open on any of your Macs \(redmac, bluemac\)/.test(await ev(`document.querySelector('.appr-pairing .appr-q').textContent`)));
  await shot(`${tag}-pairing`);

  // He walks to the Mac and the page reloads meanwhile: the request is picked up again, and
  // the Allow on the Mac pairs this device. Then an approval card can be answered here.
  const pre = (await cdp("Page.addScriptToEvaluateOnNewDocument", { source: STUB })).result.identifier;
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await sleep(3000);
  check(`${tag} after a reload the pairing card is back with its code`, (await ev(`document.querySelector('.appr-pairing .appr-title')?.textContent`)) === "Code 4821");
  await ev(`(window.__pairState = { state: "paired", token: "tok-fresh-456", device: { id: "d9", name: "iPhone" } }, true)`);
  await sleep(2600);
  check(`${tag} Allow on the Mac pairs it: the token is stored, the request forgotten`, (await ev(`localStorage.getItem("agentoperator.deviceToken")`)) === "tok-fresh-456"
    && (await ev(`localStorage.getItem("agentoperator.pairing")`)) === null);
  check(`${tag} it says it is paired`, /^Paired as iPhone/.test(await ev(`document.querySelector('.appr-pairing .appr-status').textContent`)));
  await ev(`(__approvals.onEvent(${REQ("c1")}), __approvals.setOpen(true), true)`);
  await sleep(900);
  check(`${tag} once paired the card has Deny and Allow, no default`, (await ev(`[...document.querySelectorAll('.appr-card[data-id="c1"] .appr-btn')].map(b => b.textContent).join()`)) === "Deny,Allow"
    && (await ev(`document.activeElement?.classList?.contains("appr-btn") || false`)) === false);
  await tap('.appr-card[data-id="c1"] .appr-allow');
  await sleep(400);
  const ans = await ev(`__calls.find(c => /approvals\\/c1\\/answer$/.test(c.url))`);
  check(`${tag} its Allow is sent with the new token in the header`, ans && ans.headers.Authorization === "Device tok-fresh-456" && JSON.parse(ans.body).decision === "allow", JSON.stringify(ans));
  await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier: pre });
}
// ---- the requests never block the app (393x852): three waiting, closed and open, paired and not
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 3, mobile: true });
const HIT = `(() => { const hit = (id) => { const e = document.getElementById(id); const r = e.getBoundingClientRect();
    const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return r.width > 0 && !!at && (at === e || e.contains(at)); };
  const lay = document.getElementById("approvals").getBoundingClientRect();
  return { mic: hit("micBtn"), sessions: hit("rosterToggle"), text: hit("typeInput"), h: Math.round(lay.height), top: Math.round(lay.top),
    headerBottom: Math.round(document.querySelector(".topbar").getBoundingClientRect().bottom), composerTop: Math.round(document.getElementById("micBtn").getBoundingClientRect().top),
    bottom: Math.round(lay.bottom), bar: document.querySelector(".appr-bar").textContent, open: __approvals.isOpen(), shown: document.querySelectorAll(".appr-card:not([hidden])").length }; })()`;
for (const paired of [false, true]) {
  const tag = paired ? "paired" : "unpaired";
  await load(paired);
  for (const id of ["n1", "n2", "n3"]) await ev(`(__rawEvent(${REQ(id)}), true)`);
  await sleep(900);
  let v = await ev(HIT);
  // A new request opens the strip by itself: Allow and Deny one tap away (2026-12-03).
  check(`${tag}: three requests arrive open, all three shown`, v.open === true && v.shown === 3 && (paired ? /^3 need you/ : /^3 waiting, pair this device/).test(v.bar), JSON.stringify(v));
  await tap(".appr-bar");
  await sleep(300);
  v = await ev(HIT);
  check(`${tag}: a tap folds it into one closed strip`, v.open === false && v.h > 0 && v.h <= 60, JSON.stringify(v));
  check(`${tag}: closed, the mic, Sessions and the text field can be tapped`, v.mic && v.sessions && v.text, JSON.stringify(v));
  check(`${tag}: the strip sits between the header and the mic, over neither`, v.top >= v.headerBottom && v.bottom <= v.composerTop, JSON.stringify(v));
  await shot(`strip-${tag}-closed`);
  await tap(".appr-bar");
  await sleep(300);
  v = await ev(HIT);
  check(`${tag}: a tap opens it and shows the three`, v.open === true && v.shown === 3, JSON.stringify(v));
  check(`${tag}: open, the mic, Sessions and the text field can still be tapped`, v.mic && v.sessions && v.text && v.top >= v.headerBottom && v.bottom <= v.composerTop, JSON.stringify(v));
  await shot(`strip-${tag}-open`);
  await tap('.appr-card[data-id="n1"] .appr-later');
  await sleep(300);
  v = await ev(HIT);
  check(`${tag}: Not now hides that one here and answers nothing`, v.shown === 2 && /^2 /.test(v.bar) && (await ev(`__calls.filter(c => /answer$/.test(c.url)).length`)) === 0, JSON.stringify(v));
  await ev(`(__rawEvent({ type: "approval_resolved", id: "n1", outcome: "allow", via: "dialog", machine: "redmac" }), true)`);
  await tap('.appr-card[data-id="n2"] .appr-later');
  await tap('.appr-card[data-id="n3"] .appr-later');
  await sleep(300);
  check(`${tag}: with all tucked away the strip is gone`, (await ev(`document.getElementById("approvals").hidden`)) === true);
  await tap("#rosterToggle");
  await sleep(400);
  check(`${tag}: the Sessions button really works`, (await ev(`document.body.classList.contains("roster-open")`)) === true);
}
// ---- the fleet's alert for an approval opens that card; no text banner covers it (2026-12-03)
await load(true);
await ev(`(__rawEvent(${REQ("r1")}), __approvals.setOpen(false), true)`);
const PA = (id, approval) => `(__phoneAlerts.onEvent({ type: "phone_alert", id: "${id}", ts: Date.now() / 1000, priority: 2, sid: "", from: "operator",
  text: "Approval needed (5 min to answer): Create persona? Open Agent Operator to answer, or click on redmac's screen.", approval: "${approval}" }), true)`;
const BANNER = `(() => { const b = document.getElementById("alertBanner"); return Boolean(b && !b.hidden); })()`;
await ev(PA("pa1", "r1"));
await sleep(900);
check("alert: an approval's alert opens its card, Allow and Deny showing", (await ev(`__approvals.isOpen()`)) === true
  && (await ev(`[...document.querySelectorAll('.appr-card[data-id="r1"] .appr-btn')].map(b => b.textContent).join()`)) === "Deny,Allow");
check("alert: no text banner over it", (await ev(BANNER)) === false);
await shot("alert-raises-card");
await tap('.appr-card[data-id="r1"] .appr-deny');
await sleep(500);
check("alert: one tap answers it", Boolean(await ev(`__calls.find(c => /approvals\\/r1\\/answer$/.test(c.url) && JSON.parse(c.body).decision === "deny")`)));
await ev(PA("pa2", "zz9"));
await sleep(900);
check("alert: an approval this page does not have still shows the banner, naming it (it goes when that ends)",
  (await ev(BANNER)) === true && (await ev(`document.getElementById("alertBanner").dataset.approval`)) === "zz9");
await ev(`(document.getElementById("alertBanner").hidden = true, true)`);

// ---- his own pairing request: Cancel ends it for everyone; nothing blocks while it waits
await load(false);
await ev(`(__approvals.openPairing(), true)`);
await sleep(900);
let pv = await ev(HIT);
check("pairing: the code shows in the open strip and the app stays usable", pv.open === true && pv.mic && pv.sessions && pv.text && /code 4821/.test(pv.bar), JSON.stringify(pv));
check("pairing: the card has Cancel and Not now", (await ev(`[...document.querySelectorAll('.appr-pairing .appr-actions button')].map(b => b.textContent).join()`)) === "Cancel,Not now");
await shot("strip-pairing");
await tap(".appr-pairing .appr-cancel");
await sleep(500);
const del = await ev(`__calls.find(c => c.method === "DELETE" && /devices\\/pair\\/p1$/.test(c.url))`);
check("pairing: Cancel tells the Mac, with the claim in a header", del && del.headers["X-Pair-Claim"] === "claim-1", JSON.stringify(del));
check("pairing: one press: the card is gone at once and the request forgotten", (await ev(`!document.querySelector('.appr-pairing') && document.getElementById("approvals").hidden`)) === true
  && (await ev(`localStorage.getItem("agentoperator.pairing")`)) === null && (await ev(`localStorage.getItem("agentoperator.deviceToken")`)) === null);

// ---- the answer buttons never need a scroll (Casey, Dec 13)
// Phone size, long words.
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 3, mobile: true });
await load(true);
const LONG = "This is a long question that goes on. ".repeat(40);
const INVIEW = (sel) => `(() => { const st = document.querySelector("#approvals .appr-stack").getBoundingClientRect();
  const bs = [...document.querySelectorAll(${JSON.stringify(sel)})];
  return bs.length > 0 && bs.every((b) => { const r = b.getBoundingClientRect();
    return r.height > 0 && r.top >= st.top - 1 && r.bottom <= st.bottom + 1 && r.bottom <= innerHeight; }); })()`;
const TALL = `(() => { const c = document.querySelector("#approvals .appr-card"); const s = document.querySelector("#approvals .appr-stack");
  return c.getBoundingClientRect().height > s.getBoundingClientRect().height + 50; })()`;
await ev(`(__approvals.clear(), __approvals.onEvent(${REQ("L1", { question: LONG })}), true)`);
await sleep(400);
check("no scroll: the long card is taller than the strip (the test means something)", (await ev(TALL)) === true);
check("no scroll: Deny and Allow in view without scrolling", (await ev(INVIEW('.appr-card[data-id="L1"] .appr-actions button'))) === true);
await ev(`(() => { const s = document.querySelector("#approvals .appr-stack"); s.scrollTop = s.scrollHeight / 3; return true; })()`);
await sleep(200);
check("no scroll: still in view part way down the words", (await ev(INVIEW('.appr-card[data-id="L1"] .appr-actions button'))) === true);
await shot("no-scroll-long-card");
await sleep(800); // past the arm delay (ARM_MS): a tap the moment a card appears is ignored
await tap('.appr-card[data-id="L1"] .appr-allow');
await sleep(300);
check("no scroll: one press answers it and the card is gone", (await ev(`!document.querySelector('.appr-card[data-id="L1"]')`)) === true
  && Boolean(await ev(`__calls.find(c => /approvals\\/L1\\/answer$/.test(c.url) && JSON.parse(c.body).decision === "allow")`)));
// The Mac dialog card he was looking at (tmux wants your network folder), words made longer.
const MAC = JSON.stringify({ type: "mac_dialog", id: "m1", machine: "goldmac", pressable: false,
  words: ["tmux would like to access files on a network volume."], buttons: ["Help", "Don't Allow", "Allow"],
  card: { badge: "goldmac · Privacy", title: "\"tmux\" wants your network folder", at_mac: "Answer it at goldmac.",
    sections: [{ label: "What this is", text: LONG }, { label: "If you allow", text: LONG }, { label: "If you say no", text: "It cannot see that folder." }] } });
await ev(`(__approvals.clear(), __approvals.onEvent(${MAC}), true)`);
await sleep(400);
check("no scroll: the Mac dialog card shows", (await ev(`Boolean(document.querySelector('.appr-card[data-id="m1"]'))`)) === true);
check("no scroll: the Mac dialog card is taller than the strip", (await ev(TALL)) === true);
check("no scroll: its buttons are in view without scrolling", (await ev(INVIEW('.appr-card[data-id="m1"] .appr-actions button'))) === true);
await shot("no-scroll-mac-card");
// The feedback screenshot (fbsnap.js) of the strip scrolled down shows the part he saw, not the card's top.
const snapTop = await ev(`(async () => { const s = document.querySelector("#approvals .appr-stack"); s.scrollTop = 200;
  await new Promise((r) => setTimeout(r, 100)); const f = await import("/fbsnap.js");
  const v = f.cloneView(document, window); const c = v.body.querySelector('.appr-card[data-id="m1"]');
  return c ? c.style.top : "no card"; })()`);
check("screenshot: a scrolled strip's card is drawn where he saw it", snapTop === "-200px", snapTop);

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
