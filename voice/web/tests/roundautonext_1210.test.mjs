// Dec 10, 2026, a TRIAL: in Lightning round a stop that only updates Casey moves on by itself a short
// beat after its last sentence has played ([the owner's words, omitted]
// ). roundautonext.js.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createAutoNext, decide, newsOnly, beatOf, stopKey, BEAT_MS, LATE_MS, BACK_MS, SETTING, BEAT_SETTING, DEFAULT } from "../roundautonext.js";

const T = 1_000_000;

/** A round at CoinBot's update stop whose speech has just ended at `end`. */
function world({ kind = "unseen", asks = false, by = "rapid", ...over } = {}) {
  const w = {
    clock: T,
    visit: { sid: "coinbot-1", by, kind, asks, at: T - 5000, said: true, saidAt: T - 4000, presented: ["t1"] },
    f: { on: true, round: true, activeId: "coinbot-1", sounded: true, lastEnd: T, beatMs: BEAT_MS, here: true, ...over },
    logs: [],
    moves: [],
  };
  w.auto = createAutoNext({
    facts: () => ({ ...w.f, visit: w.visit, now: w.clock }),
    move: (v) => (w.moves.push(v.sid), { to: "sproutbo" }),
    log: (ev, o) => w.logs.push([ev, o]),
    now: () => w.clock,
  });
  return w;
}
/** The player's speech ended at w.clock, then ms pass (fake timers). */
function endAndWait(w, ms) {
  w.f.lastEnd = w.clock;
  w.auto.check("speech-end");
  w.clock += ms;
  mock.timers.tick(ms);
}

test("news only: the round moves on by itself after the beat, never before it", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const w = world();
    endAndWait(w, BEAT_MS - 1);
    assert.deepEqual(w.moves, []);
    assert.equal(w.auto.armed, true);
    w.clock += 1;
    mock.timers.tick(1);
    assert.deepEqual(w.moves, ["coinbot-1"]);
    const [ev, o] = w.logs.at(-1);
    assert.equal(ev, "round-auto-next");
    assert.equal(o.kind, "unseen");
    assert.equal(o.beatMs, BEAT_MS);
    assert.equal(o.to, "sproutbo");
    assert.equal(o.trigger, "beat");
  } finally {
    mock.timers.reset();
  }
});

test("an owed answer that asks nothing is an update too; the beat is a setting", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const w = world({ kind: "answer", beatMs: 2000 });
    endAndWait(w, 1999);
    assert.deepEqual(w.moves, []);
    w.clock += 1;
    mock.timers.tick(1);
    assert.deepEqual(w.moves, ["coinbot-1"]);
  } finally {
    mock.timers.reset();
  }
});

test("a stop with a question (asks, [needs you], a reply that asks him) never auto-moves", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    for (const w of [world({ asks: true }), world({ kind: "reply" }), world({ kind: "prompt" }), world({ kind: "loop" }), world({ needs: true })]) {
      endAndWait(w, 5000);
      assert.deepEqual(w.moves, []);
    }
    const w = world({ needs: true });
    endAndWait(w, 5000);
    assert.deepEqual(w.logs.map((x) => x[1].why), ["needs-you"]);
  } finally {
    mock.timers.reset();
  }
});

test("any action of his at the stop cancels it for this stop: no move after the beat, logged once", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const w = world();
    w.f.lastEnd = w.clock;
    w.auto.check("speech-end");
    w.clock += 300;
    mock.timers.tick(300);
    w.auto.touched("button");
    w.auto.touched("tap");
    w.clock += 5000;
    mock.timers.tick(5000);
    w.auto.check("tick");
    assert.deepEqual(w.moves, []);
    assert.deepEqual(w.logs, [["round-auto-cancel", { sid: "coinbot-", kind: "unseen", why: "button" }]]);
  } finally {
    mock.timers.reset();
  }
});

test("paused playback, a scrub, his talk or unsent text cancel it", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    for (const [k, why] of [["paused", "paused"], ["scrubbing", "scroll"], ["talking", "talking"], ["unsent", "unsent"]]) {
      const w = world({ [k]: true });
      endAndWait(w, 5000);
      assert.deepEqual(w.moves, [], k);
      assert.equal(w.logs[0]?.[1]?.why, why);
    }
  } finally {
    mock.timers.reset();
  }
});

test("muted talk-back (nothing heard): no auto-move", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const w = world({ muted: true, sounded: false });
    w.auto.check("tick");
    endAndWait(w, 5000);
    assert.deepEqual(w.moves, []);
    assert.equal(w.logs[0][1].why, "muted");
    // And nothing sounded at all (muted or refused clips): never "heard".
    const w2 = world({ sounded: false });
    endAndWait(w2, 5000);
    w2.auto.check("tick");
    assert.deepEqual(w2.moves, []);
  } finally {
    mock.timers.reset();
  }
});

