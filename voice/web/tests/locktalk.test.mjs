// Run: node web/tests/locktalk.test.mjs
// The page side of the lock screen talk button (web/locktalk.js) against a fake PushToTalk
// plugin: which recordings the page takes, which it leaves to the app, how app-sent ones are
// shown, and that a shell without the plugin (or one that says unsupported) shows nothing.
import assert from "node:assert/strict";
import { itemAction, pcmFromBase64, TalkWindows, statusText, autoText, canRetry, pressRejoins, plainError, mountLockTalk, LOCKTALK_LABEL, deviceToken, holdSeconds, cueMode, staleNote, toneGainDb } from "../locktalk.js";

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

// --- pure ---
await test("itemAction: recording for the open session is taken", () => {
  assert.equal(itemAction({ uid: "a", sid: "s1", state: "recorded" }, { activeId: "s1" }), "claim");
  assert.equal(itemAction({ uid: "a", sid: "", state: "recorded" }, { activeId: "s1" }), "claim");
});
await test("itemAction: another session's recording is left to the app", () => {
  assert.equal(itemAction({ uid: "a", sid: "s2", state: "recorded" }, { activeId: "s1" }), "release");
});
await test("itemAction: app-sent is shown once, then forgotten", () => {
  assert.equal(itemAction({ uid: "a", sid: "s2", state: "sent", text: "hi" }, { activeId: "s1" }), "show-sent");
  assert.equal(itemAction({ uid: "a", sid: "s2", state: "sent" }, { activeId: "s1", handled: () => true }), "done");
});
await test("itemAction: in flight or mid-upload waits", () => {
  assert.equal(itemAction({ uid: "a", sid: "s1", state: "recorded", inflight: true }, { activeId: "s1" }), "wait");
  for (const st of ["recording", "uploading", "transcribed", "sending"]) {
    assert.equal(itemAction({ uid: "a", sid: "s1", state: st }, { activeId: "s1" }), "wait", st);
  }
});
await test("itemAction: a claim lost in a reload is taken again; failed waits for its session", () => {
  assert.equal(itemAction({ uid: "a", sid: "s1", state: "claimed" }, { activeId: "s1" }), "claim");
  assert.equal(itemAction({ uid: "a", sid: "s1", state: "claimed" }, { activeId: "s1", handled: () => true }), "done");
  assert.equal(itemAction({ uid: "a", sid: "s2", state: "failed" }, { activeId: "s1" }), "wait");
  assert.equal(itemAction({ uid: "a", sid: "s1", state: "failed" }, { activeId: "s1" }), "claim");
});
await test("pcmFromBase64: Int16 little endian to float", () => {
  const b = Buffer.alloc(6);
  b.writeInt16LE(16384, 0);
  b.writeInt16LE(-32768, 2);
  b.writeInt16LE(0, 4);
  const f = pcmFromBase64(b.toString("base64"));
  assert.deepEqual([...f], [0.5, -1, 0]);
});
await test("TalkWindows: open and closed windows overlap with a pad", () => {
  const w = new TalkWindows();
  w.begin(1000);
  assert.ok(w.overlaps(0, 900)); // ends within the pad before the open window
  w.end(5000);
  assert.ok(w.overlaps(2000, 3000));
  assert.ok(w.overlaps(5400, 7000));
  assert.ok(!w.overlaps(6000, 8000));
  assert.ok(!w.overlaps(0, 300));
});
await test("statusText", () => {
  assert.equal(statusText({ enabled: false }), "Off.");
  assert.match(statusText({ enabled: true, joined: true, target: "FitBot" }), /FitBot/);
  assert.match(statusText({ enabled: true, state: "error", error: "missingEntitlement" }), /missingEntitlement/);
});

// --- mounted, with a fake plugin and a tiny DOM ---
function el(tag) {
  const e = {
    tag, id: "", children: [], checked: false, textContent: "", listeners: {},
    appendChild(c) { this.children.push(c); c.parent = this; return c; },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((x) => x !== this); },
    addEventListener(t, f) { (this.listeners[t] ||= []).push(f); },
    querySelector(sel) {
      const id = sel.replace(/^#/, "");
      const walk = (n) => { if (n.id === id) return n; for (const c of n.children) { const r = walk(c); if (r) return r; } return null; };
      return walk(this);
    },
    set innerHTML(h) {
      // the section markup: one element per id in it (a toggle, a status line, Retry)
      this.children = [];
      for (const [, id] of h.matchAll(/id="([\w-]+)"/g)) { const c = el("x"); c.id = id; this.appendChild(c); }
      this._html = h;
    },
    get innerHTML() { return this._html || ""; },
  };
  return e;
}
const docListeners = {};
globalThis.document = {
  visibilityState: "visible",
  createElement: (t) => el(t),
  addEventListener: (t, f) => (docListeners[t] ||= []).push(f),
};
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = () => 0; // no heartbeat timers in the test

