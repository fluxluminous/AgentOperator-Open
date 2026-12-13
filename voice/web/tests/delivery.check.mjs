// Headless check: "sent" is true (truthful-delivery-2026-11-11.md). The real app.js against
// the mock bridge in delivery mode (dev/mock_server.py POST /mock/delivery), browser path:
//  1. a fast delivery: tick-free, one delivered tick, a tick mark on the bubble
//  2. a message held by unsent text in the terminal: a quiet pending bubble with the plain
//     reason, the status pill "waiting", soft sending ticks every second from 0.4 s, slower
//     ticks after 5 s, one needs-you bell at 5 s (unsent text is his to clear) and nothing
//     spoken; delivered once released: the ticks stop, one delivered tick, then thinking
//  3. a dropped connection (twice), a 503 "updating" and a 500: posted again with backoff until
//     it goes, the same id every time, never typed twice
//  4. a reload while a message waits: the bubble comes back with its reason, and it is
//     delivered afterwards, once
//  5. a refusal (unknown session): the error cue, one spoken line, the words kept with
//     "Put back in the text field"
//  6. sent, then switched to another session at once: the reply is kept for him there (chip,
//     held, not spoken in the session he is in)
//  7. an old bridge (no lifecycle): delivered on acceptance as before, no tick mark
//  8. (runs before 7) a posted message three days old the bridge has forgotten: never posted
//     again, a quiet "Not sure this was delivered." with "Put back"; an hour-old one is
//     posted again under its id, once
// Cues and spoken lines are recorded, never played (headless, muted). Closes what it starts.
//   node web/tests/delivery.check.mjs        (needs Chrome and node 22)
import { spawn } from "node:child_process";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("dlv")}`,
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
const sends = async () => (await fetch(`${BASE}/mock/sends`)).json();
const said = async (sid, needle) => (await (await fetch(`${BASE}/api/sessions/${sid}/transcript`)).json()).filter((m) => m.role === "user" && String(m.text).includes(needle)).map((m) => m.text);
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);

// Record cues instead of playing them (the page's cues object is shared by every caller).
const SPY = `(() => {
  const c = window.__fv.cues;
  window.__chimes = [];
  c.chime = (name) => (window.__chimes.push([name, performance.now()]), Promise.resolve());
  c.startAmbient = () => (window.__chimes.push(["pad", performance.now()]), Promise.resolve());
  window.__spoken = [];
  const q = window.__fv.queue;
  const enq = q.enqueue.bind(q);
  q.enqueue = (t, o, m) => (window.__spoken.push([String(t), performance.now()]), enq(t, o, m));
  return true;
})()`;
const chimes = (name, since = 0) => ev(`window.__chimes.filter((x) => x[0] === ${JSON.stringify(name)} && x[1] >= ${since}).map((x) => Math.round(x[1]))`);
const now = () => ev("performance.now()");
const spoken = (since = 0) => ev(`window.__spoken.filter((x) => x[1] >= ${since}).map((x) => x[0])`);
const typeSend = (text) => ev(`(() => { document.getElementById("typeInput").value = ${JSON.stringify(text)}; document.getElementById("typeForm").requestSubmit(); return performance.now(); })()`);
const bubble = (text) => ev(`(() => { const el = [...document.querySelectorAll("#transcript .msg.user")].reverse().find((b) => b.textContent.includes(${JSON.stringify(text)})); return el ? { cls: el.className, state: el.dataset.delivery || null, dlv: el.querySelector(".dlv")?.textContent || "", ok: Boolean(el.querySelector(".dlv-ok")), n: [...document.querySelectorAll("#transcript .msg.user")].filter((b) => b.textContent.includes(${JSON.stringify(text)})).length } : null; })()`);
const msgRecords = () => ev(`new Promise((ok) => { const r = indexedDB.open("fleetvoice-outbox", 1); r.onupgradeneeded = () => r.result.createObjectStore("items", { keyPath: "id" }); r.onsuccess = () => { const g = r.result.transaction("items").objectStore("items").getAll(); g.onsuccess = () => ok(g.result.filter((x) => x.msg).map((x) => ({ id: x.mid, state: x.state, shown: x.shown }))); g.onerror = () => ok([]); }; r.onerror = () => ok([]); })`);
const boot = async () => {
  check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
  // the operator (a relay session in the mock) is the open one
  await ev(`__fv.state.activeId ? true : __fv.selectSession("44444444-aaaa-4bbb-8ccc-000000000004").then(() => true)`);
  check("a session is open", await waitFor("!!__fv.state.activeId && !!__fv.state.stream", 8000));
  await ev(SPY);
};

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0 });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
await boot();
const A = "44444444-aaaa-4bbb-8ccc-000000000004"; // Agent Operator
const B = "55555555-aaaa-4bbb-8ccc-000000000005"; // FitBot
check("two sessions to use", Boolean(A && B), JSON.stringify([A, B]));

// 1. Fast: delivered in the 202 itself.
let t0 = await typeSend("hello fast");
check("1: delivered", await waitFor(`(() => { const b = [...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("hello fast")); return b && b.dataset.delivery === "delivered"; })()`, 3000));
await sleep(700);
check("1: no sending ticks for a fast delivery", (await chimes("sending", t0)).length === 0, JSON.stringify(await chimes("sending", t0)));
check("1: one delivered tick", (await chimes("received", t0)).length === 1, JSON.stringify(await chimes("received", t0)));
check("1: a tick mark on the bubble, not pending", (await bubble("hello fast"))?.ok && !(await bubble("hello fast")).cls.includes("pending"), JSON.stringify(await bubble("hello fast")));
check("1: thinking after delivery", (await chimes("pad", t0)).length >= 1);
await sleep(4000); // the mock reply

// 2. Held by unsent text in the terminal.
await mockPost("/mock/delivery", { hold: "unsent_text", deliver_ms: 0 });
t0 = await typeSend("please wait for me");
check("2: pending bubble with the plain reason", await waitFor(`(() => { const b = [...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("please wait for me")); return b && b.classList.contains("pending") && /terminal has unsent text/.test(b.querySelector(".dlv")?.textContent || ""); })()`, 4000), JSON.stringify(await bubble("please wait for me")));
check("2: the status pill says waiting", await waitFor(`document.getElementById("status").dataset.state === "waiting"`, 3000), await ev(`document.getElementById("status").dataset.state`));
await sleep(Math.max(0, 9300 - ((await now()) - t0)));
const ticks = (await chimes("sending", t0)).map((x) => x - t0);
const early = ticks.filter((x) => x < 5300);
const late = ticks.filter((x) => x >= 5300);
check("2: the sending ting-ting at 0.4 s and again at 4.9 s", early.length === 2 && early[0] >= 300 && early[0] <= 800 && early[1] >= 4700 && early[1] <= 5300, JSON.stringify(ticks));
check("2: then the slow pace (the next at 13 s)", late.length === 0, JSON.stringify(ticks));
const bell = (await chimes("needs", t0)).map((x) => x - t0);
check("2: one needs-you bell, at 5 s", bell.length === 1 && bell[0] >= 4800 && bell[0] <= 6500, JSON.stringify(bell));
check("2: nothing spoken while it waits", (await spoken(t0)).length === 0, JSON.stringify(await spoken(t0)));
check("2: the bell is logged with its reason", (await clogs("delivery-needs-you")).some((e) => e.code === "unsent_text"), JSON.stringify(await clogs("delivery-needs-you")));
check("2: no delivered tick yet, no thinking yet", (await chimes("received", t0)).length === 0 && (await chimes("pad", t0)).length === 0, JSON.stringify(await ev("window.__chimes.map((x) => [x[0], Math.round(x[1])])")) + " t0=" + Math.round(t0) + JSON.stringify((await ev("(window.__clogData||[]).filter((e) => /thinking/.test(e.ev)).slice(-6)"))));
const rel = await now();
await mockPost("/mock/delivery/release");
check("2: delivered once released", await waitFor(`(() => { const b = [...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("please wait for me")); return b && b.dataset.delivery === "delivered" && !!b.querySelector(".dlv-ok") && !b.querySelector(".dlv"); })()`, 4000), JSON.stringify(await bubble("please wait for me")));
await sleep(3500);
check("2: ticks stop at delivery", (await chimes("sending", rel + 1300)).length === 0, JSON.stringify(await chimes("sending", rel)));
check("2: one delivered tick, then thinking", (await chimes("received", t0)).length === 1 && (await chimes("pad", rel)).length >= 1);
check("2: typed into the terminal once", (await said(A, "please wait for me")).length === 1);
await sleep(3000);

// 3. Dropped connection twice, then "bridge updating", then a 500: one message, same id, sent once.
await mockPost("/mock/delivery", { hold: null, deliver_ms: 0, fail: "down", fail_count: 2 });
t0 = await typeSend("through the storm");
// Two drops (about 3 s) are a bridge restart: ridden through quietly, pending, no line (the
// "Kept, will send by itself" line past 12 s: keptwords.check.mjs 6).
check("3: pending, quiet through the drops", await waitFor(`(() => { const b = [...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("through the storm")); return b && b.classList.contains("pending") && !b.querySelector(".dlv"); })()`, 2000), JSON.stringify(await bubble("through the storm")));
check("3: kept in the outbox meanwhile", (await msgRecords()).some((r) => r.shown === "through the storm"));
check("3: delivered after the drops", await waitFor(`(() => { const b = [...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("through the storm")); return b && b.dataset.delivery === "delivered"; })()`, 15000));
let s3 = (await sends()).filter((x) => x.text === "through the storm");
check("3: same id on every try, typed once", s3.length === 3 && new Set(s3.map((x) => x.id)).size === 1 && (await said(A, "through the storm")).length === 1, JSON.stringify(s3));
await mockPost("/mock/delivery", { fail: "503", fail_count: 1 });
await typeSend("during a deploy");
check("3: a 503 'updating' is retried", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].some((x) => x.textContent.includes("during a deploy") && x.dataset.delivery === "delivered")`, 10000));
await mockPost("/mock/delivery", { fail: "500", fail_count: 1 });
await typeSend("after a 500");
check("3: a 500 is retried", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].some((x) => x.textContent.includes("after a 500") && x.dataset.delivery === "delivered")`, 10000));
check("3: the outbox is empty when all is delivered", (await msgRecords()).length === 0, JSON.stringify(await msgRecords()));
check("3: one delivery event per message, with retries", (await clogs("delivery")).some((e) => e.outcome === "delivered" && e.retries === 2), JSON.stringify(await clogs("delivery")));
await sleep(3000);

// 4. A reload while a message waits on the terminal.
await mockPost("/mock/delivery", { hold: "menu", fail: null, fail_count: 0 });
await typeSend("survive the reload");
check("4: waiting before the reload", await waitFor(`/menu or a question|question on its screen/.test([...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("survive the reload"))?.querySelector(".dlv")?.textContent || "")`, 4000));
await cdp("Page.reload", { ignoreCache: false });
await sleep(500);
await boot();
check("4: the pending bubble is back with its reason", await waitFor(`(() => { const b = [...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("survive the reload")); return b && b.classList.contains("pending") && /menu or a question|question on its screen/.test(b.querySelector(".dlv")?.textContent || ""); })()`, 8000), JSON.stringify(await bubble("survive the reload")));
await mockPost("/mock/delivery/release");
check("4: delivered after the reload", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].some((x) => x.textContent.includes("survive the reload") && x.dataset.delivery === "delivered")`, 6000));
const s4 = (await sends()).filter((x) => x.text === "survive the reload");
check("4: never sent twice", s4.filter((x) => !x.duplicate && !x.refused).length === 1 && (await said(A, "survive the reload")).length === 1, JSON.stringify(s4));
await sleep(1500);
check("4: one bubble for it", (await bubble("survive the reload"))?.n === 1, JSON.stringify(await bubble("survive the reload")));
await sleep(3000);

