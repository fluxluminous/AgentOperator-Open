// Headless check: the notices at the top and the Lightning round queue come from one list of what
// is still open for him (rapidfire.js openItems; Casey, Dec 5, 11:10 PM: [the owner's words, omitted]
// ; at 11:09 PM 9 notices showed
// while the bolt said 3).
//  1. a question (needs) and news (held after he left) each have a notice, needs first; the needs
//     notices are exactly the queue and the bolt's count
//  2. he answers the question from another client (the roster's last_user_active moves): its
//     notice goes by itself, the queue and the count with it
//  3. the news is heard elsewhere (the receipts say so): its notice goes
//  4. a reload does not bring either back (rebuilt from the list, not from the held replies)
//  5. a reply of a session the roster does not list yet has no nameless notice; once its row
//     arrives (a session on another Mac) the notice names it
//  6. a tapped news notice opens the session and plays the reply from its first sentence
//   node web/tests/noticesopen.check.mjs        (needs Chrome and node 22)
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("no")}`,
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
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(150)) if (await ev(expr)) return true;
  return false;
};
const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const ttsLog = async () => (await (await fetch(`${BASE}/mock/tts-log`)).json()).map((x) => x.text);

const now = Date.now();
const Q = "77777777-aaaa-4bbb-8ccc-0000000000a1"; // asks him something
const N = "77777777-aaaa-4bbb-8ccc-0000000000a2"; // news
const R = "77777777-aaaa-4bbb-8ccc-0000000000a3"; // on another Mac, its row arrives late
const row = (sid, name, machine = "redmac", extra = {}) => mockPost("/mock/session", { session_id: sid, name, machine, attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: now - 60000, voice: "am_adam", ...extra });
const rcpt = (turn, texts, minsAgo, extra = {}) => ({ turn_id: turn, texts, sentences: texts.length, unheard_index: texts.map((_, i) => i), heard: 0, seen: null, ended: true, t0: (now - minsAgo * 60000) / 1000, ts: (now - minsAgo * 60000) / 1000 + 1, ...extra });
const ASK = ["Your bakery order export is in.", "Which of these were wholesale orders?"];
const NEWS = ["FABCO is now building the card order.", "Nora took my reply as approval.", "Both parts will be mounted."];
await row(Q, "CoinBot");
await row(N, "Vector Two");
await mockPost("/mock/receipts", { sid: Q, rows: [rcpt("q1", ASK, 30)] });
await mockPost("/mock/receipts", { sid: N, rows: [rcpt("n1", NEWS, 5, { declared: "news" })] });

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
// The order this check pins is "priority" (needs first): since Dec 6, 11:40 PM (c623660b) the
// default is "recent" (newest first, only the newest shown; noticeorder.test.mjs).
await fetch(`${BASE}/api/settings`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scope: "global", values: { noticeOrder: "priority" }, by: "agent:check" }) });
await ev(`(localStorage.setItem("fleetvoice.noticeOrder", JSON.stringify("priority")), true)`);
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page reloads in priority order", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 20000), JSON.stringify(errors.slice(0, 3)));
const A = "11111111-aaaa-4bbb-8ccc-000000000001";
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(800);
// The news came to this page after he left Vector Two (the away watch held it).
await ev(`(${JSON.stringify(NEWS)}.forEach((text, index) => __fv.holdForSession(${JSON.stringify(N)}, text, { turn_id: "n1", index, at: Date.now() - 4 * 60000 })), true)`);
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);

const notices = () => ev(`[...document.querySelectorAll("#heldChips .held-chip-wrap")].map((w) => ({ sid: w.dataset.sid, kind: w.dataset.kind, text: w.textContent }))`);
const all = () => ev(`(__fv.noticeItems() || []).map((c) => ({ sid: c.sid, needs: c.needs }))`);
const queueSids = () => ev(`__fv.rapidQueue().filter((c) => c.kind !== "failed" && c.kind !== "unseen").map((c) => c.sid).sort()`);
const count = () => ev(`document.getElementById("rapidCount")?.textContent || ""`);

// 1.
check("1: both have a notice", await waitFor(`[...document.querySelectorAll("#heldChips .held-chip-wrap")].some((w) => w.dataset.sid === ${JSON.stringify(Q)}) && __fv.noticeItems().some((c) => c.sid === ${JSON.stringify(N)})`), JSON.stringify(await all()));
let list = await all();
const needsSids = list.filter((c) => c.needs).map((c) => c.sid).sort();
check("1: needs first, news after", list.findIndex((c) => !c.needs) > list.findLastIndex((c) => c.needs), JSON.stringify(list));
const drawn = await ev(`[...document.querySelectorAll("#heldChips .held-chip-wrap")].map((w) => w.dataset.sid)`);
check("1: drawn in that order (most urgent at the top)", JSON.stringify(drawn) === JSON.stringify(list.map((c) => c.sid).slice(0, drawn.length)), JSON.stringify([drawn, list.map((c) => c.sid)]));
check("1: the question needs him, the news does not", list.find((c) => c.sid === Q)?.needs === true && list.find((c) => c.sid === N)?.needs === false, JSON.stringify(list));
check("1: needs notices are exactly the queue's needs (news rides last, not counted)", JSON.stringify(needsSids) === JSON.stringify(await queueSids()), JSON.stringify([needsSids, await queueSids()]));
// The bolt's number waits for a fresh read of the open list after a load (H-031, 1ce9ac02, Dec 6).
check("1: and the bolt counts them", Boolean(await waitFor(`(document.getElementById("rapidCount")?.textContent || "") === ${JSON.stringify(String(needsSids.length))}`, 8000)), JSON.stringify([await count(), needsSids.length]));
const nText = (await ev(`[...document.querySelectorAll("#heldChips .held-chip-wrap")].map((w) => w.textContent).join(" | ")`)) || "";
check("1: wording kept (X has something, its first line)", /CoinBot has something/.test(nText) && /Your bakery order export is in/.test(nText), nText);

// 2. Answered at the Mac (or a terminal, Remote Control): the roster's last_user_active moves.
await row(Q, "CoinBot", "redmac", { last_user_active: Date.now() });
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
check("2: the answered question's notice goes by itself", await waitFor(`!__fv.noticeItems().some((c) => c.sid === ${JSON.stringify(Q)}) && ![...document.querySelectorAll("#heldChips .held-chip-wrap")].some((w) => w.dataset.sid === ${JSON.stringify(Q)})`));
check("2: and it is out of the queue", !(await queueSids()).includes(Q), JSON.stringify(await queueSids()));
list = await all();
check("2: needs notices still equal the queue", JSON.stringify(list.filter((c) => c.needs).map((c) => c.sid).sort()) === JSON.stringify(await queueSids()));

// 3. The news heard to the end on the Mac.
await mockPost("/mock/receipts", { sid: N, rows: [rcpt("n1", NEWS, 5, { declared: "news", heard: 3, unheard_index: [] })] });
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
check("3: the heard news's notice goes", await waitFor(`!__fv.noticeItems().some((c) => c.sid === ${JSON.stringify(N)})`));

// 4. Reload: neither comes back.
await cdp("Page.reload");
check("4: page reloads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 20000), JSON.stringify(errors.slice(0, 3)));
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
await sleep(1500);
const after = await notices();
check("4: no closed notice comes back after a reload", !after.some((w) => w.sid === Q || w.sid === N), JSON.stringify(after));

// 5. A session on another Mac whose roster row arrives after its reply.
await ev(`(${JSON.stringify(NEWS)}.forEach((text, index) => __fv.holdForSession(${JSON.stringify(R)}, "Comets " + text, { turn_id: "r1", index, at: Date.now() - 1000 })), true)`);
await sleep(500);
const nameless = await ev(`[...document.querySelectorAll("#heldChips .held-chip-wrap")].map((w) => w.textContent).join(" | ")`);
check("5: no nameless notice before its row", !/Another session/.test(nameless) && !(await notices()).some((w) => w.sid === R), nameless);
await row(R, "Comets (Blue Mac)", "bluemac", { machine_display: "bluemac" });
await mockPost("/mock/receipts", { sid: R, rows: [rcpt("r1", NEWS.map((t) => "Comets " + t), 0.02)] });
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
check("5: once its row arrives, the notice names it", await waitFor(`[...document.querySelectorAll("#heldChips .held-chip-wrap")].some((w) => w.dataset.sid === ${JSON.stringify(R)} && w.textContent.includes("Comets (Blue Mac) has something"))`), JSON.stringify(await notices()));

// 6. Tapping it: that session, the reply from its first sentence.
const n0 = (await ttsLog()).length;
// It just came in on top (fresh) and moved the others: a tap within 300 ms of such a move lands
// guarded (noticemotion.js), so wait for the stack to settle as a person would see it.
await sleep(450);
const box = await ev(`(() => { const b = document.querySelector('#heldChips .held-chip-wrap[data-sid="${R}"] .held-chip').getBoundingClientRect(); return { x: b.left + 30, y: b.top + b.height / 2 }; })()`);
await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
check("6: the tap opens that session", await waitFor(`__fv.state.activeId === ${JSON.stringify(R)}`));
await waitFor(`false`, 2500);
const said = (await ttsLog()).slice(n0);
const how = await ev(`(window.__clogData || []).filter((e) => e.ev === "rapid-question" && e.sid === ${JSON.stringify(R)}).map((e) => e.how + ":" + e.turn)`);
check("6: the arrival plays its reply", JSON.stringify(how) === JSON.stringify(["receipt:r1"]) || JSON.stringify(how) === JSON.stringify(["reply:r1"]), JSON.stringify(how));
check("6: its reply plays from the first sentence", said[0] === "Comets FABCO is now building the card order.", JSON.stringify(said));
check("6: no name said (chosen by sight)", !said.some((t) => /^Comets \(Blue Mac\)\.?$/.test(t)), JSON.stringify(said));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(fails ? `${fails} FAILED` : "noticesopen ok");
process.exit(fails ? 1 : 0);