function fakePlugin({ supported = true, items = [], auto = null } = {}) {
  const calls = [];
  let listener = null;
  const st = { supported, enabled: false, joined: false, state: "off", target: "Operator", ...(auto || {}) };
  const P = {
    calls,
    items,
    fire: (ev) => listener?.(ev),
    status: async () => (calls.push(["status"]), { ...st }),
    setEnabled: async (o) => (calls.push(["setEnabled", o]), Object.assign(st, { enabled: o.on, joined: o.on, state: o.on ? "joined" : "ready" }), { ...st }),
    setTarget: async (o) => (calls.push(["setTarget", o]), { ...st }),
    hello: async () => (calls.push(["hello"]), {}),
    pending: async () => (calls.push(["pending"]), { items: P.items.map((x) => ({ ...x })) }),
    claim: async ({ uid }) => {
      calls.push(["claim", uid]);
      const it = P.items.find((x) => x.uid === uid);
      if (!it) return { ok: false, state: "gone" };
      it.state = "claimed";
      return { ok: true, uid, ms: 1000, pcm: Buffer.alloc(32000).toString("base64") };
    },
    done: async ({ uid, outcome }) => (calls.push(["done", uid, outcome]), (P.items = P.items.filter((x) => x.uid !== uid))),
    release: async ({ uid }) => (calls.push(["release", uid]), {}),
    ...(auto ? {
      retry: async () => (calls.push(["retry"]), Object.assign(st, { userLeft: false, error: undefined, state: "joined", joined: true, enabled: true }), { ...st }),
      setPath: async ({ on }) => (calls.push(["setPath", on]), Object.assign(st, { pathOn: on, enabled: on && st.buttons > 0 }), { ...st }),
      ...(typeof auto.cueMode === "string" ? { setCue: async ({ mode }) => (calls.push(["setCue", mode]), Object.assign(st, { cueMode: mode }), { ...st }) } : {}),
      ...(typeof auto.holdS === "number" ? { setHold: async ({ seconds }) => (calls.push(["setHold", seconds]), Object.assign(st, { holdS: seconds }), { ...st }) } : {}),
    } : {}),
    addListener: (name, f) => { if (name === "ptt") listener = f; },
  };
  return P;
}
const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle() { for (let i = 0; i < 10; i++) await tick(); }

function ctxFor(card, active = "s1", { pathOn, holdSec, cueMode: cue } = {}) {
  const got = { utterances: [], shown: [], logs: [], flashes: [] };
  const sent = new Set();
  return {
    got,
    ...(pathOn ? { pathOn } : {}),
    ...(holdSec ? { holdSec } : {}),
    ...(cue ? { cueMode: cue } : {}),
    activeId: () => active,
    nameOf: (sid) => ({ s1: "Operator", s2: "FitBot" })[sid] || sid,
    clog: (ev, d) => got.logs.push([ev, d]),
    flash: (t) => got.flashes.push(t),
    settingsCard: () => card,
    wasSent: (uid) => sent.has(uid),
    handleUtterance: async (pcm, uid) => { got.utterances.push([pcm.length, uid]); sent.add(uid); },
    showSent: (it) => got.shown.push(it),
  };
}

await test("no plugin (desktop, old shell): nothing mounts", () => {
  assert.equal(mountLockTalk(ctxFor(el("div")), undefined), null);
});

await test("unsupported: no settings row", async () => {
  const card = el("div");
  const P = fakePlugin({ supported: false });
  mountLockTalk(ctxFor(card), P);
  await settle();
  assert.equal(card.querySelector("#lockTalkSection"), null);
});