// 5. Refused: the session is unknown to the bridge.
await mockPost("/mock/delivery", { fail: "404", fail_count: 1 });
t0 = await typeSend("nobody home");
check("5: failed, words kept, a way to put them back", await waitFor(`(() => { const b = [...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("nobody home")); return b && b.classList.contains("failed") && /Not sent/.test(b.querySelector(".dlv")?.textContent || "") && !!b.querySelector(".dlv-put"); })()`, 4000), JSON.stringify(await bubble("nobody home")));
check("5: the failed-for-good cue", (await chimes("send_failed", t0)).length === 1);
check("5: the final failure is still spoken, one sentence that keeps his words", await waitFor(`window.__spoken.filter((x) => x[1] >= ${t0}).length === 1`, 3000) && /^Not sent[^]*\.$/.test((await spoken(t0))[0] || "") && !/words are kept/.test((await spoken(t0))[0] || ""), JSON.stringify(await spoken(t0)));
check("5: kept in the outbox until he takes it back", (await msgRecords()).some((r) => r.shown === "nobody home" && r.state === "failed"));
await ev(`[...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("nobody home")).querySelector(".dlv-put").click()`);
check("5: back in the text field", (await ev(`document.getElementById("typeInput").value`)) === "nobody home");
check("5: and off the screen (the words are in the field now)", (await bubble("nobody home")) === null, JSON.stringify(await bubble("nobody home")));
// TideOS 2026-11-18: put back, sent again, refused again: one bubble with its buttons, not
// the old buttonless "Not sent" bubble plus a new one.
await mockPost("/mock/delivery", { fail: "404", fail_count: 1 });
await ev(`document.getElementById("typeForm").requestSubmit()`);
check("5: sent again and refused again: exactly one bubble, with its buttons", await waitFor(`(() => { const bs = [...document.querySelectorAll("#transcript .msg.user")].filter((x) => x.textContent.includes("nobody home")); return bs.length === 1 && bs[0].classList.contains("failed") && !!bs[0].querySelector(".dlv-put") && !!bs[0].querySelector(".dlv-discard"); })()`, 4000), JSON.stringify(await bubble("nobody home")));
await ev(`[...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("nobody home")).querySelector(".dlv-put").click()`);
await ev(`(document.getElementById("typeInput").value = "", true)`);
await sleep(200);
check("5: gone from the outbox after that", !(await msgRecords()).some((r) => r.shown === "nobody home"));

