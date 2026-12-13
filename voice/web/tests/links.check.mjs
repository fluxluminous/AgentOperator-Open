// Headless check: links in bubbles. A tap opens the link outside the app (a new tab in a
// browser, the shell's AppControl.openURL in the iOS app, a copy in a shell that cannot open
// it) and is never a message tap (read, read hint, read-from-here, playback, replay stop).
// The page itself never navigates. Real taps (CDP touch input).
// Needs Chrome and node 22; starts the mock server itself.
//   node web/tests/links.check.mjs
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("lk")}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
/** A real finger tap (or hold) at the centre of the element matched by sel. */
const tap = async (sel, holdMs = 60) => {
  const p = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: "center" });
    const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!p) throw new Error(`no element ${sel}`);
  await sleep(80);
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
  await sleep(holdMs);
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(250);
};

/** A tap where the element is now, once the page has stopped moving (during a replay the app's own
 *  follow scroll glides the reply into place; a scrollIntoView first would race it). */
const tapStill = async (sel) => {
  const at = () => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  let p = await at();
  for (let i = 0; i < 30; i++) {
    await sleep(150);
    const q = await at();
    if (p && q && Math.abs(q.y - p.y) < 1) break;
    p = q;
  }
  if (!p) throw new Error(`no element ${sel}`);
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
  await sleep(60);
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(250);
};

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await sleep(2500);

const HEALTH = "55555555-aaaa-4bbb-8ccc-000000000005";
await ev(`(__fv.selectSession(${JSON.stringify(HEALTH)}), true)`);
await sleep(1500);

const URL1 = "https://www.amazon.com/dp/B00EXAMPLE";
const REPLY = `Here is the one I meant: ${URL1}.\n\n- also [the manual](https://example.com/manual_(v2)) for setup\n\nRun \`curl https://example.com/x\` to test.`;
await ev(`(() => {
  window.__m = __fv.addMessage("assistant", ${JSON.stringify(REPLY)}, Date.now()); __m.id = "lkmsg";
  window.__u = __fv.addMessage("user", "can you check https://example.org/a?b=1&c=2 please"); __u.id = "lkuser";
  __fv.refreshUnread("test"); return true; })()`);
await sleep(300);
await ev(`(() => {
  window.__reached = [];
  const t = document.getElementById("transcript");
  // the message's own tap is a click (mark read); pointerdown/up are harmless on links (see bindReplayGestures)
  t.addEventListener("click", (e) => { if (e.target.closest("a")) __reached.push("click"); });
  window.__copied = [];
  navigator.clipboard.writeText = (s) => { __copied.push(s); return Promise.resolve(); };
  return true; })()`);
const pageUrl = await ev("location.href");
const targets = async () => (await (await fetch(`http://127.0.0.1:${DBG}/json`)).json()).filter((t) => t.type === "page" && t.url !== "about:blank").map((t) => t.url);

const shape = await ev(`(() => {
  const as = [...document.querySelectorAll("#lkmsg a, #lkuser a")];
  const a0 = as[0], cs = a0 && getComputedStyle(a0), us = as[2] && getComputedStyle(as[2]);
  return { n: as.length, hrefs: as.map((a) => a.getAttribute("href")), texts: as.map((a) => a.textContent),
    target: as.every((a) => a.target === "_blank"), rel: as.every((a) => a.rel === "noopener noreferrer"),
    codeLinks: document.querySelectorAll("#lkmsg code a").length, code: document.querySelector("#lkmsg code")?.textContent,
    li: !!document.querySelector("#lkmsg li a"), underline: cs.textDecorationLine, color: cs.color, userColor: us && us.color,
    callout: cs.webkitTouchCallout, spoken: __m.dataset.text === ${JSON.stringify(REPLY)}, unplayed: __m.classList.contains("unplayed") }; })()`);
check("reply and user bubble get links", shape.n === 3 && shape.hrefs[0] === URL1 && shape.texts[0] === URL1 && shape.hrefs[1] === "https://example.com/manual_(v2)"
  && shape.texts[1] === "the manual (https://example.com/manual_(v2))" && shape.hrefs[2] === "https://example.org/a?b=1&c=2", JSON.stringify(shape));