await test("supported: the switch appears, off; turning it on joins with the open session", async () => {
  const card = el("div");
  const P = fakePlugin();
  mountLockTalk(ctxFor(card), P);
  await settle();
  const sec = card.querySelector("#lockTalkSection");
  assert.ok(sec, "section shown");
  assert.ok(sec.innerHTML.includes(LOCKTALK_LABEL));
  const t = card.querySelector("#lockTalkToggle");
  assert.equal(t.checked, false);
  t.checked = true;
  for (const f of t.listeners.change) f({ target: t });
  await settle();
  const on = P.calls.find((c) => c[0] === "setEnabled");
  assert.deepEqual(on[1], { on: true, sid: "s1", name: "Operator" });
  assert.equal(card.querySelector("#lockTalkToggle").checked, true);
  assert.match(card.querySelector("#lockTalkStatus").textContent, /On\./);
});

await test("a recording for the open session is claimed, sent the normal way, then done", async () => {
  const card = el("div");
  const P = fakePlugin({ items: [{ uid: "u1", sid: "s1", state: "recorded", ms: 1000 }] });
  const ctx = ctxFor(card);
  mountLockTalk(ctx, P);
  await settle();
  assert.deepEqual(ctx.got.utterances, [[16000, "u1"]]);
  assert.deepEqual(P.calls.filter((c) => c[0] === "done").map((c) => c.slice(1)), [["u1", "sent"]]);
});

await test("itemAction: a recording left open (stale) is shown, never claimed or sent", () => {
  assert.equal(itemAction({ uid: "z", sid: "s1", state: "stale" }, { activeId: "s1" }), "show-stale");
  assert.equal(itemAction({ uid: "z", sid: "s2", state: "stale" }, { activeId: "s1" }), "show-stale");
  assert.equal(itemAction({ uid: "z", sid: "s1", state: "stale" }, { activeId: "s1", handled: () => true }), "wait");
});
await test("staleNote: plain words, its length, never sent", () => {
  assert.equal(staleNote({ ms: 777890, why: "the mic was left open" }), "Recording stopped: the mic was left open. 13 min kept, not sent.");
  assert.equal(staleNote({ ms: 12000, why: "the app stopped while it recorded" }), "Recording stopped: the app closed while the mic was open. 12 s kept, not sent.");
});
await test("1:57 AM 2026-11-19: a kept recording is shown with Put back; its words go nowhere until he asks", async () => {
  const card = el("div");
  const P = fakePlugin({ items: [{ uid: "z1", sid: "s1", state: "stale", ms: 777890, staleWhy: "the mic was left open" }] });
  P.staleWords = async ({ uid }) => (P.calls.push(["staleWords", uid]), { ok: true, text: "words he said" });
  const ctx = ctxFor(card);
  const stale = [];
  ctx.showStale = (it) => stale.push(it);
  const lt = mountLockTalk(ctx, P);
  await settle();
  assert.equal(ctx.got.utterances.length, 0, "never claimed or sent");
  assert.ok(!P.calls.some((c) => c[0] === "claim" || c[0] === "release"));
  assert.equal(stale.length, 1);
  assert.equal(stale[0].ms, 777890);
  assert.ok(!P.calls.some((c) => c[0] === "staleWords"), "not transcribed until Put back");
  await lt.check();
  assert.equal(stale.length, 1, "shown once");
  assert.equal(await stale[0].words(), "words he said");
  await stale[0].forget();
  assert.deepEqual(P.calls.filter((c) => c[0] === "done").map((c) => c.slice(1)), [["z1", "handled"]]);
});

await test("another session's recording is released to the app; app-sent ones are shown once", async () => {
  const card = el("div");
  const P = fakePlugin({ items: [
    { uid: "u2", sid: "s2", state: "recorded" },
    { uid: "u3", sid: "s2", state: "sent", text: "buy milk" },
  ] });
  const ctx = ctxFor(card);
  const lt = mountLockTalk(ctx, P);
  await settle();
  assert.ok(P.calls.some((c) => c[0] === "release" && c[1] === "u2"));
  assert.deepEqual(ctx.got.shown, [{ uid: "u3", sid: "s2", text: "buy milk" }]);
  await lt.check();
  await settle();
  assert.equal(ctx.got.shown.length, 1, "shown once");
  assert.equal(ctx.got.utterances.length, 0);
});

