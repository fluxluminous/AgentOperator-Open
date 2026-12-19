// Run: node web/tests/speechowner.test.mjs
// The one speech owner, page side (web/speechowner.js, 2026-11-12): the rules (the same as
// SpeechOwnerPure.swift), the page's client against a fake shell (it waits, is refused a reply
// another speaker started, stops when the floor is taken, falls back on an older shell), the
// speech queue's gate (nothing sounds without the floor), and claimFor.
import assert from "node:assert/strict";
import { SpeechArbiter, SpeechOwnerClient, claimFor } from "../speechowner.js";
import { SpeechQueue } from "../audio.js";

let passed = 0;
const test = async (n, f) => {
  await f();
  passed++;
  console.log("ok", n);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await test("rules: at most once per device, the paused holder keeps the floor, asked starts stop the holder", () => {
  const a = new SpeechArbiter();
  const p = a.request({ who: "page", kind: "reply", sid: "s", turn: "T" }, 0).granted;
  assert.ok(p && a.mayStart(p));
  assert.ok(a.request({ who: "action", kind: "reply", sid: "s", turn: "T" }, 1).deny, "report 2: the native speaker is refused the page's reply");
  a.report(p, true, 2);
  assert.match(a.request({ who: "action", kind: "reply", sid: "s", turn: "U" }, 600).wait, /paused/, "report 1: paused holds, minutes later too");
  const v = a.request({ who: "cue", kind: "cue", sid: "", turn: "" }, 601);
  assert.equal(v.stop.token, p, "a talk's name cue: the page is told to stop");
  assert.ok(!a.mayStart(v.afterStop), "the cue waits for the page's silence");
  a.confirm(p);
  assert.ok(a.mayStart(v.afterStop));
  assert.deepEqual(a.sound("cue", true, 602), null);
  assert.deepEqual(a.sound("page", true, 602), { who: "page", with: ["cue"], holder: "cue" }, "two voices: reported");
});

await test("rules: stale holder (no sound, no word for 8 s, not paused) can be taken; a replay says it again", () => {
  const a = new SpeechArbiter();
  const p = a.request({ who: "page", kind: "reply", sid: "s", turn: "T" }, 0).granted;
  assert.ok(a.request({ who: "action", kind: "reply", sid: "s", turn: "U" }, 5).wait);
  assert.equal(a.request({ who: "action", kind: "reply", sid: "s", turn: "U" }, 9).stop.token, p);
  const b = new SpeechArbiter();
  const t = b.request({ who: "action", kind: "reply", sid: "s", turn: "T" }, 0).granted;
  b.release(t);
  assert.ok(b.request({ who: "page", kind: "reply", sid: "s", turn: "T" }, 1).deny);
  assert.ok(b.request({ who: "page", kind: "replay", sid: "s", turn: "T" }, 1).granted, "he taps it: said again");
});

await test("claimFor: replies, replays (taps, force), resume, system lines", () => {
  assert.deepEqual(claimFor({ turn_id: "T", index: 0, sid: "s" }), { kind: "reply", sid: "s", turn: "T" });
  assert.deepEqual(claimFor({ turn_id: "T", force: true, replay: {} }, "a"), { kind: "replay", sid: "a", turn: "T" });
  assert.deepEqual(claimFor({ system: true, turn_id: "T" }, "a"), { kind: "reply", sid: "a", turn: "" });
  assert.deepEqual(claimFor({ resume: true, turn_id: 7, sid: "s" }), { kind: "resume", sid: "s", turn: "7" });
  assert.deepEqual(claimFor(null, "a"), { kind: "reply", sid: "a", turn: "" });
});

/** A fake shell: SpeechOwner plugin over the same rules, with the native producers. */
function fakeShell() {
  const a = new SpeechArbiter();
  const calls = [];
  let listener = null;
  let t = 0;
  const plugin = {
    a,
    calls,
    claim: async (c) => {
      calls.push(["claim", c]);
      const v = a.request({ who: "page", ...c }, (t += 1));
      if (v.granted) return { answer: "go", token: v.granted };
      if (v.afterStop) {
        a.confirm(v.stop.token);
        return { answer: "go", token: v.afterStop };
      }
      if (v.deny) return { answer: "deny", why: v.deny };
      return { answer: "wait", why: v.wait };
    },
    report: async (x) => (calls.push(["report", x]), a.report(x.token, x.paused, t)),
    release: async (x) => (calls.push(["release", x]), a.release(x.token)),
    reset: async () => (calls.push(["reset"]), null),
    sound: async () => null,
    addListener: (ev, fn) => (listener = fn),
    revoke: (by) => {
      a.revokeAll();
      listener?.({ type: "revoked", by });
    },
    native: (who, kind, turn) => a.request({ who, kind, sid: "s", turn }, (t += 1)),
  };
  return plugin;
}

await test("client in the shell: asks the shell, keeps its reply's floor without asking again, releases", async () => {
  const sh = fakeShell();
  const c = new SpeechOwnerClient({ plugin: sh });
  assert.equal(c.native, true);
  assert.equal(c.grant(), -1, "no grant yet: the native player would refuse");
  const r = await c.claim({ kind: "reply", sid: "s", turn: "T" });
  assert.ok(r.ok && c.grant() === r.token);
  await c.claim({ kind: "reply", sid: "s", turn: "T" });
  assert.equal(sh.calls.filter((x) => x[0] === "claim").length, 1, "its next sentence: no new ask");
  c.release("idle");
  assert.equal(sh.a.holder, null);
  assert.equal(c.grant(), -1);
});

await test("client in the shell: a replay's next sentence asks no new grant (Dec 17, 8:07 PM)", async () => {
  const sh = fakeShell();
  const c = new SpeechOwnerClient({ plugin: sh });
  const r = await c.claim({ kind: "replay", sid: "s", turn: "" });
  assert.ok(r.ok);
  const r2 = await c.claim({ kind: "replay", sid: "s", turn: "" });
  assert.equal(r2.token, r.token);
  assert.equal(sh.calls.filter((x) => x[0] === "claim").length, 1, "one grant for the whole replay");
  c.release("idle");
  await c.claim({ kind: "replay", sid: "s", turn: "" });
  assert.equal(sh.calls.filter((x) => x[0] === "claim").length, 2, "after a release: asks again");
});
await test("client in the shell: waits while a native voice speaks, refused a reply it started, cancelled by a flush", async () => {
  const sh = fakeShell();
  const c = new SpeechOwnerClient({ plugin: sh, waitMs: 10 });
  const n = sh.native("action", "reply", "T").granted;
  assert.equal((await c.claim({ kind: "reply", sid: "s", turn: "T" })).denied, true, "the native speaker started it: never twice");
  let done = null;
  c.claim({ kind: "reply", sid: "s", turn: "U" }).then((r) => (done = r));
  await sleep(50);
  assert.equal(done, null, "another voice speaks: the page waits (never over it)");
  sh.a.release(n);
  await sleep(40);
  assert.equal(done?.ok, true, "released: the page goes on");
  c.release();
  const m = sh.native("action", "reply", "V").granted;
  let gone = null;
  c.claim({ kind: "reply", sid: "s", turn: "W" }).then((r) => (gone = r));
  await sleep(30);
  c.cancelWaits();
  await sleep(30);
  assert.equal(gone?.why, "cancelled", "the queue flushed: the waiting ask gives up");
  sh.a.release(m);
});

await test("client in the shell: a replay he asked for takes the floor; a revoke stops the page", async () => {
  const sh = fakeShell();
  const c = new SpeechOwnerClient({ plugin: sh });
  sh.native("bgvoice", "reply", "T");
  const r = await c.claim({ kind: "replay", sid: "s", turn: "T" });
  assert.ok(r.ok && sh.a.holder === "page");
  let revoked = 0;
  c.onRevoked(() => revoked++);
  sh.revoke("action-control");
  assert.equal(revoked, 1);
  assert.equal(c.grant(), -1, "revoked: the native player refuses its clips now");
});

await test("client: an older shell (no claim method) falls back to the page's own rules", async () => {
  const c = new SpeechOwnerClient({ plugin: { claim: async () => { throw new Error("not implemented"); } } });
  const r = await c.claim({ kind: "reply", sid: "s", turn: "T" });
  assert.ok(r.ok);
  assert.equal(c.native, false);
  assert.equal(c.grant(), null, "no speech flag for an older shell's player");
  const b = new SpeechOwnerClient({ plugin: null });
  assert.equal(b.native, false);
  assert.ok((await b.claim({ kind: "reply", sid: "s", turn: "T" })).ok);
});

// The speech queue's gate: no clip sounds without the floor.
class FakeAudio {
  constructor() {
    this.paused = true;
    this.ended = false;
    this.plays = 0;
  }
  play() {
    this.plays++;
    this.paused = false;
    setTimeout(() => {
      if (this.paused) return;
      this.paused = true;
      this.ended = true;
      this.onended?.();
    }, 5);
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  removeAttribute() {}
  load() {}
}
globalThis.URL.createObjectURL ||= () => "blob:x";
globalThis.URL.revokeObjectURL ||= () => {};

await test("queue gate: a refused clip never plays; a waiting one plays once the floor is free; flush ends the wait", async () => {
  let audio = null;
  const verdicts = [];
  let open = null;
  const done = [];
  const q = new SpeechQueue({
    fetchAudio: async () => new Blob(["x"]),
    createAudio: () => (audio = new FakeAudio()),
    gate: (item) => {
      verdicts.push(item.text);
      if (item.text === "no") return Promise.resolve(false);
      if (item.text === "wait") return new Promise((r) => (open = r));
      return Promise.resolve(true);
    },
    onDone: (item, heard) => done.push([item.text, heard]),
  });
  q.enqueue("no", {}, {});
  q.enqueue("yes", {}, {});
  await sleep(60);
  assert.deepEqual(done, [["no", false], ["yes", true]]);
  assert.equal(audio.plays, 1, "only the allowed clip played");
  q.enqueue("wait", {}, {});
  await sleep(30);
  assert.equal(audio.plays, 1, "waiting for the floor: silent");
  assert.ok(q.isActive, "still its turn in the queue");
  open(true);
  await sleep(40);
  assert.equal(audio.plays, 2, "floor given: it plays");
  q.enqueue("wait", {}, {});
  await sleep(20);
  q.flush();
  open(true);
  await sleep(40);
  assert.equal(audio.plays, 2, "flushed while waiting: never plays");
});

console.log(`speechowner: ${passed} passed`);
