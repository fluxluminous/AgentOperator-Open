// Headless check: the Bluetooth lab in the real page (app.js in mock mode, iPhone size), with
// the shell faked as Capacitor.Plugins.BLELab (as BLELab.swift) and the bridge's api/ble/*
// faked inside the page (the mock server has no lab):
//  1. Settings > Bluetooth lab exists, plain status, no command run by opening it (no prompt)
//  2. a command from the bridge's long-poll runs once natively; its answer is posted back
//  3. while an agent drives Bluetooth the header shows "operator is using this iPhone's Bluetooth"
//     with Stop and Dismiss, under the header, on one line within the screen width
//  4. Stop: the native module is stopped, the indicator goes, the switch is off, the bridge
//     hears it at once; the switch turns agents back on
//  5. all lab text is selectable (status, allow list, log, indicator)
//  6. a shell without BLELab: no section, no indicator, no ble calls
// Screenshots to $SHOTS (default: a temp folder). Closes what it starts.
//   node web/tests/blelab.check.mjs        (needs Chrome and node 22)
import { spawn } from "node:child_process";
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = await freePort();
const DBG = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.SHOTS || mkdtempSync(join(tmpdir(), "blelab-shots-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name} ${ok ? "" : extra}`);
  if (!ok) fails++;
};

const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${checkTemp("blelab")}`,
  "--mute-audio", "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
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
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
  return false;
};
const shot = async (name) => {
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(r.result.data, "base64"));
};

// The fake shell (BLELab, as BLELab.swift) and the bridge's lab endpoints, inside the page.
const FAKE = `(() => {
  if (location.search.includes("noble")) {
    const realFetch = window.fetch.bind(window);
    window.__bleCalls = 0;
    window.fetch = (u, i) => { if (String(u).includes("api/ble/")) window.__bleCalls++; return realFetch(u, i); };
    return;
  }
  const L = {};
  const st = { supported: true, radio: "not started", authorization: "notDetermined", stopped: false, agentActive: false, scanning: false,
    connected: [], allow: [{ name: "Test Ring", identifier: "00000000-0000-0000-0000-00000000A001", note: "button test", added: "now", agent: "operator" }],
    blocked: {}, pairingStopped: {}, logSeq: 0 };
  const B = (window.__ble = { st, runs: [], results: [], hellos: [], queue: [], logs: [], fire: (d) => (L.ble || []).forEach((f) => f(d)) });
  let seq = 0;
  const logEv = (kind, f) => { const e = { seq: ++seq, t: Date.now(), kind, ...f }; st.logSeq = seq; B.fire({ kind: "log", entry: e }); };
  const ok = (v = {}) => Promise.resolve(v);
  const BLELab = {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    status: () => ok(JSON.parse(JSON.stringify(st))),
    log: () => ok({ entries: [], seq }),
    run: (o) => {
      B.runs.push(o);
      if (st.stopped) return ok({ ok: false, code: "stopped", message: "stopped" });
      if (o.source === "agent" && o.op !== "end_session") { st.agentActive = true; st.agent = o.agent; st.radio = "poweredOn"; B.fire({ kind: "state", status: JSON.parse(JSON.stringify(st)) }); }
      if (o.op === "scan") { logEv("seen", { id: "00000000-0000-0000-0000-00000000A001", name: "Test Ring", rssi: -50 }); return ok({ ok: true, data: { devices: [{ id: "00000000-0000-0000-0000-00000000A001", name: "Test Ring", rssi: -50 }] } }); }
      if (o.op === "read") { logEv("read", { id: "x", name: "Test Ring", char: "2A19", hex: "57", decoded: { known: "battery 87%" } }); return ok({ ok: true, data: { hex: "57" } }); }
      return ok({ ok: true, data: {} });
    },
    setStopped: ({ on }) => { st.stopped = on; if (on) { st.agentActive = false; delete st.agent; } logEv(on ? "stopped" : "resumed", { by: "Casey" }); B.fire({ kind: "state", status: JSON.parse(JSON.stringify(st)) }); return ok(JSON.parse(JSON.stringify(st))); },
    removeAllow: () => ok({ removed: true }),
  };
  window.Capacitor = { Plugins: { BLELab } };
  const json = (v) => Promise.resolve(new Response(JSON.stringify(v), { status: 200, headers: { "Content-Type": "application/json" } }));
  const realFetch = window.fetch.bind(window);
  window.fetch = async (u, init = {}) => {
    const url = String(u);
    if (!url.includes("api/ble/")) return realFetch(u, init);
    const body = init.body ? JSON.parse(init.body) : null;
    if (url.includes("api/ble/hello")) { B.hellos.push(body); return json({ end_session: false }); }
    if (url.includes("api/ble/next")) {
      for (let i = 0; i < 20 && !B.queue.length; i++) await new Promise((r) => setTimeout(r, 50));
      return json({ commands: B.queue.splice(0) });
    }
    if (url.includes("api/ble/result/")) { B.results.push([url.split("/").pop(), body]); return json({ ok: true }); }
    if (url.includes("api/ble/log")) { B.logs.push(...(body?.entries || [])); return json({ added: 1 }); }
    return json({});
  };
})();`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
const boot = async (q = "") => {
  await cdp("Page.navigate", { url: `${BASE}/?mock=1&quiet=1${q}` });
  check(`page loads${q}`, await waitFor("!!window.__fv && __fv.state.sessions.length > 1", 15000));
};
await boot();
const openSettings = () => ev(`(document.getElementById("settingsBtn").click(), true)`);

// 1. Settings > Bluetooth lab
await openSettings();
check("1: Bluetooth lab section in Settings", await waitFor(`!!document.querySelector("#settingsSheet #bleLabSection h3")`, 5000));
check("1: its title", (await ev(`document.querySelector("#bleLabSection h3").textContent`)) === "Bluetooth lab");
check("1: plain status before first use", /permission the first time/.test(await ev(`document.getElementById("bleLabStatus").textContent`)));
check("1: the allow list shows Test Ring with Remove", await ev(`/Test Ring/.test(document.getElementById("bleAllowList").textContent) && !!document.querySelector("#bleAllowList button")`));
check("1: opening it runs no command (no permission prompt)", (await ev("__ble.runs.length")) === 0);
check("1: the page said hello with the lab's status", await waitFor("__ble.hellos.length >= 1 && __ble.hellos[0].status.supported === true", 5000));
await ev(`(document.getElementById("bleLabSection").scrollIntoView(), true)`);
await shot("1-settings-lab");

// 2. A command from the bridge
await ev(`(__ble.queue.push({ id: "cmd-1", op: "scan", args: { seconds: 2 }, agent: "operator" }), true)`);
check("2: the long-poll hands it to the native module", await waitFor(`__ble.runs.some((r) => r.op === "scan" && r.agent === "operator" && r.source === "agent")`, 5000));
check("2: the answer goes back once", await waitFor(`__ble.results.length === 1 && __ble.results[0][0] === "cmd-1" && __ble.results[0][1].ok === true && __ble.results[0][1].data.devices[0].name === "Test Ring"`, 5000), JSON.stringify(await ev("__ble.results")));
await ev(`(__ble.queue.push({ id: "cmd-1", op: "scan", args: {}, agent: "operator" }), true)`);
await sleep(1500);
check("2: the same command id never runs twice", (await ev(`__ble.runs.filter((r) => r.op === "scan").length`)) === 1);
check("2: the native log reaches the bridge", await waitFor(`__ble.logs.some((e) => e.kind === "seen" && e.name === "Test Ring")`, 5000));
check("2: and the lab's live log", /seen {2}Test Ring/.test(await ev(`document.getElementById("bleLog").textContent`)));

// 3. The header indicator
await ev(`(document.getElementById("settingsClose").click(), true)`);
check("3: indicator shown", await waitFor(`!!document.getElementById("bleBanner") && !document.getElementById("bleBanner").hidden`, 3000));
check("3: its words", (await ev(`document.querySelector("#bleBanner .ble-banner-text").textContent.replace(/\u00a0/g, " ")`)) === "operator is using this iPhone's Bluetooth");
check("3: one line", await ev(`(() => { const t = document.querySelector("#bleBanner .ble-banner-text"); return t.getBoundingClientRect().height < 24 && t.getBoundingClientRect().right <= innerWidth; })()`));
check("3: Dismiss within the screen and labelled", await ev(`(() => { const d = document.querySelector("#bleBanner .ble-banner-dismiss"); const r = d.getBoundingClientRect(); return r.width >= 30 && r.right <= innerWidth && d.getAttribute("aria-label").startsWith("Dismiss"); })()`));
check("3: right under the header", await ev(`(() => { const b = document.getElementById("bleBanner"); const h = document.querySelector(".topbar"); return b.getBoundingClientRect().top >= h.getBoundingClientRect().bottom - 1 && b.getBoundingClientRect().top < h.getBoundingClientRect().bottom + 40; })()`));
check("3: Stop button visible and within the screen", await ev(`(() => { const r = document.querySelector("#bleBanner button").getBoundingClientRect(); return r.width > 30 && r.right <= innerWidth && document.querySelector("#bleBanner button").textContent === "Stop"; })()`));
check("3: no sideways scroll", await ev(`document.documentElement.scrollWidth <= innerWidth`));
await shot("3-indicator");

// 4. Stop
await ev(`(document.querySelector("#bleBanner button").click(), true)`);
check("4: native module stopped", await waitFor(`__ble.st.stopped === true`, 3000));
check("4: the indicator goes", await waitFor(`document.getElementById("bleBanner").hidden`, 3000));
check("4: the bridge hears at once", await waitFor(`__ble.hellos.some((h) => h.status.stopped === true)`, 3000));
await openSettings();
check("4: the switch is off and the status says stopped", await waitFor(`!document.getElementById("bleAgentsToggle").checked && /Stopped/.test(document.getElementById("bleLabStatus").textContent)`, 3000));
await shot("4-stopped");
await ev(`(() => { const t = document.getElementById("bleAgentsToggle"); t.checked = true; t.dispatchEvent(new Event("change")); return true; })()`);
check("4: the switch turns agents back on", await waitFor(`__ble.st.stopped === false`, 3000));

// 5. Selectable text
const sel = await ev(`["bleLabStatus", "bleAllowList", "bleLog", "bleScanList"].map((i) => getComputedStyle(document.getElementById(i)).userSelect)`);
check("5: lab text is selectable", sel.every((s) => s !== "none"), JSON.stringify(sel));
await ev(`(document.getElementById("settingsClose").click(), true)`);
await ev(`(__ble.queue.push({ id: "cmd-2", op: "read", args: { id: "x", char: "2A19" }, agent: "operator" }), true)`);
check("5: indicator back for the next command", await waitFor(`!!document.getElementById("bleBanner") && !document.getElementById("bleBanner").hidden`, 5000));
check("5: indicator text selectable", (await ev(`getComputedStyle(document.querySelector("#bleBanner .ble-banner-text")).userSelect`)) !== "none");
check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));

// 6. A shell without BLELab
await boot("&noble=1");
await openSettings();
await sleep(1500);
check("6: no Bluetooth lab section", !(await ev(`!!document.getElementById("bleLabSection")`)));
check("6: no indicator, no ble calls", !(await ev(`!!document.getElementById("bleBanner")`)) && (await ev("window.__bleCalls")) === 0);

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
console.log(`screenshots: ${SHOTS}`);
ws.close();
cleanup();
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
