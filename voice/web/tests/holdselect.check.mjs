// Headless check (Casey, Dec 17: a long press on the Flow button ): the mode
// button, the menu its hold opens and every other hold control compute user-select: none and carry
// -webkit-touch-callout: none (holdselect.js, styles.css .hold-ctl); a hold clears a selection left
// behind it; a reply's text and the agent's name stay selectable. Phone size, mock server.
// Needs Chrome and node 22.
//   node web/tests/holdselect.check.mjs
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
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const profile = checkTemp("holdselect");
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--window-size=393,852", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); try { rmSync(profile, { recursive: true, force: true }); } catch {} };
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

// Is el matched by a stylesheet rule that sets -webkit-touch-callout: none? (Chrome does not compute
// the property, iOS-only, so the rule itself is read.)
const CALLOUT = `(async (el) => { const t = (await (await fetch("styles.css")).text()).replace(/\\/\\*[\\s\\S]*?\\*\\//g, "");
  return [...t.matchAll(/([^{}]+)\\{([^{}]*)\\}/g)].some(([, sel, decl]) => /-webkit-touch-callout:\\s*none/.test(decl) && (() => { try { return el.matches(sel.trim()); } catch { return false; } })()); })`;
const noSel = (sel) => ev(`(async () => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return "missing"; const cs = getComputedStyle(el); return (cs.userSelect === "none" || cs.webkitUserSelect === "none") && (await ${CALLOUT}(el)) ? "ok" : cs.userSelect + " callout:" + (await ${CALLOUT}(el)); })()`);

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
await sleep(2500);
await ev(`(document.querySelector("#sessionList .session:not(.disabled)")?.click(), true)`);
await sleep(1500);

for (const [name, sel] of [["mode button (Flow / bolt)", "#rapidFireBtn"], ["mode button's icon", "#rapidFireBtn svg"], ["talk button", "#micBtn"], ["mute button", "#muteBtn"],
  ["next button", "#transport .tp-next"], ["next agent button", "#transport .tp-agent"], ["speed button", "#transport .tp-speed"], ["round menu", "#roundPickSheet .sheet-card"],
  ["round menu buttons", "#roundPickAll"], ["sidebar row", "#sessionList .session"], ["reply play button", "#transcript .replay-btn"]]) {
  check(`${name}: user-select none and no callout`, (await noSel(sel)) === "ok", await noSel(sel));
}
// The menu the hold opens: its rows too, and a selection left by the press is cleared.
await ev(`(() => { const r = document.createRange(); r.selectNodeContents(document.querySelector("#statusText")); getSelection().removeAllRanges(); getSelection().addRange(r); return true; })()`);
const bolt = await ev(`(() => { const b = document.getElementById("rapidFireBtn").getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: bolt.x, y: bolt.y, button: "left", clickCount: 1 });
await sleep(1600);
check("during the hold the page is unselectable", await ev(`document.body.classList.contains("hold-pressing")`));
await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: bolt.x, y: bolt.y, button: "left", clickCount: 1 });
await sleep(400);
const opened = await ev(`!document.getElementById("roundPickSheet").hidden ? "round" : document.getElementById("loopsSheet") ? "loops" : ""`);
check("the hold opened the bolt's menu", Boolean(opened), opened);
check("the selection is cleared when the menu opens", await ev(`getSelection().isCollapsed || !getSelection().rangeCount`));
if (opened === "round") check("round menu row: not selectable", (await noSel("#roundPickList .round-pick-row")) === "ok", await noSel("#roundPickList .round-pick-row"));
if (opened === "loops") check("loops menu frame: not selectable", (await noSel("#loopsSheet")) === "ok", await noSel("#loopsSheet"));
check("press over: the page selects again", !(await ev(`document.body.classList.contains("hold-pressing")`)));
// Content stays selectable: a reply's text, the agent's name at the top.
check("a reply's text is selectable", await ev(`(() => { const p = document.querySelector("#transcript .msg.assistant .body, #transcript .msg.assistant p, #transcript .msg.assistant"); return p ? getComputedStyle(p).userSelect !== "none" : "no reply"; })()`) === true);
check("the agent's name at the top is selectable", await ev(`getComputedStyle(document.getElementById("activeName")).userSelect !== "none"`));

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