check("links open in a new context, no opener", shape.target && shape.rel);
check("link in a list item; code untouched", shape.li && shape.codeLinks === 0 && shape.code === "curl https://example.com/x");
check("links look like links (underlined, light blue; white on the blue bubble)", shape.underline.includes("underline") && shape.color !== "rgb(230, 233, 239)" && shape.userColor === "rgb(255, 255, 255)", JSON.stringify(shape));
check("iOS link menu allowed on links", !shape.callout || shape.callout === "default", String(shape.callout));
check("speech text unchanged (cleaned at speak time)", shape.spoken && shape.unplayed);
if (process.env.SHOT) {
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(process.env.SHOT, Buffer.from(shot.result.data, "base64"));
}

const msgState = () => ev(`({ reached: __reached, unplayed: __m.classList.contains("unplayed"), hint: !!document.querySelector(".read-hint"),
  readMode: !!__fv.state.readMode, playing: __fv.queue.isActive || !!__fv.state.replay, url: location.href })`);

// 1. Browser: a tap opens a new tab; the app stays put and the message does not see the tap.
const before = await targets();
await tap("#lkmsg a");
await sleep(600);
let after = await targets();
let r = await msgState();
check("browser: tap opens the URL in a new tab", after.length === before.length + 1 && after.some((u) => u.startsWith("https://www.amazon.com/")), JSON.stringify(after));
check("browser: app page did not navigate", r.url === pageUrl, r.url);
check("browser: not a message tap (unread, no hint, no read mode, no playback)", r.reached.length === 0 && r.unplayed && !r.hint && !r.readMode && !r.playing, JSON.stringify(r));
for (const t of (await (await fetch(`http://127.0.0.1:${DBG}/json`)).json()).filter((t) => t.type === "page" && !t.url.startsWith("http://127.0.0.1"))) {
  await fetch(`http://127.0.0.1:${DBG}/json/close/${t.id}`, { method: "PUT" }).catch(() => {});
}
await sleep(500);

// 2. iOS shell: AppControl.openURL gets the URL (the system opens Safari); no new tab.
await ev(`(() => { window.__opened = [];
  window.Capacitor = { isPluginAvailable: (n) => n === "AppControl", Plugins: { AppControl: { openURL: (o) => (__opened.push(o.url), Promise.resolve({ opened: true })) } } };
  return true; })()`);
const b2 = await targets();
await tap("#lkmsg li a");
await sleep(400);
r = await msgState();
let opened = await ev("__opened");
check("iOS shell: AppControl.openURL gets the link", opened.length === 1 && opened[0] === "https://example.com/manual_(v2)", JSON.stringify(opened));
const a2 = await targets();
check("iOS shell: no web view navigation, no new window", r.url === pageUrl && a2.length === b2.length, JSON.stringify({ b2, a2 }));
check("iOS shell: not a message tap", r.reached.length === 0 && r.unplayed && !r.hint && !r.readMode, JSON.stringify(r));

// 2b. A link tap during a replay does not stop it.
await tap("#lkmsg .replay-btn");
// Since 3ae845f the spoken sentence is marked inside the formatted reply (no sentence spans):
// wait for the mark (a loaded Mac starts the replay late), generously.
const SPOKEN = `!!__fv.state.replay && !!document.querySelector("#lkmsg .md-body mark.speaking") && !!document.querySelector("#lkmsg .md-body a.msg-link")`;
for (const t0 = Date.now(); Date.now() - t0 < 15000 && !(await ev(SPOKEN)); ) await sleep(100);
const was = await ev(SPOKEN);
await tapStill("#lkmsg a");
await sleep(150);
r = await msgState();
check("link tap during a replay (sentence marked): replay keeps going, link still opens", was && r.playing && (await ev("__opened.length")) === 2, JSON.stringify({ was, r }));
// Links survive the highlight pass (speakmark.js marks the spoken sentence inside the drawn reply).
const lit = await ev(`(() => { const as = [...document.querySelectorAll("#lkmsg .md-body a.msg-link")];
  return { n: as.length, t0: as[0]?.textContent, h0: as[0]?.getAttribute("href"), t1: as[1]?.textContent, marked: !!document.querySelector("#lkmsg .md-body mark.speaking"), spoken: __m.dataset.text === ${JSON.stringify(REPLY)} }; })()`);
check("links survive the speech highlight (same anchors, same text, spoken text unchanged)",
  lit.marked && lit.n === 2 && lit.t0 === URL1 && lit.h0 === URL1 && lit.t1 === "the manual (https://example.com/manual_(v2))" && lit.spoken, JSON.stringify(lit));