test("going back does not auto-move again (no ping-pong), and the back is logged", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const w = world();
    endAndWait(w, BEAT_MS);
    assert.deepEqual(w.moves, ["coinbot-1"]);
    // He swipes back 2 s later: his own switch, a visit not made by the round.
    w.clock += 2000;
    w.auto.back("coinbot-1", "swipe");
    assert.deepEqual(w.logs.at(-1), ["round-auto-back", { sid: "coinbot-", by: "swipe", secs: 2 }]);
    w.visit = { ...w.visit, by: "swipe", autoAt: 0, at: w.clock, saidAt: w.clock };
    endAndWait(w, 5000);
    assert.deepEqual(w.moves, ["coinbot-1"]);
    // Even brought back by the round to the very same stop: not a second time.
    w.visit = { ...w.visit, by: "rapid", autoAt: 0, autoCancel: "", at: w.clock, saidAt: w.clock };
    endAndWait(w, BEAT_MS);
    assert.deepEqual(w.moves, ["coinbot-1"]);
    assert.equal(w.logs.at(-1)[1].why, "auto-once");
  } finally {
    mock.timers.reset();
  }
});

test("a back long after is not counted as straight back", () => {
  const w = world();
  w.f.lastEnd = w.clock;
  w.auto.check("tick");
  w.clock += BEAT_MS;
  assert.equal(w.auto.check("tick"), true);
  w.clock += BACK_MS + 1;
  w.auto.back("coinbot-1", "swipe");
  assert.equal(w.logs.filter((x) => x[0] === "round-auto-back").length, 0);
});

test("the setting off restores today's behaviour: no move, no log", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const w = world({ on: false });
    endAndWait(w, 10000);
    w.auto.touched("tap");
    w.auto.check("tick");
    assert.deepEqual(w.moves, []);
    assert.deepEqual(w.logs, []);
    assert.equal(w.auto.armed, false);
  } finally {
    mock.timers.reset();
  }
});

test("outside a round, or at a stop he chose himself, nothing happens", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    for (const w of [world({ round: false }), world({ by: "manual" }), world({ by: "swipe" })]) {
      endAndWait(w, 10000);
      w.auto.check("tick");
      assert.deepEqual(w.moves, []);
      assert.deepEqual(w.logs, []);
    }
  } finally {
    mock.timers.reset();
  }
});

test("speech still playing or queued waits; the moment long past is a cancel (late)", () => {
  const w = world({ playing: true });
  w.auto.check("tick");
  assert.equal(w.auto.armed, false);
  w.f.playing = false;
  w.clock += BEAT_MS + LATE_MS + 1;
  w.auto.check("tick");
  assert.deepEqual(w.moves, []);
  assert.equal(w.logs[0][1].why, "late");
});

test("pure rules", () => {
  assert.equal(newsOnly({ kind: "unseen" }), true);
  assert.equal(newsOnly({ kind: "answer", asks: false }), true);
  assert.equal(newsOnly({ kind: "answer", asks: true }), false);
  assert.equal(newsOnly({ kind: "unseen", waitFor: true }), false);
  assert.equal(newsOnly({ kind: "unseen", loop: { id: "L-1" } }), false);
  assert.equal(beatOf("x"), BEAT_MS);
  assert.equal(beatOf(null), BEAT_MS);
  assert.equal(beatOf(0), 0);
  assert.equal(beatOf(99999), 10000);
  assert.equal(stopKey({ sid: "a", presented: ["2", "1"] }), "a|1,2");
  assert.equal(decide({ on: true, round: true, activeId: "a", visit: { sid: "a", by: "rapid", kind: "unseen", sentAt: 5 } }).why, "answered");
  assert.equal(decide({ on: true, round: true, activeId: "a", visit: { sid: "a", by: "rapid", kind: "unseen" }, loopPending: true }).why, "loop-pending");
  assert.equal(SETTING, "roundAutoNextAfterNews");
  assert.equal(BEAT_SETTING, "roundAutoNextBeatMs");
  assert.equal(DEFAULT, true);
});

test("app.js wires it where a stop's speech ends, at his actions, the tick, the back and the afterthought window", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.match(src, /clog\("playback-end", \{ ctx: vad\.contextState\(\) \}\);\n\s+roundAuto\.check\("speech-end"\);/);
  assert.match(src, /roundAuto\.touched\(e\?\.type === "keydown" \? "key" : "tap"\);/);
  assert.match(src, /roundAuto\.touched\("button"\)/);
  assert.match(src, /if \(roundAuto\.check\("tick"\)\) return;/);
  assert.match(src, /if \(by !== "rapid"\) roundAuto\.back\(id, by\);/);
  // The afterthought window opens for an auto-move: a quick reaction goes to the agent that gave the update.
  assert.match(src, /r\.autoMove = \{ from: v\.sid \};/);
  assert.match(src, /afterthought\.moved\(\{ from: r\.autoMove\.from, to: id, at: Date\.now\(\) \}\);/);
  assert.match(src, /prefs\.get\("roundAutoNextAfterNews", true\)/);
  assert.match(src, /muted: mutedBlocks\(state\.talkMuted\)/);
  assert.ok(src.indexOf("const roundAuto = createAutoNext(") < src.indexOf("function rapidSwitched("));
});

test("the settings are synced: on by default, the beat 700 ms", () => {
  const web = readFileSync(new URL("../settings.js", import.meta.url), "utf8");
  assert.match(web, /roundAutoNextAfterNews: "global"/);
  assert.match(web, /roundAutoNextBeatMs: "global"/);
  const py = readFileSync(new URL("../../bridge/app/settings.py", import.meta.url), "utf8");
  assert.match(py, /"roundAutoNextAfterNews": \{"scope": "global", "type": "bool", "default": True,/);
  assert.match(py, /"roundAutoNextBeatMs": \{"scope": "global", "type": "number", "min": 0, "max": 10000, "default": 700,/);
});
