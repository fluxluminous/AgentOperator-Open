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
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("sessionmute")}`,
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

// Headless check: muted sessions (F-178, Dec 17, 2026). The session sheet's Mute / Unmute saves on the
// bridge (the row's "muted", for every device); a muted row is dimmed with its mark; a muted session's
// ask gives no bubble and no stop, its hard block still does; unmute restores the bubble.
//   node web/tests/sessionmute.check.mjs        (needs Chrome and node 22)
const M = "77777777-aaaa-4bbb-8ccc-0000000000a1";
const A = "77777777-aaaa-4bbb-8ccc-0000000000b2";
await mockPost("/mock/session", { session_id: M, name: "ThistleCode", persona: "ThistleCode", mute_leader: "Thistle", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam" });
await mockPost("/mock/session", { session_id: A, name: "Flex", persona: "Flex", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "bf_emma" });
await mockPost("/mock/loops", { on: true, excluded: {}, by_agent: {}, items: [] });
await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor("!!window.__fv && !!__fv.setMuted && __fv.state.sessions.some((s) => s.session_id === " + JSON.stringify(M) + ")", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
await sleep(800);
// The attention list (bridge attention.py) as the page reads it: an ask of each agent.
const attn = (items) => ev(`(() => {
  const f = window.__muteFetch || (window.__muteFetch = window.fetch);
  window.fetch = (u, o) => String(u).startsWith("api/attention") ? Promise.resolve(new Response(JSON.stringify({ on: true, items: ${JSON.stringify(items)}, due: {} }), { status: 200 })) : f(u, o);
  return __fv.attnLoad().then(() => true);
})()`);
const chips = () => ev(`__fv.muteAttnChips().map((it) => it.id)`);
const ASK_M = { id: "A-1", sid: M, agent: "ThistleCode", tier: "routine", headline: "the board" };
const ASK_A = { id: "A-2", sid: A, agent: "Flex", tier: "routine", headline: "the light" };
const BLOCK_M = { id: "A-3", sid: M, agent: "ThistleCode", tier: "urgent", headline: "sign in", hard_block: true };
await attn([ASK_M, ASK_A]);
check("0: not muted: both asks are bubbles", JSON.stringify(await chips()) === JSON.stringify(["A-1", "A-2"]), JSON.stringify(await chips()));
await ev(`(__fv.muteOpenControls(${JSON.stringify(M)}), true)`);
check("1: the session sheet has Mute", await waitFor(`document.getElementById("ctlMuteBtn")?.textContent === "Mute"`, 3000));
await ev(`(document.getElementById("ctlMuteBtn").click(), true)`);
check("1: the button turns to Unmute and the note names the leader", await waitFor(`document.getElementById("ctlMuteBtn").textContent === "Unmute" && /through Thistle/.test(document.getElementById("ctlMuteNote").textContent)`, 3000));
check("1: saved on the bridge (every device reads it)", await waitFor(`fetch("api/sessions").then((r) => r.json()).then((l) => (l.sessions || l).some((s) => s.session_id === ${JSON.stringify(M)} && s.muted === true))`, 4000));
check("1: logged", (await clogs("session-mute")).some((e) => e.muted === true && e.ok));
check("2: its row is dimmed with the mark", await waitFor(`!!document.querySelector('#sessionList li[data-muted="1"] button.session[data-sid="${M}"]')`, 3000));
await attn([ASK_M, ASK_A]);
check("3: a muted ask: no bubble", JSON.stringify(await chips()) === JSON.stringify(["A-2"]), JSON.stringify(await chips()));
check("3: and no stop in the line", await ev(`!__fv.muteQueue().some((c) => c.sid === ${JSON.stringify(M)}) && __fv.muteQuiet(${JSON.stringify(M)})`));
await attn([ASK_M, ASK_A, BLOCK_M]);
check("4: its hard block still comes as a bubble", (await chips()).includes("A-3") && !(await chips()).includes("A-1"), JSON.stringify(await chips()));
check("4: and is no longer kept quiet", await ev(`!__fv.muteQuiet(${JSON.stringify(M)})`));
await ev(`(__fv.muteOpenControls(${JSON.stringify(M)}), true)`);
await ev(`(document.getElementById("ctlMuteBtn").click(), true)`);
check("5: unmute saves", await waitFor(`fetch("api/sessions").then((r) => r.json()).then((l) => !(l.sessions || l).some((s) => s.session_id === ${JSON.stringify(M)} && s.muted))`, 4000));
await attn([ASK_M, ASK_A]);
check("5: unmute restores its bubble", JSON.stringify(await chips()) === JSON.stringify(["A-1", "A-2"]), JSON.stringify(await chips()));
check("5: its row is no longer dimmed", await waitFor(`!document.querySelector('#sessionList li[data-muted="1"]')`, 3000));
check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