await ev(`(__fv.state.replay = null, __fv.queue.flush(), true)`);
await sleep(400);
const back = await ev(`[...document.querySelectorAll("#lkmsg .md-body a")].map((a) => a.textContent)`);
check("after playback the formatted reply (and its links) is back", back.length === 2, JSON.stringify(back));
await ev(`(__opened.length = 1, __m.classList.add("unplayed"), true)`);

// 3. Casey's own bubble links work the same way.
await tap("#lkuser a");
await sleep(300);
opened = await ev("__opened");
check("user bubble link opens", opened.length === 2 && opened[1] === "https://example.org/a?b=1&c=2", JSON.stringify(opened));

// 4. A long-press on a link is the system's (link menu), never read-from-here.
await tap("#lkmsg a", 800);
await sleep(300);
r = await msgState();
check("long-press on a link: no read-from-here, no playback", !r.readMode && !r.playing && r.url === pageUrl, JSON.stringify(r));
await ev(`(__fv.state.replay = null, __fv.queue.flush(), true)`);
await sleep(300);

// 6. Tauri app (cannot open a new window yet): the link is copied with a note, nothing navigates.
await ev(`(() => { delete window.Capacitor; window.fvNative = Object.assign(window.fvNative || {}, { platform: "macos" }); window.__copied = [];
  window.__toasts = []; const t = window.fvToast; window.fvToast = (m, k) => { __toasts.push(m); return t && t(m, k); }; return true; })()`);
const b6 = await targets();
await tap("#lkmsg a");
await sleep(400);
r = await msgState();
const c6 = await ev("({ copied: __copied, toasts: __toasts })");
check("Tauri without an opener: link copied and said so", c6.copied.length === 1 && c6.copied[0] === URL1 && c6.toasts.some((m) => /copied/i.test(m)), JSON.stringify(c6));
const a6 = await targets();
check("Tauri: no navigation, no window", r.url === pageUrl && a6.length === b6.length && r.reached.length === 0, JSON.stringify({ b6, a6, r }));

// 7. With a shell opener (fvNative.openExternal), that is used.
await ev(`(window.__nat = [], fvNative.openExternal = (u) => __nat.push(u), true)`);
await tap("#lkmsg a");
await sleep(300);
check("fvNative.openExternal used when present", JSON.stringify(await ev("__nat")) === JSON.stringify([URL1]));
check("shell opener that succeeds: nothing copied", (await ev("__copied.length")) === 1);

// 7b. The shell's opener answers false (refused or failed): the link is copied instead.
await ev(`(window.__nat = [], __copied.length = 0, __toasts.length = 0, fvNative.openExternal = (u) => (__nat.push(u), Promise.resolve(false)), true)`);
await tap("#lkmsg a");
await sleep(400);
const c7 = await ev("({ nat: __nat, copied: __copied, toasts: __toasts, url: location.href })");
check("shell opener fails: link copied and said so, no navigation",
  c7.nat.length === 1 && c7.copied.length === 1 && c7.copied[0] === URL1 && c7.toasts.some((m) => /copied/i.test(m)) && c7.url === pageUrl, JSON.stringify(c7));

// 7c. A link in an approval card's question (approvals.js) opens the same way, and answers nothing.
await ev(`(() => { window.__nat = []; fvNative.openExternal = (u) => (__nat.push(u), Promise.resolve(true));
  const layer = document.getElementById("approvals"); layer.hidden = false; const st = layer.querySelector(".appr-stack"); st.hidden = false;
  const q = document.createElement("p"); q.className = "appr-q"; q.id = "lkappr"; q.append("Fetch ");
  const a = document.createElement("a"); a.className = "msg-link"; a.href = "https://docs.example.com/x"; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = "https://docs.example.com/x";
  q.append(a, "?"); st.append(q); return true; })()`);
await ev(`(document.querySelectorAll(".toast").forEach((t) => t.remove()), true)`); // 7b's "Link copied" toast sits over the card
await tap("#lkappr a");
await sleep(300);
const c7c = await ev("({ nat: __nat, url: location.href, color: getComputedStyle(document.querySelector('#lkappr a')).color })");
check("approval card link opens outside the app, page stays", c7c.nat.length === 1 && c7c.nat[0] === "https://docs.example.com/x" && c7c.url === pageUrl && c7c.color !== "rgb(230, 233, 239)", JSON.stringify(c7c));
await ev(`(document.getElementById("lkappr").remove(), document.getElementById("approvals").hidden = true, true)`);

// 8. A tap on the reply's plain text still marks it read.
await tap("#lkmsg .md-body p");
check("plain tap on the reply still marks it read", (await ev(`__m.classList.contains("unplayed")`)) === false);

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