await test("events: begin opens a talk window (hands-free speech in it is dropped), recording triggers a check", async () => {
  const card = el("div");
  const P = fakePlugin();
  const ctx = ctxFor(card);
  const lt = mountLockTalk(ctx, P);
  await settle();
  const now = Date.now();
  P.fire({ type: "begin", uid: "u4", source: "system" });
  assert.ok(lt.overlaps(now - 2000, now + 10));
  assert.deepEqual(ctx.got.flashes, ["Talking"]);
  P.items.push({ uid: "u4", sid: "s1", state: "recorded" });
  P.fire({ type: "recording", uid: "u4", ms: 900 });
  await settle();
  assert.deepEqual(ctx.got.utterances.map((u) => u[1]), ["u4"]);
  assert.ok(!lt.overlaps(Date.now() + 5000, Date.now() + 6000));
});

await test("target follows the open session", async () => {
  const P = fakePlugin();
  const lt = mountLockTalk(ctxFor(el("div")), P);
  await settle();
  lt.target("s2");
  await settle();
  assert.deepEqual(P.calls.find((c) => c[0] === "setTarget")[1], { sid: "s2", name: "FitBot" });
});

await test("reply push: the pairing token goes to the shell only with the switch on, once per change", async () => {
  const store = { "agentoperator.deviceToken": "tok-1" };
  globalThis.localStorage = { getItem: (k) => store[k] ?? null };
  const card = el("div");
  const P = fakePlugin();
  P.setAuth = async (o) => (P.calls.push(["setAuth", o]), {});
  mountLockTalk(ctxFor(card), P);
  await settle();
  assert.equal(P.calls.filter((c) => c[0] === "setAuth").length, 0, "switch off: not shared");
  const t = card.querySelector("#lockTalkToggle");
  t.checked = true;
  for (const f of t.listeners.change) f({ target: t });
  await settle();
  assert.deepEqual(P.calls.filter((c) => c[0] === "setAuth").map((c) => c[1]), [{ token: "tok-1" }]);
  for (const f of docListeners.visibilitychange) f();
  await settle();
  assert.equal(P.calls.filter((c) => c[0] === "setAuth").length, 1, "unchanged: not sent again");
  delete store["agentoperator.deviceToken"]; // unpaired
  for (const f of docListeners.visibilitychange) f();
  await settle();
  assert.deepEqual(P.calls.filter((c) => c[0] === "setAuth").at(-1)[1], { token: "" });
  delete globalThis.localStorage;
});

await test("reply push: an older shell without setAuth is fine; no storage reads as unpaired", async () => {
  const card = el("div");
  const P = fakePlugin();
  mountLockTalk(ctxFor(card), P);
  await settle();
  const t = card.querySelector("#lockTalkToggle");
  t.checked = true;
  for (const f of t.listeners.change) f({ target: t });
  await settle();
  assert.equal(deviceToken(undefined), "");
  assert.equal(deviceToken({ getItem: () => { throw new Error("blocked"); } }), "");
});


// --- no switch (a shell that joins by itself, status.auto; 2026-11-12) ---
await test("autoText and Retry: plain words, no switch", () => {
  assert.match(autoText({ auto: true, pathOn: true, enabled: true, joined: true, target: "FitBot" }), /on: hold your button .* FitBot/);
  assert.match(autoText({ auto: true, pathOn: true, enabled: false, buttons: 0 }), /starts when you pair a Bluetooth button/);
  assert.match(autoText({ auto: true, pathOn: true, userLeft: true }), /left from the Lock Screen/);
  assert.match(autoText({ auto: true, pathOn: true, enabled: true, state: "ready", error: "join: PTChannelError denied" }), /did not allow it/);
  assert.equal(autoText({ auto: true, pathOn: false, enabled: false }), "Lock screen talk is off for now.");
  assert.ok(!/turn|switch/i.test(autoText({ auto: true, pathOn: true, enabled: false })), "never tells him to turn something on");
  assert.ok(canRetry({ auto: true, pathOn: true, userLeft: true }));
  assert.ok(canRetry({ auto: true, pathOn: true, enabled: true, error: "join: x" }));
  assert.ok(!canRetry({ auto: true, pathOn: true, joined: true }));
  assert.ok(!canRetry({ auto: true, pathOn: false, userLeft: true }), "kill flag off: no Retry");
  assert.match(plainError("missingEntitlement"), /cannot use it/);
});

