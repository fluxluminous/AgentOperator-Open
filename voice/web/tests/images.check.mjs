// Headless check: images an agent's turn made show as thumbnails in that reply's bubble
// (history and live), in fixed boxes (the bubble does not jump when they load), with a
// placeholder for one on an unreachable Mac; a tap opens the full-screen viewer, which zooms
// (wheel and pinch), swipes between the reply's images and closes on a swipe down. Reduce
// Motion turns the zoom animation off. Phone (393x852) and desktop. Mock mode, muted.
// Images in replies must always be visible.
// Needs Chrome and node 22 (global WebSocket); starts the mock server itself.
//   node web/tests/images.check.mjs   (SHOT_DIR=/dir saves images-phone.png and images-desktop.png)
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
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const profile = mkdtempSync(join(tmpdir(), "imgcheck-"));
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  mock.kill();
  chrome.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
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
async function until(expr, ms = 8000) {
  for (let t = 0; t < ms; t += 100) {
    try { if (await ev(expr)) return true; } catch {}
    await sleep(100);
  }
  return false;
}
const touch = (type, points) => cdp("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], i) => ({ x, y, id: i })) });
async function drag(from, to, steps = 8) {
  await touch("touchStart", [from]);
  for (let i = 1; i <= steps; i++) {
    await touch("touchMove", [[from[0] + ((to[0] - from[0]) * i) / steps, from[1] + ((to[1] - from[1]) * i) / steps]]);
    await sleep(16);
  }
  await touch("touchEnd", []);
}

await cdp("Page.enable");
const SID = "11111111-aaaa-4bbb-8ccc-000000000001";
const strip = `document.querySelector('#transcript .msg.assistant:last-of-type .agent-imgs') || [...document.querySelectorAll('#transcript .agent-imgs')].pop()`;

async function load(w, h, mobile) {
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 2, mobile });
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: mobile, maxTouchPoints: mobile ? 5 : 1 });
  await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await until("Boolean(window.__fv && __fv.state.sessions.length)");
  await ev(`(__fv.selectSession(${JSON.stringify(SID)}), true)`);
  await until(`[...document.querySelectorAll('#transcript .agent-imgs')].length > 0`);
}

/** The history bubble's strip: where, how big, what loaded. */
const stripInfo = `(() => { const s = [...document.querySelectorAll('#transcript .agent-imgs')][0]; const b = s.closest('.msg');
  const tiles = [...s.querySelectorAll('.aimg')];
  return { bubbleText: b.dataset.text || '', bubbleH: Math.round(b.getBoundingClientRect().height), n: tiles.length,
    sizes: tiles.map((t) => Math.round(t.getBoundingClientRect().width) + 'x' + Math.round(t.getBoundingClientRect().height)),
    alts: tiles.map((t) => t.querySelector('img')?.alt || null), loaded: tiles.filter((t) => t.classList.contains('loaded')).length,
    failed: tiles.filter((t) => t.classList.contains('failed')).map((t) => t.textContent), assistant: b.classList.contains('assistant'),
    lazy: tiles[0].querySelector('img')?.loading, failSel: tiles.find((t) => t.classList.contains('failed')) ? getComputedStyle(tiles.find((t) => t.classList.contains('failed')).querySelector('.aimg-fail')).userSelect : null }; })()`;
const viewerInfo = `(() => { const v = document.querySelector('.img-viewer'); if (!v) return null; const im = v.querySelector('.iv-img');
  return { name: v.querySelector('.iv-name').textContent, count: v.querySelector('.iv-count').textContent, scale: Number(v.dataset.scale),
    copy: !v.querySelector('.iv-copy').hidden, nat: im.naturalWidth, complete: im.complete, transition: im.style.transition,
    nameSel: getComputedStyle(v.querySelector('.iv-name')).userSelect, rect: (() => { const r = v.getBoundingClientRect(); return [r.width, r.height]; })(),
    vw: innerWidth, vh: innerHeight }; })()`;

