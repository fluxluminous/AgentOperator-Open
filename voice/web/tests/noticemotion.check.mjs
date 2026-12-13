// Headless check: the notices at the top move (noticemotion.js; Casey, Dec 6, 3:05 PM: [the owner's words, omitted]
//
//
// ). At 393 px, with
// noticeFreshSec 3 to keep it short, positions recorded every frame:
//   1. an arrival: the new news notice slides in on top of a higher-priority one, the one below is
//      pushed out and hazes (opacity below 1 past the edge, the stack's bottom edge soft), no two
//      notices overlap, "+1 more" right throughout, the transcript does not move
//   2. its freshness ends: it glides to its priority place (no jump), logged notice-fresh-ended
//   3. a tap on a notice that moved under the finger within 300 ms is ignored (notice-tap-guarded)
//   4. the X dismisses with one press: it fades in place, the next one comes up
// Screenshots mid-animation: .agent/handoff/bubbles-motion-*.png.
//   node web/tests/noticemotion.check.mjs        (needs Chrome and node 22)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHOTS = join(root, "..", "..", ".agent", "handoff");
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

const PROFILE = checkTemp("noticemotion");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${PROFILE}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); try { rmSync(PROFILE, { recursive: true, force: true }); } catch {} };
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
const waitFor = async (expr, ms = 20000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
  return false;
};
const shot = async (name) => {
  mkdirSync(SHOTS, { recursive: true });
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, `bubbles-motion-${name}.png`), Buffer.from(r.result.data, "base64"));
};
// A screenshot mid-animation: every running animation held at `ms` while it is taken (capturing
// stalls the page's frames, so an unheld one would show the end), then let go.
const midShot = async (name, ms) => {
  await ev(`(document.getElementById("heldChips").getAnimations({ subtree: true }).forEach((a) => (a.pause(), (a.currentTime = ${ms}))), true)`);
  await shot(name);
  await ev(`(document.getElementById("heldChips").getAnimations({ subtree: true }).forEach((a) => a.play()), true)`);
};
const click = async (x, y) => {
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
};

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page loads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 20000), JSON.stringify(errors.slice(0, 3)));
// Fresh on top for 3 s here (the default is 20; tests/noticemotion.test.mjs covers it).
// The order this check pins is "priority" (fresh on top, then by priority): since Dec 6, 11:40 PM
// (c623660b) the default is "recent" (newest first, only the newest shown; noticeorder.test.mjs).
await fetch(`${BASE}/api/settings`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scope: "global", values: { noticeOrder: "priority" }, by: "agent:check" }) });
await ev(`(localStorage.setItem("fleetvoice.noticeFreshSec", "3"), localStorage.setItem("fleetvoice.noticeOrder", JSON.stringify("priority")), true)`);
await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1` });
check("page reloads", await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 20000), JSON.stringify(errors.slice(0, 3)));
const A = "11111111-aaaa-4bbb-8ccc-000000000001"; // on screen
const P = "22222222-aaaa-4bbb-8ccc-000000000002"; // Sketch2CNC: the fleet's blocked verdict (needs him)
const B = "77777777-aaaa-4bbb-8ccc-0000000000b1"; // "Invoice Bot", added here (attachable, on this Mac)
const OP = "44444444-aaaa-4bbb-8ccc-000000000004";
const HB = "55555555-aaaa-4bbb-8ccc-000000000005";
await fetch(`${BASE}/mock/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session_id: B, name: "Invoice Bot", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 600000, voice: "am_adam" }) });
await ev(`__fv.loadSessions({ quiet: true }).then(() => true)`);
await ev(`__fv.selectSession(${JSON.stringify(A)}).then(() => true)`);
// An old news reply of FitBot (two minutes ago: not fresh).
await ev(`(["FitBot's older news. The scale synced.", "Nothing else."].forEach((text, index) => __fv.holdForSession(${JSON.stringify(HB)}, text, { turn_id: "hb1", index, at: Date.now() - 120000 })), true)`);
const drawn = () => ev(`[...document.querySelectorAll("#heldChips .held-chip-wrap")].map((w) => w.dataset.sid)`);
check("two notices: the need on top, the old news below, nothing fresh", await waitFor(`(() => { const w = [...document.querySelectorAll("#heldChips .held-chip-wrap")]; return w.length === 2 && w[0].dataset.sid === ${JSON.stringify(P)} && w[1].dataset.sid === ${JSON.stringify(HB)} && !w.some((x) => x.dataset.fresh); })()`, 10000), JSON.stringify(await drawn()));
await sleep(600);