await test("auto shell: no switch, a quiet line; Retry joins again", async () => {
  const card = el("div");
  const P = fakePlugin({ auto: { auto: true, pathOn: true, buttons: 1, enabled: true, userLeft: true } });
  mountLockTalk(ctxFor(card), P);
  await settle();
  const sec = card.querySelector("#lockTalkSection");
  assert.ok(sec && !sec.innerHTML.includes("checkbox") && !sec.innerHTML.includes(LOCKTALK_LABEL), "no switch");
  assert.equal(card.querySelector("#lockTalkToggle"), null);
  assert.match(card.querySelector("#lockTalkStatus").textContent, /left from the Lock Screen/);
  const r = card.querySelector("#lockTalkRetry");
  assert.ok(r, "Retry offered");
  for (const f of r.listeners.click) f();
  await settle();
  assert.ok(P.calls.some((c) => c[0] === "retry"));
  assert.equal(card.querySelector("#lockTalkRetry"), null, "joined: Retry gone");
  assert.equal(card.querySelector("#lockTalkSection"), null, "joined: no section, only a status line would be left (removed 2026-12-12)");
  assert.ok(!P.calls.some((c) => c[0] === "setEnabled"), "never the old switch call");
});

await test("auto shell, nothing to retry: no Lock screen section (only a status line, removed 2026-12-12)", async () => {
  for (const st of [{ joined: true, enabled: true }, { enabled: false, buttons: 0 }, { enabled: true, state: "ready" }]) {
    const card = el("div");
    mountLockTalk(ctxFor(card), fakePlugin({ auto: { auto: true, pathOn: true, buttons: 1, ...st } }));
    await settle();
    assert.equal(card.querySelector("#lockTalkSection"), null, JSON.stringify(st));
  }
});

await test("auto shell: the kill flag (lockTalkPath) reaches the shell; default on sends nothing", async () => {
  const P = fakePlugin({ auto: { auto: true, pathOn: true, buttons: 1, enabled: true } });
  mountLockTalk(ctxFor(el("div")), P);
  await settle();
  assert.ok(!P.calls.some((c) => c[0] === "setPath"), "already on: no call");
  const Q = fakePlugin({ auto: { auto: true, pathOn: true, buttons: 1, enabled: true } });
  const card = el("div");
  mountLockTalk(ctxFor(card, "s1", { pathOn: () => false }), Q);
  await settle();
  assert.deepEqual(Q.calls.filter((c) => c[0] === "setPath"), [["setPath", false]]);
  assert.equal(card.querySelector("#lockTalkSection"), null, "off for now, nothing to retry: no section (2026-12-12)");
});

await test("hold seconds (lockTalkHoldSec) reach a shell that knows them; the default sends nothing", async () => {
  assert.equal(holdSeconds(undefined), 600);
  assert.equal(holdSeconds(0), 0);
  assert.equal(holdSeconds(99999), 3600);
  assert.equal(holdSeconds(-3), 0);
  assert.equal(holdSeconds("120"), 600, "not a number: the default");
  const P = fakePlugin({ auto: { auto: true, pathOn: true, buttons: 1, enabled: true, holdS: 600 } });
  mountLockTalk(ctxFor(el("div")), P);
  await settle();
  assert.ok(!P.calls.some((c) => c[0] === "setHold"), "600 already: no call");
  const Q = fakePlugin({ auto: { auto: true, pathOn: true, buttons: 1, enabled: true, holdS: 600 } });
  mountLockTalk(ctxFor(el("div"), "s1", { holdSec: () => 0 }), Q);
  await settle();
  assert.deepEqual(Q.calls.filter((c) => c[0] === "setHold"), [["setHold", 0]], "0 turns it off, once");
  const R = fakePlugin({ auto: { auto: true, pathOn: true, buttons: 1, enabled: true } });
  mountLockTalk(ctxFor(el("div"), "s1", { holdSec: () => 0 }), R);
  await settle();
  assert.ok(!R.calls.some((c) => c[0] === "setHold"), "a shell without it is not asked");
});

