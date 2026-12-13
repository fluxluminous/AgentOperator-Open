// Run: node web/tests/receipts.test.mjs
// Fake player: a stand-in Audio element whose clips "end" when the test says so.
import assert from "node:assert/strict";
import { SpeechQueue } from "../audio.js";
import { ReceiptTracker, stripBridgeNote, viaClient } from "../receipts.js";
import { DRIVING_NOTE } from "../driving.js";

class FakeAudio {
  static all = [];
  constructor() { FakeAudio.all.push(this); this.src = ""; }
  play() { this.playing = true; return Promise.resolve(); }
  pause() { this.playing = false; }
  removeAttribute() {}
  load() {}
  end() { this.playing = false; this.onended?.(); }
}
globalThis.Audio = FakeAudio;
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

function setup() {
  const posts = [];
  const tracker = new ReceiptTracker(async (sid, body) => posts.push({ sid, ...body }), 10_000);
  const q = new SpeechQueue({
    prefetch: 2,
    fetchAudio: async () => new Blob([new Uint8Array(10)], { type: "audio/mpeg" }),
    onDone: (item, heard) => {
      const m = item.meta;
      heard ? tracker.heard(m.sid, m.turn_id, m.index) : tracker.unheard(m.sid, m.turn_id, m.index);
    },
  });
  const say = (i) => q.enqueue(`Sentence ${i}.`, {}, { sid: "s1", turn_id: "t1", index: i });
  return { posts, tracker, q, say };
}

await test("played to the end counts as heard; a flush marks the rest unheard", async () => {
  const { posts, tracker, q, say } = setup();
  for (let i = 0; i < 5; i++) say(i);
  for (let i = 0; i < 2; i++) {
    await tick();
    FakeAudio.all.at(-1).end(); // sentences 0 and 1 finish
  }
  await tick();
  q.flush(); // Casey sends a new message (or barges in) during sentence 2
  await tracker.flush();
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].heard.sort(), [0, 1]);
  assert.deepEqual(posts[0].unheard.sort(), [2, 3, 4]);
});

await test("each sentence is reported once", async () => {
  const { posts, tracker, q, say } = setup();
  say(0);
  await tick();
  FakeAudio.all.at(-1).end();
  await tick();
  q.flush(); // nothing playing any more: no extra report
  await tracker.flush();
  assert.deepEqual(posts[0].heard, [0]);
  assert.deepEqual(posts[0].unheard, []);
});

await test("seen sticks once true", async () => {
  const { posts, tracker } = setup();
  tracker.seen("s1", "t9", true);
  tracker.seen("s1", "t9", false);
  await tracker.flush();
  assert.equal(posts[0].seen, true);
});

await test("his bubble drops the bridge flag and the old voice note", async () => {
  assert.equal(stripBridgeNote("[Casey has not seen or heard your last reply]\nwhat about the timer"), "what about the timer");
  assert.equal(stripBridgeNote("[Casey has not seen or heard your last reply] ok"), "ok");
  assert.equal(stripBridgeNote("[voice: Casey heard 2 of 5 sentences of your last reply; first unheard: 'X.'] ok"), "ok");
  assert.equal(stripBridgeNote("[voice: talk-back muted, Casey saw the text on screen]\nhi"), "hi");
  assert.equal(stripBridgeNote("plain [Casey has not seen or heard your last reply]"), "plain [Casey has not seen or heard your last reply]");
  assert.equal(stripBridgeNote("[the owner has not seen or heard your last reply]\nok"), "ok", "the bridge's neutral name");
  assert.equal(stripBridgeNote("[Ana Lee has not seen or heard your last reply] ok"), "ok", "any configured name");
  assert.equal(stripBridgeNote(null), "");
});

await test("his bubble drops the paste wrapper around a long message", async () => {
  const wrapped = '\n\n<pasted_content id="5726">\n[Casey has not seen or heard your last reply] a long remark\nin two lines\n</pasted_content>\n';
  assert.equal(stripBridgeNote(wrapped), "a long remark\nin two lines");
  assert.equal(stripBridgeNote('<pasted_content id="1">only words</pasted_content>'), "only words");
  assert.equal(stripBridgeNote('he said <pasted_content id="1">x</pasted_content> inline'), 'he said <pasted_content id="1">x</pasted_content> inline');
});

await test("a message another app sent: its line is dropped and names the app", async () => {
  assert.equal(stripBridgeNote("log my walk\n[sent from FitBridge]"), "log my walk");
  assert.equal(viaClient("log my walk\n[sent from FitBridge]"), "FitBridge");
  assert.equal(viaClient(`log my walk [sent from FitBridge] ${DRIVING_NOTE}`), "FitBridge"); // the relay types one line
  assert.equal(stripBridgeNote(`log my walk [sent from FitBridge] ${DRIVING_NOTE}`), "log my walk");
  assert.equal(viaClient("plain words"), null);
  assert.equal(viaClient("[sent from FitBridge] then more words"), null); // only the line after his words
  assert.equal(stripBridgeNote("plain words"), "plain words");
});

console.log(`${passed} passed`);
