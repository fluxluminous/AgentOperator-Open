// Headless check: no turn goes missing, and nothing old comes back as new (missing-turns-2026-11-11.md).
// 2026-11-11, Casey: [the owner's words, omitted]
// The reply was there, 18 minutes up: a reload had
// found that message still in the outbox (its delete never landed while the page was hidden
// behind the lock screen), drawn it again as his newest bubble and "sent" it again.
// The real app.js against the mock bridge (delivery truth on):
//  1. a history as the bridge gives it (his message wrapped as pasted content with the bridge's
//     flag, replies to an agent's and a routine turn between his): every turn shown, in order,
//     his words without wrapper or flag
//  2. a message sent with a recording id (the Action button path), delivered and answered; then
//     the store as iOS left it (the recording and two delivered messages still there) and a
//     reload: no second bubble, no second send, the reply still the last thing, not "thinking"
//  3. a delete IndexedDB aborts (as in the background): logged, noted, and after a reload the
//     message is not shown or sent again even before the bridge is asked
// Nothing is played (headless, muted). Closes what it starts.
//   node web/tests/missingturns.check.mjs        (needs Chrome and node 22)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.env.WEB_ROOT || join(dirname(fileURLToPath(import.meta.url)), "..");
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

const profile = checkTemp("missing");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch {} }, 300);
};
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
const cdp = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
  return r.result?.result?.value;
};
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
  return false;
};
const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const sends = async () => (await fetch(`${BASE}/mock/sends`)).json();
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const IDB = `(f) => new Promise((ok) => { const r = indexedDB.open("fleetvoice-outbox", 1); r.onupgradeneeded = () => r.result.createObjectStore("items", { keyPath: "id" }); r.onsuccess = () => f(r.result, ok); r.onerror = () => ok(null); })`;
const stored = () => ev(`(${IDB})((db, ok) => { const g = db.transaction("items").objectStore("items").getAll(); g.onsuccess = () => ok(g.result.map((x) => x.id)); g.onerror = () => ok([]); })`);
const putRec = (rec) => ev(`(${IDB})((db, ok) => { const tx = db.transaction("items", "readwrite"); tx.objectStore("items").put(${JSON.stringify(rec)}); tx.oncomplete = () => ok(true); tx.onerror = () => ok(false); })`);
// The transcript as he sees it: [role, words] per bubble, top to bottom.
const shown = () => ev(`[...document.querySelectorAll("#transcript .msg.user, #transcript .msg.assistant")].map((b) => [b.classList.contains("user") ? "user" : "assistant", (b.dataset.text ?? b.textContent).trim()])`);
const count = (text) => ev(`[...document.querySelectorAll("#transcript .msg.user")].filter((b) => b.textContent.includes(${JSON.stringify(text)})).length`);
const boot = async () => {
  check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
  await ev(`__fv.state.activeId ? true : __fv.selectSession("44444444-aaaa-4bbb-8ccc-000000000004").then(() => true)`);
  check("a session is open", await waitFor("!!__fv.state.activeId && !!__fv.state.stream", 8000));
};
const reload = async () => {
  await cdp("Page.reload", { ignoreCache: false });
  await sleep(500);
  await boot();
  await sleep(4500); // the outbox replay runs 2.5 s after boot
};

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0 });
const A = "44444444-aaaa-4bbb-8ccc-000000000004";