// The recorder: every frame, where each face and each leaving copy is, its opacity, the stack.
await ev(`(() => {
  window.__rec = []; window.__recOn = true;
  const tick = () => {
    if (!window.__recOn) return;
    const box = document.getElementById("heldChips"), st = box.querySelector(".held-stack"), sr = st.getBoundingClientRect(), cs = getComputedStyle(st);
    const faces = [...st.querySelectorAll(":scope > .held-chip-wrap")].map((w) => { const f = w.firstElementChild, r = f.getBoundingClientRect(); return { sid: w.dataset.sid, top: r.top, bottom: r.bottom, op: +getComputedStyle(f).opacity }; });
    const ghosts = [...st.querySelectorAll(":scope > .held-ghost")].map((g) => { const r = g.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, op: +getComputedStyle(g).opacity, blur: getComputedStyle(g).filter }; });
    __rec.push({ t: performance.now(), stackTop: sr.top, stackBottom: sr.bottom, mask: cs.maskImage || cs.webkitMaskImage || "none", clip: cs.clipPath, more: box.querySelector(".held-more")?.textContent || "", tTop: document.getElementById("transcript").getBoundingClientRect().top, faces, ghosts });
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return true;
})()`);
await sleep(100);
const rec = async () => ev(`(() => { const r = window.__rec; window.__rec = []; return r; })()`);
await rec();

// 1. An arrival: news from the operator (lower priority than the need), fresh, on top.
await ev(`(__fv.otherSessionReply({ sid: ${JSON.stringify(OP)}, turn_id: "op1", index: 0, text: "The operator has a new reply for you that came in just now. It has news about the deploy in it. And a third sentence to make it a real reply.", priority: 1 }), true)`);
await midShot("1-arrival", 60);
await sleep(600);
let r1 = await rec();
const d1 = await drawn();
check("1: the fresh one is on top of the higher-priority need", JSON.stringify(d1) === JSON.stringify([OP, P]), JSON.stringify(d1));
check("1: marked fresh (data only, no new words)", await ev(`document.querySelector('#heldChips .held-chip-wrap[data-sid="${OP}"]')?.dataset.fresh === "1" && /has something/.test(document.querySelector('#heldChips .held-chip-wrap[data-sid="${OP}"]').textContent)`));
check("1: logged notice-fresh with its end", await ev(`(window.__clogData || []).some((x) => x.ev === "notice-fresh" && x.sid === ${JSON.stringify(OP.slice(0, 8))} && x.until > Date.now())`));
const moving = r1.filter((s) => s.faces.some((f) => f.sid === OP));
const slid = moving.filter((s) => { const f = s.faces.find((x) => x.sid === OP); return f.top < s.stackTop + 8 - 2; });
check("1: it slid down from the top (seen above its place in some frames)", slid.length > 0 && moving.length > slid.length, `${slid.length}/${moving.length}`);
const ghostFrames = r1.filter((s) => s.ghosts.length);
check("1: the pushed-out one leaves as a fading copy", ghostFrames.length > 0 && ghostFrames.some((s) => s.ghosts.some((g) => g.op > 0 && g.op < 1)), JSON.stringify(ghostFrames.slice(0, 3)));
const pastEdge = ghostFrames.flatMap((s) => s.ghosts.filter((g) => g.bottom > s.stackBottom + 0.5).map((g) => g.op));
check("1: past the stack's edge it is already fading (no hard cutoff)", pastEdge.length > 0 && pastEdge.every((op) => op < 1), JSON.stringify(pastEdge.slice(0, 6)));
check("1: the stack's bottom edge is soft while more wait", r1.filter((s) => s.more).every((s) => s.mask && s.mask !== "none"), JSON.stringify(r1.slice(-1).map((s) => s.mask)));
const overlap = (a, b) => Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
const clipped = (s, f) => ({ top: Math.max(f.top, s.stackTop), bottom: Math.min(f.bottom, s.stackBottom) });
let worst = 0;
for (const s of r1) {
  const all = [...s.faces, ...s.ghosts.filter((g) => g.op > 0.05)].map((f) => clipped(s, f)).filter((f) => f.bottom > f.top);
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) worst = Math.max(worst, overlap(all[i], all[j]));
}
check("1: no two notices overlap at any frame", worst <= 1, `worst ${worst.toFixed(1)} px`);
check("1: \"+1 more\" is right in every frame from the arrival on", r1.length > 5 && r1.filter((s) => s.faces.some((f) => f.sid === OP)).every((s) => s.more === "+1 more"), JSON.stringify([...new Set(r1.map((s) => s.more))]));
const tTops = [...new Set(r1.map((s) => Math.round(s.tTop)))];
check("1: the transcript did not move (the visible count stayed two)", tTops.length === 1, JSON.stringify(tTops));
check("1: nothing slides over what is above the stack (clipped at its top edge)", r1.every((s) => s.mask !== "none" || /inset/.test(s.clip || "")), JSON.stringify(r1.slice(-1).map((s) => [s.mask, s.clip])));

