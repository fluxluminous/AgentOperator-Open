// Run: node --test web/tests/arrival_namefirst_1217.test.mjs
// The arrival name now goes first (namefirst.js); a press right after an
// automatic move whose name he did not hear says it again before the start cue.
//
// client.log, Dec 17, 7:56 to 9:37 PM: 3 talk presses came within 2 s of an automatic move
// (1413 ms, 598 ms, 258 ms after it).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SpeechQueue } from "../audio.js";
import { pressPlan, nameState, isAutoMove, guardMs, isArrivalName, GUARD_DEFAULT_MS } from "../namefirst.js";

const A = "aaaa1111-0000-0000-0000-000000000000";
const B = "bbbb2222-0000-0000-0000-000000000000";
const T = 1797568600000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");

test("the guard is 1500 ms by default, clamped, 0 turns it off", () => {
  assert.equal(GUARD_DEFAULT_MS, 1500);
  assert.equal(guardMs(null), 1500);
  assert.equal(guardMs("x"), 1500);
  assert.equal(guardMs(0), 0);
  assert.equal(guardMs(99999), 5000);
  assert.equal(pressPlan({ move: { sid: B, at: T, auto: true }, sid: B, name: "cut", pressAt: T + 100, guard: 0 }).replay, false);
});

test("automatic moves are the round's and Flow's; his skip, swipe, tap, button and Hey are his own", () => {
  for (const by of ["rapid", "auto", "flow", "one"]) assert.equal(isAutoMove(by), true, by);
  for (const by of ["skip", "swipe", "tap", "row", "chip", "button", "wake", "voice", undefined]) assert.equal(isAutoMove(by), false, String(by));
});

test("a press while the name plays or waits: the name finishes first, not replayed", () => {
  for (const name of ["playing", "queued"]) {
    const p = pressPlan({ move: { sid: B, at: T, by: "rapid", auto: true }, sid: B, name, pressAt: T + 300 });
    assert.deepEqual([p.wait, p.replay], [true, false], name);
    assert.equal(p.log.ms, 300);
    assert.equal(p.log.waited, true);
  }
  // rule 1 holds for his own moves too
  const own = pressPlan({ move: { sid: B, at: T, by: "swipe", auto: false }, sid: B, name: "playing", pressAt: T + 200 });
  assert.deepEqual([own.wait, own.replay], [true, false]);
});

test("a press within the window after an automatic move whose name was cut or never said: said again first", () => {
  for (const name of ["cut", null]) {
    const p = pressPlan({ move: { sid: B, at: T, by: "rapid", auto: true }, sid: B, name, pressAt: T + 1413 });
    assert.deepEqual([p.wait, p.replay, p.inWindow], [true, true, true], String(name));
    assert.equal(p.log.replayed, true);
  }
});

test("heard to its end, outside the window, his own move or muted: no replay", () => {
  const move = { sid: B, at: T, by: "rapid", auto: true };
  assert.equal(pressPlan({ move, sid: B, name: "heard", pressAt: T + 500 }).replay, false);
  const late = pressPlan({ move, sid: B, name: "cut", pressAt: T + 1600 });
  assert.equal(late.replay, false);
  assert.equal(late.log.inWindow, false); // still logged (talk-after-move)
  assert.equal(pressPlan({ move: { ...move, by: "skip", auto: false }, sid: B, name: "cut", pressAt: T + 300 }).replay, false);
  assert.equal(pressPlan({ move, sid: B, name: "cut", pressAt: T + 300, muted: true }).replay, false);
  assert.equal(pressPlan({ move, sid: A, name: null, pressAt: T + 300 }).log, null); // not the session he moved to
  assert.equal(pressPlan({ move, sid: B, name: null, pressAt: T + 9000 }).log, null);
});

test("nameState: the name of this session only, not a greeting", () => {
  const nm = { meta: { agentName: true, sid: B } };
  assert.equal(nameState({ sid: B, playing: nm, items: [nm] }), "playing");
  assert.equal(nameState({ sid: B, playing: { meta: { turn_id: 1, sid: B } }, items: [nm] }), "queued");
  assert.equal(nameState({ sid: B, ended: { sid: B, heard: true } }), "heard");
  assert.equal(nameState({ sid: B, ended: { sid: B, heard: false } }), "cut");
  assert.equal(nameState({ sid: B, ended: { sid: A, heard: true } }), null);
  assert.equal(isArrivalName({ agentName: true, greeting: true }), false);
});

class FakeAudio {
  static last = null;
  constructor() { FakeAudio.last = this; this.src = ""; }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  removeAttribute() {}
  load() {}
  end() { this.ended = true; this.onended?.(); }
}

test("dropQueued: the name plays on to its end, the reply behind it is handed back unheard", async () => {
  const done = [];
  const played = [];
  const q = new SpeechQueue({
    budget: null, tickMs: 5, createAudio: () => new FakeAudio(),
    fetchAudio: (text) => Promise.resolve(new Blob([text])),
    onPlay: (item) => played.push(item.text),
    onDone: (item, heard) => done.push([item.text, heard]),
  });
  q.enqueue("Bravo.", {}, { sid: B, system: true, agentName: true });
  q.enqueue("The reply, one.", {}, { sid: B, turn_id: "t1", index: 0 });
  q.enqueue("The reply, two.", {}, { sid: B, turn_id: "t1", index: 1 });
  for (let i = 0; i < 200 && !played.length; i++) await sleep(2);
  assert.deepEqual(played, ["Bravo."]);
  const rest = q.dropQueued((it) => isArrivalName(it.meta, B), "name-first");
  assert.deepEqual(rest.map((x) => x.text), ["The reply, one.", "The reply, two."]);
  assert.equal(q.playing?.text, "Bravo."); // never cut
  FakeAudio.last.end();
  for (let i = 0; i < 100 && !done.some(([t]) => t === "Bravo."); i++) await sleep(2);
  assert.deepEqual(done.find(([t]) => t === "Bravo."), ["Bravo.", true]);
  await sleep(20);
  assert.deepEqual(played, ["Bravo."]); // nothing after it plays under his talk
});

test("app.js: the hold's start cue waits for the name; a tap's pause waits for it; app talks are logged", () => {
  assert.match(src, /if \(nameFirstHold\(h\)\) \{/);
  assert.match(src, /function holdStartCue\(h, \{ now = false \} = \{\}\) \{\n  cues\.chime\("listen_start"\)/);
  assert.match(src, /clog\("talk-after-move"/);
  assert.match(src, /speak\(nameLine\(displayName\(s\)\), sid, \{ system: true, agentName: true, force: true, nameFirst: true \}\)/);
  assert.match(src, /talkOpen\(\) && !state\.holdFlush && !meta\.nameFirst\) \{\n    \/\/ Nothing is spoken while he holds a talk/);
  assert.match(src, /arrivalNameNow\(state\.activeId\) === "playing"\) return void \(\(state\.pauseAfterName = true\)/);
  assert.match(src, /if \(talkRevoke\(e\?\.by\)\) return \(appTalkAfterMove\(e\.by\), nativeTalkPause\(e\.by\)\);/);
  assert.match(src, /state\.lastMove = \{ \.\.\.state\.lastMove, by, auto: isAutoMove\(by\), backAuto: isBackAuto\(by\) \}/);
  assert.match(src, /nameFirstEnded\(item, heard\);/);
  // the listening loop does not start under the name
  assert.match(src, /h\.confirmed && !h\.nameWait && \(h\.viaVad \|\| h\.live\)/);
});