await test("cue mode (lockCueMode) reaches a shell that knows it; standard by default; old shells are not asked", async () => {
  assert.equal(cueMode(undefined), "standard");
  assert.equal(cueMode("standard"), "standard");
  assert.equal(cueMode("begin"), "begin");
  assert.equal(cueMode("loud"), "standard", "not a mode: the default");
  assert.equal(cueMode("vp"), "vp", "vp only when set");
  const P = fakePlugin({ auto: { auto: true, pathOn: true, buttons: 1, enabled: true, cueMode: "standard" } });
  mountLockTalk(ctxFor(el("div")), P);
  await settle();
  assert.ok(!P.calls.some((c) => c[0] === "setCue"), "standard already: no call");
  const V = fakePlugin({ auto: { auto: true, pathOn: true, buttons: 1, enabled: true, cueMode: "vp" } });
  mountLockTalk(ctxFor(el("div")), V);
  await settle();
  assert.deepEqual(V.calls.filter((c) => c[0] === "setCue"), [["setCue", "standard"]], "a shell left on vp is moved to standard when nothing is set");
  const Q = fakePlugin({ auto: { auto: true, pathOn: true, buttons: 1, enabled: true, cueMode: "standard" } });
  mountLockTalk(ctxFor(el("div"), "s1", { cueMode: () => "vp" }), Q);
  await settle();
  assert.deepEqual(Q.calls.filter((c) => c[0] === "setCue"), [["setCue", "vp"]], "vp only when set, sent once");
  const R = fakePlugin({ auto: { auto: true, pathOn: true, buttons: 1, enabled: true } });
  mountLockTalk(ctxFor(el("div"), "s1", { cueMode: () => "begin" }), R);
  await settle();
  assert.ok(!R.calls.some((c) => c[0] === "setCue"), "the thirteenth build has no setCue: not asked");
});

await test("tone gain (lockListenGainDb) reaches a shell that reports it; 0 by default; clamped; old shells are not asked", async () => {
  assert.equal(toneGainDb(undefined), 0);
  assert.equal(toneGainDb(12), 12);
  assert.equal(toneGainDb("18"), 18);
  assert.equal(toneGainDb(99), 30, "never over 30 dB");
  assert.equal(toneGainDb(-5), 0, "never quieter than the in-app level");
  assert.equal(toneGainDb("loud"), 0);
  const withGain = (g) => {
    const P = fakePlugin({ auto: { auto: true, pathOn: true, buttons: 1, enabled: true, cueMode: "standard" } });
    const st0 = P.status;
    P.status = async () => ({ ...(await st0()), toneGainDb: g });
    P.setCue = async ({ mode, toneGainDb: db }) => (P.calls.push(["setCue", mode, db]), { ...(await st0()), cueMode: mode, toneGainDb: db ?? g });
    return P;
  };
  const A = withGain(0);
  mountLockTalk(ctxFor(el("div")), A);
  await settle();
  assert.ok(!A.calls.some((c) => c[0] === "setCue"), "0 already and nothing set: no call");
  const B = withGain(0);
  mountLockTalk({ ...ctxFor(el("div")), toneGainDb: () => 18 }, B);
  await settle();
  assert.deepEqual(B.calls.filter((c) => c[0] === "setCue"), [["setCue", "standard", 18]], "set to 18: sent once, the mode unchanged");
  const C = fakePlugin({ auto: { auto: true, pathOn: true, buttons: 1, enabled: true, cueMode: "standard" } });
  mountLockTalk({ ...ctxFor(el("div")), toneGainDb: () => 18 }, C);
  await settle();
  assert.ok(!C.calls.some((c) => c[0] === "setCue"), "a shell without toneGainDb (build 15 and older): not asked");
});

await test("pressRejoins: only a channel he left, with the path on and a button paired", () => {
  assert.ok(pressRejoins({ auto: true, supported: true, pathOn: true, userLeft: true, joined: false, buttons: 1 }));
  assert.ok(!pressRejoins({ auto: true, pathOn: true, userLeft: false, joined: false, buttons: 1 }), "not left: nothing to do");
  assert.ok(!pressRejoins({ auto: true, pathOn: true, userLeft: true, joined: true, buttons: 1 }));
  assert.ok(!pressRejoins({ auto: true, pathOn: false, userLeft: true, buttons: 1 }), "kill flag off");
  assert.ok(!pressRejoins({ auto: true, pathOn: true, userLeft: true, buttons: 0 }), "no button paired");
  assert.ok(!pressRejoins({ auto: true, supported: false, pathOn: true, userLeft: true, buttons: 1 }));
  assert.ok(!pressRejoins({ pathOn: true, userLeft: true, buttons: 1 }), "old shell with a switch: never");
  assert.ok(!pressRejoins(null));
});