// 2. Its 3 s end: it glides to its place under the need (one move, no jump).
await waitFor(`(window.__clogData || []).some((x) => x.ev === "notice-fresh-ended" && x.sid === ${JSON.stringify(OP.slice(0, 8))})`, 6000);
await sleep(700); // (no screenshot here: capturing one stalls the frames being recorded)
const r2 = await rec();
const d2 = await drawn();
check("2: back in priority order (the need first)", JSON.stringify(d2) === JSON.stringify([P, OP]), JSON.stringify(d2));
check("2: notices-resorted carries the order and the fresh flags", await ev(`(window.__clogData || []).some((x) => x.ev === "notices-resorted" && x.order?.[0] === ${JSON.stringify(P.slice(0, 8))} && Array.isArray(x.fresh) && x.fresh.length === x.order.length && x.fresh.every((f) => f === 0))`), JSON.stringify(await ev(`(window.__clogData || []).filter((x) => x.ev === "notices-resorted").slice(-2)`)));
check("2: logged notice-fresh-ended with its new position", await ev(`(window.__clogData || []).some((x) => x.ev === "notice-fresh-ended" && x.sid === ${JSON.stringify(OP.slice(0, 8))} && x.pos === 1)`));
// Frame times on a loaded Mac are uneven, so a glide is judged by time: from the first frame
// that left its old place to the first at its new one, at least 150 ms, with frames in between.
const opSeries = r2.map((s) => [s.t, s.faces.find((f) => f.sid === OP)?.top]).filter((x) => x[1] != null);
if (process.env.GLIDE_DEBUG) console.log(JSON.stringify(opSeries.map(([t, y]) => [Math.round(t), Math.round(y)]).filter((x, i, l) => i === 0 || x[1] !== l[i - 1][1])));
const y0 = opSeries[0]?.[1], y1 = opSeries[opSeries.length - 1]?.[1];
const leftAt = opSeries.find(([, y]) => Math.abs(y - y0) > 1)?.[0];
const arrivedAt = opSeries.find(([, y]) => Math.abs(y - y1) <= 1)?.[0];
const between = opSeries.filter(([, y]) => Math.abs(y - y0) > 1 && Math.abs(y - y1) > 1).length;
check("2: it glided (frames in between over at least 150 ms, not one jump)", Math.abs(y1 - y0) > 20 && between >= 2 && arrivedAt - leftAt >= 150, JSON.stringify({ y0, y1, between, ms: arrivedAt - leftAt }));
check("2: \"+1 more\" still right", r2.every((s) => s.more === "+1 more"), JSON.stringify([...new Set(r2.map((s) => s.more))]));

