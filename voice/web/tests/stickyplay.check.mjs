// Headless check: a long reply's play button stays in reach while you scroll through it.
// The button lives at the BOTTOM of the bubble's own right strip (notice chips at
// the top kept covering it there). It rests in the bubble's bottom right corner; while a bubble
// runs past the transcript's bottom edge its button rides just above that edge (only that
// one), stops at the bubble's top, never covers text, the time or a thumbnail, and pinning
// never changes layout or scroll position. While a reply plays, the playing reply keeps its
// own (stop-faced) button in reach and Stop / Next in the transport bar under the transcript
// work. Short, image, routine and unheard bubbles; phone, 320 px, keyboard up, desktop; a
// notice chip never covers it. Real taps (CDP touch input). Needs Chrome and node 22.
//   node web/tests/stickyplay.check.mjs        (SHOTS=/some/dir saves phone screenshots)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
const profile = mkdtempSync(join(tmpdir(), "sp-"));
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  for (let i = 0; i < 20; i++) { try { rmSync(profile, { recursive: true, force: true }); break; } catch {} }
};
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
const frames = (n = 2) => ev(`new Promise((r) => { let k = ${n}; const f = () => (--k ? requestAnimationFrame(f) : r(true)); requestAnimationFrame(f); })`);
/** A real finger tap at a point (no scrolling first: the point is where the owner sees the button). */
const tapAt = async (p) => {
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y }] });
  await sleep(60);
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(300);
};
const shot = async (name) => {
  if (!process.env.SHOTS) return;
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(process.env.SHOTS, `${name}.png`), Buffer.from(s.result.data, "base64"));
};

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await sleep(2500);
for (let i = 0; i < 40 && !(await ev(`typeof __fv !== "undefined"`)); i++) await sleep(250); // a busy machine loads slower
const ATLAS = "55555555-aaaa-4bbb-8ccc-000000000005";
await ev(`(__fv.selectSession(${JSON.stringify(ATLAS)}), true)`);
await sleep(1500);

// A short reply, a very long one (with a code block, so its copy button is in play), a short
// one after it (so "next" exists), and enough below to scroll the long one's bottom up.
const para = (i) => `Paragraph ${i} of the long report. The scan finished for the morning batch and every map checked out. ` +
  `Nothing was skipped, the counts match the catalogue, and the next scan is queued for tonight at the usual time.`;
const LONG = Array.from({ length: 28 }, (_, i) => para(i + 1)).join("\n\n").replace("Paragraph 6 of", "Run this:\n\n```bash\nfleet export --all --since yesterday\n```\n\nParagraph 6 of");
await ev(`(() => {
  const add = (id, text) => { const m = __fv.addMessage("assistant", text, Date.now()); m.id = id; return m; };
  for (let i = 0; i < 6; i++) { __fv.addMessage("user", "earlier " + i, Date.now()); add("spEarly" + i, "Earlier reply " + i + " to leave room above."); }
  add("spShort", "Short reply, one line.");
  __fv.addMessage("user", "Send the long report", Date.now());
  add("spLong", ${JSON.stringify(LONG)});
  add("spAfter", "And a short one after it. " + "It has a few sentences so it is still playing when we look. ".repeat(6));
  for (let i = 0; i < 6; i++) { __fv.addMessage("user", "filler " + i, Date.now()); add("spFill" + i, "Filler reply " + i + " to leave room below."); }
  __fv.addMessage("assistant", "Here is the chart.", Date.now(), [{ path: "/tmp/chart.png" }, { path: "/tmp/table.png" }]).id = "spImg";
  __fv.addMessage("assistant", "The nightly routine finished.", Date.now(), null, { origin: "routine" }).id = "spRoutine";
  __fv.addMessage("assistant", "Ok.", Date.now()).id = "spTiny";
  __fv.refreshUnread("test");
  return true; })()`);
await sleep(400);

