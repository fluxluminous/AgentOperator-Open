// Headless check: while a reply is spoken the transcript follows the highlighted sentence,
// holds the owner's place when the owner scrolls away ("Jump to current" shown), returns to the sentence when
// the hold ends (viewfollow.js; the hold is shortened here), and still follows after a scrub
// gesture. Needs Chrome and node 22 (global WebSocket); starts the mock server itself.
//   node web/tests/autoscroll.check.mjs
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync } from "node:fs";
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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "as-"))}`,
  "--mute-audio", "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await sleep(2500);

// Pick the first session, then fill the transcript so it overflows.
await ev(`(document.getElementById('rosterToggle').click(),0)`);
await sleep(500);
await ev(`document.querySelector('#sessionList button.session[data-sid]').click()`);
await sleep(1500);
const send = async (text) => {
  await ev(`(()=>{const i=document.getElementById('typeInput');i.value=${JSON.stringify(text)};document.getElementById('typeForm').requestSubmit();})()`);
};
const probe = `(()=>{const t=document.getElementById('transcript');const m=(t.querySelector('mark.speaking')||t.querySelector('.snt.reading'));
  const b=t.getBoundingClientRect();const r=m&&m.getBoundingClientRect();
  return {top:t.scrollTop,max:t.scrollHeight-t.clientHeight,sp:!!m,vis:!!r&&r.bottom>b.top&&r.top<b.bottom,text:m?m.textContent.slice(0,20):null};})()`;

for (let i = 0; i < 3; i++) { await send("hello two plus two"); await sleep(1500); }
await send("long reply please");
// until the long reply is being spoken (a loaded Mac starts it late), not a fixed wait
for (const t0 = Date.now(); Date.now() - t0 < 30000 && !(await ev(probe)).sp; ) await sleep(100);
await sleep(300);

const run = async (n) => {
  let seen = 0, hidden = 0;
  for (let i = 0; i < n; i++) { await sleep(300); const p = await ev(probe); if (p.sp) { seen++; if (!p.vis) hidden++; } }
  return { seen, hidden };
};
const drag = async (x0, y0, x1, y1) => {
  await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y: y0 }] });
  for (let s = 1; s <= 8; s++) { await cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 + ((x1 - x0) * s) / 8, y: y0 + ((y1 - y0) * s) / 8 }] }); await sleep(16); }
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
};

// 1. Following: the highlighted sentence stays in view while it advances.
let r = await run(20);
const top1 = (await ev(probe)).top;
const arrow = `(()=>{const b=document.getElementById('jumpNow');return !!b&&!b.hidden;})()`;
check("'Jump to current' hidden while following", !(await ev(arrow)));
check("highlight appears while speaking", r.seen > 10, `(${r.seen} samples)`);
check("transcript scrolled while speaking", top1 > 0);
check("highlighted sentence stayed in view", r.hidden === 0, `(${r.hidden} of ${r.seen} hidden)`);

// 2. A sideways drag (scrub) must not break following afterwards.
await drag(40, 300, 370, 302); // about eight sentences ahead: the new phrase is off screen, so we scroll right after touchend
await sleep(500);
const scrubbed = await ev(`document.querySelector('#scrubBadge')!==null`);
await sleep(2500);
r = await run(15);
check("follows after a scrub", r.seen > 3 && r.hidden === 0, `(${r.hidden} of ${r.seen} hidden, scrub badge ${scrubbed})`);

// 2b. A finger resting on or tapping the transcript (touchend every 300 ms) is not "scrolled
// away": our own scrolls right after a touch must not switch following off.
await ev(`window.__tap=setInterval(()=>document.getElementById('transcript').dispatchEvent(new Event('touchend')),300)`);
r = await run(25);
await ev(`clearInterval(window.__tap)`);
check("keeps following while the transcript is touched", r.seen > 5 && r.hidden === 0, `(${r.hidden} of ${r.seen} hidden)`);

// 3. The user scrolls up: the owner's place is held (the default hold is 20 s).
await cdp("Input.synthesizeScrollGesture", { x: 200, y: 300, yDistance: 600, speed: 1500, gestureSourceType: "touch" });
await sleep(500);
const away = (await ev(probe)).top;
await sleep(4000);
const away2 = (await ev(probe)).top;
check("stays put after the user scrolls away", away < top1 && Math.abs(away2 - away) < 40, `(${top1} -> ${away} -> ${away2})`);

check("'Jump to current' shown when scrolled away", await ev(arrow));
await ev(`document.getElementById('jumpNow').click()`);
await sleep(1500);
r = await run(6);
check("'Jump to current' jumps to the spoken sentence and follows again", r.seen > 1 && r.hidden === 0 && !(await ev(arrow)), `(${r.hidden} of ${r.seen} hidden)`);

// 4. The owner's hold ends (shortened to 2.5 s here): back to the spoken sentence, following again.
// (Was "resumes after scrolling back to the bottom": the action is the spoken sentence, not the
// bottom, so now the end of the hold brings the owner back.)
await ev(`(localStorage.setItem('fleetvoice.viewHoldMs', '2500'), true)`);
await cdp("Input.synthesizeScrollGesture", { x: 200, y: 300, yDistance: 600, speed: 1500, gestureSourceType: "touch" });
await sleep(800);
const held = (await ev(probe)).top;
await sleep(1000);
check("held during the hold", Math.abs((await ev(probe)).top - held) < 40 && (await ev(arrow)));
await sleep(1500);
r = await run(12);
check("returns to the spoken sentence when the hold ends, and follows", r.seen > 3 && r.hidden === 0 && !(await ev(arrow)), `(${r.hidden} of ${r.seen} hidden)`);
await ev(`(localStorage.removeItem('fleetvoice.viewHoldMs'), true)`);

// 5. Content grows during a held dictation with no touch (a live transcript line, appended
// bubbles, the view arbiter keeping the bottom), then a reply arrives: the view must follow.
await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
await sleep(2500);
await ev(`(document.getElementById('rosterToggle').click(),0)`);
await sleep(500);
await ev(`document.querySelector('#sessionList button.session[data-sid]').click()`);
await sleep(1500);
for (let i = 0; i < 3; i++) { await send("hello two plus two"); await sleep(1500); }
await sleep(5000);
await ev(`document.getElementById('transcript').dispatchEvent(new Event('touchend'))`); // a recent touch, finger up
for (let i = 1; i <= 12; i++) {
  await ev(`(()=>{const t=document.getElementById('transcript');let p=document.getElementById('partialLine');
    if(!p){p=document.createElement('div');p.id='partialLine';p.className='msg user partial';t.appendChild(p);}
    p.textContent='dictating '.repeat(${i} * 6);__fv.viewApply('content');
    const d=document.createElement('div');d.className='line command';d.textContent='note ${i}';t.insertBefore(d,p);__fv.viewApply('content');})()`);
  await sleep(150);
}
await ev(`document.getElementById('partialLine')?.remove()`);
await send("long reply please");
r = await run(25);
check("follows a reply after content grew during a dictation (no touch)", r.seen > 8 && r.hidden === 0, `(${r.hidden} of ${r.seen} hidden)`);

cleanup();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