// 3. The tap guard: Invoice Bot arrives fresh on top; a press right after, where the need was, is ignored.
const slot0 = await ev(`(() => { const r = document.querySelector('#heldChips .held-chip-wrap[data-sid="${P}"]').getBoundingClientRect(); return { x: r.left + 40, y: r.top + r.height / 2 }; })()`);
await ev(`(__fv.otherSessionReply({ sid: ${JSON.stringify(B)}, turn_id: "b1", index: 0, text: "DeskBot just answered the invoice question with a long reply. The totals are in the sheet now. And a third sentence to make it a real reply.", priority: 1 }), true)`);
await click(slot0.x, slot0.y);
await sleep(400);
check("3: the press on the notice that moved under the finger was ignored and logged", await ev(`(window.__clogData || []).some((x) => x.ev === "notice-tap-guarded" && x.sid === ${JSON.stringify(B.slice(0, 8))} && x.was === ${JSON.stringify(P.slice(0, 8))})`), JSON.stringify(await ev(`(window.__clogData || []).filter((x) => /notice-tap|notice-open/.test(x.ev))`)));
check("3: nothing opened (still on the session on screen)", (await ev(`__fv.state.activeId`)) === A && !(await ev(`(window.__clogData || []).some((x) => x.ev === "notice-open")`)));
check("3: \"+2 more\" now", await ev(`document.querySelector("#heldChips .held-more")?.textContent === "+2 more"`), await ev(`document.querySelector("#heldChips .held-more")?.textContent || ""`));

// 3b. Its 3 s end, caught mid-glide for the screenshot (the animations paused halfway).
check("3b: its freshness ends", await waitFor(`(window.__clogData || []).some((x) => x.ev === "notice-fresh-ended" && x.sid === ${JSON.stringify(B.slice(0, 8))})`, 6000));
await midShot("2-fresh-ended", 60);
await sleep(500);
check("3b: it went to its priority place (the need first)", JSON.stringify(await drawn()) === JSON.stringify([P, B]), JSON.stringify(await drawn()));