// Geometry helpers, all in viewport px.
const GEO = `(() => {
  const t = document.getElementById("transcript"), tb = t.getBoundingClientRect(), cs = getComputedStyle(t);
  const R = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, w: r.width, h: r.height }; };
  const btn = (id) => document.querySelector("#" + id + " > .replay-rail > .replay-btn");
  // Where a button sits at rest above its bubble's bottom (border + its bottom margin).
  const restInset = (b) => { const m = getComputedStyle(b.closest(".msg")), c = getComputedStyle(b); return parseFloat(m.borderBottomWidth) + parseFloat(c.marginBottom); };
  // The right edge of a bubble's text (the play strip is its right padding).
  const textRight = (e) => { const r = e.getBoundingClientRect(), m = getComputedStyle(e); return r.right - parseFloat(m.borderRightWidth) - parseFloat(m.paddingRight); };
  const hit = (e) => { if (!e) return false; const r = e.getBoundingClientRect(); const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!h && (h === e || e.contains(h)); };
  const ctl = document.getElementById("transport");
  const sc = { side: !!document.querySelector("#speakCtl, .speak-ctl"), bar: ctl && !ctl.hidden ? R(ctl) : null };
  for (const k of ["stop", "next"]) { const e = ctl && ctl.querySelector(".tp-" + k); sc[k] = e && !e.disabled && !ctl.hidden ? { ...R(e), hit: hit(e) } : null; }
  // pinned: a button on screen that is not at its bubble's bottom (off screen, a bubble below the
  // view keeps its button parked at its top, as sticky does; nobody sees that one)
  const pinned = [...t.querySelectorAll(".msg.assistant > .replay-rail > .replay-btn")].filter((b) => { const r = b.getBoundingClientRect();
    return r.bottom > tb.top && r.top < tb.bottom && Math.abs(b.closest(".msg").getBoundingClientRect().bottom - r.bottom - restInset(b)) > 0.5; }).map((b) => b.closest(".msg").id);
  // every small bubble: its button at rest, beside the text, clear of the time and thumbnails
  const small = {};
  for (const id of ["spShort", "spImg", "spRoutine", "spTiny"]) { const m = document.getElementById(id), b = btn(id);
    small[id] = { msg: R(m), btn: R(b), text: textRight(m), inset: restInset(b), unheard: m.classList.contains("unheard"),
      parts: [...m.querySelectorAll(":scope > .ts, :scope > .att-strip img, :scope > .src-tag, :scope > .who")].map(R) }; }
  const L = document.getElementById("spLong"), copy = L.querySelector(".code-copy"), jump = document.getElementById("jumpNow");
  const chips = [...document.querySelectorAll(".held-chip-wrap")].map(R);
  return { box: { top: tb.top, bottom: tb.bottom, left: tb.left, right: tb.right, textRight: tb.right - parseFloat(cs.paddingRight) },
    head: R(document.querySelector(".topbar") || document.querySelector("header")), controls: R(document.querySelector(".controls")),
    scrollTop: t.scrollTop, scrollHeight: t.scrollHeight, longOffset: L.offsetTop, small, chips,
    jump: jump && !jump.hidden ? R(jump) : null, longText: textRight(L), longInset: restInset(btn("spLong")),
    long: R(L), longBtn: { ...R(btn("spLong")), hit: hit(btn("spLong")) },
    copy: R(copy), pinned, sc, playing: [...t.querySelectorAll(".msg.playing")].map((m) => m.id), active: __fv.queue.isActive || !!__fv.state.replay,
    hint: !!document.querySelector(".read-hint"), readMode: !!__fv.state.readMode };
})()`;
const inside = (r, g) => r && r.top >= g.box.top - 0.5 && r.bottom <= g.box.bottom + 0.5 && r.left >= g.box.left && r.right <= g.box.right;
const clear = (a, b) => !a || !b || a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
// pinned at the bottom: 6 px above the transcript's bottom edge, clear of everything below it
const PIN = 6;
const atFoot = (g) => Math.abs(g.longBtn.bottom - (g.box.bottom - PIN)) < 1;
const clearBelow = (g) => clear(g.longBtn, g.jump) && clear(g.longBtn, g.sc.bar) && (!g.controls || g.longBtn.bottom <= g.controls.top);
const beside = (g) => g.longBtn.left >= g.longText && g.longBtn.right <= g.long.right;
/** Put frac (0..1) of the long bubble's height at the transcript's BOTTOM edge (0 = its top at
 *  the bottom, 1 = its bottom there), as the owner's own scroll (a finger down while it moves), so
 *  playback's follow lets it stand. */