// 6. Sent, then straight to another session: the reply is kept for him, not spoken there.
await mockPost("/mock/delivery", { hold: "unsent_text", fail: null, fail_count: 0 });
await typeSend("reply while I am away");
await waitFor(`/unsent text/.test([...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("reply while I am away"))?.querySelector(".dlv")?.textContent || "")`, 4000);
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
check("6: watching the session he left", (await clogs("watch-away")).length >= 1);
check("6: the row says a message is waiting", await waitFor(`[...document.querySelectorAll(".session .s-mark")].some((m) => /waiting|sending/.test(m.textContent))`, 3000));
await mockPost("/mock/delivery/release");
check("6: delivered while he is elsewhere", await waitFor(`__fv.deliveries.pending().length === 0`, 6000));
check("6: its reply is kept for him", await waitFor(`(__fv.state.sessionHeld[${JSON.stringify(A)}] || []).length > 0`, 8000), JSON.stringify(await ev("Object.keys(__fv.state.sessionHeld)")));
check("6: not spoken in the session he is in", (await ev(`__fv.queue.items.filter((it) => it.meta?.sid === ${JSON.stringify(A)}).length`)) === 0);
check("6: a chip says so", await waitFor(`/has something|replies/.test(document.getElementById("heldChips")?.textContent || "")`, 3000));
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
await sleep(2000);

