// beforesend_1206.test.mjs: nothing from before his latest message in a session is ever spoken by
// itself (Casey, Dec 6, 2026, about 6:12 PM, 2DBot: [the owner's words, omitted]
// ). The one exception, "From earlier" then "To your latest" for a
// reply that came while he was recording, is untouched (heldreplay.test.mjs and preface.test.mjs pin
// it unchanged; the last test here pins the exemption).
//
// Fixtures from the phone's client.log and the bridge receipts, 2DBot 1b1dad0f, ids and times only:
// his messages there at 3:35, 3:45:32, 3:58:26 and 5:29:30 PM. Replies: 54a7cfd0ce47 (about 2:14
// PM), 224cea39142b (3:45:43 PM), 4076d4bc305a (3:58:38 PM), 38d3f6ac743f (5:29:39 PM, the answer to
// his 5:29:30 message).
//  A2  5:38:05 PM, round: the kept answers 54a7cfd0ce47 (from its 2nd sentence) and 224cea39142b were
//      queued by sayKeptFirst("rapid") and played, both older than his 5:29:30 PM message (A14 the
//      same path at 6:03:19 and 6:12:20 PM, then refused only by the restart guard).
//  A14 6:03:19 and 6:12:20 PM, round: the reason itself was 54a7cfd0ce47 (about 4 h old, older than
//      his 5:29:30 PM message): landed on and queued (rapid-reply).
// Each test fails on the code before the fix: beforesend.js did not exist, refusedBy knew no cut, and
// the kept paths stamped heldNeverHeard (mayPlayGeneral's exception) on every owed answer.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sendCut, beforeSendBlock, SAME_MSG_MS } from "../beforesend.js";
import { refusedBy, stopPresents } from "../roundreason.js";
import { mayPlayGeneral } from "../readstate.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(root, "app.js"), "utf8");

const T_214 = 1796591647000; // 54a7cfd0ce47
const T_345 = 1796597143000; // 224cea39142b
const T_358R = 1796597918000; // 4076d4bc305a
const SEND_358 = 1796597906000; // his message, 3:58:26 PM
const SEND_529 = 1796603370000; // his message, 5:29:30 PM
const T_529R = 1796603379000; // 38d3f6ac743f, the answer to it
const sents = (n) => Array.from({ length: n }, (_, i) => `s${i}.`);

test("the cut: his latest message, from when his talk began; a newer one elsewhere counts", () => {
  assert.equal(sendCut({ ownSentAt: SEND_529 }), SEND_529);
  assert.equal(sendCut({ ownSentAt: SEND_529, talkStart: SEND_529 - 20000 }), SEND_529 - 20000, "a reply that came while he talked is after the cut");
  assert.equal(sendCut({ anySentAt: SEND_529 }), SEND_529, "sent only from the Mac");
  assert.equal(sendCut({ ownSentAt: SEND_358, anySentAt: SEND_529 }), SEND_529, "a newer message at the Mac");
  // The transcript stamps a message when its turn starts (later when the agent was busy): the same message.
  assert.equal(sendCut({ ownSentAt: SEND_529, anySentAt: SEND_529 + 60000 }), SEND_529);
  assert.equal(sendCut({ ownSentAt: SEND_529, anySentAt: SEND_529 + SAME_MSG_MS + 1 }), SEND_529 + SAME_MSG_MS + 1);
  assert.equal(sendCut({}), 0);
});

test("A2: kept answers older than his 5:29:30 PM message are never played by themselves (sayKeptFirst, keptToOffer, speak)", () => {
  const cut = sendCut({ ownSentAt: SEND_529 });
  for (const [turn, at] of [["54a7cfd0ce47", T_214], ["224cea39142b", T_345]]) {
    // The old backstop let them through: every kept path set heldNeverHeard.
    assert.equal(mayPlayGeneral({ at, heldNeverHeard: true }, SEND_529), true, "the old rule passed it");
    const b = beforeSendBlock({ turn_id: turn, index: 0, at, heldNeverHeard: true, whileTalking: true, fromStart: true }, cut);
    assert.ok(b, `${turn} refused`);
    assert.ok(b.behindMs > 3600 * 1000);
  }
  // The answer to his message is after the cut: it plays.
  assert.equal(beforeSendBlock({ turn_id: "38d3f6ac743f", index: 0, at: T_529R }, cut), null);
  // At 5:29:14 PM (before that message) 4076d4bc305a answered his 3:58:26 PM message: after that cut, it may play.
  assert.equal(beforeSendBlock({ turn_id: "4076d4bc305a", at: T_358R, heldNeverHeard: true }, SEND_358), null);
  // His own press always plays.
  assert.equal(beforeSendBlock({ turn_id: "54a7cfd0ce47", at: T_214, force: true }, cut), null);
  assert.equal(beforeSendBlock({ turn_id: "54a7cfd0ce47", at: T_214, replay: true }, cut), null);
});

