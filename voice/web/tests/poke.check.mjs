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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("poke")}`,
  "--mute-audio", "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
process.on("exit", () => { mock.kill(); chrome.kill(); });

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
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(120)) if (await ev(expr)) return true;
  return false;
};
const mockPost = async (path, body = {}) => (await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const getJson = async (path) => (await fetch(`${BASE}${path}`)).json();
const ttsLog = async () => (await getJson("/mock/tts-log")).map((x) => x.text);
const clogs = (name) => ev(`(window.__clogData || []).filter((e) => e.ev === ${JSON.stringify(name)})`);
const said = (text) => `fetch("/mock/tts-log").then((r) => r.json()).then((l) => l.some((x) => String(x.text).includes(${JSON.stringify(text)})))`;
const sent = (text) => `fetch("/mock/sends").then((r) => r.json()).then((l) => l.some((x) => String(x.text).split("\\n")[0] === ${JSON.stringify(text)}))`; // the first line: an app note may follow (H-040)
const type = (text) => ev(`(document.getElementById("typeInput").value = ${JSON.stringify(text)}, document.getElementById("typeForm").requestSubmit(), true)`);
const press = (holdMs) => ev(`(async () => {
  const b = document.getElementById("rapidFireBtn");
  const r = b.getBoundingClientRect();
  const o = { bubbles: true, clientX: r.x + 5, clientY: r.y + 5, pointerId: 1, pointerType: "touch" };
  b.dispatchEvent(new PointerEvent("pointerdown", o));
  await new Promise((s) => setTimeout(s, ${holdMs}));
  b.dispatchEvent(new PointerEvent("pointerup", o));
  b.click();
  return true;
})()`);

// Headless check: Poke agents in the Flow button's hold menu (Casey, Dec 17, 2026). The item is in the
// menu, one tap closes the menu at once and posts the group (none: everyone) to /api/poke, a short
// confirmation shows; a second tap inside 5 minutes says "Already poked a moment ago".
//   node web/tests/poke.check.mjs        (needs Chrome and node 22)
const B = "88888888-aaaa-4bbb-8ccc-0000000000b1";
const F = "99999999-aaaa-4bbb-8ccc-0000000000f1";
await mockPost("/mock/session", { session_id: B, name: "DeskBot", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam" });
await mockPost("/mock/session", { session_id: F, name: "Flex", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "bf_emma" });
await mockPost("/mock/loops", { on: true, excluded: {}, by_agent: {}, items: [] });
await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor("!!window.__fv && !!__fv.openRoundPick && __fv.state.sessions.some((s) => s.session_id === " + JSON.stringify(F) + ")", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
await sleep(800);
const open = () => ev(`(__fv.openRoundPick("check"), !document.getElementById("roundPickSheet").hidden)`);
const flashText = () => ev(`(() => { const e = document.getElementById("statusFlash"); return e && !e.hidden ? e.textContent : ""; })()`);
check("1: the menu opens", await open());
check("1: Poke agents is in it, visible, inside 390 px", await ev(`(() => { const b = document.getElementById("roundPickPoke"); if (!b) return false; const r = b.getBoundingClientRect(); return b.textContent === "Poke agents" && r.width > 0 && r.right <= 390 && document.documentElement.scrollWidth <= 390; })()`));
await ev(`(document.getElementById("roundPickPoke").click(), true)`);
check("2: one tap closes the menu at once", await ev(`document.getElementById("roundPickSheet").hidden`));
check("2: everyone: group null sent", await waitFor(`fetch("/mock/pokes").then((r) => r.json()).then((l) => l.length === 1 && l[0].group === null && Array.isArray(l[0].left_out))`, 4000), JSON.stringify(await getJson("/mock/pokes")));
check("2: the confirmation shows", await waitFor(`document.getElementById("statusFlash") && document.getElementById("statusFlash").textContent === "Poked 3 agents" && !document.getElementById("statusFlash").hidden`, 3000), await flashText());
check("2: no round started", (await ev(`Boolean(__fv.rapidNow()?.round)`)) === false);
check("2: logged", (await clogs("poke")).some((e) => e.group === "all" && e.poked === 3));
// A narrowed group: Flex out.
await ev(`(localStorage.setItem("fleetvoice.roundPick", JSON.stringify("except:flex@redmac")), true)`);
await open();
await ev(`(document.getElementById("roundPickPoke").click(), true)`);
check("3: a second tap inside 5 minutes says so", await waitFor(`document.getElementById("statusFlash").textContent === "Already poked a moment ago"`, 3000), await flashText());
const pk = await getJson("/mock/pokes");
check("3: the selected group sent, without Flex", Array.isArray(pk[1]?.group) && pk[1].group.includes(B) && !pk[1].group.includes(F), JSON.stringify(pk[1]));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
