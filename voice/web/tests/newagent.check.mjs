// Headless check: the New agent sheet (newagent.js) against the mock server. An unpaired device
// is told to pair and nothing is sent; a paired device fills the sheet (name, Mac, folder
// browser with recent folders and New folder, newest model preselected, first instruction,
// permission mode picker), taps Create, and the agent appears in the list, selected. The
// permission picker shows the modes the chosen Mac sent (another Mac, another list), opens on
// the last agent's mode and says so, sends Claude's real mode name, and the next sheet opens
// on the mode just used. A launch that fails shows what the agent's screen said. The device token
// goes only in the Authorization header. Needs Chrome and node 22.
//   node web/tests/newagent.check.mjs            (SHOTS=/dir saves PNGs per state and size)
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

const profile = mkdtempSync(join(tmpdir(), "na-"));
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", "--mute-audio", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  "--autoplay-policy=no-user-gesture-required", "--window-size=1280,900", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
async function tap(sel) { // a real mouse click at the element's center, once it is on screen
  await ev(`(() => { const n = document.querySelector(${JSON.stringify(sel)}); const b = n.getBoundingClientRect();
    if (b.top < 0 || b.bottom > innerHeight) n.scrollIntoView({ block: "center" }); return true; })()`);
  await sleep(100);
  const r = await ev(`(() => { const b = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: r.x, y: r.y, button: "left", clickCount: 1 });
}
async function key(k) {
  const p = k === "Enter" ? { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" } : { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " };
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...p });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...p });
}


const text = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)})?.textContent ?? null)`);
const exists = (sel) => ev(`!!document.querySelector(${JSON.stringify(sel)})`);
const type = (sel, t) => ev(`(() => { const i = document.querySelector(${JSON.stringify(sel)}); i.focus(); i.value = ${JSON.stringify(t)}; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
const posts = async () => (await fetch(`http://127.0.0.1:${PORT}/mock/personas`)).json();
const WATCH = `(() => { window.__sent = []; window.__noModes = false; const real = window.fetch.bind(window);
  window.fetch = (u, init = {}) => { if (/api\\/(dirs|personas)/.test(String(u))) window.__sent.push({ url: String(u), headers: init.headers || {} });
    if (window.__noModes && /api\\/personas\\/modes/.test(String(u))) return Promise.resolve(new Response(JSON.stringify({ machine: "studiomac", modes: [], default: "", selected: "", source: "launcher_default", note: "x" }), { status: 200, headers: { "Content-Type": "application/json" } }));
    return real(u, init); }; return true; })()`;
const pickMode = (id) => ev(`(() => { const s = document.getElementById("newAgentPermission"); s.value = ${JSON.stringify(id)}; s.dispatchEvent(new Event("change", { bubbles: true })); return s.value; })()`);
const pickMac = (id) => ev(`(() => { const s = document.getElementById("newAgentMachine"); s.value = ${JSON.stringify(id)}; s.dispatchEvent(new Event("change", { bubbles: true })); return s.value; })()`);
const modeState = () => ev(`(() => { const s = document.getElementById("newAgentPermission"); if (!s) return null;
  return { value: s.value, disabled: s.disabled, ids: [...s.options].map(o => o.value), labels: [...s.options].map(o => o.textContent),
    hint: document.querySelector(".na-mode-hint")?.textContent ?? "", real: document.querySelector(".na-mode-real")?.textContent ?? "",
    warn: !!document.querySelector(".na-mode-warn") }; })()`);
const LITTLE = ["manual", "plan", "acceptEdits", "auto", "dontAsk", "bypassPermissions"];
async function waitFor(expr, ms = 8000) { // the Mac's answer can be slow on a busy machine
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await ev(`Boolean(${expr})`)) return true;
  return false;
}
const modesIn = () => waitFor("window.__newAgent?.state.modes && !document.getElementById('newAgentPermission')?.disabled");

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
  await tap("#newAgentBtn");
  await waitFor("document.getElementById('newAgentName') || document.getElementById('newAgentPair')");
  await sleep(300);
}

