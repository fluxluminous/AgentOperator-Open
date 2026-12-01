// Run: node web/tests/remotehold.test.mjs
// The remote button and the screen's mic button hold ONE talk (holdpointers.js).
// Holding the remote, then pressing the screen button and releasing the remote acts like a
// two-finger transfer in the app; an action taken on the screen button is the one taken, and
// the remote's later release does nothing.
//
// Exact timelines (ms; the Pryme reports on a 390 ms grid) through the same pure pieces app.js
// runs: holdDown / holdMove / letGo (holdpointers.js), swipeGesture (micstart.js) and the remote's
// hold-back window (holdback.js). The rig below is the glue app.js does around them: a talk
// begins at the first holder, a finger "take" measures its slides from where it landed, a
// letGo that ends the talk ends it once, and the remote's release after a finger acted is inert.
import assert from "node:assert/strict";
import { newHoldPointers, holdDown, holdMove, letGo, fingerCount } from "../holdpointers.js";
import { swipeGesture } from "../micstart.js";
import { HoldBack } from "../holdback.js";

const SWIPE_ACTION = { up: "cancel", down: "text", side: "quiet" }; // app.js
const HOLD_BACK_MS = 500;

function rig() {
  const c = { t: 0, pending: [], talks: [], messages: [], sounds: [], hp: null, talk: null, buttonTalk: null };
  c.timer = (fn, ms) => c.pending.push([c.t + ms, fn]);
  c.hb = new HoldBack({ now: () => c.t, timer: c.timer });
  c.at = (t) => {
    c.pending.sort((a, b) => a[0] - b[0]);
    while (c.pending.length && c.pending[0][0] <= t) {
      const [at, fn] = c.pending.shift();
      c.t = at;
      fn();
    }
    c.t = t;
    return c;
  };
  const begin = (by) => {
    c.talk = { id: c.talks.length + 1, by, gesture: null, y0: null, x0: null, ended: null, recordingStops: 0 };
    c.talks.push(c.talk);
    c.hp = newHoldPointers();
  };
  // A talk ends once: its recording stops once, at most one message.
  const end = (how, style) => {
    const k = c.talk;
    assert.ok(k && !k.ended, "a talk ends once");
    k.ended = { how, style, t: c.t };
    k.recordingStops++;
    c.hp = null;
    c.talk = null;
    if (style === "cancel") return;
    if (how === "remote") {
      // The remote's release: the hold-back moment, then it goes (or a tap decides).
      const hb = c.hb.open(k.id, HOLD_BACK_MS);
      c.hb.wait(hb).then((v) => v !== "cancel" && c.messages.push({ talk: k.id, style: v === "quiet" ? "quiet" : style, t: c.t }));
    } else c.messages.push({ talk: k.id, style, t: c.t });
  };
  c.remoteDown = () => {
    c.sounds.push("press");
    if (c.talk) {
      if (holdDown(c.hp, "remote") === "join") c.buttonTalk = c.talk;
      return c;
    }
    begin("remote");
    holdDown(c.hp, "remote");
    c.buttonTalk = c.talk;
    return c;
  };
  c.remoteUp = () => {
    c.sounds.push("release"); // a hold's release: always the plain release sound
    const k = c.buttonTalk;
    c.buttonTalk = null;
    if (!k || k !== c.talk) return c; // a finger acted on it already: nothing more
    if (!letGo(c.hp, "remote").ends) return c; // a finger still holds it
    end("remote", k.gesture === "quiet" ? "quiet" : "send");
    return c;
  };
  c.fingerDown = (id, x, y) => {
    if (c.talk) {
      if (holdDown(c.hp, id, x, y) === "take") Object.assign(c.talk, { y0: y, x0: x, gesture: null });
      return c;
    }
    begin("finger");
    holdDown(c.hp, id, x, y);
    Object.assign(c.talk, { y0: y, x0: x });
    return c;
  };
  c.fingerMove = (id, x, y) => {
    const p = c.hp && holdMove(c.hp, id, x, y);
    if (p && c.talk) c.talk.gesture = SWIPE_ACTION[swipeGesture(p.x - c.talk.x0, p.y - c.talk.y0)] || null;
    return c;
  };
  c.fingerUp = (id) => {
    if (!c.hp) return c;
    const k = c.talk;
    const { ends } = letGo(c.hp, id, k?.gesture);
    if (!ends) return c;
    if (ends === "act" && c.buttonTalk === k) c.buttonTalk = null; // the remote's release is inert now
    const g = k.gesture;
    end("finger", g === "cancel" ? "cancel" : g === "text" ? "text" : g === "quiet" ? "quiet" : "send");
    return c;
  };
  return c;
}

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
const flush = () => new Promise((r) => setImmediate(r));

