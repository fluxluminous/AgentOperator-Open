// Headless check: handedness (Dec 6, 2026; Casey: [the owner's words, omitted]
//
// ). Left (the default): speed, playback buttons, pill at the right; right: today's order. At
// 360, 375, 390, 393 and 430 px, Lightning round on and off, the largest text size and the Mac window:
// the pill on the same line as the controls (Dec 6, 11:20 AM, "they should be on the same line"),
// shortened with an ellipsis, its own line only at 360 px with the next-agent button; the setting
// from Settings and from an agent (synced).
// Screenshots with SHOTS=<folder>.
// Closes what it starts.   node web/tests/handedness.check.mjs   (needs Chrome and node 22)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { rmSync } from "node:fs";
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

setTimeout(() => { console.log(`FAIL timed out (${fails} failed before)`); process.exit(2); }, 300000); // never hang
const profile = checkTemp("hd");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
  "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch {} }, 0);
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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 600));
  return r.result?.result?.value;
};
const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const waitFor = async (expr, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) if (await ev(expr)) return true;
  return false;
};
const micPoint = () => ev(`(() => { const r = document.getElementById("micBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const press = async () => { const p = await micPoint(); await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] }); };
const lift = () => cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
const sttSays = (text) => mockPost("/mock/stt", { text });
/** The mock agent's reply arrives a sentence at a time: wait for 3 s with nothing spoken. */
const replyDone = async (ms = 30000) => {
  const t0 = Date.now();
  for (let idle = 0; idle < 30 && Date.now() - t0 < ms; await sleep(100)) idle = (await ev("__fv.queue.isActive")) ? 0 : idle + 1;
};

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await mockPost("/mock/delivery", { mode: "lifecycle", reset: true, deliver_ms: 0 });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
const A = await ev("__fv.state.sessions.find((s) => s.attachable !== false && s.mode !== 'relay')?.session_id || __fv.state.sessions[0].session_id");
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
check("a session is open", await waitFor("!!__fv.state.activeId && !!__fv.state.stream", 8000));
await sleep(1500);
await ev("(__fv.queue.flush(), __fv.state.quiet = false, true)");
const { writeFileSync } = await import("node:fs");
const W = [360, 375, 390, 393, 430];
// The longest real pill texts (app.js STATUS_LABELS, micText, flash) and the common ones.
const LONG = ["Reconnecting the microphone", "Waiting for the terminal", "Queued for next turn", "Holding: unsent text", "Waiting for Hey", "Audio paused"];
const FLASHES = ["Lightning round on", "Session released; it reattaches on your next message"];
/** Every text in the pill, with and without the stop-task button, flashes and "Audio paused"
 *  included: one row with the speed chip (same vertical band), no overlap, inside the screen, the
 *  text whole or ending in an ellipsis (never cut mid-glyph), its whole text in the title. */
const pillSweep = () => ev(`(() => {
  const st = document.getElementById("statusText"), fl = document.getElementById("statusFlash"), stop = document.getElementById("stopTaskBtn"), pill = document.getElementById("status"), row = pill.parentElement;
  const keep = [st.textContent, stop.hidden, pill.classList.contains("flashing"), fl.hidden, fl.textContent, pill.dataset.state, st.title, fl.title];
  const sp = document.querySelector("#transport .tp-speed").getBoundingClientRect();
  const ctl = [...document.querySelectorAll("#transport .tp-btn, #transport .tp-speed")].filter((x) => !x.hidden).map((x) => x.getBoundingClientRect());
  const bad = [], seen = [];
  const look = (t, el, stopShown) => {
    const p = pill.getBoundingClientRect(), cs = getComputedStyle(el);
    const over = ctl.some((b) => b.left < p.right - 1 && b.right > p.left + 1 && b.top < p.bottom - 1 && b.bottom > p.top + 1);
    const mid = (p.top + p.bottom) / 2, sameRow = mid > sp.top && mid < sp.bottom && Math.abs(mid - (sp.top + sp.bottom) / 2) <= 2;
    const cut = el.scrollWidth > el.clientWidth + 1;
    const clean = !cut || (cs.textOverflow === "ellipsis" && cs.whiteSpace === "nowrap" && cs.overflow === "hidden");
    seen.push({ t: t.slice(0, 12), w: Math.round(p.width), cut });
    if (over || p.left < -0.5 || p.right > innerWidth + 0.5 || !clean || (!row.classList.contains("stack") && !sameRow) || (row.classList.contains("stack") ? false : p.width < Math.min(96, el.scrollWidth + 31) - 1))
      bad.push({ t, stop: stopShown, over, sameRow, clean, w: Math.round(p.width), l: Math.round(p.left), r: Math.round(p.right) });
  };
  pill.classList.remove("flashing"); fl.hidden = true;
  for (const hidden of [true, false]) {
    stop.hidden = hidden;
    for (const t of ${JSON.stringify(LONG)}) { st.textContent = t; pill.dataset.state = t === "Audio paused" ? "audio-paused" : "standby"; look(t, st, !hidden); }
    pill.classList.add("flashing"); fl.hidden = false;
    for (const t of ${JSON.stringify(FLASHES)}) { fl.textContent = t; look(t, fl, !hidden); }
    pill.classList.remove("flashing"); fl.hidden = true;
  }
  st.textContent = keep[0]; stop.hidden = keep[1]; if (keep[2]) pill.classList.add("flashing"); fl.hidden = keep[3]; fl.textContent = keep[4]; pill.dataset.state = keep[5];
  return { bad, seen }; })()`);
const shot = async (name, w) => {
  const dir = process.env.SHOTS;
  if (!dir) return;
  const r = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: w, height: 852, scale: 2 } });
  writeFileSync(join(dir, name), Buffer.from(r.result.data, "base64"));
  console.log(`     saved ${join(dir, name)}`);
};
const stream = (o) => ev(`(__fv.onStreamEvent(${JSON.stringify(o)}, __fv.state.stream), true)`);
const handLogs = () => ev("(window.__clogData || []).filter((e) => e.ev === 'handedness')");

// A reply in the session on screen, so the playback row shows.
await stream({ type: "turn_start", turn_id: "h-1" });
await stream({ type: "delta", turn_id: "h-1", text: "The build is green and the page is live." });
await stream({ type: "sentence", turn_id: "h-1", index: 0, text: "The build is green and the page is live." });
await stream({ type: "turn_end", turn_id: "h-1", text: "The build is green and the page is live." });
await waitFor("!__fv.queue.isActive", 15000);
await ev("(__fv.queue.flush(), __fv.renderTransport(), true)");
check("the playback row shows", await waitFor(`!document.getElementById("transport").hidden`, 5000));

// Another agent with a question, for Lightning round's next-agent button.
const OTHER = "abababab-aaaa-4bbb-8ccc-0000000000aa";
const now = Date.now();
await mockPost("/mock/session", { session_id: OTHER, name: "TaxBot", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: now - 20000, voice: "am_adam" });
await mockPost("/mock/receipts", { sid: OTHER, rows: [{ turn_id: "tax-1", texts: ["Here is where it stands.", "Which account should the refund go to?"], sentences: 2, heard: 0, seen: null, ended: true, t0: (now - 300000) / 1000, ts: (now - 300000) / 1000 }] });
await ev(`__fv.loadSessions().then(() => true)`);

/** Where each piece of the row is (left edges, widths), and whether the pill's words are cut. */
const layout = () => ev(`(() => {
  const row = document.querySelector(".status-row"), bar = document.getElementById("transport"), pill = document.getElementById("status");
  const r = (el) => { const b = el.getBoundingClientRect(); return { l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top), b: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) }; };
  const st = document.getElementById("statusText");
  const btns = [...bar.querySelectorAll(".tp-btn, .tp-speed")].filter((x) => !x.hidden).map((x) => ({ cls: x.className.split(" ").find((c) => c.startsWith("tp-") && c !== "tp-btn"), ...r(x) }));
  return { hand: row.dataset.hand, vw: innerWidth, row: r(row), pill: r(pill), bar: r(bar), btns, stack: row.classList.contains("stack"), cut: st.scrollWidth > st.clientWidth + 1, agent: !bar.querySelector(".tp-agent").hidden };
})()`);

check("left-handed by default", (await ev(`document.querySelector(".status-row").dataset.hand`)) === "left" && (await ev(`document.getElementById("handednessSel").value`)) === "left");
check("the settings row reads Handedness: Left / Right", (await ev(`(() => { const s = document.getElementById("handednessSel"); return document.querySelector('label[for="handednessSel"]').textContent + ":" + [...s.options].map((o) => o.textContent).join("/"); })()`)) === "Handedness:Left/Right");

const setHand = (h) => ev(`(() => { const s = document.getElementById("handednessSel"); s.value = ${JSON.stringify(h)}; s.dispatchEvent(new Event("change")); return true; })()`);
for (const rapid of [false, true]) {
  await ev(`(__fv.rapidSet(${rapid}, "tap"), __fv.renderTransport(), true)`);
  if (rapid) check("lightning round: the next-agent button shows", await waitFor(`!document.querySelector("#transport .tp-agent").hidden`, 8000));
  for (const hand of ["left", "right"]) {
    await setHand(hand);
    for (const w of W) {
      await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: 852, deviceScaleFactor: 2, mobile: true });
      await sleep(400);
      await ev("(__fv.renderTransport(), true)");
      const L = await layout();
      const tag = `${hand}, ${w} px, lightning round ${rapid ? "on" : "off"}`;
      const order = L.btns.map((b) => b.cls).join(",");
      const sorted = [...L.btns].sort((a, b) => a.l - b.l).map((b) => b.cls).join(",");
      const want = (rapid ? ["tp-prev", "tp-play", "tp-stop", "tp-next", "tp-agent"] : ["tp-prev", "tp-play", "tp-stop", "tp-next"]);
      check(`${tag}: order on screen`, sorted === (hand === "left" ? ["tp-speed", ...want] : [...want, "tp-speed"]).join(","), sorted + " | " + order);
      const edges = hand === "left" ? L.pill.r >= L.row.r - 2 && L.btns.every((b) => b.r <= L.pill.l + 2 || L.stack) : L.pill.l <= L.row.l + 2 && L.btns.every((b) => b.l >= L.pill.r - 2 || L.stack);
      check(`${tag}: the pill at the ${hand === "left" ? "right" : "left"} edge, the controls beside it`, edges, JSON.stringify(L));
      // Dec 6, 11:20 AM, "they should be on the same line": one line at every iPhone width, both hands,
      // Lightning round on and off; its own line only at 360 px with the next-agent button (not even 96 px left).
      const wantStack = w < 375 && L.agent;
      check(`${tag}: ${wantStack ? "the pill on its own line (360 px, five buttons)" : "one line: the pill beside the controls"}`, L.stack === wantStack, JSON.stringify(L));
      check(`${tag}: every control inside the screen, full-size targets`, L.btns.every((b) => b.l >= 0 && b.r <= L.vw && b.h >= 42 && b.w >= 42), JSON.stringify(L.btns));
      const S = await pillSweep();
      check(`${tag}: every pill text (longest states, flashes, Audio paused, with and without stop): same row as the speed chip, no overlap, inside, ellipsis only, at least 96 px`, S.bad.length === 0, JSON.stringify(S.bad));
      if (!rapid && w >= 375) {
        const whole = await ev(`(() => { const st = document.getElementById("statusText"), k = st.textContent; st.textContent = "Waiting for Hey"; const ok = st.scrollWidth <= st.clientWidth + 1; st.textContent = k; return ok; })()`);
        check(`${tag}: "Waiting for Hey" whole`, whole);
      }
      if (w === 393) await shot(`pill-same-line-${hand}-${w}-lightning-${rapid ? "on" : "off"}.png`, w);
    }
  }
}
// The phone's largest text size (I24: body text at most 24 px; the pill and the controls keep their
// own sizes) and the Mac window (wide, and a narrow one), Lightning round on, both hands.
for (const hand of ["left", "right"]) {
  await setHand(hand);
  for (const [w, h, mobile, big, name] of [[393, 852, true, true, "393 px, largest text"], [1280, 800, false, false, "the Mac window"], [520, 760, false, false, "a narrow Mac window"]]) {
    await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 2, mobile });
    await ev(`(document.documentElement.style.fontSize = ${big ? '"28px"' : '""'}, document.body.style.fontSize = ${big ? '"24px"' : '""'}, true)`);
    await sleep(400);
    await ev("(__fv.renderTransport(), true)");
    const L = await layout();
    const S = await pillSweep();
    check(`${hand}, ${name}: one line, full-size targets, every pill text clean`, !L.stack && L.btns.every((b) => b.h >= 42 && b.w >= 42 && b.l >= 0 && b.r <= L.vw) && S.bad.length === 0, JSON.stringify({ L, bad: S.bad }));
  }
  await ev(`(document.documentElement.style.fontSize = "", document.body.style.fontSize = "", true)`);
}
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
// A shortened pill shows its whole text on a tap, and keeps it as its title.
{
  await setHand("left");
  await sleep(300);
  const r = await ev(`(() => { window.__toasts = []; const t0 = window.fvToast; window.fvToast = (m, k) => (window.__toasts.push(m), t0 && t0(m, k));
    const st = document.getElementById("statusText"), k = [st.textContent, st.title]; st.textContent = st.title = "Reconnecting the microphone";
    const cut = st.scrollWidth > st.clientWidth + 1; document.getElementById("status").click();
    st.textContent = k[0]; st.title = k[1]; window.fvToast = t0; return { cut, toasts: window.__toasts }; })()`);
  check("a tap on a shortened pill shows its whole text", r.cut && r.toasts.includes("Reconnecting the microphone"), JSON.stringify(r));
  check("the pill's text carries its whole text as the title", (await ev(`document.getElementById("statusText").title === document.getElementById("statusText").textContent`)));
}
check("logged", (await handLogs()).some((e) => e.hand === "right" && e.why === "settings") && (await handLogs()).some((e) => e.hand === "left" && e.why === "settings"));
// An agent or another device (set_app_setting): the synced path applies it.
await setHand("left");
await sleep(3000); // the page's own change reaches the bridge first
const dev = await ev(`localStorage.getItem("fleetvoice.deviceId")`);
const put = await (await fetch(`${BASE}/api/settings`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scope: `device:${dev}`, values: { handedness: "right" }, by: "agent:operator" }) })).json();
check("an agent sets it for this device (the bridge takes it)", !put.detail, JSON.stringify(put));
await stream({ type: "settings_changed", keys: ["handedness"] });
check("a synced change applies at once", await waitFor(`document.querySelector(".status-row").dataset.hand === "right"`, 8000), await ev(`document.querySelector(".status-row").dataset.hand`));
check("and is logged as synced", (await handLogs()).some((e) => e.hand === "right" && e.why === "synced"), JSON.stringify(await handLogs()));
await setHand("left");

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `SOME FAILED (${fails})` : "ALL PASS");
cleanup();
setTimeout(() => process.exit(fails ? 1 : 0), 200);
