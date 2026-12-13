// Run: node voice/web/tests/forwardgate.test.mjs
// Playback on its own only moves forward in time (forwardgate.js; Casey, Dec 6, about 2:55 PM: [the owner's words, omitted]
//
// ). Fails on the old code: forwardgate.js does not
// exist there, app.js has no gate in the queue's shouldPlay, and checkUnheard appends held replies
// after the receipts' unheard ones without ordering them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SpeechQueue } from "../audio.js";
import { ForwardMarks, backwardBlock, exemptWhy, pathOf, forwardOrder, FORWARD_SLACK_MS } from "../forwardgate.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

// ---- today's PromoBot sequence (client.log, receipts; ids and times only) ----
const MB = "b8e45ed6-0000-c16f-9f1a-62d2a3e71297";
const OLD = { turn: "38e1b558b810", at: 1796592017172, n: 4 }; // 14:20:17, held while he was in another session
const NEW = { turn: "ext-dfd8dd54fd", at: 1796592577481, n: 4 }; // 14:29:37, the receipts' unheard reply
const ENTER = 1796593648509; // 14:47:28.509 unheard-autoplay {why: "enter", n: 2}

class FakeAudio {
  static all = [];
  constructor() { FakeAudio.all.push(this); this.src = ""; }
  play() { this.playing = true; this.paused = false; return Promise.resolve(); }
  pause() { this.playing = false; this.paused = true; }
  removeAttribute() {}
  load() {}
  end() { this.playing = false; this.ended = true; this.onended?.(); }
}
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 8000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await tick(5);
  }
};

/** A real SpeechQueue wired as app.js wires it: shouldPlay is the gate, onPlay notes the mark. */
function rig({ gate = true, marks = new ForwardMarks() } = {}) {
  const log = { played: [], blocked: [], unheard: [] };
  const q = new SpeechQueue({
    budget: null,
    tickMs: 5,
    createAudio: () => new FakeAudio(),
    fetchAudio: (text) => new Promise((res) => setTimeout(() => res(new Blob([text])), 2)),
    shouldPlay: (item) => {
      if (!gate) return true;
      const b = backwardBlock(item.meta, marks.get(item.meta.sid));
      if (b) log.blocked.push({ path: pathOf(item.meta), id: b.turn, index: item.meta.index, newer: b.markTurn });
      return !b;
    },
    onPlay: (item) => {
      log.played.push(`${item.meta.turn_id ?? "-"}:${item.meta.index ?? "-"}`);
      marks.note(item.meta.sid, item.meta);
      setTimeout(() => FakeAudio.all.at(-1).end(), 2);
    },
    onDone: (item, heard) => { if (!heard) log.unheard.push(`${item.meta.turn_id}:${item.meta.index}`); },
  });
  return { q, log, marks };
}
const sentences = (r, meta = {}) => Array.from({ length: r.n }, (_, k) => ({ text: `${r.turn} ${k}.`, meta: { sid: MB, turn_id: r.turn, index: k, at: r.at, ...meta } }));
const enqueue = (q, items) => items.forEach((x) => q.enqueue(x.text, {}, x.meta));

await test("PromoBot as it happened (newest queued first, the held one after): the older one never starts", async () => {
  const { q, log } = rig();
  const via = { earlier: true, fromStart: true, via: "unheard-enter" };
  enqueue(q, [...sentences(NEW, via), ...sentences(OLD, via)]); // the old checkUnheard order
  await until(() => !q.isActive);
  assert.deepEqual(log.played, ["ext-dfd8dd54fd:0", "ext-dfd8dd54fd:1", "ext-dfd8dd54fd:2", "ext-dfd8dd54fd:3"]);
  assert.equal(log.blocked.length, 4);
  assert.deepEqual([...new Set(log.blocked.map((b) => `${b.path} ${b.id} after ${b.newer}`))], ["unheard-enter 38e1b558b810 after ext-dfd8dd54fd"]);
  assert.deepEqual(log.unheard, ["38e1b558b810:0", "38e1b558b810:1", "38e1b558b810:2", "38e1b558b810:3"]); // stays unheard
});