await test("remote down, finger down, remote up, finger swipes up and lifts: one talk, cancelled, nothing sent", async () => {
  const c = rig();
  c.at(0).remoteDown();
  c.at(1560).fingerDown(1, 200, 700);
  assert.equal(fingerCount(c.hp), 1);
  c.at(2340).remoteUp(); // the finger holds it on
  assert.ok(c.talk, "the talk goes on under the finger");
  c.at(2600).fingerMove(1, 200, 660).fingerMove(1, 200, 620);
  assert.equal(c.talk.gesture, "cancel");
  c.at(2700).fingerUp(1);
  await flush();
  assert.equal(c.talks.length, 1);
  assert.equal(c.talks[0].recordingStops, 1);
  assert.deepEqual(c.talks[0].ended, { how: "finger", style: "cancel", t: 2700 });
  assert.equal(c.messages.length, 0);
});

await test("remote down, finger down, remote up, finger swipes sideways and lifts: one silent send at once", async () => {
  const c = rig();
  c.at(0).remoteDown();
  c.at(1560).fingerDown(1, 200, 700);
  c.at(2340).remoteUp();
  c.at(2600).fingerMove(1, 300, 705);
  c.at(2700).fingerUp(1);
  await flush();
  assert.deepEqual(c.messages, [{ talk: 1, style: "quiet", t: 2700 }]);
});

await test("remote down, finger down, finger up, remote up: one normal send after the hold-back window", async () => {
  const c = rig();
  c.at(0).remoteDown();
  c.at(1170).fingerDown(1, 200, 700);
  c.at(1500).fingerUp(1); // a plain lift: the remote still holds it, nothing sent, no tap
  assert.ok(c.talk && !c.talk.ended);
  assert.equal(c.messages.length, 0);
  c.at(3120).remoteUp();
  await flush();
  assert.equal(c.messages.length, 0, "held back for the window");
  c.at(3620);
  await flush();
  assert.deepEqual(c.messages, [{ talk: 1, style: "send", t: 3620 }]);
  assert.equal(c.talks.length, 1);
});

await test("finger down, remote down, finger up, remote up: the remote carries it, its own release rules", async () => {
  const c = rig();
  c.at(0).fingerDown(1, 200, 700);
  c.at(800).remoteDown();
  assert.equal(c.talks.length, 1, "the remote joins the finger's talk");
  c.at(1200).fingerUp(1);
  assert.ok(c.talk, "still recording under the remote");
  c.at(2730).remoteUp();
  c.at(2900);
  assert.ok(c.hb.act("quiet"), "a tap in the window makes it silent");
  await flush();
  assert.deepEqual(c.messages, [{ talk: 1, style: "quiet", t: 2900 }]);
});

await test("finger down, remote down, remote up, finger up: sent at once on the finger's release", async () => {
  const c = rig();
  c.at(0).fingerDown(1, 200, 700);
  c.at(780).remoteDown();
  c.at(1170).remoteUp(); // a quick remote press never drops the finger's talk
  assert.ok(c.talk);
  c.at(2000).fingerUp(1);
  await flush();
  assert.deepEqual(c.messages, [{ talk: 1, style: "send", t: 2000 }]);
});

