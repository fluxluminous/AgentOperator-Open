// Headless check: the selected agents' Lightning round (roundpick.js, H-048; Casey, Dec 8, about
// 5:40 PM). At 390 px: the bolt's three presses (on with everyone, the selected agents, off); the hold
// opens the open loops list when off or regular and the agent sheet in the selected state; never
// chosen, the selected round is the agent on screen alone (the badge 1, the round for one agent); the
// one select-or-deselect-all control; Done saves (roundPick) and the badge shows how many are in; a
// reload keeps it. Screenshots of the picker and of the bolt in the selected state go to .agent/handoff/.
//   node web/tests/roundpick.check.mjs        (needs Chrome and node 22)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { badgeText } from "../agentround.js"; // the pill's text: "2 🤖" (Dec 9, 12:50 PM; "2 agents" that morning)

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

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("rp")}`,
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
const badge = () => ev(`(() => { const e = document.getElementById("rapidOne"); return e && !e.hidden && getComputedStyle(e).display !== "none" ? e.textContent : ""; })()`);
const pickOpen = () => ev(`!document.getElementById("roundPickSheet").hidden`);
const loopsOpen = () => ev(`!!document.getElementById("loopsSheet")`);
const boxes = () => ev(`[...document.querySelectorAll("#roundPickList input")].map((b) => ({ key: b.dataset.key, on: b.checked }))`);
const allLabel = () => ev(`document.getElementById("roundPickAll").textContent`);
const setting = (k) => ev(`(() => { try { return JSON.parse(localStorage.getItem("fleetvoice.${k}")); } catch { return localStorage.getItem("fleetvoice.${k}"); } })()`);
async function shotBolt(name) {
  const r = await ev(`(() => { const b = document.getElementById("rapidFireBtn").getBoundingClientRect(); return { x: b.x - 60, y: Math.max(0, b.y - 12), w: b.width + 120, h: b.height + 24 }; })()`);
  const s = await cdp("Page.captureScreenshot", { format: "png", clip: { x: Math.max(0, r.x), y: r.y, width: r.w, height: r.h, scale: 3 } });
  writeFileSync(join(SHOTS, `round-pick-${name}-390-2026-12-08.png`), Buffer.from(s.result.data, "base64"));
}
async function shotPage(name) {
  const s = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, `round-pick-${name}-390-2026-12-08.png`), Buffer.from(s.result.data, "base64"));
}

const B = "88888888-aaaa-4bbb-8ccc-0000000000b1";
const F = "99999999-aaaa-4bbb-8ccc-0000000000f1";
const P = "77777777-aaaa-4bbb-8ccc-0000000000c1";
await mockPost("/mock/session", { session_id: B, name: "DeskBot", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam" });
await mockPost("/mock/session", { session_id: F, name: "Flex", machine: "redmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "bf_emma" });
await mockPost("/mock/session", { session_id: P, name: "PCB", machine: "greenmac", attachable: true, owner: null, mode: "relay", state: "idle", status: "idle", last_active: Date.now() - 60000, voice: "am_adam" });
await mockPost("/mock/loops", { on: true, excluded: {}, by_agent: {}, items: [] });

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });
check("page loads", await waitFor("!!window.__fv && !!__fv.openRoundPick && __fv.state.sessions.some((s) => s.session_id === " + JSON.stringify(P) + ")", 20000), JSON.stringify(errors.slice(0, 3)));
if (fails) process.exit(1);
await ev(`(document.body.click(), true)`);
await ev(`__fv.selectSession(${JSON.stringify(B)}).then(() => true)`);
await sleep(1200);

// 1. Off: a hold opens the open loops list, as before.
check("1: off", (await ev(`__fv.rapidNow().on`)) === false);
await press(750);
check("1: off, a hold opens the open loops list (not the agent sheet)", (await waitFor(`!!document.getElementById("loopsSheet")`, 3000)) && !(await pickOpen()));
await ev(`(__fv.closeLoopsList("check"), true)`);
await sleep(300);

// 2. One press: the regular round, everyone; no badge. A hold: the open loops list.
await press(40);
check("2: one press, the regular round", await waitFor(`__fv.rapidNow().on === true && !__fv.rapidSelected()`, 3000));
check("2: no badge at the bottom left", (await badge()) === "");
await press(750);
check("2: regular, a hold opens the open loops list", (await waitFor(`!!document.getElementById("loopsSheet")`, 3000)) && !(await pickOpen()));
check("2: and the hold did not step the round", (await ev(`__fv.rapidNow().on && !__fv.rapidSelected()`)) === true);
await ev(`(__fv.closeLoopsList("check"), true)`);
await sleep(300);

// 3. A second press: the selected round; never chosen, the agent on screen alone (the round for one agent).
await press(40);
check("3: a second press, the selected round", await waitFor(`__fv.rapidSelected() === true`, 4000));
check("3: never chosen: DeskBot alone, the round for one agent, badge 1", (await waitFor(`(() => { const e = document.getElementById("rapidOne"); return e && !e.hidden && e.textContent === ${JSON.stringify(badgeText(1))}; })()`, 4000)) && (await setting("rapidAgent")) === B, JSON.stringify(await setting("rapidAgent")));
check("3: nothing saved yet", [null, "first"].includes(await setting("roundPick")), JSON.stringify(await setting("roundPick")));

// 4. A hold in the selected state: the agent sheet, DeskBot alone checked.
await press(750);
check("4: the hold opens the agent sheet", await waitFor(`!document.getElementById("roundPickSheet").hidden`, 3000));
check("4: not the open loops list", !(await loopsOpen()));
check("4: still in the selected round (the hold is not a press)", (await ev(`__fv.rapidSelected()`)) === true);
let bx = await boxes();
check("4: every agent listed once, DeskBot alone checked", bx.length >= 3 && bx.filter((b) => b.on).map((b) => b.key).join() === "deskbot@redmac" && new Set(bx.map((b) => b.key)).size === bx.length, JSON.stringify(bx));
check("4: the Mac tag beside each name (as the Sessions list shows it)", await ev(`["deskbot@redmac", "flex@redmac", "pcb@greenmac"].every((k) => document.querySelector('#roundPickList input[data-key="' + k + '"]')?.parentElement.querySelector(".machine-tag")?.textContent)`));
check("4: round-pick-open logged with counts, no names", (await clogs("round-pick-open")).some((e) => e.in === 1 && e.of === bx.length && !JSON.stringify(e).includes("deskbot")));
check("4: the one control says Select all", (await allLabel()) === "Select all", await allLabel());
check("4: nobody moves him while the sheet is open", (await ev(`__fv.rapidFacts(__fv.rapidQueue()).tapWindow`)) === true);

// 5. The one control: all, then none, then all again; Flex unchecked; the sheet at 390 px.
await ev(`(document.getElementById("roundPickAll").click(), true)`);
check("5: select all checks every box, the control says Deselect all", (await boxes()).every((b) => b.on) && (await allLabel()) === "Deselect all");
await ev(`(document.getElementById("roundPickAll").click(), true)`);
check("5: deselect all clears every box", (await boxes()).every((b) => !b.on) && (await allLabel()) === "Select all");
await ev(`(document.getElementById("roundPickAll").click(), true)`);
await ev(`(() => { const b = [...document.querySelectorAll("#roundPickList input")].find((x) => x.dataset.key === "flex@redmac"); b.click(); return true; })()`);
bx = await boxes();
check("5: Flex out, the rest in", bx.filter((b) => !b.on).map((b) => b.key).join() === "flex@redmac", JSON.stringify(bx));
check("5: the sheet fits 390 px", await ev(`document.querySelector("#roundPickSheet .sheet-card").getBoundingClientRect().width <= 390 && document.documentElement.scrollWidth <= 390`));
await shotPage("sheet");

// 6. Done: saved as everyone but Flex; several agents in, so the regular rules over them; the badge says how many.
await ev(`(document.getElementById("roundPickClose").click(), true)`);
check("6: the sheet closes", !(await pickOpen()));
const inN = bx.filter((b) => b.on).length;
check("6: saved as everyone but Flex (a new agent joins)", (await setting("roundPick")) === "except:flex@redmac", JSON.stringify(await setting("roundPick")));
check("6: the selected round over several: rapidAgent pick, no round for one agent", await waitFor(`__fv.rapidPicking() === true && !__fv.agentRound().on()`, 4000), JSON.stringify(await setting("rapidAgent")));
check(`6: the badge says ${inN}`, await waitFor(`document.getElementById("rapidOne").textContent === ${JSON.stringify(badgeText(inN))} && !document.getElementById("rapidOne").hidden`, 3000), await badge());
check("6: the label says it", new RegExp(`Selected agents: ${inN}\\.`).test(await ev(`document.getElementById("rapidFireBtn").getAttribute("aria-label")`)), await ev(`document.getElementById("rapidFireBtn").getAttribute("aria-label")`));
check("6: round-pick-set logged with counts, no names", (await clogs("round-pick-set")).some((e) => e.in === inN && e.of === bx.length && e.mode === "except" && !JSON.stringify(e).includes("flex")), JSON.stringify(await clogs("round-pick-set")));
check("6: the badge sits at the bolt's bottom left", await ev(`(() => { const b = document.getElementById("rapidFireBtn").getBoundingClientRect(); const o = document.getElementById("rapidOne").getBoundingClientRect(); return o.left - b.left < b.width / 2 && o.bottom > b.top + b.height / 2; })()`));
await shotBolt("selected");

// 7. A reload keeps it: the selected round, the same count.
await cdp("Page.reload");
check("7: reloaded", await waitFor(`!!window.__fv && !!__fv.openRoundPick && __fv.state.sessions.some((s) => s.session_id === ${JSON.stringify(P)})`, 20000));
check("7: still the selected round over several, the same badge", await waitFor(`__fv.rapidPicking() === true && document.getElementById("rapidOne").textContent === ${JSON.stringify(badgeText(inN))} && !document.getElementById("rapidOne").hidden`, 8000), await badge());

// 8. A third press: off; the badge goes; a hold opens the open loops list again.
await ev(`(document.body.click(), true)`);
await press(40);
check("8: a third press: off", await waitFor(`__fv.rapidNow().on === false`, 3000));
check("8: the badge goes, rapidAgent off, the saved selection kept", (await badge()) === "" && (await setting("rapidAgent")) === "off" && (await setting("roundPick")) === "except:flex@redmac");
await shotBolt("off");
await press(750);
check("8: off, a hold opens the open loops list", (await waitFor(`!!document.getElementById("loopsSheet")`, 3000)) && !(await pickOpen()));
await ev(`(__fv.closeLoopsList("check"), true)`);

// 9. One agent saved: the selected round is the round for one agent.
await ev(`(localStorage.setItem("fleetvoice.roundPick", JSON.stringify("only:pcb@greenmac")), true)`);
await press(40);
await sleep(300);
await press(40);
check("9: one agent saved: the round for one agent on it, badge 1", await waitFor(`__fv.agentRound().on() && __fv.agentRound().sid() === ${JSON.stringify(P)} && document.getElementById("rapidOne").textContent === ${JSON.stringify(badgeText(1))}`, 8000), JSON.stringify(await setting("rapidAgent")));
await press(40);
check("9: and a press turns it off", await waitFor(`__fv.rapidNow().on === false && !__fv.agentRound().on()`, 4000));

check("no page errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
