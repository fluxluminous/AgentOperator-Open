// Run: node web/tests/blelab.test.mjs
// The page side of the Bluetooth lab (web/blelab.js) against a fake BLELab plugin and a fake
// bridge: commands from the long-poll run once in the native module and their answers go back,
// the native log is uploaded (and caught up after the page was frozen), the header indicator
// and its Stop, the lab section, and nothing at all without the plugin.
import assert from "node:assert/strict";
import { bannerText, createBannerGate, isIPhone, statusText, logLine, createPump, createUploader, mountBleLab, LAB_TITLE, AGENTS_TITLE, labOptions, LAB_PICK_TITLE } from "../blelab.js";

let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log("ok  ", name);
  } catch (e) {
    failed++;
    console.log("FAIL", name, "\n   ", e?.message || e);
  }
}
const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle(n = 20) { for (let i = 0; i < n; i++) await tick(); }

// --- pure ---
await test("bannerText: only while an agent drives Bluetooth and not stopped", () => {
  assert.equal(bannerText(null), null);
  assert.equal(bannerText({ agentActive: false }), null);
  assert.equal(bannerText({ agentActive: true, agent: "operator" }), "operator is using this iPhone's Bluetooth");
  assert.equal(bannerText({ agentActive: true }), "An agent is using this iPhone's Bluetooth");
  assert.equal(bannerText({ agentActive: true, agent: "operator" }, false), "operator is using this device's Bluetooth");
  assert.equal(bannerText({ agentActive: true, agent: "operator", stopped: true }), null);
});
await test("isIPhone: iPad (and iPad posing as a Mac) is not", () => {
  assert.equal(isIPhone({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" }), true);
  assert.equal(isIPhone({ userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)" }), false);
  assert.equal(isIPhone({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 5 }), false);
});
await test("banner gate: dismiss holds for the session; new session, new connection or first write bring it back", () => {
  const g = createBannerGate();
  const on = (agent, ids = []) => ({ agentActive: true, agent, connected: ids.map((id) => ({ id, byAgent: true })) });
  g.onStatus(on("A"));
  g.dismiss(on("A"));
  assert.equal(g.hidden, true);
  g.onStatus({ ...on("A"), scanning: true });
  assert.equal(g.hidden, true, "same session, still scanning");
  g.onStatus(on("A", ["d1"]));
  assert.equal(g.hidden, false, "connected a new device");
  g.dismiss(on("A", ["d1"]));
  g.onStatus(on("A", ["d1"]));
  assert.equal(g.hidden, true);
  g.onLog({ kind: "write", agent: "the owner" });
  assert.equal(g.hidden, true, "the owner's own write does not count");
  g.onLog({ kind: "write", agent: "A" });
  assert.equal(g.hidden, false, "started writing");
  g.dismiss(on("A", ["d1"]));
  g.onLog({ kind: "write", agent: "A" });
  assert.equal(g.hidden, true, "dismissed while writing: stays hidden");
  g.onStatus(on("B", ["d1"]));
  assert.equal(g.hidden, false, "another agent");
  g.dismiss(on("B"));
  g.onStatus({ agentActive: false });
  g.onStatus(on("B"));
  assert.equal(g.hidden, false, "same agent after its session ended");
  g.dismiss(on("B"));
  g.onLog({ kind: "session-start", agent: "B" });
  assert.equal(g.hidden, false, "a session-start in the log also counts");
});
await test("statusText: plain words", () => {
  assert.match(statusText({ radio: "not started" }), /asks for permission the first time/);
  assert.match(statusText({ radio: "poweredOn", scanning: true, connected: [{ id: "abc12345-x", name: "Test Ring", notifying: ["FFE0/FFE1"] }], agentActive: true, agent: "operator" }),
    /Bluetooth on\. Scanning\. Connected: Test Ring\. 1 subscription\. Agent: operator\./);
  assert.equal(statusText({ stopped: true, radio: "poweredOn" }), "Stopped: agents cannot use Bluetooth.");
  assert.match(statusText({ radio: "unauthorized" }), /Settings > Agent Operator > Bluetooth/);
});
await test("logLine: one readable line", () => {
  const l = logLine({ t: 0, kind: "notify", name: "Test Ring", char: "FFE1", hex: "01", decoded: { u8: 1 } });
  assert.match(l, /notify {2}Test Ring {2}FFE1 {2}01$/);
  assert.match(logLine({ t: 0, kind: "read", id: "abcdef123456", char: "2A19", hex: "57", decoded: { known: "battery 87%" } }), /abcdef12 {2}2A19 {2}57 {2}\(battery 87%\)/);
  assert.match(logLine({ t: 0, kind: "seen", name: "Meter 7", rssi: -60, blocked: "glucose meter" }), /-60 dBm {2}blocked: glucose meter/);
  assert.match(logLine({ t: 0, kind: "refused", name: "Test Ring", reason: "Writes are off", agent: "operator" }), /Writes are off {2}by operator/);
});

// --- fakes ---
function fakePlugin(st = {}) {
  const calls = [];
  let listener = null;
  const status = { supported: true, radio: "not started", stopped: false, agentActive: false, allow: [], connected: [], ...st };
  const P = {
    calls, status,
    fire: (ev) => listener?.(ev),
    status: async () => (calls.push(["status"]), { ...status }),
    run: async (o) => {
      calls.push(["run", o]);
      if (o.op === "scan") return { ok: true, data: { devices: [{ id: "abc12345-1", name: "Test Ring", rssi: -50 }] } };
      if (o.op === "write") return { ok: false, code: "not_allowed", message: "Writes are off." };
      if (o.op === "boom") throw new Error("native crashed");
      return { ok: true, data: { op: o.op } };
    },
    log: async (o) => (calls.push(["log", o]), { entries: P.entries.filter((e) => e.seq > (o.since || 0)), seq: P.seq }),
    entries: [], seq: 0,
    setStopped: async ({ on }) => (calls.push(["setStopped", on]), Object.assign(status, { stopped: on, agentActive: false }), { ...status }),
    removeAllow: async ({ key }) => (calls.push(["removeAllow", key]), { removed: true }),
    addListener: (name, f) => { if (name === "ble") listener = f; },
  };
  return P;
}
function fakeApi(queue = []) {
  const got = { results: [], logs: [], hellos: [], removed: [] };
  let wake = null;
  const api = {
    got, queue,
    push(c) { queue.push(c); wake?.(); },
    async next() {
      if (!queue.length) await new Promise((r) => { wake = r; setTimeout(r, 30); });
      return { commands: queue.splice(0) };
    },
    async result(id, body) { got.results.push([id, body]); return { ok: true }; },
    async log(device, entries) { if (api.failLog) throw new Error("down"); got.logs.push(...entries); return { added: entries.length }; },
    async hello(device, name, status) { got.hellos.push(status); return { end_session: api.endSession || false }; },
    async removeAllow(key) { got.removed.push(key); return { removed: true }; },
  };
  return api;
}

await test("pump: each command runs once in the native module and its answer goes back", async () => {
  const P = fakePlugin();
  const api = fakeApi();
  const pump = createPump({ P, api, device: "dev-1", wait: 0 });
  pump.start();
  api.push({ id: "c1", op: "scan", args: { seconds: 2 }, agent: "operator" });
  api.push({ id: "c1", op: "scan", args: {}, agent: "operator" }); // the same id again: not run twice
  api.push({ id: "c2", op: "write", args: { id: "x", char: "FFE1", hex: "01" }, agent: "operator" });
  api.push({ id: "c3", op: "boom", args: {}, agent: "operator" });
  for (let i = 0; i < 40 && api.got.results.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
  pump.stop();
  const runs = P.calls.filter((c) => c[0] === "run").map((c) => c[1]);
  assert.deepEqual(runs.map((r) => [r.op, r.agent, r.source]), [["scan", "operator", "agent"], ["write", "operator", "agent"], ["boom", "operator", "agent"]]);
  assert.deepEqual(runs[0].args, { seconds: 2 });
  const [r1, r2, r3] = api.got.results;
  assert.equal(r1[0], "c1");
  assert.deepEqual(r1[1], { device: "dev-1", ok: true, data: { devices: [{ id: "abc12345-1", name: "Test Ring", rssi: -50 }] }, code: "", message: "" });
  assert.equal(r2[1].ok, false);
  assert.equal(r2[1].code, "not_allowed");
  assert.equal(r3[1].code, "failed");
  assert.match(r3[1].message, /native crashed/);
});

await test("pump: a failing bridge backs off and stops when asked", async () => {
  const P = fakePlugin();
  let calls = 0;
  const api = { next: async () => { calls++; throw new Error("HTTP 502"); }, result: async () => {} };
  const pump = createPump({ P, api, device: "d" });
  pump.start();
  await settle();
  pump.stop();
  assert.equal(calls, 1);
  assert.equal(pump.running, false);
});

await test("uploader: batches, never sends an entry twice, retries, catches up after a freeze", async () => {
  const P = fakePlugin();
  const api = fakeApi();
  const up = createUploader({ P, api, device: "d" });
  up.add({ seq: 1, kind: "radio" });
  up.add({ seq: 1, kind: "radio" });
  up.add({ seq: 2, kind: "seen" });
  await up.flush();
  assert.deepEqual(api.got.logs.map((e) => e.seq), [1, 2]);
  up.add({ seq: 2, kind: "seen" }); // already sent
  assert.equal(up.pending, 0);
  api.failLog = true;
  up.add({ seq: 3, kind: "notify" });
  await up.flush();
  assert.equal(up.pending, 1);
  api.failLog = false;
  P.entries = [{ seq: 3, kind: "notify" }, { seq: 4, kind: "notify" }, { seq: 5, kind: "notify" }];
  P.seq = 5;
  await up.catchUp(); // the page was frozen: entries 4 and 5 only exist natively
  assert.deepEqual(api.got.logs.map((e) => e.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(P.calls.find((c) => c[0] === "log")[1], { since: 2, limit: 2000 });
  P.entries = [{ seq: 1, kind: "radio" }];
  P.seq = 1; // the app restarted: its log starts again
  await up.catchUp();
  await up.catchUp();
  assert.equal(api.got.logs.at(-1).seq, 1);
});

// --- mounted, with a tiny DOM ---
function el(tag) {
  const e = {
    tag, id: "", className: "", children: [], checked: false, disabled: false, hidden: false, listeners: {}, attrs: {}, _text: "",
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); },
    set textContent(t) { this._text = String(t); this.children = []; },
    get firstChild() { return this.children[0]; },
    appendChild(c) { this.children.push(c); c.parent = this; return c; },
    append(...cs) { for (const c of cs) this.appendChild(c); },
    replaceChildren(...cs) { this.children = []; this.append(...cs); },
    after(n) { const p = this.parent || body; const i = p.children.indexOf(this); p.children.splice(i + 1, 0, n); n.parent = p; },
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(t, f) { (this.listeners[t] ||= []).push(f); },
    click() { for (const f of this.listeners.click || []) f({ target: this }); },
    querySelector(sel) {
      const id = sel.replace(/^#/, "");
      const walk = (n) => { if (n.id === id) return n; for (const c of n.children) { const r = walk(c); if (r) return r; } return null; };
      return walk(this);
    },
    set innerHTML(h) {
      this.children = [];
      for (const m of h.matchAll(/<(\w+)[^>]*id="(\w+)"/g)) { const c = el(m[1]); c.id = m[2]; this.appendChild(c); }
      this._html = h;
    },
    get innerHTML() { return this._html || ""; },
  };
  return e;
}
const body = el("body");
const docListeners = {};
globalThis.document = {
  visibilityState: "visible",
  body,
  createElement: (t) => el(t),
  getElementById: (id) => body.querySelector(`#${id}`),
  addEventListener: (t, f) => (docListeners[t] ||= []).push(f),
};
globalThis.setInterval = () => 0; // no timers in the test

function ctxFor(card, api) {
  const got = { flashes: [], logs: [] };
  const header = el("header");
  body.appendChild(header);
  return { got, api, deviceId: () => "dev-1", deviceName: () => "iPhone", settingsCard: () => card, header: () => header,
    flash: (t) => got.flashes.push(t), clog: (ev, d) => got.logs.push([ev, d]) };
}

await test("labOptions: the phone in use first, the lab phone picked, this phone and state marked (B-070)", () => {
  const st = { lab_phone: { setting: "dev-b20e9f98", device: "dev-b20e9f988f12" },
    phones: [{ device: "dev-927fc226", name: "iPhone", present: true, stopped: true },
             { device: "dev-b20e9f988f12", name: "iPhone", present: false }] };
  const o = labOptions(st, "dev-927fc226");
  assert.deepEqual(o.map((x) => x.value), ["", "dev-927fc226", "dev-b20e9f988f12"]);
  assert.deepEqual(o.map((x) => x.selected), [false, false, true]);
  assert.equal(o[1].label, "iPhone (927fc226, this phone, stopped)");
  assert.equal(o[2].label, "iPhone (b20e9f98, app not open)");
  assert.equal(labOptions({ phones: [] }, "x")[0].selected, true, "not set: the phone in use");
  const away = labOptions({ lab_phone: { setting: "dev-gone", device: null }, phones: [] }, "x");
  assert.deepEqual(away.map((x) => [x.value, x.selected]), [["", false], ["dev-gone", true]]);
});

await test("picker: next to the switch, lists the phones and saves bleLabDevice on the bridge", async () => {
  const api = fakeApi();
  const saved = [];
  api.labStatus = async () => ({ lab_phone: null, phones: [{ device: "dev-1", name: "iPhone", present: true }, { device: "dev-lab", name: "iPhone", present: true }] });
  api.setLab = async (v, by) => { saved.push([v, by]); return { ok: true }; };
  const card = el("div");
  const lab = mountBleLab(ctxFor(card, api), fakePlugin({}));
  await settle();
  lab.pump.stop();
  const sec = card.querySelector("#bleAgentsSection");
  assert.ok(sec.innerHTML.includes(LAB_PICK_TITLE));
  const pick = sec.querySelector("#bleLabPick");
  assert.deepEqual(pick.children.map((c) => c.value), ["", "dev-1", "dev-lab"]);
  for (const f of pick.listeners.change) await f({ target: { value: "dev-lab" } });
  assert.deepEqual(saved, [["dev-lab", "dev-1"]]);
});

await test("no plugin (desktop, old shell): nothing mounts", () => {
  assert.equal(mountBleLab(ctxFor(el("div"), fakeApi()), undefined), null);
  assert.equal(mountBleLab(ctxFor(el("div"), fakeApi()), { status: async () => ({}) }), null);
});

await test("lab section: status, allow list with Remove, log; no radio started by opening it", async () => {
  const P = fakePlugin({ allow: [{ name: "Test Ring", identifier: "abc12345-1", note: "button test" }] });
  const api = fakeApi();
  const card = el("div");
  const lab = mountBleLab(ctxFor(card, api), P);
  await settle();
  lab.pump.stop();
  const sec = card.querySelector("#bleLabSection");
  assert.ok(sec && sec.innerHTML.includes(LAB_TITLE));
  assert.match(sec.querySelector("#bleLabStatus").textContent, /permission the first time/);
  assert.ok(!P.calls.some((c) => c[0] === "run"), "mounting runs no command (so no permission prompt)");
  assert.equal(card.querySelector("#bleAgentsSection").querySelector("#bleAgentsToggle").checked, true, "the switch sits outside the lab (Dec 18)");
  assert.equal(sec.querySelector("#bleAgentsToggle"), null, "not inside the Developer-only lab");
  assert.ok(card.querySelector("#bleAgentsSection").innerHTML.includes(AGENTS_TITLE));
  const allow = sec.querySelector("#bleAllowList");
  assert.match(allow.textContent, /Test Ring · abc12345 · button test/);
  assert.ok(api.got.hellos.length >= 1, "hello with the lab's status");
  allow.children[0].children[1].click(); // Remove
  await settle();
  assert.deepEqual(P.calls.find((c) => c[0] === "removeAllow"), ["removeAllow", "abc12345-1"]);
  assert.deepEqual(api.got.removed, ["abc12345-1"]);
  P.fire({ kind: "log", entry: { seq: 9, t: 0, kind: "notify", name: "Test Ring", char: "FFE1", hex: "01" } });
  assert.match(sec.querySelector("#bleLog").textContent, /notify {2}Test Ring {2}FFE1 {2}01/);
  sec.querySelector("#bleScanBtn").click(); // the owner's own scan
  await settle();
  const scan = P.calls.find((c) => c[0] === "run")[1];
  assert.deepEqual([scan.op, scan.source], ["scan", "owner"]);
  assert.match(sec.querySelector("#bleScanList").textContent, /Test Ring · -50 dBm/);
});

await test("header indicator while an agent drives Bluetooth; Stop disconnects and blocks", async () => {
  const P = fakePlugin();
  const api = fakeApi();
  const card = el("div");
  const ctx = ctxFor(card, api);
  const lab = mountBleLab(ctx, P);
  await settle();
  lab.pump.stop();
  assert.equal(document.getElementById("bleBanner"), null);
  P.fire({ kind: "state", status: { ...P.status, radio: "poweredOn", agentActive: true, agent: "operator" } });
  const b = document.getElementById("bleBanner");
  assert.ok(b && !b.hidden);
  assert.equal(b.firstChild.textContent, "operator\u00a0is using this iPhone's Bluetooth", "a space the flex layout keeps (Dec 18)");
  assert.equal(b.firstChild.children[1].textContent[0], "\u00a0");
  assert.equal(b.children[1].attrs["aria-label"], "Stop agents using this iPhone's Bluetooth");
  assert.equal(b.children[2].attrs["aria-label"], "Dismiss (the agent keeps using Bluetooth)");
  assert.equal(b.parent, body, "right after the header");
  b.children[1].click(); // Stop
  await settle();
  assert.deepEqual(P.calls.find((c) => c[0] === "setStopped"), ["setStopped", true]);
  assert.equal(b.hidden, true);
  assert.equal(card.querySelector("#bleAgentsToggle").checked, false);
  assert.equal(api.got.hellos.at(-1).stopped, true, "the bridge hears at once");
  const t = card.querySelector("#bleAgentsToggle");
  t.checked = true;
  for (const f of t.listeners.change) f({ target: t });
  await settle();
  assert.deepEqual(P.calls.filter((c) => c[0] === "setStopped").at(-1), ["setStopped", false]);
});

await test("Dismiss hides the indicator without stopping; a new session shows it again", async () => {
  body.children = [];
  const P = fakePlugin();
  const card = el("div");
  const lab = mountBleLab(ctxFor(card, fakeApi()), P);
  await settle();
  lab.pump.stop();
  const active = { ...P.status, radio: "poweredOn", agentActive: true, agent: "OperatorLab" };
  P.fire({ kind: "state", status: active });
  const b = document.getElementById("bleBanner");
  assert.equal(b.firstChild.textContent, "OperatorLab\u00a0is using this iPhone's Bluetooth");
  b.children[2].click(); // Dismiss
  await settle();
  assert.equal(b.hidden, true);
  assert.equal(P.calls.some((c) => c[0] === "setStopped"), false, "Dismiss never stops");
  assert.equal(card.querySelector("#bleAgentsToggle").checked, true, "Settings still offers the switch");
  P.fire({ kind: "state", status: { ...active, scanning: true } });
  assert.equal(b.hidden, true, "stays hidden for that session");
  P.fire({ kind: "log", entry: { seq: 1, kind: "write", agent: "OperatorLab", id: "x", char: "FFE1", hex: "01" } });
  assert.equal(b.hidden, false, "back when it starts writing");
  b.children[2].click();
  P.fire({ kind: "state", status: { ...active, agentActive: false } });
  P.fire({ kind: "state", status: active });
  assert.equal(b.hidden, false, "back for a new session");
});

await test("resume from the bridge (fleet ble_resume) clears only the Stop, he can stop again", async () => {
  const P = fakePlugin();
  const api = fakeApi();
  const card = el("div");
  const ctx = ctxFor(card, api);
  const lab = mountBleLab(ctx, P);
  await settle();
  lab.pump.stop();
  await lab.setStopped(true);
  assert.equal(card.querySelector("#bleAgentsToggle").checked, false);
  assert.match(card.querySelector("#bleAgentsStatus").textContent, /Stopped/);
  await lab.pump.runOne({ id: "r1", op: "resume", args: { quote: "turn it on" }, agent: "FitBot" });
  assert.deepEqual(P.calls.filter((c) => c[0] === "setStopped").at(-1), ["setStopped", false]);
  assert.ok(!P.calls.some((c) => c[0] === "run" && c[1].op === "resume"), "never sent to the native run");
  const [id, body] = api.got.results.at(-1);
  assert.equal(id, "r1");
  assert.equal(body.ok, true);
  assert.equal(body.data.status.stopped, false);
  assert.equal(card.querySelector("#bleAgentsToggle").checked, true);
  assert.match(ctx.got.flashes.at(-1), /FitBot asked, on your words/);
  await lab.setStopped(true); // his own Stop still wins
  assert.equal(card.querySelector("#bleAgentsToggle").checked, false);
  assert.equal(api.got.hellos.at(-1).stopped, true);
});

await test("banner shows the agent's shown name with a space after it", async () => {
  body.children = [];
  const P = fakePlugin();
  const card = el("div");
  const lab = mountBleLab({ ...ctxFor(card, fakeApi()), agentName: (raw) => (raw === "fitbot" ? "FitBot" : "") }, P);
  await settle();
  lab.pump.stop();
  P.fire({ kind: "state", status: { ...P.status, radio: "poweredOn", agentActive: true, agent: "fitbot" } });
  const b = document.getElementById("bleBanner");
  assert.equal(b.firstChild.children[0].textContent, "FitBot");
  assert.equal(b.firstChild.textContent, "FitBot\u00a0is using this iPhone's Bluetooth");
});

await test("pairing request: the owner is told on screen", async () => {
  const P = fakePlugin();
  const card = el("div");
  const ctx = ctxFor(card, fakeApi());
  const lab = mountBleLab(ctx, P);
  await settle();
  lab.pump.stop();
  P.fire({ kind: "pairing", id: "x", name: "Secure Button", message: "Secure Button asked to pair. Agents stopped using it." });
  assert.equal(ctx.got.flashes.at(-1), "Secure Button asked to pair. Agents stopped using it.");
  const att = card.querySelector("#bleLabAttention");
  assert.equal(att.hidden, false);
  assert.match(att.textContent, /asked to pair/);
});

await test("the bridge ends an idle session: the page tells the native module", async () => {
  const P = fakePlugin();
  const api = fakeApi();
  api.endSession = true;
  const lab = mountBleLab(ctxFor(el("div"), api), P);
  await settle();
  lab.pump.stop();
  const end = P.calls.find((c) => c[0] === "run" && c[1].op === "end_session");
  assert.ok(end, "end_session run");
});

await test("hidden page: the long-poll stops; visible again: it runs and catches up the log", async () => {
  const P = fakePlugin();
  const api = fakeApi();
  const lab = mountBleLab(ctxFor(el("div"), api), P);
  await settle();
  assert.equal(lab.pump.running, true);
  document.visibilityState = "hidden";
  for (const f of docListeners.visibilitychange) f();
  assert.equal(lab.pump.running, false);
  document.visibilityState = "visible";
  const before = P.calls.filter((c) => c[0] === "log").length;
  for (const f of docListeners.visibilitychange) f();
  await settle();
  assert.equal(lab.pump.running, true);
  assert.ok(P.calls.filter((c) => c[0] === "log").length > before, "catch-up read of the native log");
  lab.pump.stop();
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
process.exit(0);