// The four slides with the remote still down: each acts at the finger's lift, the remote's
// later release is inert (only its release sound).
for (const [name, dx, dy, style, sent] of [
  ["up (cancel)", 0, -80, "cancel", false],
  ["down (to the text field)", 0, 80, "text", true],
  ["left (confirm only)", -100, 0, "quiet", true],
  ["right (confirm only)", 100, 0, "quiet", true],
]) {
  await test(`remote held, finger slides ${name} and lifts: acts at once, the remote's release does nothing`, async () => {
    const c = rig();
    c.at(0).remoteDown();
    c.at(1950).fingerDown(7, 200, 700);
    c.at(2100).fingerMove(7, 200 + dx / 2, 700 + dy / 2).fingerMove(7, 200 + dx, 700 + dy);
    assert.equal(c.talk.gesture, style, "armed while the remote is still down");
    c.at(2200).fingerUp(7);
    assert.equal(c.talk, null, "the talk ended at the lift");
    assert.deepEqual(c.talks[0].ended, { how: "finger", style, t: 2200 });
    c.at(3510).remoteUp();
    c.at(5000);
    await flush();
    assert.equal(c.talks.length, 1, "no second talk");
    assert.equal(c.talks[0].recordingStops, 1);
    assert.equal(c.messages.length, sent ? 1 : 0);
    if (sent) assert.deepEqual(c.messages[0], { talk: 1, style, t: 2200 });
    assert.equal(c.hb.cur, null, "no hold-back window for the remote's release");
    assert.deepEqual(c.sounds, ["press", "release"]);
  });
}

await test("remote held, a plain finger touch and lift: nothing sent, the talk goes on", async () => {
  const c = rig();
  c.at(0).remoteDown();
  c.at(1000).fingerDown(1, 200, 700);
  c.at(1100).fingerMove(1, 210, 690); // a small drift: nothing armed
  c.at(1150).fingerUp(1);
  assert.ok(c.talk && !c.talk.ended);
  assert.equal(c.messages.length, 0);
  c.at(1300).fingerDown(2, 220, 710); // and again: still the same talk
  c.at(1400).fingerUp(2);
  c.at(2000).remoteUp();
  c.at(2500);
  await flush();
  assert.deepEqual(c.messages, [{ talk: 1, style: "send", t: 2500 }]);
});

await test("a finger slides, slides back, lifts while the remote holds: nothing armed, the talk goes on", async () => {
  const c = rig();
  c.at(0).remoteDown();
  c.at(500).fingerDown(1, 200, 700);
  c.at(600).fingerMove(1, 200, 620);
  assert.equal(c.talk.gesture, "cancel");
  c.at(700).fingerMove(1, 200, 698);
  assert.equal(c.talk.gesture, null);
  c.at(800).fingerUp(1);
  assert.ok(c.talk);
});

await test("a finger takes over from where it lands, not from the remote's start", async () => {
  const s = newHoldPointers();
  assert.equal(holdDown(s, "remote"), "press");
  assert.equal(holdDown(s, 1, 50, 400), "take");
  assert.equal(s.owner, 1);
  assert.deepEqual(holdMove(s, 1, 50, 330), { x: 50, y: 330 });
  // A second finger then: the usual two-finger rule (no swipe while two are down).
  assert.equal(holdDown(s, 2, 90, 400), "join");
  assert.equal(holdMove(s, 1, 50, 300), null);
  assert.deepEqual(letGo(s, 1, "cancel"), { r: "handoff", ends: null }); // a finger is left: as two fingers
  assert.deepEqual(letGo(s, 2, null), { r: "unfingered", ends: null });
  assert.deepEqual(letGo(s, "remote"), { r: "release", ends: "release" });
});

await test("the key and the remote are not fingers: they never block a finger's slide", async () => {
  const s = newHoldPointers();
  holdDown(s, 1, 100, 500);
  assert.equal(holdDown(s, "remote"), "join");
  assert.equal(holdDown(s, "key"), "join");
  assert.equal(s.owner, 1);
  assert.deepEqual(holdMove(s, 1, 100, 430), { x: 100, y: 430 });
  assert.deepEqual(letGo(s, "remote"), { r: "lift", ends: null });
  assert.deepEqual(letGo(s, 1, null), { r: "unfingered", ends: null });
  assert.deepEqual(letGo(s, "key"), { r: "release", ends: "release" });
});

console.log(failed ? `${failed} FAILED` : "remotehold: ok");
process.exit(failed ? 1 : 0);
