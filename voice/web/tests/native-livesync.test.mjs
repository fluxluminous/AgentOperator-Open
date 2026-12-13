// Run: node web/tests/native-livesync.test.mjs
// 2026-11-11, background audio: the shell says "conversation" only when the state changes, so
// a page reloaded by a web deploy during a live conversation never heard it; hidden, it handed
// the audio to WebKit, native stopped, iOS froze the page and the thinking sound and the reply
// stopped (his phone, 14:23, 14:53, 15:00, 15:02). The page now adopts the shell's state at
// load (status().live), on every return, and from every conversation() answer; a page loaded
// while hidden waits for that answer before it decides.
import assert from "node:assert/strict";

const docListeners = {};
globalThis.performance ||= { now: () => Date.now() };
globalThis.document = { visibilityState: "visible", addEventListener: (t, f) => (docListeners[t] ||= []).push(f) };
globalThis.location = { search: "" };
globalThis.localStorage = { getItem: () => null };
globalThis.Audio = class {
  constructor() {
    this.paused = true;
  }
  setAttribute() {}
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
};
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

/** A shell like builds 2611111238 / 2611111351: status() carries live as a boolean,
 * configure's live is the minutes setting, conversation() answers with the status. */
function makeShell({ live = false, core = true, statusDelay = 0 } = {}) {
  const shell = {
    live,
    calls: [],
    listeners: {},
    addListener(n, f) {
      (this.listeners[n] ||= []).push(f);
    },
    configure() {
      this.calls.push("configure");
      return Promise.resolve({ core: "voicecore", idle: "pause", headset: "hfp", hold: 0, guard: true, live: 10 });
    },
    async status() {
      this.calls.push("status");
      if (statusDelay) await tick(statusDelay);
      return { running: true, live: this.live, liveMinutes: 10 };
    },
    conversation({ live: l }) {
      this.calls.push("conversation:" + l);
      if (l) this.live = true;
      return Promise.resolve({ live: this.live });
    },
    setOwner({ native }) {
      this.calls.push("setOwner:" + native);
      return Promise.resolve({});
    },
    background({ keep }) {
      this.calls.push("background:" + keep);
      return Promise.resolve({ keep });
    },
    captureStart() {
      return Promise.resolve({});
    },
    captureStop() {
      return Promise.resolve();
    },
    backlog() {
      return Promise.resolve({ frames: [], more: false, dropped: 0 });
    },
  };
  globalThis.window = {
    fvNative: { capture: { native: true, version: 3, background: true, core } },
    Capacitor: { Plugins: { AgentAudio: shell } },
    listeners: [],
    addEventListener(t, f) {
      if (t === "fvnative") this.listeners.push(f);
    },
  };
  return shell;
}

let gen = 0;
/** A fresh page (a reload): a new module instance, its own visibility listener. */
async function loadPage(visible) {
  for (const k of Object.keys(docListeners)) delete docListeners[k];
  document.visibilityState = visible ? "visible" : "hidden";
  const ne = await import(`../native-engine.js?page=${++gen}`);
  const logs = [];
  ne.setNativeLog((ev, d) => logs.push({ ev, ...d }));
  ne.startNativeAudio();
  return { ne, logs };
}
const setVisible = (v) => {
  document.visibilityState = v ? "visible" : "hidden";
  for (const f of docListeners.visibilitychange || []) f();
};

let passed = 0;
const test = async (n, f) => {
  await f();
  passed++;
  console.log("ok", n);
};

await test("reloaded during a live conversation: the page adopts it; a hide keeps native (no WebKit hand-off)", async () => {
  const shell = makeShell({ live: true });
  const { ne, logs } = await loadPage(true);
  await tick();
  assert.equal(ne.nativeConversationLive(), true);
  assert.ok(logs.some((l) => l.ev === "native-conversation-sync" && l.live === true && l.why === "load"));
  assert.ok(shell.calls.indexOf("configure") < shell.calls.indexOf("status"), "configure goes first");
  setVisible(false);
  await tick();
  assert.ok(shell.calls.includes("background:true"), "kept");
  assert.ok(!shell.calls.includes("setOwner:false"), "no hand-off to WebKit");
  assert.ok(logs.some((l) => l.ev === "native-bg-keep" && l.on === true));
  setVisible(true);
  await tick();
});

await test("loaded while hidden (a deploy reload in the background) with a live conversation: kept", async () => {
  const shell = makeShell({ live: true, statusDelay: 50 });
  const { ne } = await loadPage(false);
  await tick(5);
  assert.ok(!shell.calls.includes("setOwner:false"), "waits for the shell's answer");
  await tick(80);
  assert.equal(ne.nativeConversationLive(), true);
  assert.ok(shell.calls.includes("background:true"));
  assert.ok(!shell.calls.includes("setOwner:false"));
  setVisible(true);
  await tick();
});

await test("loaded while hidden, nothing live: the old hand-off", async () => {
  const shell = makeShell({ live: false });
  const { ne } = await loadPage(false);
  await tick(20);
  assert.equal(ne.nativeConversationLive(), false);
  assert.ok(shell.calls.includes("setOwner:false"));
  assert.ok(!shell.calls.includes("background:true"));
});

await test("a shell that never answers status: the hidden page still decides within 1.5 s", async () => {
  const shell = makeShell({ live: true });
  shell.status = () => new Promise(() => {});
  const { ne } = await loadPage(false);
  await tick(1600);
  assert.equal(ne.nativeConversationLive(), false);
  assert.ok(shell.calls.includes("setOwner:false"));
});

await test("visible page, not live at load; a conversation() answer makes it live (no state event needed)", async () => {
  const shell = makeShell({ live: false });
  const { ne } = await loadPage(true);
  await tick();
  assert.equal(ne.nativeConversationLive(), false);
  await ne.nativeMic.acquire("hold"); // a press says a turn to the shell
  await tick();
  assert.ok(shell.calls.includes("conversation:true"));
  assert.equal(ne.nativeConversationLive(), true);
  ne.nativeMic.release?.("hold");
  setVisible(false);
  await tick();
  assert.ok(shell.calls.includes("background:true"));
  assert.ok(!shell.calls.includes("setOwner:false"));
  setVisible(true);
  await tick();
});

await test("a conversation that ended while away is adopted on the return", async () => {
  const shell = makeShell({ live: true });
  const { ne } = await loadPage(true);
  await tick();
  assert.equal(ne.nativeConversationLive(), true);
  setVisible(false);
  await tick();
  shell.live = false; // lapsed in the shell while the page was frozen (no event reached it)
  setVisible(true);
  await tick(5);
  for (const f of window.listeners) f({ detail: { type: "appActive" } }); // the shell: app active
  await tick(20);
  assert.equal(ne.nativeConversationLive(), false);
});

await test("older shells (no core flag): no status call, the old hand-off", async () => {
  const shell = makeShell({ live: true, core: false });
  const { ne } = await loadPage(true);
  await tick();
  assert.ok(!shell.calls.includes("status"));
  assert.equal(ne.nativeConversationLive(), false);
  setVisible(false);
  await tick();
  assert.ok(shell.calls.includes("setOwner:false"));
});

console.log(`native-livesync: ${passed} passed`);