// 8. Forgotten by the bridge (it keeps settled ids 48 h): an old posted message is never
//    posted again; a young one is (same id, once).
const putRec = (rec) => ev(`new Promise((ok) => { const r = indexedDB.open("fleetvoice-outbox", 1); r.onupgradeneeded = () => r.result.createObjectStore("items", { keyPath: "id" }); r.onsuccess = () => { const tx = r.result.transaction("items", "readwrite"); tx.objectStore("items").put(${JSON.stringify(rec)}); tx.oncomplete = () => ok(true); tx.onerror = () => ok(false); }; r.onerror = () => ok(false); })`);
const H = 3600 * 1000;
const t8 = Date.now();
await putRec({ id: "msg:old-3d", msg: true, mid: "old-3d", sid: A, text: "words from three days ago", shown: "words from three days ago", created: t8 - 72 * H, state: "queued", posted: true, attempts: 1, sound: true, kind: "typed" });
await putRec({ id: "msg:young-1h", msg: true, mid: "young-1h", sid: A, text: "words from an hour ago", shown: "words from an hour ago", created: t8 - H, state: "queued", posted: true, attempts: 1, sound: true, kind: "typed" });
await cdp("Page.reload", { ignoreCache: false });
await sleep(500);
await boot();
check("8: old forgotten message: a quiet line and Put back", await waitFor(`(() => { const b = [...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("words from three days ago")); return b && b.dataset.delivery === "unknown" && !b.classList.contains("failed") && !b.classList.contains("pending") && /Not sure this was delivered\./.test(b.querySelector(".dlv")?.textContent || "") && !!b.querySelector(".dlv-put"); })()`, 8000), JSON.stringify(await bubble("words from three days ago")));
check("8: young forgotten message: posted again", await waitFor(`[...document.querySelectorAll("#transcript .msg.user")].some((x) => x.textContent.includes("words from an hour ago") && x.dataset.delivery === "delivered")`, 8000), JSON.stringify(await bubble("words from an hour ago")));
await sleep(2500);
const s8 = await sends();
check("8: the old one never posted, the young one once under its id", !s8.some((x) => x.text === "words from three days ago") && s8.filter((x) => x.text === "words from an hour ago" && x.id === "young-1h").length === 1, JSON.stringify(s8.filter((x) => /days ago|hour ago/.test(x.text))));
check("8: no error cue or spoken line for it", (await clogs("delivery-failed")).length === 0 && !(await spoken()).some((t) => /Not sent|words from/.test(t)), JSON.stringify(await spoken()));
check("8: kept in the outbox as unknown", (await msgRecords()).some((r) => r.id === "old-3d" && r.state === "unknown"), JSON.stringify(await msgRecords()));
await ev(`[...document.querySelectorAll("#transcript .msg.user")].reverse().find((x) => x.textContent.includes("words from three days ago")).querySelector(".dlv-put").click()`);
check("8: Put back fills the text field", (await ev(`document.getElementById("typeInput").value`)) === "words from three days ago");
await ev(`(document.getElementById("typeInput").value = "", true)`);
await sleep(200);
check("8: gone from the outbox after that", !(await msgRecords()).some((r) => r.id === "old-3d"), JSON.stringify(await msgRecords()));

// 7. An old bridge: accepted counts as delivered, as before.
await mockPost("/mock/delivery", { mode: "legacy", hold: null });
t0 = await typeSend("old bridge words");
await sleep(1500);
const b7 = await bubble("old bridge words");
check("7: old bridge: not pending, no tick mark", b7 && !b7.cls.includes("pending") && !b7.ok, JSON.stringify(b7));
check("7: old bridge: the received tick", (await chimes("received", t0)).length === 1);

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
ws.close();
cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