await test("the old code (no gate) played it back: newest, then 27 minutes back", async () => {
  const { q, log } = rig({ gate: false });
  enqueue(q, [...sentences(NEW), ...sentences(OLD)]);
  await until(() => !q.isActive);
  assert.equal(log.played[4], "38e1b558b810:0"); // the jump he heard at 14:47:48
});

await test("the entry order now: oldest unheard first, then forward; both play", async () => {
  const found = [{ turn_id: NEW.turn, at: NEW.at }, { turn_id: OLD.turn, at: OLD.at }]; // as checkUnheard built it
  const order = forwardOrder(found, (x) => x.at).map((x) => x.turn_id);
  assert.deepEqual(order, [OLD.turn, NEW.turn]);
  const { q, log } = rig();
  enqueue(q, [...sentences(OLD), ...sentences(NEW)]);
  await until(() => !q.isActive);
  assert.equal(log.played.length, 8);
  assert.equal(log.blocked.length, 0);
});

await test("the mark is kept per session across a reload: a later entry never plays an older reply raw", async () => {
  let saved = {};
  const a = new ForwardMarks({ save: (m) => (saved = JSON.parse(JSON.stringify(m))) });
  a.note(MB, { turn_id: NEW.turn, at: NEW.at });
  const b = new ForwardMarks({ load: () => saved });
  assert.deepEqual(b.get(MB), { turn: NEW.turn, at: NEW.at });
  assert.ok(backwardBlock({ turn_id: OLD.turn, at: OLD.at, earlier: true }, b.get(MB)));
  assert.equal(b.get("other-session"), null); // other sessions are not touched
});

// ---- the rule ----
await test("his press is never stopped: a play button (force), a replay, Previous (pressed)", () => {
  const mark = { turn: NEW.turn, at: NEW.at };
  for (const m of [{ force: true }, { replay: { el: null } }, { pressed: true }]) {
    assert.equal(backwardBlock({ turn_id: OLD.turn, at: OLD.at, ...m }, mark), null);
    assert.equal(exemptWhy(m), "press");
  }
});

await test("not a reply: system lines, previews, a pile's summary (no turn) are not judged", () => {
  const mark = { turn: NEW.turn, at: NEW.at };
  for (const m of [{ system: true, turn_id: "x", at: 1 }, { sysVoice: true, turn_id: "x", at: 1 }, { pile: "h", pileIndex: 0 }, { preview: true, turn_id: "x", at: 1 }]) {
    assert.equal(backwardBlock(m, mark), null);
  }
});

await test("the same reply is never judged here (restartguard.js judges restarts); newer and near-equal pass", () => {
  const mark = { turn: NEW.turn, at: NEW.at };
  assert.equal(backwardBlock({ turn_id: NEW.turn, index: 0, at: OLD.at }, mark), null);
  assert.equal(backwardBlock({ turn_id: "b", at: NEW.at + 60000 }, mark), null);
  assert.equal(backwardBlock({ turn_id: "c", at: NEW.at - FORWARD_SLACK_MS + 1 }, mark), null); // clocks
  assert.ok(backwardBlock({ turn_id: "d", at: NEW.at - FORWARD_SLACK_MS - 1 }, mark));
  assert.equal(backwardBlock({ turn_id: "e", at: OLD.at }, null), null); // nothing spoken yet
});

await test("the mark only moves forward, and a reply keeps the time it began", () => {
  const m = new ForwardMarks();
  assert.equal(m.note(MB, { turn_id: "a", index: 0, at: 1000 }), true);
  assert.equal(m.note(MB, { turn_id: "a", index: 5, at: 40000 }), false); // its later sentences
  assert.deepEqual(m.get(MB), { turn: "a", at: 1000 });
  assert.equal(m.note(MB, { turn_id: "old", at: 500, force: true }), false); // a press of an older one
  assert.equal(m.note(MB, { turn_id: "b", at: 30000 }), true);
  assert.equal(m.note(MB, { system: true, turn_id: "s", at: 99999 }), false);
  assert.equal(m.note(MB, { pile: "h", at: 99999 }), false);
  assert.deepEqual(m.get(MB), { turn: "b", at: 30000 });
});

await test("forwardOrder: stable, unknown times last", () => {
  const xs = [{ id: 1, at: 30 }, { id: 2 }, { id: 3, at: 10 }, { id: 4, at: 30 }];
  assert.deepEqual(forwardOrder(xs).map((x) => x.id), [3, 1, 4, 2]);
});

