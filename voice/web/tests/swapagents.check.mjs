// Headless check: a Bluetooth talk button's press counts (Casey, 2026-11-19: [the owner's words, omitted]
//
// ). The real app.js in mock mode, the fake iPhone shell and a
// fake ButtonLink that counts presses itself (grammar 2, as build 2611181450):
//  1. Settings: Double, Triple, 4 and 5 presses pickers; his map saved before the press defaults
//     changed keeps double = "Swap to the previous agent" (written out), triple pinned agent 2; "One agent" lists the sessions; 44 px; nothing past the edge;
//     selectable text
//  2. the app gets the resolved list: a double press goes to the agent talked to before
//  3. a double press swaps to it and says its name in its voice; the app's own pick is not
//     applied twice; again swaps back (a toggle); a hold then talks to the new agent
//  4. muted: the swap happens, nothing is said, a haptic instead
//  5. Triple press set to one agent by hand: stored, the app's list follows, a triple press goes there
//  6. a reload keeps the recent agents (the swap still goes back)
//  7. Waiting for Hey: the app's name line for a button switch heard back is not a wake; later a
//     spoken "Hey X" still opens a message
// Muted audio, fake media devices only, closes what it starts.
//   node web/tests/swapagents.check.mjs        (needs Chrome and node 22; SWAP_SHOT=/path.png saves a screenshot)
import { freePort, startMock, launchChrome, checkTemp } from "./harness.mjs";
import { nameLine } from "../blindname.js";
import { rmSync, writeFileSync } from "node:fs";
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