// 1. The history, as the bridge gives it.
const FLAG = "[Casey has not seen or heard your last reply]";
const long = "I think the watch app should come after the phone " + "and here is why, in many words ".repeat(20).trim();
const ts = (s) => new Date(Date.now() - s * 1000).toISOString();
const history = [
  { role: "user", text: "Testing the action button", ts: ts(1500) },
  { role: "assistant", text: "That message arrived from the Action button.", ts: ts(1495) },
  { role: "assistant", text: "The agent confirmed the build is signed and ready for the phone.", ts: ts(1400), origin: "agent" },
  { role: "assistant", text: "The lock screen control finished its simulator run with every check passing.", ts: ts(1300), origin: "routine" },
  { role: "user", text: `${FLAG} did you get my last one`, ts: ts(1200) },
  { role: "assistant", text: "Got it, your message came through whole.", ts: ts(1195) },
  { role: "user", text: `\n\n<pasted_content id="5726">\n${FLAG} ${long}\n</pasted_content>\n`, ts: ts(1100) },
  { role: "assistant", text: "That makes sense, the phone first and the watch after it.", ts: ts(1090) },
];
await mockPost(`/mock/history/${A}`, { items: history });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
await boot();
await sleep(800);
let rows = await shown();
const tail = rows.slice(-history.length);
const want = history.map((m) => [m.role, m.text.replace(/<\/?pasted_content[^>]*>/g, "").replace(FLAG, "").trim()]);
check("1: every turn of the history is shown, in order", JSON.stringify(tail.map((r) => r[0])) === JSON.stringify(want.map((r) => r[0])) && tail.every((r, i) => r[1].includes(want[i][1].slice(0, 60))), JSON.stringify(tail.map((r) => [r[0], r[1].slice(0, 40)])));
check("1: his long message shows his words, no paste wrapper", (await count("pasted_content")) === 0 && (await count("I think the watch app should come after the phone")) === 1);
check("1: the bridge's flag is never part of his text", (await count("Casey has not seen")) === 0);
check("1: replies to an agent's and a routine turn are there, not collapsed", (await ev(`[...document.querySelectorAll("#transcript .msg.assistant")].filter((b) => /confirmed the build|simulator run/.test(b.textContent) && !b.closest(".quiet-run-body")).length`)) === 2);

// 2. Sent with a recording id (as the Action button's recording is), delivered and answered.
const UID = "b6dd59dc-0000-4000-8000-000000000001";
const WORDS = "Testing to hear if I can hear back from you on the lock screen";
await ev(`__fv.sendText(${JSON.stringify(WORDS)}, { uid: ${JSON.stringify(UID)}, bubble: __fv.addMessage("user", ${JSON.stringify(WORDS)}, Date.now()), shown: ${JSON.stringify(WORDS)} }).then(() => true)`);
check("2: delivered", await waitFor(`__fv.deliveries.pending().length === 0`, 5000));
check("2: answered", await waitFor(`(() => { const all = [...document.querySelectorAll("#transcript .msg")]; const last = all.at(-1); return last?.classList.contains("assistant") && !last.classList.contains("live") && !__fv.state.awaitingReply; })()`, 12000));
// (the mock's history keeps his messages; its replies are added here, as the bridge would have them)
const replied = (text) => mockPost(`/mock/history/${A}`, { items: [{ role: "assistant", text, ts: new Date().toISOString() }] });
await replied("I hear you, the reply to the lock screen test.");
await ev(`(() => { document.getElementById("typeInput").value = "and a second one after it"; document.getElementById("typeForm").requestSubmit(); return true; })()`);
check("2: the second is delivered and answered", await waitFor(`(() => { const last = [...document.querySelectorAll("#transcript .msg")].at(-1); return __fv.deliveries.pending().length === 0 && last?.classList.contains("assistant") && !last.classList.contains("live") && !__fv.state.awaitingReply; })()`, 12000));
await replied("And the reply to the second one.");
await sleep(500);
check("2: the store is empty after delivery", (await stored()).length === 0, JSON.stringify(await stored()));
const before = await sends();
const second = before.find((s) => s.text === "and a second one after it");
// The store as iOS left it on 2026-11-11: the recording (its words) and the delivered messages.
const old = Date.now() - 18 * 60 * 1000;
await putRec({ id: UID, sid: A, text: WORDS, created: old });
await putRec({ id: `msg:${UID}`, msg: true, mid: UID, sid: A, text: WORDS, shown: WORDS, utterance: UID, created: old, state: "queued", posted: true, attempts: 1, sound: true, kind: "voice" });
await putRec({ id: `msg:${second.id}`, msg: true, mid: second.id, sid: A, text: second.text, shown: second.text, created: old + 60000, state: "queued", posted: true, attempts: 1, sound: true, kind: "typed" });
await reload();
rows = await shown();
check("2: after the reload his old message is shown once", (await count(WORDS)) === 1 && (await count("and a second one after it")) === 1, JSON.stringify([await count(WORDS), await count("and a second one after it")]));
check("2: the last thing shown is the reply, not an old message of his", rows.at(-1)?.[0] === "assistant", JSON.stringify(rows.slice(-3).map((r) => [r[0], r[1].slice(0, 40)])));
check("2: nothing says \"not sent before the reload\" or \"sent after reconnect\"", (await ev(`[...document.querySelectorAll("#transcript .msg.user")].filter((b) => /not sent before the reload|sent after reconnect/.test(b.textContent)).length`)) === 0);
check("2: it was not sent again", (await sends()).length === before.length, JSON.stringify((await sends()).slice(before.length)));
check("2: no outbox replay", (await clogs("outbox-replay")).length === 0);
check("2: not waiting for a reply that will never come", (await ev(`__fv.state.awaitingReply`)) === false && (await ev(`document.getElementById("status").dataset.state`)) !== "thinking", await ev(`document.getElementById("status").dataset.state`));
check("2: the store is empty again", await waitFor(`(${IDB})((db, ok) => { const g = db.transaction("items").objectStore("items").getAll(); g.onsuccess = () => ok(g.result.length === 0); })`, 4000), JSON.stringify(await stored()));
check("2: the history is still whole and in order", JSON.stringify((await shown()).slice(0, rows.length).map((r) => r[0])) === JSON.stringify(rows.map((r) => r[0])) && rows.filter((r) => r[0] === "assistant").length >= 6);