// ---- every known path: its meta (as app.js builds it) is judged by the one gate ----
// The meta each path passes to speak() (app.js, Dec 6), for an older reply after a newer one spoken.
const PATHS = {
  "unheard catch-up on entry/load/reload (deliverUnheard)": { meta: { earlier: true, fromStart: true, via: "unheard-enter" }, path: "unheard-enter" },
  "owed-answer offer after a send (keptToOffer)": { meta: { whileTalking: true, heldNeverHeard: true, fromStart: true }, path: "held-release" },
  "kept first on entry or Lightning round arrival (sayKeptFirst)": { meta: { fromStart: true, heldNeverHeard: true }, path: "kept" },
  "replies held under his talk, From earlier (releaseHeld, heldPlan)": { meta: { whileTalking: true, earlier: true, lead: "From earlier:" }, path: "held-release" },
  "another session's held list on entry (holdForSession, playSessionHeld)": { meta: { earlier: true, fromStart: true, via: "unheard-enter" }, path: "unheard-enter" },
  "catch-up after an outage (catchUp)": { meta: { outage: true }, path: "catch-up" },
  "a pile's fallback (plain replies)": { meta: { earlier: true, fromStart: true }, path: "unheard" },
  "Lightning round's arrival reply (rapid-held autoplay)": { meta: {}, path: "live" },
};
for (const [name, p] of Object.entries(PATHS)) {
  await test(`path through the gate: ${name}`, () => {
    const b = backwardBlock({ turn_id: OLD.turn, index: 0, at: OLD.at, ...p.meta }, { turn: NEW.turn, at: NEW.at });
    assert.ok(b, "an older reply after a newer one is held back");
    assert.equal(pathOf(p.meta), p.path);
    assert.equal(backwardBlock({ turn_id: NEW.turn, index: 1, at: NEW.at, ...p.meta }, { turn: OLD.turn, at: OLD.at }), null, "forward passes");
  });
}
await test("the round for one agent says each item on his own next: exempt like a press", () => {
  assert.equal(exemptWhy({ turn_id: OLD.turn, at: OLD.at, agentRound: true }), "agent-round");
});

// ---- the wiring: one funnel (source checks on app.js) ----
const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
await test("app.js: every clip passes the gate in shouldPlay, and onPlay moves the mark", () => {
  // the gate first, then the clip's binding to what is shown (clipbind.js, Dec 6, 4:00 PM)
  assert.match(src, /if \(m\.system \|\| !m\.sid \|\| m\.sid === state\.activeId\) return forwardGate\(item\) && !beforeSendRefuses\([^)]*\) && bindClip\(item\);/); // and the before-send cut (beforesend.js)
  // refused for sure: never synthesized (audio.js skipEarly, Dec 6, 3:58 PM arrival)
  assert.match(src, /if \(backwardBlock\(m, forwardMarks\.get\(m\.sid \|\| state\.activeId\)\)\) return true;/);
  assert.match(src, /forwardMarks\.note\(item\?\.meta\?\.sid, item\?\.meta\)/);
  assert.match(src, /clog\("speech-backward-blocked", \{ path: pathOf\(m\)/);
});
await test("app.js: the queue is filled only by speak() and the barge-in resume, so every path meets the gate", () => {
  const calls = [...src.matchAll(/queue\.enqueue\(/g)].length;
  assert.equal(calls, 2);
  for (const fn of ["deliverUnheard", "keptToOffer", "releaseHeld", "sayKeptFirst", "playSessionHeld", "presentAgentItem"]) {
    const at = src.indexOf(`function ${fn}(`);
    assert.ok(at > 0, fn);
    const body = src.slice(at, src.indexOf("\n}\n", at));
    assert.doesNotMatch(body, /queue\.enqueue\(/, `${fn} goes through speak()`);
  }
});
await test("app.js: the entry catch-up orders oldest first", () => {
  assert.match(src, /speakableUnheard\(id, forwardOrder\(found, \(x\) => x\.at\), \(x\) => x\.at\)/);
  assert.match(src, /speakableUnheard\(p\.sid, forwardOrder\(/);
});

console.log(`\n${passed} passed`);
