// Headless check (I10): with the on-screen keyboard up (a visual viewport shorter than the
// window, as iOS reports it), the header stays on screen, the transcript shrinks and keeps its
// latest message in view, and the text field sits just above the keyboard line. When the
// keyboard goes, the layout is exactly as before. A desktop window is never touched.
// Chrome cannot raise a real keyboard, so the page's visualViewport is a stand-in whose height
// the check sets, the way iOS does (the layout viewport keeps its height, the visual viewport and innerHeight shrink).
//   node web/tests/keyboard.check.mjs        (SHOTS=/some/dir saves screenshots)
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
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("kb")}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=402,874", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
const shot = async (name) => {
  if (!process.env.SHOTS) return;
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(process.env.SHOTS, `${name}.png`), Buffer.from(s.result.data, "base64"));
};

await cdp("Page.enable");
// A stand-in visualViewport the check can shrink, as the iOS shell does.
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
  const real = window.visualViewport;
  const fake = new EventTarget();
  fake.__h = null; fake.__top = 0;
  Object.defineProperties(fake, {
    height: { get: () => fake.__h ?? document.documentElement.clientHeight }, width: { get: () => innerWidth },
    offsetTop: { get: () => fake.__top }, offsetLeft: { get: () => 0 }, pageTop: { get: () => fake.__top + scrollY },
    scale: { get: () => 1 },
  });
  // WKWebView reports innerHeight shrunk to the visual viewport too (seen in the iOS shell).
  const ih = Object.getOwnPropertyDescriptor(window, 'innerHeight') || Object.getOwnPropertyDescriptor(Window.prototype, 'innerHeight');
  Object.defineProperty(window, 'innerHeight', { get: () => fake.__h ?? ih.get.call(window), configurable: true });
  window.__kb = (h, top = 0) => { fake.__h = h; fake.__top = top; fake.dispatchEvent(new Event('resize')); };
  Object.defineProperty(window, 'visualViewport', { get: () => fake, configurable: true });
})();` });

const geo = `(() => {
  const r = (s) => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), h: Math.round(b.height) }; };
  const t = document.getElementById('transcript');
  const last = [...t.querySelectorAll('.msg')].pop();
  const lr = last && last.getBoundingClientRect(), tr = t.getBoundingClientRect();
  return { header: r('.topbar'), input: r('#typeInput'), transcript: r('#transcript'), mic: r('#micBtn'),
    lastInView: !!last && lr.bottom <= tr.bottom + 1 && lr.bottom > tr.top, kb: document.documentElement.classList.contains('kb-open'),
    bodyH: Math.round(document.body.getBoundingClientRect().height), scrollY };
})()`;

// The dictionary pop-up (V-166, Casey 2026-12-12 [the owner's words, omitted]): it sits just above
// the message row, its bottom edge above the field, covering neither the field, + nor Send, and
// inside the visible screen (above the keyboard line when one is up).
async function offerAt(label, visibleH) {
  await ev(`(__fv.offerDictWord({ dictated: "ask CalmSpot to check the logs", overwrites: [] }, "ask DeskBot to check the logs"), true)`);
  await sleep(150);
  const g = await ev(`(() => { const b = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
    return { pop: b(document.querySelector('.dict-offer')), field: b(document.getElementById('typeInput')), send: b(document.querySelector('#typeForm button[type=submit]')),
      plus: b(document.getElementById('attachBtn')), header: b(document.querySelector('.topbar')), w: innerWidth }; })()`);
  await shot(`${label}-dict-offer`);
  const p = g.pop;
  const clear = (o) => !o || p.bottom <= o.top || p.top >= o.bottom || p.right <= o.left || p.left >= o.right;
  check(`${label}: dictionary pop-up shown`, !!p, JSON.stringify(g));
  if (!p) return;
  check(`${label}: pop-up bottom edge just above the field`, p.bottom <= g.field.top && g.field.top - p.bottom <= 24, JSON.stringify({ pop: p, field: g.field }));
  check(`${label}: pop-up covers neither the field, + nor Send`, clear(g.field) && clear(g.send) && clear(g.plus), JSON.stringify(g));
  check(`${label}: pop-up inside the visible screen, under the header`, p.top >= g.header.bottom && p.bottom <= visibleH && p.left >= 0 && p.right <= g.w, JSON.stringify(p));
  await ev(`(document.querySelector('.dict-offer-yes') && document.querySelector('.dict-offer').remove(), true)`);
}

async function run(label, metrics) {
  await cdp("Emulation.setDeviceMetricsOverride", metrics);
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await sleep(2500);
  await ev(`(__fv.selectSession("55555555-aaaa-4bbb-8ccc-000000000005"), true)`);
  await sleep(1500);
  // enough conversation to scroll
  await ev(`(() => { const s = __fv.state.stream; for (let k = 0; k < 6; k++) { const t = 'Reply number ' + k + '. ' + 'A sentence that takes room on a phone screen. '.repeat(4); s.onEvent({ type: 'turn_start', turn_id: 'k' + k }); s.onEvent({ type: 'delta', turn_id: 'k' + k, text: t }); s.onEvent({ type: 'turn_end', turn_id: 'k' + k, text: t }); } return true; })()`);
  await sleep(800);
  await ev("document.getElementById('transcript').scrollTop = 1e9; document.getElementById('typeInput').focus(); true");
  await sleep(200);
  const before = await ev(geo);
  await shot(`${label}-kb-closed`);
  return before;
}

// Phone (402 x 874, iPhone 17): keyboard plus its bar leave a 471 px visual viewport.
const phone = { width: 402, height: 874, deviceScaleFactor: 2, mobile: true };
const before = await run("phone", phone);
check("phone: nothing changes with no keyboard", !before.kb && before.bodyH === 874, JSON.stringify(before));
const VV = 471;
await ev(`(window.__kb(${VV}), true)`);
await sleep(300);
const up = await ev(geo);
await shot("phone-kb-open");
check("phone: page marked keyboard-open and sized to the visual viewport", up.kb && up.bodyH === VV, `body ${up.bodyH}`);
check("phone: header stays at the top", up.header.top === 0 && up.header.bottom < 140, JSON.stringify(up.header));
check("phone: text field sits just above the keyboard line", up.input.bottom <= VV && up.input.bottom >= VV - 40, JSON.stringify(up.input));
check("phone: transcript keeps real room (over 200 px)", up.transcript.h > 200, JSON.stringify(up.transcript));
check("phone: the latest message is in view", up.lastInView);
await offerAt("phone keyboard up", VV);
// iOS may still scroll the page up under the keyboard: the page puts itself back.
await ev("window.scrollTo(0, 120); true");
await ev(`(window.__kb(${VV}, 120), true)`);
await sleep(200);
const back = await ev(geo);
check("phone: a scrolled-up page is put back at the top", back.scrollY === 0 && back.header.top === 0, `scrollY ${back.scrollY}`);
await ev(`(window.__kb(null), true)`);
await sleep(300);
const down = await ev(geo);
await shot("phone-kb-closed-again");
check("phone: keyboard gone, layout as before", !down.kb && down.bodyH === 874 && down.input.bottom === before.input.bottom && down.mic.top === before.mic.top,
  JSON.stringify({ before: before.input, after: down.input }));
check("phone: still at the latest message", down.lastInView);
await offerAt("phone no keyboard", 874);

// Landscape phone (874 x 402): the keyboard leaves about 200 px.
await run("landscape", { width: 874, height: 402, deviceScaleFactor: 2, mobile: true, screenOrientation: { type: "landscapePrimary", angle: 90 } });
await ev(`(window.__kb(200), true)`);
await sleep(300);
await offerAt("landscape keyboard up", 200);
await ev(`(window.__kb(null), true)`);
await sleep(300);

// Desktop (1280 x 800): never fitted; a small gap (a URL bar) is not a keyboard either.
const desk = await run("desktop", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
await ev(`(window.__kb(760), true)`);
await sleep(200);
const deskAfter = await ev(geo);
check("desktop: a small gap changes nothing", !deskAfter.kb && deskAfter.bodyH === 800 && deskAfter.input.bottom === desk.input.bottom, JSON.stringify(deskAfter.input));
await offerAt("desktop", 800);

console.log(fails ? `${fails} FAILED` : "ALL PASS");
cleanup();
process.exit(fails ? 1 : 0);