const scrollLong = async (frac, px = 0) => {
  await ev(`(() => { const t = document.getElementById("transcript"), L = document.getElementById("spLong");
    t.dispatchEvent(new Event("touchstart")); t.scrollTop = L.offsetTop - t.offsetTop + L.offsetHeight * ${frac} + ${px} - t.clientHeight; return true; })()`);
  await frames(3);
  await ev(`(document.getElementById("transcript").dispatchEvent(new Event("touchend")), true)`);
  await frames(2);
  return ev(GEO);
};
const smallOk = (g, id) => { const s = g.small[id];
  return s.inset >= 4 && Math.abs(s.msg.bottom - s.btn.bottom - s.inset) < 0.5 && s.btn.top >= s.msg.top && s.btn.left >= s.text && s.btn.right <= s.msg.right
    && s.parts.every((p) => clear(p, s.btn)); };

// 1. Short bubbles (one line, tiny, thumbnails, routine tag, unheard outline): the button rests
// in the bottom right corner, beside the text, clear of the time, tag and thumbnails.
await ev(`(() => { const t = document.getElementById("transcript"); t.scrollTop = t.scrollHeight; return true; })()`);
await frames(3);
let g = await ev(GEO);
await shot("idle-short");
for (const id of ["spShort", "spImg", "spRoutine", "spTiny"]) check(`${id}: button at rest in the bottom right corner, clear of text, time, tag, thumbnails`, smallOk(g, id), JSON.stringify(g.small[id]));
check("an unheard bubble among them (outline kept)", Object.values(g.small).some((s) => s.unheard));
const bare = await ev(`(() => { const m = document.getElementById("spShort"), b = m.querySelector(":scope > .replay-rail"); const h1 = m.getBoundingClientRect().height;
  b.remove(); const h0 = m.getBoundingClientRect().height; m.prepend(b); return { h0, h1 }; })()`);
check("short bubble keeps its height with the button", Math.abs(bare.h0 - bare.h1) < 0.5, JSON.stringify(bare));
check("tiny bubble is tall enough for its button", g.small.spTiny.msg.h >= g.small.spTiny.btn.h + 12, JSON.stringify(g.small.spTiny));
check("nothing pinned with every bubble's bottom in view", g.pinned.length === 0, JSON.stringify(g.pinned));
check("button carries no text (nothing spoken)", (await ev(`document.querySelector("#spLong").dataset.text.includes("Read this")`)) === false);
const longH = g.long.h, sh = g.scrollHeight;

// 2. Scrolled to the middle of the long reply: its play button rides just above the
// transcript's bottom edge, tappable, beside the text, above the transport bar and Jump.
g = await scrollLong(0.5);
await shot("idle-middle");
check("middle: long reply spans both edges", g.long.top < g.box.top && g.long.bottom > g.box.bottom, JSON.stringify(g.long));
check("middle: play button in the viewport, at its foot", inside(g.longBtn, g) && atFoot(g), JSON.stringify({ btn: g.longBtn, box: g.box }));
check("middle: play button is the topmost thing at its spot (tappable)", g.longBtn.hit);
check("middle: play button beside the text, not over it", beside(g), JSON.stringify({ btn: g.longBtn.left, text: g.longText }));
check("middle: clear of Jump to current, the transport bar and the composer", clearBelow(g), JSON.stringify({ jump: g.jump, bar: g.sc.bar, controls: g.controls?.top }));
check("middle: only the long reply's button is pinned", g.pinned.length === 1 && g.pinned[0] === "spLong", JSON.stringify(g.pinned));

