// Headless check: the transcript is always in time order (order.js), on the real app.js against
// the mock bridge (dev/mock_server.py POST /mock/history, /mock/transcript-add, /mock/delivery).
//  1. a history load that answers late and empty while the owner's next
//     message is sending, then the owner's delivered message redrawn: the delivered (older) one is above
//     the sending (newer) one, and every item is in time order
//  2. a history read that fails: a plain note, a retry by itself, the history then in place; never
//     "No history yet."
//  3. a reply stamped before the owner's message (the Mac's clock runs fast): below their message, showing
//     the clamped time; the owner's message at the time the owner sent it on the phone
//  4. an item that goes in above the part the owner is reading keeps their place (no jump)
//   node web/tests/order.check.mjs        (needs Chrome and node 22)
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "order-"))}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
  return r.result?.result?.value;
};
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
  return false;
};
const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const typeSend = (text) => ev(`(() => { document.getElementById("typeInput").value = ${JSON.stringify(text)}; document.getElementById("typeForm").requestSubmit(); return Date.now(); })()`);
// Every item in the transcript: its class, time and words.
const items = () => ev(`[...document.querySelectorAll("#transcript > *")].map((e) => ({ c: e.className, at: e.dataset.at === undefined ? null : Number(e.dataset.at), seq: Number(e.dataset.seq || 0), t: (e.dataset.said ?? e.textContent).replace(/\\s+/g, " ").slice(0, 60), shown: e.querySelector(":scope > .ts")?.textContent || "" }))`);
const ordered = (list) => list.every((x, i) => x.at !== null && (i === 0 || list[i - 1].at < x.at || (list[i - 1].at === x.at && list[i - 1].seq < x.seq)));
const idx = (list, needle) => list.findIndex((x) => x.t.includes(needle));

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0 });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
const A = "44444444-aaaa-4bbb-8ccc-000000000004";
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
check("a session is open", await waitFor(`__fv.state.activeId === ${JSON.stringify(A)} && !!__fv.state.stream`, 8000));
await waitFor(`document.querySelectorAll("#transcript .msg").length > 0`, 5000);
check("history in time order on open", ordered(await items()), JSON.stringify(await items()));

// 1. The screenshot's sequence.
await typeSend("Are you there?");
check("1: his first message delivered", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].some((b) => b.textContent.includes("Are you there?") && b.dataset.delivery === "delivered")`, 4000));
await sleep(5000); // the mock's reply comes and goes
await mockPost("/mock/delivery", { hold: "unsent_text" });
await mockPost("/mock/history", { delay_ms: 2500, empty: 2 }); // the newest-items ask and the full one both come back empty
await ev(`(__fv.loadTranscript(__fv.state.activeId), true)`); // a reload of the history, slow and empty
await sleep(400);
await typeSend("The new shelf labels are printing.");
check("1: his second message is sending", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].some((b) => b.textContent.includes("shelf labels") && b.classList.contains("pending"))`, 3000));
check("1: the slow history load ended", await waitFor(`[...document.querySelectorAll("#transcript .line")].some((l) => l.textContent.includes("No history yet."))`, 6000));
await sleep(300);
let list = await items();
check("1: the delivered 1:03 message is above the sending 1:05 one", idx(list, "Are you there?") >= 0 && idx(list, "Are you there?") < idx(list, "shelf labels"), JSON.stringify(list));
check("1: every item in time order", ordered(list), JSON.stringify(list));
await mockPost("/mock/delivery/release");
await mockPost("/mock/delivery", { hold: null });
check("1: the second one delivered", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].some((b) => b.textContent.includes("shelf labels") && b.dataset.delivery === "delivered")`, 5000));
await sleep(5000);
check("1: still in order after the reply", ordered(await items()), JSON.stringify(await items()));

// 2. A history read that fails.
await mockPost("/mock/history", { delay_ms: 0, fail: 1, empty: 0 });
await ev(`(__fv.loadTranscript(__fv.state.activeId), true)`);
check("2: a plain note that it is trying again", await waitFor(`[...document.querySelectorAll("#transcript .line")].some((l) => /history.*Trying again\\./.test(l.textContent))`, 3000), JSON.stringify(await items()));
check("2: the retry brings the history back", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].some((b) => b.textContent.includes("Are you there?")) && ![...document.querySelectorAll("#transcript .line")].some((l) => /Trying again/.test(l.textContent))`, 8000), JSON.stringify(await items()));
list = await items();
check("2: never 'No history yet.' over a history", !list.some((x) => x.t.includes("No history yet.")), JSON.stringify(list));
check("2: in time order", ordered(list), JSON.stringify(list));

// 3. A reply stamped before the owner's message (the Mac's clock about 100 s fast).
const sentAt = Date.now();
await ev(`(__fv.sentTimes.note(${JSON.stringify(A)}, "What time is it there?", ${sentAt}), true)`);
await mockPost("/mock/transcript-add", { sid: A, items: [
  { role: "user", text: "What time is it there?", ts: new Date(sentAt + 3000).toISOString() },
  { role: "assistant", text: "The reading room opens at nine.", ts: new Date(sentAt - 90000).toISOString() },
] });
await ev(`__fv.loadTranscript(__fv.state.activeId).then(() => true)`);
list = await items();
const q = list[idx(list, "What time is it there?")];
const r = list[idx(list, "reading room opens")];
check("3: the reply is below the message it answers", idx(list, "What time is it there?") < idx(list, "reading room opens"), JSON.stringify(list));
check("3: his message at the time he sent it on the phone", q?.at === sentAt, JSON.stringify(q));
check("3: the reply clamped to just after it, and shows that time", r?.at === sentAt + 1 && r.shown === q.shown, JSON.stringify([q, r]));
check("3: in time order", ordered(list), JSON.stringify(list));

// 4. An item above the part the owner reads keeps their place.
const many = [];
for (let i = 0; i < 40; i++) many.push({ role: i % 2 ? "assistant" : "user", text: `filler ${i} ` + "words ".repeat(20), ts: new Date(sentAt + 10000 + i * 1000).toISOString() });
await mockPost("/mock/transcript-add", { sid: A, items: many });
await ev(`__fv.loadTranscript(__fv.state.activeId).then(() => true)`);
await sleep(500);
const before = await ev(`(() => {
  const t = document.getElementById("transcript");
  t.scrollTop = Math.round(t.scrollHeight / 2);
  __fv.view.manualAt = performance.now(); __fv.view.lastManualAt = performance.now(); __fv.view.pinned = false;
  const top = t.getBoundingClientRect().top;
  const a = [...t.children].find((c) => c.getBoundingClientRect().bottom > top + 40);
  window.__anchor = a;
  return { y: a.getBoundingClientRect().top, t: a.textContent.slice(0, 30), scroll: t.scrollTop };
})()`);
await ev(`(__fv.addLine("An older note", "", { at: ${sentAt + 10500} }), true)`);
await sleep(200);
const after = await ev(`({ y: window.__anchor.getBoundingClientRect().top, scroll: document.getElementById("transcript").scrollTop })`);
check("4: the reader's place held (no jump)", Math.abs(after.y - before.y) <= 1, JSON.stringify({ before, after }));
check("4: the note went in where its time puts it", ordered(await items()), "");

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
