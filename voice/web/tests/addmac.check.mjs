// Headless check: the Add a Mac sheet (addmac.js) against the mock server's scripted add. An
// unpaired device is told to pair and nothing is sent; a paired device names a Mac, sees a live
// installation refused, a dry run go through, then a real add that asks for the password once
// (a wrong one is said plainly, the field is cleared), runs, asks how to sign in to Claude, shows
// the sign-in link, takes the code and ends with the Mac in the fleet. The password and code
// never stay on the page. Text is selectable; nothing scrolls sideways at phone width.
// Needs Chrome and node 22.
//   node web/tests/addmac.check.mjs            (SHOTS=/dir saves PNGs per state and size)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome } from "./harness.mjs";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const SHOTS = process.env.SHOTS || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${extra}`);
  if (!ok) fails++;
};

const profile = mkdtempSync(join(tmpdir(), "am-"));
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--window-size=1280,900", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
async function shot(name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(s.result.data, "base64"));
}
async function tap(sel) {
  await ev(`document.querySelector(${JSON.stringify(sel)}).scrollIntoView({ block: "center" })`);
  const r = await ev(`(() => { const b = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: r.x, y: r.y, button: "left", clickCount: 1 });
}
const text = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)})?.textContent ?? null)`);
const exists = (sel) => ev(`!!document.querySelector(${JSON.stringify(sel)})`);
const type = (sel, t) => ev(`(() => { const i = document.querySelector(${JSON.stringify(sel)}); i.focus(); i.value = ${JSON.stringify(t)}; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
const answers = async () => (await fetch(`http://127.0.0.1:${PORT}/mock/addmac`)).json();
const WATCH = `(() => { window.__sent = []; const real = window.fetch.bind(window);
  window.fetch = (u, init = {}) => { if (/api\\/macs/.test(String(u))) window.__sent.push({ url: String(u), headers: init.headers || {} }); return real(u, init); }; return true; })()`;
const noSideways = () => ev(`document.documentElement.scrollWidth <= innerWidth + 1 && [...document.querySelectorAll('#addMacSheet .sheet-card, #addMacSheet .sheet-card *')].every(n => n.getBoundingClientRect().right <= innerWidth + 1 || getComputedStyle(n).overflowX !== 'visible' || n.closest('pre'))`);

async function load(paired) {
  await cdp("Page.navigate", { url: `http://127.0.0.1:${PORT}/?mock=1&quiet=1` });
  await sleep(2500);
  await ev(paired ? `(localStorage.setItem("agentoperator.deviceToken", "tok-secret-123"), localStorage.setItem("agentoperator.pairedDevice", JSON.stringify({ id: "d1", name: "iPhone" })), true)`
    : `(localStorage.removeItem("agentoperator.deviceToken"), localStorage.removeItem("agentoperator.pairedDevice"), true)`);
  await ev(`(localStorage.removeItem("agentoperator.pairing"), true)`);
  await ev(WATCH);
}
async function openSheet(mobile) {
  if (mobile && !(await ev("document.body.classList.contains('roster-open')"))) {
    await ev("(document.getElementById('rosterToggle').click(), true)");
    await sleep(500);
  }
  await tap("#addMacBtn");
  await sleep(900);
}
async function settle(want, ms = 6000) {
  for (let t = 0; t < ms; t += 200) {
    if (await ev(`!!document.querySelector(${JSON.stringify(want)})`)) return true;
    await sleep(200);
  }
  return false;
}

await cdp("Page.enable");
for (const [w, h, mobile] of [[393, 852, true], [1280, 800, false]]) {
  const tag = `${w}x${h}`;
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: mobile ? 3 : 1, mobile });

  // ---- unpaired
  await load(false);
  if (mobile) { await ev("(document.getElementById('rosterToggle').click(), true)"); await sleep(500); }
  const row = await ev(`(() => { const a = document.getElementById('newAgentBtn').getBoundingClientRect(), b = document.getElementById('addMacBtn').getBoundingClientRect();
    return { same: Math.abs(a.top - b.top) < 4, inside: b.right <= innerWidth, text: document.getElementById('addMacBtn').textContent }; })()`);
  check(`${tag} Add a Mac sits beside New agent`, row.same && row.inside && row.text === "Add a Mac", JSON.stringify(row));
  await shot(`${tag}-drawer`);
  await openSheet(false);
  check(`${tag} unpaired: the sheet says to pair first`, /Pair this device first/.test(await text("#addMacBody")) && (await exists("#addMacPair")));
  check(`${tag} unpaired: nothing was asked of any Mac`, (await ev("__sent.length")) === 0 && !(await exists("#addMacName")));

  // ---- paired: the form
  await load(true);
  await openSheet(mobile);
  check(`${tag} paired: the form shows`, (await exists("#addMacName")) && (await exists("#addMacTarget")) && (await exists(".am-start")));
  check(`${tag} Add waits for a name and a way in`, (await ev("document.querySelector('.am-start').disabled")) === true);
  await type("#addMacName", "Studio Mac");
  check(`${tag} the name is kept valid as typed`, (await ev("document.getElementById('addMacName').value")) === "studio-mac");
  check(`${tag} it says what is missing`, /reaches it/.test(await text(".na-why")));
  check(`${tag} all its text can be selected`, (await ev("getComputedStyle(document.querySelector('.sheet-card.addmac')).userSelect")) === "text");
  check(`${tag} nothing scrolls sideways`, await noSideways());
  await shot(`${tag}-form`);

  // a live installation is refused
  await type("#addMacName", "kiosk");
  await type("#addMacTarget", "lobby@kiosk");
  await tap(".am-start");
  await sleep(700);
  check(`${tag} a live installation is refused in plain words`, /Stopped at: Check the name/.test(await text(".am-summary")) && /live installation/.test(await text(".am-failed .am-say")));
  await shot(`${tag}-refused`);
  await tap(".am-again");
  await sleep(300);

  // a dry run
  await type("#addMacName", "studio");
  await type("#addMacTarget", "studio@studiomac");
  await ev("(document.getElementById('addMacDry').click(), true)");
  await tap(".am-start");
  await sleep(700);
  check(`${tag} a dry run says nothing was changed`, (await text(".am-summary")) === "Dry run done. Nothing was changed." && (await ev("document.querySelectorAll('.am-step.am-ok').length")) === 10);
  check(`${tag} what the installer printed is there, folded`, await exists(".am-lines summary"));
  await shot(`${tag}-dryrun`);
  await tap(".am-again");
  await sleep(300);
  await ev("(document.getElementById('addMacDry').checked && document.getElementById('addMacDry').click(), true)");

  // a real add: password once
  await type("#addMacName", "studio");
  await type("#addMacTarget", "studio@studiomac");
  await tap(".am-start");
  check(`${tag} no key there: it asks for that Mac's password`, await settle("#addMacPassword"));
  check(`${tag} the password field hides what is typed`, (await ev("document.getElementById('addMacPassword').type")) === "password"
    && /Password for studio on studiomac/.test(await text(".am-need")));
  check(`${tag} it says the password is not kept`, /not kept/i.test(await text(".am-need")));
  await shot(`${tag}-password`);
  await type("#addMacPassword", "wrong one");
  await tap(".am-go");
  await sleep(700);
  check(`${tag} a wrong password is said plainly and the field is empty`, /not accepted/.test(await text(".am-need .na-error"))
    && (await ev("document.getElementById('addMacPassword').value")) === "");
  await type("#addMacPassword", "open sesame");
  await tap(".am-go");
  check(`${tag} it runs on, then asks how to sign in to Claude`, await settle('.am-need[data-kind="signin"]'));
  check(`${tag} the password is nowhere on the page`, !(await ev(`document.documentElement.outerHTML.includes("open sesame") || JSON.stringify(localStorage).includes("open sesame")`)));
  await shot(`${tag}-signin`);
  await tap(".am-token");
  check(`${tag} the sign-in link is shown, opening a new page`, await settle(".am-open"));
  check(`${tag} the link goes to the sign-in page`, (await ev("document.querySelector('.am-open').href")) === "https://claude.ai/oauth/authorize?mock=1"
    && (await ev("document.querySelector('.am-open').target")) === "_blank");
  await shot(`${tag}-code`);
  await type("#addMacCode", "code-123#state");
  await tap(".am-go");
  await sleep(800);
  check(`${tag} the Mac is in the fleet`, (await text(".am-summary")) === "studio is in the fleet.");
  check(`${tag} the code is nowhere on the page`, !(await ev(`document.documentElement.outerHTML.includes("code-123")`)));
  check(`${tag} nothing scrolls sideways at the end`, await noSideways());
  await shot(`${tag}-done`);
  const log = await answers();
  const last = log.slice(-4);
  check(`${tag} the answers went to the bridge once each`, JSON.stringify(last.map((a) => a.kind)) === JSON.stringify(["password", "password", "signin", "signin_code"]), JSON.stringify(last));
  const authed = await ev(`__sent.length > 0 && __sent.every(c => c.headers.Authorization === "Device tok-secret-123") && !__sent.some(c => c.url.includes("tok-secret"))`);
  check(`${tag} the device token goes in the header only`, authed === true);
  await tap(".am-again");
  await sleep(300);
}
console.log(fails ? `${fails} FAILED` : "all ok");
cleanup();
process.exit(fails ? 1 : 0);