const PROFILE = checkTemp("swapagents");
const mock = await startMock(root, PORT);
const chrome = await launchChrome(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${PROFILE}`,
  "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=390,844", "--no-first-run", "about:blank"], { stdio: "ignore" });
const cleanup = () => { mock.kill(); chrome.kill(); try { rmSync(PROFILE, { recursive: true, force: true }); } catch {} };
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
const waitFor = async (expr, ms = 20000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await ev(expr)) return true;
  return false;
};

// The fake shell, installed before app.js runs (and on a reload).
const FAKE = `(() => {
  // The page only: injected scripts run in every frame, and the usage sheet's sandboxed frame
  // (index.html tokenPageFrame since Dec 9, no allow-same-origin) throws on localStorage.
  if (window !== window.top) return;
  try { localStorage.setItem("fleetvoice.micGranted", "true"); } catch {}
  const L = {}, calls = [];
  const F = (window.__fake = { calls, frames: false, wanted: false, amp: 0, haptics: [],
    fire: (n, d) => (L[n] || []).forEach((f) => f(d)) });
  let seq = 0;
  const pcm = () => { const b = new Uint8Array(1024); for (let i = 0; i < 512; i++) { const v = Math.round((Math.random() - 0.5) * F.amp); b[2*i] = v & 255; b[2*i+1] = (v >> 8) & 255; } let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
  setInterval(() => { if (F.frames) for (let k = 0; k < 3; k++) F.fire("frames", { pcm: pcm(), seq: ++seq, t: Date.now() }); }, 96);
  const ok = (v = {}) => Promise.resolve(v);
  window.Capacitor = { Plugins: { AgentAudio: {
    addListener: (n, f) => ((L[n] ||= []).push(f), ok()),
    captureStart: () => (calls.push("captureStart"), new Promise((r) => setTimeout(() => { F.frames = F.wanted = true; r({ sampleRate: 16000, input: "MicrophoneBuiltIn" }); }, 50))),
    captureStop: () => (calls.push("captureStop"), F.frames = F.wanted = false, ok()),
    restart: () => (F.frames = true, ok({ running: true })),
    resume: () => ok({ rebuilt: [] }),
    status: () => ok({ running: F.frames }),
    setOwner: () => ok(),
    load: () => ok({ duration: 1 }), play: () => ok({ duration: 1 }), pause: () => ok({ time: 0 }), stop: () => ok(),
    seek: () => ok(), setRate: () => ok(), setVolume: () => ok(), position: () => ok({ time: 0 }),
  }, Haptics: { impact: (o) => (F.haptics.push(o?.style || "impact"), ok()), selectionChanged: () => ok(), notification: () => ok() } } };
  window.fvNative = { capture: { native: true } };
  // His phone: a button map saved before the press defaults changed (2026-11-19 evening; no
  // "pv"): its double press stays a swap to the previous agent.
  if (!localStorage.getItem("fleetvoice.buttonMap")) localStorage.setItem("fleetvoice.buttonMap", JSON.stringify({ target: "screen", gapMs: 450, devices: { dev1: { name: "PTT-M-Zello", buttons: { ptt: { press: null, hold: "talk" }, ch_up: { press: "playPrev", hold: null }, ch_down: { press: "playNext", hold: null } } } } }));
  // A fake ButtonLink that counts presses itself (grammar 2), as the installed build.
  const BL = {}, maps = [], pins = [];
  window.__btn = { maps, pins,
    select: (o) => (BL.select || []).forEach((f) => f(o)), // the app's own pick (say: false: it said the name itself)
    fire: (button, phase) => (BL.button || []).forEach((f) => f({ device: "dev1", button, phase, t: Date.now() })),
    // A run of n quick presses as the app reports it with the page awake: its run end, then its
    // own pick from the list the page sent (entry n - 2), or "none".
    presses: (n) => {
      (BL.presses || []).forEach((f) => f({ device: "dev1", button: "ptt", n, t: Date.now() }));
      const p = pins.at(-1)?.pins?.[n - 2];
      (BL.select || []).forEach((f) => f(p ? { sid: p.sid, name: p.name, index: n - 2, n, say: true } : { n, none: true }));
    } };
  window.Capacitor.Plugins.ButtonLink = {
    addListener: (n, f) => ((BL[n] ||= []).push(f), ok()),
    status: () => ok({ supported: true, multipress: { gapMs: 450, holdMs: 600, pins: 0, grammar: 2 }, devices: [{ id: "dev1", name: "PTT-M-Zello", connected: true, confidence: "confirmed",
      buttons: [{ key: "ptt", label: "Talk", main: true }, { key: "ch_up", label: "Channel up" }, { key: "ch_down", label: "Channel down" }] }] }),
    setMap: (m) => (maps.push(m), ok()),
    setPins: (p) => (pins.push(p), ok({ ok: true, count: p.pins.length })),
  };
  const N = (window.__net = { sends: [] });
  const of = window.fetch.bind(window);
  window.fetch = async (url, init) => {
    if (/api\\/sessions\\/[^/]+\\/send/.test(String(url))) N.sends.push(String(url));
    return of(url, init);
  };
})()`;

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: FAKE });
await cdp("Page.navigate", { url: `${BASE}/?mock=1` });

check("page loads with the fake shell", await waitFor("!!window.__fv && __fv.state.sessions.length > 2", 15000));
const sidOf = (name) => ev(`__fv.state.sessions.find((s) => s.name === ${JSON.stringify(name)})?.session_id`);
const HB = await sidOf("FitBot"), V2P = await sidOf("Sketch2CNC");
const hook = () => ev(`(() => {
  window.__said = [];
  const q = __fv.queue, f = q.enqueue.bind(q);
  q.enqueue = (text, v, meta) => { __said.push({ text, voice: v?.voice, name: !!meta?.agentName, sid: meta?.sid }); return f(text, v, meta); };
  __fv.state.talkMuted = false;
  window.__fvNoVad = true;
  return true;
})()`);
await hook();
// He talked to Sketch2CNC, then FitBot (on screen now): taps on their rows.
await ev(`__fv.selectSession(${JSON.stringify(V2P)}, { by: "row" }).then(() => true)`);
await ev(`__fv.selectSession(${JSON.stringify(HB)}, { by: "row" }).then(() => true)`);
check("recent agents: FitBot, then Sketch2CNC", await waitFor(`JSON.parse(localStorage.getItem("fleetvoice.recentAgents") || "[]").slice(0, 2).map((x) => x.sid).join() === ${JSON.stringify(`${HB},${V2P}`)}`, 5000),
  await ev(`localStorage.getItem("fleetvoice.recentAgents")`));

// 1. Settings
await ev("(document.querySelector('#settingsSheet').hidden = false, true)");
// The grid (2026-11-19): one Buttons line, opened; its "4 and more" line opened too.
await waitFor("!!document.getElementById('buttonsGrid')", 8000);
await ev("(document.getElementById('buttonsGrid').open = true, document.querySelector('#buttonsSection .bg-more').click(), true)");
check("1: the talk button has Double, Triple, 4, 5 and 6 presses pickers (and Single since fe4b5e02, Dec 6)", await waitFor(`document.querySelectorAll('#buttonsSection select[data-btn="dev1|ptt"][data-presses]:not([data-presses="1"])').length === 5`, 8000));
await ev("(document.getElementById('buttonsGrid').open = true, true)");
const sel = (n) => `document.querySelector('#buttonsSection select[data-btn="dev1|ptt"][data-presses="${n}"]')`;
check("1: his map from before the change: a double press still swaps to the previous agent", await ev(`${sel(2)}.value === 'swap' && ${sel(2)}.selectedOptions[0].textContent === 'Swap to the previous agent'`));
check("1: written out once (pv 2, \"2\": \"swap\"), and the app's copy says so", await waitFor(`(() => { const m = JSON.parse(localStorage.getItem("fleetvoice.buttonMap")); return m.pv === 2 && m.devices.dev1.buttons.ptt.presses["2"] === "swap" && __btn.maps.at(-1)?.map?.devices?.dev1?.buttons?.ptt?.presses?.["2"] === "swap"; })()`, 5000));
check("1: a triple press: pinned agent 2", await ev(`${sel(3)}.value === 'pin2'`));
check("1: labels in plain words", await ev(`[...document.querySelectorAll('#buttonsSection select[data-btn="dev1|ptt"][data-presses]:not([data-presses="1"])')].map((x) => x.getAttribute('aria-label')).join('|') === 'Talk, Double|Talk, Triple|Talk, 4 presses|Talk, 5 presses|Talk, 6 presses'`),
  await ev(`[...document.querySelectorAll('#buttonsSection select[data-btn="dev1|ptt"][data-presses]')].map((x) => x.getAttribute('aria-label')).join('|')`));
check("1: each cell shows its action in a few words", await ev(`document.querySelector('label[for="' + ${sel(2)}.id + '"] .bg-short').textContent === 'Swap agent'`));
check("1: the pickers offer Next, Previous, pinned agents and One agent by name", await ev(`(() => { const s = ${sel(2)}; const vals = [...s.options].map((o) => o.value); return vals.includes('next') && vals.includes('prev') && vals.includes('pin1') && vals.includes('agent:${HB}') && [...s.querySelectorAll('optgroup')].some((g) => g.label === 'One agent'); })()`));
check("1: pinned agent 1 shows whose it is", await ev(`[...${sel(2)}.options].find((o) => o.value === 'pin1').textContent.startsWith('Talk to pinned agent 1 (')`));
const lay = await ev(`(() => {
  const sec = document.querySelector('#buttonsSection');
  sec.scrollIntoView({ block: 'start' });
  const low = [...sec.querySelectorAll('select, .bg-cell')].filter((s) => s.getBoundingClientRect().height < 43.5).map((s) => s.id || s.className);
  const wide = [...sec.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => e.tagName + '#' + e.id);
  return { low, wide, scroll: document.documentElement.scrollWidth, w: innerWidth, sel: getComputedStyle(sec).userSelect || getComputedStyle(sec).webkitUserSelect };
})()`);
check("1: 44 px pickers, nothing past the phone's edge", !lay.low.length && !lay.wide.length && lay.scroll <= lay.w, JSON.stringify(lay));
check("1: its text is selectable", lay.sel !== "none", JSON.stringify(lay));
if (process.env.SWAP_SHOT) {
  await ev(`(document.querySelector('#buttonsSection .bgrid').scrollIntoView({ block: 'start' }), document.querySelector('#settingsSheet .sheet-card').scrollBy?.(0, -110), true)`);
  await sleep(300);
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(process.env.SWAP_SHOT, Buffer.from(r.result.data, "base64"));
}
await ev("(document.querySelector('#settingsSheet').hidden = true, true)");

// 2. The installed app's list
check("2: the app's list: a double press goes to Sketch2CNC (talked to before FitBot)", await waitFor(`__btn.pins.at(-1)?.pins?.[0]?.sid === ${JSON.stringify(V2P)}`, 5000),
  JSON.stringify(await ev("__btn.pins.at(-1)")));

// 3. Double press: swap, said
await ev("(__said.length = 0, true)");
await ev("(__btn.presses(2), true)");
check("3: a double press swaps to Sketch2CNC", await waitFor(`__fv.state.activeId === ${JSON.stringify(V2P)}`, 8000));
check("3: its name is said, as its own line (the agent's voice)", await waitFor(`__said.some((x) => x.name && x.sid === ${JSON.stringify(V2P)} && x.text === ${JSON.stringify(nameLine("Sketch2CNC"))})`, 5000), JSON.stringify(await ev("__said")));
check("3: the app's own pick for the same run is not applied again", await ev(`(window.__clogData || []).some((e) => e.ev === "button-pick" && e.skipped === "page decided")`));
check("3: the app's list follows: the next double press goes back to FitBot", await waitFor(`__btn.pins.at(-1)?.pins?.[0]?.sid === ${JSON.stringify(HB)}`, 5000));
await sleep(1600);
await ev("(__said.length = 0, true)");
await ev("(__btn.presses(2), true)");
check("3: again: back to FitBot (a toggle), named", await waitFor(`__fv.state.activeId === ${JSON.stringify(HB)} && __said.some((x) => x.name && x.sid === ${JSON.stringify(HB)})`, 8000), JSON.stringify(await ev("__said")));
// A hold after the switch talks to the new agent.
await fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text: "hello after the swap" }) });
const s0 = await ev(`__net.sends.filter((u) => u.includes(${JSON.stringify(HB)})).length`);
await ev("(__fake.amp = 2000, true)");
await sleep(1700);
await ev(`(__btn.fire("ptt", "down"), true)`);
await sleep(1500);
await ev(`(__btn.fire("ptt", "up"), true)`);
await sleep(300);
await ev("(__fake.amp = 0, true)");
check("3: a hold after the swap talks to FitBot", await waitFor(`__net.sends.filter((u) => u.includes(${JSON.stringify(HB)})).length > ${s0}`, 12000));

// 4. Muted
await sleep(1600);
await ev("(__fv.state.talkMuted = true, __said.length = 0, __fake.haptics.length = 0, true)");
await ev("(__btn.presses(2), true)");
check("4: muted: the swap still happens", await waitFor(`__fv.state.activeId === ${JSON.stringify(V2P)}`, 8000));
await sleep(500);
check("4: muted: nothing is said", await ev("__said.length === 0"), JSON.stringify(await ev("__said")));
check("4: muted: a haptic instead", await ev("__fake.haptics.length >= 1"));
await ev("(__fv.state.talkMuted = false, true)");

// 5. Triple press set to one agent by hand
const OP = await sidOf("Agent Operator");
await ev("(document.querySelector('#settingsSheet').hidden = false, true)");
await ev(`(() => { const s = ${sel(3)}; s.value = 'agent:${OP}'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
check("5: stored in the button map", await waitFor(`JSON.parse(localStorage.getItem("fleetvoice.buttonMap")).devices.dev1.buttons.ptt.presses["3"] === 'agent:${OP}'`, 5000));
check("5: the picker shows it", await waitFor(`${sel(3)}.value === 'agent:${OP}'`, 3000));
check("5: the app's list: entry 2 is that agent", await waitFor(`__btn.pins.at(-1)?.pins?.[1]?.sid === ${JSON.stringify(OP)}`, 5000));
await ev("(document.querySelector('#settingsSheet').hidden = true, true)");
await sleep(1600);
await ev("(__said.length = 0, true)");
await ev("(__btn.presses(3), true)");
check("5: a triple press goes to it, named", await waitFor(`__fv.state.activeId === ${JSON.stringify(OP)} && __said.some((x) => x.name && x.sid === ${JSON.stringify(OP)})`, 8000), JSON.stringify(await ev("__said")));

// 6. A reload keeps the recent agents
await cdp("Page.reload");
check("6: reloaded", await waitFor("!!window.__fv && __fv.state.sessions.length > 2 && !!__fv.state.activeId", 15000));
await hook();
check("6: the recent agents survive: a double press goes back to Sketch2CNC", await waitFor(`__btn.pins.at(-1)?.pins?.[0]?.sid === ${JSON.stringify(V2P)}`, 8000),
  JSON.stringify(await ev(`[localStorage.getItem("fleetvoice.recentAgents"), JSON.stringify(__btn.pins.at(-1))]`)));

// 7. A button switch's name line heard back is not a wake (Casey, 2026-11-19: [the owner's words, omitted]
// ).
await ev(`(() => {
  window.__chimes = [];
  const c = __fv.cues, f = c.chime.bind(c);
  c.chime = (name, o) => (__chimes.push(name), f(name, o));
  return true;
})()`);
await ev("__fv.enterStandby('test').then?.(() => true) ?? true");
check("7: Waiting for Hey", await waitFor("__fv.state.micOn && __fv.state.standby && !__fv.state.dict", 8000));
await sleep(1600);
// The app said the name (a pick it made itself, say: false); the Waiting for Hey mic hears that
// name line: never a wake (12:11 PM: it opened a message to OperatorLab with the wake tone).
const to7 = (await ev("__fv.state.activeId")) === HB ? V2P : HB;
const name7 = await ev(`__fv.state.sessions.find((s) => s.session_id === ${JSON.stringify(to7)})?.name`);
await ev("(__chimes.length = 0, true)");
const since7b = await ev("(window.__clogData || []).length");
await ev(`(__btn.select({ sid: ${JSON.stringify(to7)}, index: 0, n: 2, say: false }), true)`);
check("7: the app's pick switches", await waitFor(`__fv.state.activeId === ${JSON.stringify(to7)}`, 8000));
await fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text: nameLine(name7) }) });
await ev("(__fv.inject(1.2, {}), true)");
check("7: the name line heard back is dropped as the switch's echo", await waitFor(`(window.__clogData || []).slice(${since7b}).some((e) => e.ev === "wake-switch-echo")`, 8000),
  JSON.stringify((await ev(`(window.__clogData || []).slice(${since7b})`)).filter((e) => /wake|dictation/.test(e.ev))));
await sleep(800);
check("7: no message opened, no wake tone, still Waiting for Hey", await ev("!__fv.state.dict && !__chimes.includes('wake') && __fv.state.standby && __fv.state.micOn"), JSON.stringify(await ev("__chimes")));
// Later, his own "Hey X" works as before.
await sleep(6200);
await fetch(`${BASE}/mock/stt`, { method: "POST", body: JSON.stringify({ text: `Hey ${name7}` }) });
await ev("(__fv.inject(1.2, {}), true)");
check("7: later, a spoken Hey X opens a message as before", await waitFor("!!__fv.state.dict", 8000));
check("no page errors", errors.length === 0, errors.join("\n").slice(0, 600));
console.log(fails ? `\n${fails} failed` : "\nall passed");
cleanup();
process.exit(fails ? 1 : 0);