await cdp("Page.enable");
let round = 0;
for (const [w, h, mobile] of [[393, 852, true], [1280, 800, false]]) {
  const tag = `${w}x${h}`;
  const NAME = `Shelf-${++round}`;
  await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: mobile ? 3 : 1, mobile });

  // ---- unpaired: told to pair, nothing sent
  await load(false);
  check(`${tag} the drawer offers New agent, not a scratch form`, (await text("#newAgentBtn")) === "New agent" && !(await exists("aside #newSessionForm")));
  await openSheet(mobile);
  check(`${tag} unpaired: the sheet says to pair first`, /Pair this device first/.test(await text("#newAgentBody")) && (await exists("#newAgentPair")));
  check(`${tag} unpaired: no form, no Create`, !(await exists("#newAgentName")) && !(await exists(".na-create")));
  check(`${tag} unpaired: nothing was asked of the Mac`, (await ev("__sent.length")) === 0);
  await shot(`${tag}-unpaired`);
  await tap("#newAgentPair");
  await sleep(700);
  check(`${tag} unpaired: Pair opens the pairing card`, await exists(".appr-pairing"));
  await ev(`(localStorage.removeItem("agentoperator.pairing"), true)`);

  // ---- paired: fill and create
  await load(true);
  const before = await ev("__fv.state.sessions.length");
  await openSheet(mobile);
  check(`${tag} the form does not wait for the permission modes`, await exists("#newAgentPermission"));
  await modesIn();
  check(`${tag} paired: the form shows`, (await exists("#newAgentName")) && (await exists(".na-create")));
  check(`${tag} Create waits for a name and a folder`, (await ev("document.querySelector('.na-create').disabled")) === true);
  check(`${tag} this Mac is first and selected`, (await ev("document.getElementById('newAgentMachine').value")) === "studiomac"
    && /this Mac/.test(await ev("document.getElementById('newAgentMachine').options[0].textContent")));
  const model = await ev(`(async () => { const m = await (await fetch("api/models")).json(); const all = [...m.top, ...(m.more || [])];
    const newest = all.filter(x => x.created_at).sort((a, b) => b.created_at.localeCompare(a.created_at))[0] || all[0];
    return { want: newest.id, got: document.getElementById("newAgentModel").value, n: document.getElementById("newAgentModel").options.length }; })()`);
  check(`${tag} the newest model is preselected from the live list`, model.got === model.want && model.n > 1, JSON.stringify(model));
  // ---- permission mode: the Mac's own list, opened on the last agent's mode
  const want = await ev(`(async () => (await (await fetch("api/personas/modes?machine=studiomac", { headers: { Authorization: "Device tok-secret-123" } })).json()))()`);
  let pm = await modeState();
  check(`${tag} the permission picker sits beside name and Mac`, (await ev("[...document.querySelectorAll('#newAgentBody .na-label')].map(x => x.textContent).slice(0, 3).join('|')")) === "Name|Mac|Permissions");
  check(`${tag} it offers exactly the modes this Mac sent, careful first`, JSON.stringify(pm.ids) === JSON.stringify(LITTLE), JSON.stringify(pm.ids));
  check(`${tag} in plain words`, pm.labels[0] === "Ask before risky actions" && pm.labels.at(-1) === "Work without asking" && !pm.labels.some((l) => /bypass|manual|dontAsk/.test(l)), pm.labels.join("|"));
  check(`${tag} it opens on the mode the server preselected`, pm.value === want.selected, `${pm.value} vs ${want.selected}`);
  if (round === 1) {
    check(`${tag} nothing made in the app yet: the last agent started on this Mac`, pm.value === "bypassPermissions" && /Same as the last agent started on studiomac, TrailBot\./.test(pm.real), pm.real);
    check(`${tag} working without asking is marked`, pm.warn === true && /never stops to ask/.test(pm.hint));
  } else {
    check(`${tag} it opens on the last agent's mode and says whose`, pm.value === "acceptEdits" && /Same as your last agent, Shelf-1\./.test(pm.real), pm.real);
  }
  check(`${tag} Claude's real name for the mode is shown`, new RegExp(`Claude's name for this mode: ${pm.value}$`).test(pm.real), pm.real);
  check(`${tag} the mode text can be selected`, (await ev("getComputedStyle(document.querySelector('.na-mode-hint')).userSelect")) === "text"
    && (await ev("getComputedStyle(document.querySelector('.na-mode-real')).userSelect")) === "text" && (await ev("getComputedStyle(document.querySelector('.na-mode-id')).userSelect")) === "all");
  await shot(`${tag}-mode-default`);
  // another Mac has another Claude: its list, its name for asking
  await pickMac("workmac");
  check(`${tag} Create waits while the other Mac is asked`, (await ev("document.querySelector('.na-create').disabled")) === true);
  await modesIn();
  pm = await modeState();
  check(`${tag} another Mac shows its own list`, JSON.stringify(pm.ids) === JSON.stringify(["default", "plan", "acceptEdits", "bypassPermissions"]), JSON.stringify(pm.ids));
  check(`${tag} and its own preselected mode`, round === 1 ? pm.value === "default" && /The default on workmac\./.test(pm.real) : pm.value === "acceptEdits" && /Same as your last agent, Shelf-1 on studiomac\./.test(pm.real), pm.real);
  await pickMode("plan");
  await pickMac("studiomac");
  await modesIn();
  pm = await modeState();
  check(`${tag} a mode he picked is kept when the next Mac has it`, pm.value === "plan" && !/Same as/.test(pm.real), JSON.stringify(pm));
  const CHOSEN = round === 1 ? "acceptEdits" : "dontAsk";
  await pickMode(CHOSEN);
  pm = await modeState();
  check(`${tag} choosing a mode shows what it means and its real name`, pm.value === CHOSEN && pm.hint.length > 20 && pm.real === `Claude's name for this mode: ${CHOSEN}` && pm.warn === false, JSON.stringify(pm));
  check(`${tag} the sheet fits the screen width`, (await ev("document.querySelector('.sheet-card.newagent').scrollWidth <= document.querySelector('.sheet-card.newagent').clientWidth + 1")) === true);
  await shot(`${tag}-mode-chosen`);
  await type("#newAgentName", "Shelf bot!");
  await type("#newAgentName", NAME);
  check(`${tag} the name is kept valid as typed`, (await ev("document.getElementById('newAgentName').value")) === NAME);
  check(`${tag} still waiting for a folder`, (await ev("document.querySelector('.na-create').disabled")) === true && /Choose a folder/.test(await text(".na-why")));
  await key("Enter");
  await sleep(300);
  check(`${tag} Enter creates nothing`, (await posts()).filter((p) => p.name === NAME).length === 0);

  // folder browser
  await tap(".na-choose");
  await sleep(700);
  check(`${tag} the browser opens at the code folder with recents first`, (await text(".na-here")) === "/Users/alex/code" && /AgentOperator/.test(await text(".na-recent")));
  await shot(`${tag}-browser`);
  await tap('.na-dir[data-dir="garden"]');
  await sleep(600);
  check(`${tag} tapping a folder goes into it`, (await text(".na-here")) === "/Users/alex/code/garden" && (await exists('.na-dir[data-dir="beds"]')));
  await tap(".na-up");
  await sleep(600);
  check(`${tag} Up goes back`, (await text(".na-here")) === "/Users/alex/code");
  await tap(".na-mkdir");
  await sleep(200);
  await type(".na-newdir input", `Fresh ${round}`);
  await tap(".na-newdir .btn");
  await sleep(700);
  check(`${tag} New folder makes it and picks it`, (await text(".na-path")) === `/Users/alex/code/Fresh ${round}` && (await text(".na-choose")) === `Fresh ${round}`);
  await tap(".na-choose");
  await sleep(600);
  await tap(".na-up");
  await sleep(600);
  await tap('.na-dir[data-dir="garden"]');
  await sleep(600);
  await tap(".na-use");
  await sleep(300);
  check(`${tag} Use picks the open folder`, (await text(".na-path")) === "/Users/alex/code/garden");
  await type("#newAgentPrompt", "Say hello");
  check(`${tag} Create is ready`, (await ev("document.querySelector('.na-create').disabled")) === false);
  await ev("document.querySelector('.na-create').scrollIntoView({ block: 'center' })");
  await shot(`${tag}-filled`);

  // a launch that fails shows the screen text
  await type("#newAgentName", "Stuck");
  await ev("document.querySelector('.na-create').scrollIntoView({ block: 'center' })");
  await tap(".na-create");
  await sleep(900);
  check(`${tag} a failed start shows what the screen said`, /did not start/.test(await text(".na-error")) && /Do you trust the files/.test(await text(".na-screen")));
  check(`${tag} no terminal words in the failure`, !/tmux|attach/i.test(await text(".na-result")));
  check(`${tag} the screen text can be selected`, (await ev("getComputedStyle(document.querySelector('.na-screen')).userSelect")) === "text");
  check(`${tag} the sheet stays open to try again`, (await ev("document.getElementById('newAgentSheet').hidden")) === false);
  await ev("document.querySelector('.na-screen').scrollIntoView({ block: 'center' })");
  await shot(`${tag}-failed`);

  await type("#newAgentName", NAME);
  await ev("document.querySelector('.na-create').scrollIntoView({ block: 'center' })");
  await tap(".na-create");
  await sleep(2500);
  const sent = (await posts()).filter((p) => p.name === NAME);
  check(`${tag} one create was sent with what he chose`, sent.length === 1 && sent[0].machine === "studiomac" && sent[0].cwd === "/Users/alex/code/garden"
    && sent[0].model === model.want && sent[0].prompt === "Say hello" && sent[0].permission_mode === CHOSEN && !("permissions" in sent[0]), JSON.stringify(sent));
  const st = await ev(`(() => { const act = document.querySelector('#sessionList .session.active .s-name'); const head = document.getElementById('activeName').firstChild;
    return { n: __fv.state.sessions.length, active: act && act.textContent, header: head && head.textContent, hidden: document.getElementById('newAgentSheet').hidden,
      current: __fv.state.sessions.find(s => s.session_id === __fv.state.activeId)?.name }; })()`);
  check(`${tag} the agent is in the list`, st.n === before + 1, JSON.stringify(st));
  check(`${tag} and selected, ready to talk to`, st.header === NAME || st.current === NAME, JSON.stringify(st));
  check(`${tag} the sheet closed`, st.hidden === true);
  const leaks = await ev(`__sent.filter(c => c.url.includes("tok-secret-123")).length`);
  const authed = await ev(`__sent.length > 0 && __sent.every(c => c.headers.Authorization === "Device tok-secret-123")`);
  check(`${tag} the token goes in the Authorization header only`, leaks === 0 && authed === true);
  await shot(`${tag}-created`);

  // the scratch chat is still there, inside the sheet
  await openSheet(mobile);
  check(`${tag} the scratch chat form lives in the sheet`, await exists("#newAgentSheet #newSessionForm"));
  await modesIn();
  pm = await modeState();
  check(`${tag} the next agent starts like the one just made`, pm.value === CHOSEN && new RegExp(`Same as your last agent, ${NAME}\\.`).test(pm.real), JSON.stringify(pm));
  await ev("document.querySelector('.na-mode').scrollIntoView({ block: 'center' })");
  await shot(`${tag}-mode-remembered`);
  // a Mac that cannot list its modes: no choice is offered, and no mode is sent
  await ev("(document.getElementById('newAgentClose').click(), window.__noModes = true, true)");
  await openSheet(mobile);
  await waitFor("window.__newAgent?.state.modes");
  pm = await modeState();
  check(`${tag} a Mac that cannot list modes offers no choice`, pm.disabled === true && pm.ids.join() === "" && /could not list/.test(pm.hint), JSON.stringify(pm));
  check(`${tag} and no mode would be sent`, (await ev("__newAgent.state.mode")) === "");
  await ev("(document.getElementById('newAgentClose').click(), window.__noModes = false, true)");
}
console.log(fails ? `${fails} FAILED` : "all ok");
cleanup();
process.exit(fails ? 1 : 0);
