// Headless check at 390 px: the self clear approval card closes with one press (Casey, Dec 6,
// 2026, 1:10 AM: [the owner's words, omitted]
//
// ). His phone's log: Allow at 01:10:10.52, http 200 at 01:10:10.55, then a second tap on the
// approvals strip at 01:10:11.68 (the "Done · Allowed from this device." card's Close).
//  1. a self clear request shows its card with Deny and Allow
//  2. one tap on Allow sends one answer and the card is gone at once (no Done card, no strip)
//  3. it stays gone across the next poll, which still lists the request (the Mac not caught up)
//  4. the log has prompt-shown, prompt-answered (allow), prompt-cleared, ids only
//   node web/tests/selfclear.check.mjs          (needs Chrome and node 22)
//   WEBROOT=<another web/ folder> SHOTS=before node ...   (the same steps on other code: screenshots only)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = process.env.WEBROOT || here;
const SHOTS = process.env.SHOTS || "after";
const shotDir = join(here, "..", "..", ".agent", "handoff");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const profile = checkTemp("sc");
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => { mock.kill(); chrome.kill(); try { rmSync(profile, { recursive: true, force: true }); } catch {} });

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
const cdp = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
async function ev(expr) {
  const r = await cdp("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
}
async function shot(name) {
  mkdirSync(shotDir, { recursive: true });
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(shotDir, name), Buffer.from(s.result.data, "base64"));
}
async function tap(sel) { // a real touch-sized mouse click at the element's center
  const r = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: r.x, y: r.y, button: "left", clickCount: 1 });
}

const RID = "5797b4392ee5";
const REC = { type: "approval", id: RID, kind: "self_clear", title: "let ShipBot clear its context",
  question: "ShipBot on redmac asks to clear its own context (a native /clear). Context: about 412K tokens. Reason: handoff written. Its handoff's next action: ship the build. Allow clears it once, when it is idle.",
  machine: "redmac", requested_by: "ShipBot", screen: false, timeout: 1800, remaining: 1790, state: "pending" };
// The bridge stubbed in the page: the answer lands (200), and the list keeps the request for one
// more poll (the Mac had not caught up), as a slow fleet poll would.
const STUB = `(() => {
  window.__calls = [];
  const real = window.fetch.bind(window);
  const j = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  window.fetch = async (u, init = {}) => {
    const url = String(u);
    if (!/api\\/approvals/.test(url)) return real(u, init);
    window.__calls.push({ url, method: init.method || "GET" });
    if (/\\/answer$/.test(url)) return j({ ok: true });
    return j({ approvals: [${JSON.stringify(REC)}] });
  };
  return true;
})()`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `window === window.top && (localStorage.setItem("agentoperator.deviceToken", "tok-1"), localStorage.setItem("agentoperator.pairedDevice", JSON.stringify({ id: "d1", name: "iPhone" })))` }); // the page only: the usage sheet's sandboxed frame (Dec 9) throws on localStorage
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await sleep(3000);
await ev(STUB);

// 1.
await ev(`(__approvals.onEvent(${JSON.stringify(REC)}), true)`);
await sleep(900); // past the arm delay
check("1: the self clear card shows Deny and Allow", (await ev(`[...document.querySelectorAll('#approvals .appr-card[data-id="${RID}"] .appr-btn')].map((b) => b.textContent).join()`)) === "Deny,Allow");
await shot(`one-press-selfclear-390-${SHOTS}-card-2026-12-06.png`);

// 2. One tap.
await ev(`(window.__clogData = [], true)`).catch(() => {});
await tap(`.appr-card[data-id="${RID}"] .appr-allow`);
await sleep(700);
await shot(`one-press-selfclear-390-${SHOTS}-2026-12-06.png`);
if (SHOTS !== "after") {
  console.log(`screenshots for ${SHOTS} written; card still there: ${await ev(`!!document.querySelector('.appr-card[data-id="${RID}"]')`)}; strip: ${await ev(`document.getElementById("approvals").hidden ? "hidden" : document.querySelector(".appr-bar").textContent`)}`);
  process.exit(0);
}
const answers = () => ev(`__calls.filter((c) => /answer$/.test(c.url)).length`);
check("2: one answer sent", (await answers()) === 1);
check("2: the card is gone at once, no Done card, no Close to press", (await ev(`!document.querySelector('.appr-card[data-id="${RID}"]') && !document.querySelector('.appr-close')`)) === true);
check("2: the strip is gone too", (await ev(`document.getElementById("approvals").hidden`)) === true);

// 3. The next poll still lists it.
await ev(`__approvals.refresh().then(() => true)`);
await sleep(300);
check("3: it stays gone across the next poll", (await ev(`!document.querySelector('.appr-card[data-id="${RID}"]') && document.getElementById("approvals").hidden`)) === true);
check("3: still one answer", (await answers()) === 1);
await shot(`one-press-selfclear-390-${SHOTS}-after-poll-2026-12-06.png`);

// 4.
const logs = await ev(`(window.__clogData || []).filter((e) => /^prompt-/.test(e.ev))`);
check("4: answered (allow) and cleared logged with the id", logs.some((e) => e.ev === "prompt-answered" && e.answer === "allow" && e.id === RID && e.kind === "self_clear")
  && logs.some((e) => e.ev === "prompt-cleared" && e.id === RID && e.why === "answered"), JSON.stringify(logs));
check("4: no words in those logs", !/ShipBot|handoff|context/.test(JSON.stringify(logs)), JSON.stringify(logs));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} FAILED` : "selfclear ok");
process.exit(fails ? 1 : 0);