// 3. Near the top of the long reply (its first lines on screen, its bottom far below): still there.
g = await scrollLong(0.03);
await shot("idle-top");
check("top: play button in the viewport, at its foot", inside(g.longBtn, g) && g.longBtn.hit && atFoot(g), JSON.stringify(g.longBtn));
check("top: button stays within the bubble", g.longBtn.top >= g.long.top - 0.5, JSON.stringify({ btn: g.longBtn.top, msg: g.long.top }));
g = await scrollLong(0, 20);
check("its top barely in view: the button stops at the bubble's top, inside it", Math.abs(g.longBtn.top - g.long.top - 7) < 1 && g.longBtn.bottom > g.box.bottom, JSON.stringify({ btn: g.longBtn, msg: g.long.top, box: g.box.bottom }));
// its bottom in view: it rests in the bottom right corner
g = await scrollLong(1, 80);
check("bottom in view: rests in the bubble's bottom right corner", !g.pinned.includes("spLong") && Math.abs(g.long.bottom - g.longBtn.bottom - g.longInset) < 0.5 && beside(g), JSON.stringify({ btn: g.longBtn, msg: g.long }));

// 4. The copy button inside the code block is never covered: scroll its block to the bottom edge.
await ev(`(() => { const t = document.getElementById("transcript"), c = document.querySelector("#spLong .code-copy");
  t.scrollTop += c.getBoundingClientRect().bottom - t.getBoundingClientRect().bottom + 4; return true; })()`);
await frames(3);
g = await ev(GEO);
check("copy button and pinned play button do not overlap", clear(g.copy, g.longBtn) && g.longBtn.hit, JSON.stringify({ copy: g.copy, btn: g.longBtn }));
check("copy button still tappable", await ev(`(() => { const c = document.querySelector("#spLong .code-copy"), r = c.getBoundingClientRect(); const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return h === c || c.contains(h); })()`));

// 5. No layout shift or scroll jump as it pins: step across the pin point a few px at a time.
const steps = await ev(`(async () => { const t = document.getElementById("transcript"), L = document.getElementById("spLong"), out = [];
  const base = L.offsetTop - t.offsetTop + L.offsetHeight - t.clientHeight - 30;
  for (let d = 0; d <= 60; d += 3) { t.scrollTop = base + d; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    out.push({ want: base + d, got: t.scrollTop, off: L.offsetTop, h: L.getBoundingClientRect().height, sh: t.scrollHeight }); }
  return out; })()`);
check("scrollTop lands exactly where set while pinning", steps.every((s) => Math.abs(s.got - s.want) < 1), JSON.stringify(steps.filter((s) => Math.abs(s.got - s.want) >= 1)));
check("no layout change while pinning (offset, height, scroll height)", steps.every((s) => s.off === steps[0].off && s.h === longH && s.sh === sh), JSON.stringify({ first: steps[0], longH, sh }));

// 6. A notice chip from another session (they pop up at the top) never covers it.
await ev(`(__fv.otherSessionReply({ sid: "44444444-aaaa-4bbb-8ccc-000000000004", turn_id: "sp-chip", index: 0, text: "A reply from another session." }), true)`);
await sleep(400);
g = await scrollLong(0.5);
await shot("chip-middle");
check("chip shown", g.chips.length >= 1, JSON.stringify(g.chips));
check("chip: play button in view, tappable, clear of every chip", inside(g.longBtn, g) && g.longBtn.hit && g.chips.every((c) => clear(c, g.longBtn)) && atFoot(g), JSON.stringify({ btn: g.longBtn, chips: g.chips }));

// 7. Tap the pinned play button (middle): it plays that reply, like the original, and is not a
// message tap (no read hint, no read mode).
await ev(`(() => { window.__reached = []; const t = document.getElementById("transcript");
  for (const k of ["click"]) t.addEventListener(k, (e) => { if (e.target.closest(".replay-btn")) __reached.push(k); }); return true; })()`);