test("A14: a reply from before his message is never the round's reason, and a stop with only those is no stop", () => {
  const cut = SEND_529;
  assert.equal(refusedBy({ turn: "54a7cfd0ce47", at: T_214, texts: sents(7) }, { cut }), "before-send");
  assert.equal(refusedBy({ turn: "54a7cfd0ce47", at: T_214, texts: sents(7) }, {}), null, "without the cut it was a reason");
  const c = { sid: "1b1dad0f", kind: "answer", turn: "54a7cfd0ce47" };
  const replies = [
    { turn: "54a7cfd0ce47", at: T_214, texts: sents(7) },
    { turn: "224cea39142b", at: T_345, texts: sents(9) },
  ];
  const got = stopPresents(c, replies, { cut });
  assert.equal(got.ok, false);
  assert.equal(got.why, "before-send");
  assert.deepEqual(got.refused, { "before-send": 2 });
  assert.equal(stopPresents(c, replies, {}).ok, true, "the old round kept the stop");
  // A newer reply in the same stop still makes it a stop.
  assert.equal(stopPresents(c, [...replies, { turn: "38d3f6ac743f", at: T_529R, texts: sents(5) }], { cut }).ok, true);
});

test("the exception stays: a reply that came while he was recording plays after his message", () => {
  const talk = SEND_529 - 30000;
  const at = SEND_529 - 10000; // came while he talked
  assert.equal(beforeSendBlock({ turn_id: "w", at, whileTalking: true, heldNeverHeard: true, earlier: true }, sendCut({ ownSentAt: SEND_529, talkStart: talk })), null);
  // Even when his talk outlasted the span that dates it (cut = the send), the reply born while he recorded is exempt.
  assert.equal(beforeSendBlock({ turn_id: "w", at, bornWhileTalking: true }, SEND_529), null);
  assert.ok(beforeSendBlock({ turn_id: "w", at }, SEND_529), "without the exemption it would be cut");
});

test("system lines, the pile's summary and clips with no time are not judged", () => {
  assert.equal(beforeSendBlock({ system: true, at: T_214 }, SEND_529), null);
  assert.equal(beforeSendBlock({ pile: true, turn_id: "x", at: T_214 }, SEND_529), null);
  assert.equal(beforeSendBlock({ turn_id: "x" }, SEND_529), null);
  assert.equal(beforeSendBlock({ turn_id: "x", at: T_214 }, 0), null);
  // A round for one agent goes item by item on his own next (as at the forward gate).
  assert.equal(beforeSendBlock({ turn_id: "x", at: T_214, agentRound: true, earlier: true }, SEND_529), null);
});

test("app.js applies the cut on every automatic path and logs autoplay-before-send-blocked", () => {
  assert.match(app, /from "\.\/beforesend\.js"/);
  assert.match(app, /clog\("autoplay-before-send-blocked"/);
  // speak(): the one place every clip passes.
  assert.match(app, /if \(beforeSendRefuses\(sessionId, meta, "speak"\)\) return speakNot\("before-send"\);/); // the spoken log names the guard (Dec 10)
  // The queue: at play and in its skip filter.
  assert.match(app, /forwardGate\(item\) && !beforeSendRefuses\([^)]*"play"\) && bindClip\(item\)/);
  assert.match(app, /if \(beforeSendRefuses\(m\.sid \|\| state\.activeId, m, "queue"\)\) return true;/);
  // The round's reasons and the kept answers offered on arrival and at his send.
  assert.match(app, /cut: sendCutOf\(sid\) \}\);/);
  assert.match(app, /beforeSendRefuses\(sid, \{ turn_id: e\.turn, at: keptReplyAt\(sid, e\) \}, "offer", `\$\{by\}-kept`\)/);
  assert.match(app, /beforeSendRefuses\(sid, \{ turn_id: e\.turn, at: keptReplyAt\(sid, e\) \}, "offer", "send-kept"\)/);
  // The exception: born while he recorded.
  assert.match(app, /bornWhileRecording\.get\(String\(meta\.turn_id\)\) === true/);
});