// 3. A delete IndexedDB aborts, as iOS does to a page in the background.
const UID3 = "c7ee6aed-0000-4000-8000-000000000003";
const WORDS3 = "Interesting, I am in the lock screen right now";
await ev(`(() => { window.__realDel = IDBObjectStore.prototype.delete; IDBObjectStore.prototype.delete = function () { const t = this.transaction; setTimeout(() => { try { t.abort(); } catch {} }, 0); return window.__realDel.call(this, "no-such-key"); }; return true; })()`);
await putRec({ id: UID3, sid: A, text: WORDS3, created: Date.now() });
await ev(`__fv.sendText(${JSON.stringify(WORDS3)}, { uid: ${JSON.stringify(UID3)}, bubble: __fv.addMessage("user", ${JSON.stringify(WORDS3)}, Date.now()), shown: ${JSON.stringify(WORDS3)} }).then(() => true)`);
check("3: delivered and answered", await waitFor(`(() => { const last = [...document.querySelectorAll("#transcript .msg")].at(-1); return __fv.deliveries.pending().length === 0 && last?.classList.contains("assistant") && !last.classList.contains("live") && !__fv.state.awaitingReply; })()`, 12000));
await replied("That one arrived too.");
await sleep(500);
check("3: the store still has it (the delete was aborted)", (await stored()).includes(UID3), JSON.stringify(await stored()));
check("3: the failed delete is logged", (await clogs("outbox-error")).some((e) => e.op === "del"), JSON.stringify(await clogs("outbox-error")));
check("3: and noted for the next page load", Object.keys(JSON.parse((await ev(`localStorage.getItem("fleetvoice.outboxGone")`)) || "{}")).includes(UID3));
const before3 = await sends();
await mockPost("/mock/delivery", { fail: "500", fail_count: 0 });
await reload();
check("3: after the reload it is shown once", (await count(WORDS3)) === 1, String(await count(WORDS3)));
check("3: and not sent again", (await sends()).length === before3.length);
check("3: the last thing shown is its reply", (await shown()).at(-1)?.[0] === "assistant");
check("3: the delete went through this time", await waitFor(`(${IDB})((db, ok) => { const g = db.transaction("items").objectStore("items").getAll(); g.onsuccess = () => ok(g.result.length === 0); })`, 4000), JSON.stringify(await stored()));

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
await sleep(400);
process.exit(fails ? 1 : 0);