await test("a button press after he left the channel rejoins it, once per window; joined: nothing", async () => {
  const card = el("div");
  const P = fakePlugin({ auto: { auto: true, pathOn: true, buttons: 1, enabled: false, userLeft: true } });
  const ctx = ctxFor(card);
  const lt = mountLockTalk(ctx, P);
  await settle();
  assert.ok(!P.calls.some((c) => c[0] === "retry"), "mounting alone does not rejoin");
  assert.equal(await lt.pressed("failed"), true);
  await settle();
  assert.equal(P.calls.filter((c) => c[0] === "retry").length, 1);
  assert.ok(ctx.got.logs.some(([ev, d]) => ev === "ptt-press-rejoin" && d.why === "failed"));
  assert.equal(card.querySelector("#lockTalkSection"), null, "joined again: the Retry section is gone (2026-12-12)");
  assert.equal(await lt.pressed("down"), false, "throttled");
  const Q = fakePlugin({ auto: { auto: true, pathOn: true, buttons: 1, enabled: true, joined: true, state: "joined" } });
  const lq = mountLockTalk(ctxFor(el("div")), Q);
  await settle();
  assert.equal(await lq.pressed("down"), false);
  assert.ok(!Q.calls.some((c) => c[0] === "retry"), "joined: never retried");
  const R = fakePlugin({ auto: { auto: true, pathOn: false, buttons: 1, enabled: false, userLeft: true } });
  const lr = mountLockTalk(ctxFor(el("div"), "s1", { pathOn: () => false }), R);
  await settle();
  assert.equal(await lr.pressed("down"), false, "kill flag off: stays off");
});

await test("old shell (no auto): the switch stays as it was", async () => {
  const card = el("div");
  const P = fakePlugin();
  mountLockTalk(ctxFor(card, "s1", { pathOn: () => false }), P);
  await settle();
  assert.ok(card.querySelector("#lockTalkToggle"), "switch kept for the shell that needs it");
  assert.ok(!P.calls.some((c) => c[0] === "setPath"));
});

// --- a button talk the app records, shown on screen (nativehold.js, 2026-11-28) ---
await test("the page sees the app's items (an open button talk is shown from them)", async () => {
  const P = fakePlugin({ items: [{ uid: "r1", sid: "s1", state: "recording", source: "ble", created: Date.now() }] });
  const ctx = ctxFor(el("div"));
  const seen = [];
  ctx.items = (items) => seen.push(items.map((x) => x.uid + ":" + x.state));
  mountLockTalk(ctx, P);
  await settle();
  assert.ok(seen.some((x) => x.includes("r1:recording")));
  assert.equal(ctx.got.utterances.length, 0, "a recording still open is never taken");
});

await test("a talk cancelled or sent to text on screen is never left to the app, even for another session", async () => {
  const P = fakePlugin({ items: [{ uid: "c1", sid: "s2", state: "recorded", ms: 1000 }, { uid: "n1", sid: "s2", state: "recorded", ms: 1000 }] });
  const ctx = ctxFor(el("div"), "s1");
  ctx.mustClaim = (uid) => uid === "c1";
  ctx.handleUtterance = async () => "dropped";
  mountLockTalk(ctx, P);
  await settle();
  assert.ok(P.calls.some((c) => c[0] === "claim" && c[1] === "c1"), "taken by the page");
  assert.deepEqual(P.calls.filter((c) => c[0] === "done").map((c) => c.slice(1)), [["c1", "handled"]], "dropped: the app forgets it, never sends it");
  assert.ok(P.calls.some((c) => c[0] === "release" && c[1] === "n1"), "an undecided one of another session stays the app's");
});

await test("a clip the page gives back (release) goes to the app, not done", async () => {
  const P = fakePlugin({ items: [{ uid: "g1", sid: "s1", state: "recorded", ms: 1000 }] });
  const ctx = ctxFor(el("div"));
  ctx.handleUtterance = async (pcm, uid, o) => (ctx.got.utterances.push([uid, o.sid]), "release");
  mountLockTalk(ctx, P);
  await settle();
  assert.deepEqual(ctx.got.utterances, [["g1", "s1"]], "the session rides along");
  assert.ok(P.calls.some((c) => c[0] === "release" && c[1] === "g1"));
  assert.ok(!P.calls.some((c) => c[0] === "done" && c[1] === "g1"));
});

globalThis.setInterval = realSetInterval;
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