// 4. One press on Invoice Bot's X: it fades in place, the next comes up, the count follows.
await rec();
const xAt = await ev(`(() => { const r = document.querySelector('#heldChips .held-chip-wrap[data-sid="${B}"] .notice-x').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
await click(xAt.x, xAt.y);
await midShot("3-dismiss", 70);
await sleep(600);
const r4 = await rec();
check("4: one press on the X put it away", !(await drawn()).includes(B) && (await ev(`(window.__clogData || []).some((x) => x.ev === "notice-dismiss" && x.sid === ${JSON.stringify(B.slice(0, 8))})`)), JSON.stringify(await drawn()));
check("4: it faded as a copy (no hard vanish)", r4.some((s) => s.ghosts.some((g) => g.op > 0 && g.op < 1)));
check("4: the count is right after it", await ev(`document.querySelector("#heldChips .held-more")?.textContent === "+1 more"`), await ev(`document.querySelector("#heldChips .held-more")?.textContent || ""`));
check("4: the leaving copies are gone once faded", await ev(`!document.querySelector("#heldChips .held-ghost")`));
// 5. One stack, one cap (Casey, Dec 6, 2:26 PM: [the owner's words, omitted]
// ): attention requests are pills of the same stack.
// Sketch2CNC has a notice AND asks to talk (one pill, the attention words); DeskBot only has a hard
// block (its own pill, ranked with the needs).
const BZ = "33333333-aaaa-4bbb-8ccc-000000000003";
await ev(`(() => {
  const AT = (window.__attn = { items: [], closes: [] });
  const of = window.fetch.bind(window);
  const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
  window.fetch = async (url, init) => {
    const full = String(url), at = full.indexOf("api/");
    const u = at >= 0 ? full.slice(at) : full;
    if (u.split("?")[0] === "api/attention") return json({ on: "on", items: AT.items, due: { urgent: false, routine: false }, now: Date.now() / 1000 });
    if (u === "api/attention/say") return json({ line: "", items: [] });
    if (u === "api/attention/close") {
      const body = JSON.parse(init?.body || "{}");
      AT.closes.push(body);
      AT.items = AT.items.map((x) => (x.id === body.id ? { ...x, done: body.how } : x));
      return json({ ok: true });
    }
    return of(url, init);
  };
  AT.items = [
    { id: "T-1", sid: ${JSON.stringify(P)}, agent: "Sketch2CNC", tier: "routine", headline: "the fixtures payment", said: 1, done: "", status: "said" },
    { id: "T-2", sid: ${JSON.stringify(BZ)}, agent: "DeskBot", tier: "routine", headline: "a permission it needs", hard_block: true, said: 1, done: "", status: "said" },
  ];
  return true;
})()`);
await ev(`__fv.attnLoad().then(() => true)`);
await sleep(700);
const pills = () => ev(`[...document.querySelectorAll("#heldChips .held-chip-wrap")].map((w) => ({ sid: w.dataset.sid, attn: w.dataset.attn || "", text: w.querySelector("strong").textContent, w: Math.round(w.getBoundingClientRect().width), l: Math.round(w.getBoundingClientRect().left) }))`);
let ps = await pills();
check("5: never more than two pills with both kinds present", ps.length === 2, JSON.stringify(ps));
check("5: no separate attention box any more", !(await ev(`document.getElementById("attnChips")`)));
check("5: \"+N more\" counts both kinds (4 sessions: 2 shown, 2 more)", (await ev(`document.querySelector("#heldChips .held-more")?.textContent || ""`)) === "+2 more", await ev(`document.querySelector("#heldChips .held-more")?.textContent || ""`));
await ev(`(document.querySelector("#heldChips .held-more").click(), true)`);
await sleep(500);
ps = await pills();
const sids = ps.map((p) => p.sid);
check("5: expanded: every session once (one pill per session)", ps.length === 4 && new Set(sids).size === 4, JSON.stringify(ps));
const vp = ps.find((p) => p.sid === P);
check("5: Sketch2CNC's one pill has the attention words (they outrank \"has something\")", vp?.attn === "merged" && vp.text === "Sketch2CNC would like to talk", JSON.stringify(vp));
const bz = ps.find((p) => p.sid === BZ);
check("5: DeskBot's attention-only pill says it is blocked", bz?.attn === "only" && /is blocked and needs you$/.test(bz.text), JSON.stringify(bz));
check("5: the needs (attention ones included) above the news", sids.indexOf(OP) > sids.indexOf(P) && sids.indexOf(HB) > sids.indexOf(BZ), JSON.stringify(sids));
check("5: every pill the same full width, aligned", ps.every((p) => Math.abs(p.w - ps[0].w) <= 1 && Math.abs(p.l - ps[0].l) <= 1) && ps[0].w > 393 - 40, JSON.stringify(ps.map((p) => [p.w, p.l])));
await midShot("4-one-stack", 0);
// One press on the merged pill's X: its attention request is closed as dismissed, its notice put away.
await ev(`(document.querySelector('#heldChips .held-chip-wrap[data-sid="${P}"] .notice-x').click(), true)`);
await sleep(600);
check("5: the merged pill's X closes its attention request (dismissed)", await ev(`__attn.closes.some((c) => c.id === "T-1" && c.how === "dismissed")`), JSON.stringify(await ev("__attn.closes")));
check("5: and its notice is gone too (no second pill for it)", !(await pills()).some((p) => p.sid === P), JSON.stringify(await pills()));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
await ev(`(window.__recOn = false, true)`);
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