for (const [label, w, h, mobile] of [["phone", 393, 852, true], ["desktop", 1280, 800, false]]) {
  await load(w, h, mobile);
  const before = await ev(stripInfo);
  await until(`(() => { const s = [...document.querySelectorAll('#transcript .agent-imgs')][0]; return s.querySelectorAll('.aimg.loaded').length === 3 && s.querySelectorAll('.aimg.failed').length === 1; })()`);
  await sleep(200);
  const after = await ev(stripInfo);
  check(`${label}: thumbnails sit in the reply that made them`, after.assistant && /Here is the plot/.test(after.bubbleText) && after.n === 4, JSON.stringify(after));
  check(`${label}: fixed 96 px boxes, lazy, alt is the file name`, after.sizes.every((s) => s === "96x96") && after.lazy === "lazy"
    && JSON.stringify(after.alts.slice(0, 3)) === JSON.stringify(["plot.png", "screenshot.png", "banner.jpg"]), JSON.stringify(after));
  check(`${label}: the bubble does not jump when they load`, before.bubbleH === after.bubbleH, `${before.bubbleH} -> ${after.bubbleH}`);
  check(`${label}: an image on an unreachable Mac says so, with Retry`, after.failed[0] === "Image on kitchenmac could not be loadedRetry" && after.failSel !== "none", JSON.stringify(after.failed));
  check(`${label}: an image that fails is not an app error`, !/went wrong/.test(await ev(`document.getElementById('toasts').textContent`)));
  if (process.env.SHOT_DIR && label === "phone") {
    const shot = await cdp("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(process.env.SHOT_DIR, "images-phone.png"), Buffer.from(shot.result.data, "base64"));
  }

  // open the viewer on the first image
  await ev(`([...document.querySelectorAll('#transcript .agent-imgs')][0].querySelector('.aimg-open').click(), true)`);
  await until(`(() => { const im = document.querySelector('.img-viewer .iv-img'); return im && im.complete && im.naturalWidth > 0; })()`);
  let v = await ev(viewerInfo);
  check(`${label}: the viewer opens full screen on the full image`, v && v.name === "plot.png" && v.count === "1 of 4" && v.nat === 1200
    && v.rect[0] === v.vw && v.rect[1] === v.vh, JSON.stringify(v));
  check(`${label}: Copy path is there, the name is selectable`, v.copy && v.nameSel !== "none", JSON.stringify(v));
  // zoom: the wheel (desktop) and a pinch (phone)
  if (mobile) {
    const c = [w / 2, h / 2];
    await touch("touchStart", [[c[0] - 40, c[1]], [c[0] + 40, c[1]]]);
    for (let i = 1; i <= 8; i++) {
      await touch("touchMove", [[c[0] - 40 - i * 12, c[1]], [c[0] + 40 + i * 12, c[1]]]);
      await sleep(16);
    }
    await touch("touchEnd", []);
  } else {
    await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: w / 2, y: h / 2, deltaX: 0, deltaY: -300 });
  }
  await sleep(300);
  v = await ev(viewerInfo);
  check(`${label}: zoom changes the scale`, v.scale > 1.5, JSON.stringify(v));
  check(`${label}: zoom animates without Reduce Motion`, mobile || /transform/.test(v.transition), v.transition);
  // back to 1x, then swipe to the next image
  await ev(`(document.querySelector('.img-viewer .iv-close').click(), [...document.querySelectorAll('#transcript .agent-imgs')][0].querySelector('.aimg-open').click(), true)`);
  await sleep(200);
  if (mobile) await drag([w * 0.8, h / 2], [w * 0.2, h / 2]);
  else await ev(`(document.querySelector('.img-viewer .iv-next').click(), true)`);
  await sleep(200);
  v = await ev(viewerInfo);
  check(`${label}: swipe to the next image of the reply`, v?.count === "2 of 4" && v.name === "screenshot.png", JSON.stringify(v));
  // close: swipe down (phone), Escape (desktop)
  if (mobile) await drag([w / 2, h * 0.3], [w / 2, h * 0.75]);
  else await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(200);
  check(`${label}: ${mobile ? "swipe down" : "Escape"} closes it`, (await ev(viewerInfo)) === null);
  // Reduce Motion: the zoom does not animate
  await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await ev(`([...document.querySelectorAll('#transcript .agent-imgs')][0].querySelector('.aimg-open').click(), true)`);
  await sleep(150);
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "+", code: "Equal", windowsVirtualKeyCode: 187 });
  await sleep(100);
  v = await ev(viewerInfo);
  check(`${label}: Reduce Motion: zoom without animation`, v.scale > 1.2 && v.transition === "none", JSON.stringify(v));
  await ev(`(document.querySelector('.img-viewer .iv-close').click(), true)`);
  await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });

  // live: a reply that made 14 images gets them after its turn ends, 12 shown and "and 2 more"
  const tts0 = (await (await fetch(`http://127.0.0.1:${PORT}/mock/tts-log`)).json()).length;
  await ev(`(() => { const i = document.getElementById('typeInput'); i.value = 'show me the frames'; document.getElementById('typeForm').requestSubmit(); return true; })()`);
  const t0 = Date.now();
  const live = await until(`(() => { const s = [...document.querySelectorAll('#transcript .agent-imgs')]; return s.length === 2 && s[1].querySelectorAll('.aimg').length === 12; })()`, 40000);
  console.log(`  (${label}: images arrived after ${Date.now() - t0} ms)`);
  const liveInfo = await ev(`(() => { const s = [...document.querySelectorAll('#transcript .agent-imgs')][1]; const b = s.closest('.msg');
    const msgs = [...document.querySelectorAll('#transcript .msg')]; return { more: s.querySelector('.aimg-more')?.textContent, last: msgs[msgs.length - 1] === b, turn: b.dataset.turnId || null }; })()`);
  check(`${label}: live reply gets its images after the turn ends`, live && liveInfo.last && liveInfo.turn, JSON.stringify(liveInfo));
  check(`${label}: twelve shown and a tappable "and 2 more"`, liveInfo.more === "and 2 more", JSON.stringify(liveInfo));
  await ev(`([...document.querySelectorAll('#transcript .agent-imgs')][1].querySelector('.aimg-more').click(), true)`);
  await sleep(200);
  v = await ev(viewerInfo);
  check(`${label}: "and 2 more" opens the viewer on the 13th`, v?.count === "13 of 14", JSON.stringify(v));
  if (process.env.SHOT_DIR && label === "desktop") {
    await ev(`(document.querySelector('.img-viewer .iv-close').click(), document.querySelector('#transcript .agent-imgs .aimg-open').click(), true)`);
    await until(`(() => { const im = document.querySelector('.img-viewer .iv-img'); return im && im.complete && im.naturalWidth > 0; })()`);
    const shot = await cdp("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(process.env.SHOT_DIR, "images-desktop.png"), Buffer.from(shot.result.data, "base64"));
  }
  await ev(`(document.querySelector('.img-viewer .iv-close')?.click(), true)`);
  const spoken = (await (await fetch(`http://127.0.0.1:${PORT}/mock/tts-log`)).json()).slice(tts0).map((x) => x.text).join(" ");
  check(`${label}: no image is read aloud`, !/\.png|frame-|images/i.test(spoken), spoken.slice(0, 200));

  // after a reload the history still shows them
  await load(w, h, mobile);
  const again = await ev(stripInfo);
  check(`${label}: still there after a reload`, again.n === 4 && /Here is the plot/.test(again.bubbleText), JSON.stringify(again));
}

console.log(fails ? `${fails} FAILED` : "all ok");
cleanup();
process.exit(fails ? 1 : 0);