g = await scrollLong(0.5);
await tapAt({ x: g.longBtn.left + g.longBtn.w / 2, y: g.longBtn.top + g.longBtn.h / 2 });
await sleep(1200);
g = await ev(GEO);
await shot("playing");
check("pinned play tap plays that reply", g.active && g.playing.includes("spLong"), JSON.stringify({ active: g.active, playing: g.playing }));
check("pinned play tap is not a message tap", !g.hint && !g.readMode && (await ev(`__reached.length`)) === 0, JSON.stringify({ hint: g.hint, readMode: g.readMode, reached: await ev(`__reached`) }));
check("playing: its button shows the stop face", await ev(`getComputedStyle(document.querySelector("#spLong .replay-btn .i-stop")).display !== "none"`));

// 8. While it plays: its own button (a stop face) stays in reach at the middle and the top;
// no controls beside the bubbles; Stop and Next sit in the transport bar, below the transcript.
const barOk = (g) => ["stop", "next"].every((k) => g.sc[k] && g.sc[k].hit && g.sc[k].top >= g.box.bottom);
for (const [name, frac] of [["middle", 0.5], ["top", 0.03]]) {
  g = await scrollLong(frac);
  await sleep(150);
  g = await ev(GEO);
  if (name === "middle") await shot("playing-middle");
  check(`playing, ${name}: its own button in view and tappable, clear of the bar`, g.active && inside(g.longBtn, g) && g.longBtn.hit && clearBelow(g), JSON.stringify(g.longBtn));
  check(`playing, ${name}: nothing beside the bubbles, Stop and Next in the bar below`, !g.sc.side && barOk(g), JSON.stringify(g.sc));
}
await tapAt({ x: g.sc.next.left + g.sc.next.w / 2, y: g.sc.next.top + g.sc.next.h / 2 });
await sleep(600);
g = await ev(GEO);
check("next tap moves on to the following reply", g.active && !g.playing.includes("spLong") && g.playing.length === 1, JSON.stringify(g.playing));
check("next tap is not a message tap", !g.hint && !g.readMode);
await tapAt({ x: g.sc.stop.left + g.sc.stop.w / 2, y: g.sc.stop.top + g.sc.stop.h / 2 });
await sleep(400);
g = await ev(GEO);
check("stop tap stops playback", !g.active && g.playing.length === 0 && !g.sc.stop, JSON.stringify({ active: g.active, playing: g.playing }));

// 9. Back to idle: the long reply's button pins again where the owner is.
g = await scrollLong(0.5);
check("idle again: play button pinned and tappable", inside(g.longBtn, g) && g.longBtn.hit && g.pinned.length === 1 && atFoot(g), JSON.stringify(g.pinned));

// 10. Other sizes: 393x852, 320 px wide, keyboard up (the page sized to the visual viewport,
// stood in for by a short window with the text field focused), desktop.
for (const [name, w, h, mobile, kb] of [["393", 393, 852, true, false], ["320", 320, 640, true, false], ["keyboard", 393, 471, true, true], ["desktop", 1280, 800, false, false]]) {
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, mobile });
  await sleep(500);
  if (kb) await ev(`(document.querySelector("#textInput, textarea, input[type=text]")?.focus(), true)`);
  await sleep(200);
  g = await scrollLong(0.6);
  await shot(`${name}-middle`);
  check(`${name}: play button pinned at the foot, beside the text, tappable, clear below`, inside(g.longBtn, g) && atFoot(g) && g.longBtn.hit && beside(g) && clearBelow(g) && g.pinned.length === 1, JSON.stringify({ btn: g.longBtn, box: g.box, textRight: g.longText, pinned: g.pinned, jump: g.jump }));
  await ev(`(() => { const t = document.getElementById("transcript"); t.scrollTop = t.scrollHeight; return true; })()`);
  await frames(3);
  g = await ev(GEO);
  await shot(`${name}-short`);
  for (const id of ["spShort", "spImg", "spRoutine", "spTiny"]) check(`${name}: ${id} at rest bottom right, clear`, smallOk(g, id), JSON.stringify(g.small[id]));
  if (kb) await ev(`(document.activeElement?.blur(), true)`);
}

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
