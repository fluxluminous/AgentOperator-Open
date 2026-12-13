// arrival_race_held_1207.test.mjs: every reply since his latest message is fair game on arrival, a reply
// that came while he was recording comes back "From earlier", and nothing before his latest message
// autoplays (Casey, Dec 7, 2026, about 5:35 PM, correcting the first reading of his round report):
// [the owner's words, omitted]
//
//
//
//
//
//
// 
//
// The two logged cases (client.log, receipts.json, Dec 7):
//  - TideOS 52039768: ext-76ee8c105d ([needs you]) ended 4:18:27 PM; the round arrived 4:18:29 PM with a
//    brief from before it and played only c3afccebfbd8; the stream opened after it ended never carried
//    it. He found it by his own press (play-latest 4:18:51 PM, 4 sentences) and answered at 4:19:09 PM.
//  - DeskBot cdb52da8: ext-5d2aeddc3b ([needs you], the PIN step) came 4:00:56.8 PM, 3 s into his talk
//    (4:00:53.4 to 4:00:56.1); the round moved him on at 4:00:57.1; the 4:19:10 PM arrival said only
//    ext-4a082b9b09.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { planArrival, lateReplies } from "../arrival.js";
import { beforeSendBlock, sendCut } from "../beforesend.js";
import { messageStart } from "../keptunheard.js";
import { mayPlayGeneral } from "../readstate.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(root, "app.js"), "utf8");
const api = readFileSync(join(root, "api.js"), "utf8");
const delivery = readFileSync(join(root, "delivery.js"), "utf8");

const D7 = 1796626800; // Dec 7, 2026, 00:00 MST (seconds)
const at = (hms) => {
  const [h, m, s] = hms.split(":").map(Number);
  return D7 + h * 3600 + m * 60 + s;
};
const ms = (hms) => Math.round(at(hms) * 1000);
const turn = (turn_id, hms, texts, extra = {}) => ({ turn_id, t0: at(hms), needs: false, kind: "news", seen: false, heard: 0, sentences: texts.length, headline: texts[0], texts, ...extra });
const brief = (turns) => ({ count: turns.length, seen: 0, hash: `h-${turns.map((t) => t.turn_id).join(".")}`, words: 20, before: 0, turns, pile: null });

// ---- TideOS: the race ----
const C3 = turn("c3afccebfbd8", "16:12:43", ["Six sentences.", "Of the owed answer."], { needs: true, kind: "needs" });
const EXT76 = turn("ext-76ee8c105d", "16:18:26.83", ["Fast updates by default is built and pushed on your branch, all tests passing.", "It was not rerun on a real prop.", "Can you flash one tomorrow?"], { needs: true, kind: "needs" });
const FLOW_CUT = ms("16:12:11"); // his 4:12:15 PM message there (its talk began a few seconds before)

test("TideOS 4:18:29 PM: the arrival's brief lacked the new reply, so its plan said the owed answer only", () => {
  const p = planArrival({ sid: "52039768", route: "round", brief: brief([C3]), cut: FLOW_CUT, sentAt: ms("16:12:15") });
  assert.deepEqual(p.say.map((x) => x.turn), ["c3afccebfbd8"]);
});

test("TideOS: the fresh read a moment later brings it, and it is said after the owed answer, in full", () => {
  const plan = planArrival({ sid: "52039768", route: "round", brief: brief([C3]), cut: FLOW_CUT, sentAt: ms("16:12:15") });
  const fresh = brief([C3, EXT76]);
  const late = lateReplies({ plan, brief: fresh, cut: FLOW_CUT, mark: { turn: "c3afccebfbd8", at: ms("16:12:43") } });
  assert.deepEqual(late.map((x) => x.turn), ["ext-76ee8c105d"]);
  assert.equal(late[0].texts.length, 3);
  // Never one the page already has (its live stream, queued, said by an earlier look), never one heard to its end.
  assert.deepEqual(lateReplies({ plan, brief: fresh, cut: FLOW_CUT, known: (t) => t === "ext-76ee8c105d" }), []);
  assert.deepEqual(lateReplies({ plan, brief: fresh, cut: FLOW_CUT, spoken: (t) => t === "ext-76ee8c105d" }), []);
  // Forward only: never behind a newer reply already said here.
  assert.deepEqual(lateReplies({ plan, brief: fresh, cut: FLOW_CUT, mark: { turn: "x", at: ms("16:18:40") } }), []);
  // A plan that had it (a bubble covering it, or said) never says it twice.
  assert.deepEqual(lateReplies({ plan: { say: [], onHeardToEnd: { heard: ["c3afccebfbd8", "ext-76ee8c105d"] } }, brief: fresh, cut: FLOW_CUT }), []);
});

test("TideOS: after his 4:19:09 PM message there the reply is history: never said again by itself", () => {
  const cut = ms("16:19:05.960"); // his talk for it began
  const p = planArrival({ sid: "52039768", route: "round", brief: brief([EXT76, turn("8a847a615981", "16:19:12", ["Merged.", "Nothing else waits."])]), cut, sentAt: ms("16:19:09.7") });
  assert.deepEqual(p.say.map((x) => x.turn), ["8a847a615981"]);
  assert.equal(p.log.leads, undefined, "a plain arrival: no preface");
  assert.deepEqual(lateReplies({ plan: p, brief: brief([EXT76]), cut }), [], "nor by a late look");
});

// The six later TideOS arrivals (Dec 7 log): his latest message there before each, and every
// spoken reply ([needs you], [news], unmarked; never [ack] or [quiet]) that came since it.
const LATER = [
  { arrival: "16:20:44", talk: "16:19:05.96", sent: "16:19:09.7", since: [turn("8a847a615981", "16:19:12", ["Merged.", "Nothing waits."])] },
  { arrival: "16:34:40", talk: "16:33:14", sent: "16:33:18.3", since: [turn("6e9d801faab8", "16:33:27.7", ["Chris merged your big November pull request."])] },
  { arrival: "16:36:29", talk: "16:35:56", sent: "16:36:00.5", since: [turn("2a97c2acf416", "16:36:10.2", ["Your OSC editor is the touch O S one."], { needs: true })] },
  // 2a97c2acf416 (2 of 7 heard) was presented at 4:36:29 PM and settled when he left that stop at
  // 4:38:28 PM (Dec 6, 10:36 PM rule: arrivalInputs drops settled replies); since then only ext-290d4c10c9.
  { arrival: "16:41:32", talk: "16:35:56", sent: "16:36:00.5", since: [turn("ext-290d4c10c9", "16:41:05", ["The old prototype goes on a branch.", "Shall I?"], { needs: true })] },
  { arrival: "16:46:57", talk: "16:42:09", sent: "16:42:12.9", since: [turn("428df1aaacb9", "16:42:44.8", ["Deleting the old prototype on a branch."], { needs: true })] },
  // ext-ef66145d78 (4:48:49 PM) came before his 4:49:08 PM message (and was answered by it).
  { arrival: "16:50:05", talk: "16:49:04", sent: "16:49:08.9", since: [turn("af9b75fbbacd", "16:49:37.4", ["Opening the pull request.", "Battery check next."])], before: [turn("ext-ef66145d78", "16:48:49.2", ["The old prototype is removed."], { needs: true })] },
];
for (const a of LATER) {
  test(`TideOS ${a.arrival}: every reply since his latest message plays (rule 1), nothing before it (rule 2)`, () => {
    const p = planArrival({ sid: "52039768", route: "round", brief: brief([...(a.before || []), ...a.since]), cut: ms(a.talk), sentAt: ms(a.sent) });
    assert.deepEqual(p.say.map((x) => x.turn), a.since.map((t) => t.turn_id));
    assert.equal(p.log.leads, undefined);
  });
}

test("rule 1 when they stack up: three or more since his message fold into the one summary bubble", () => {
  const long = Array.from({ length: 40 }, (_, i) => `w${i}`).join(" ") + ".";
  // Two in the brief, a third held here (the brief does not fold them: the phone decides, pile.js isPile).
  const two = [turn("a", "16:20:00", [long]), turn("b", "16:21:00", [long])];
  const held = [{ turn_id: "c", at: ms("16:22:00"), texts: [long] }];
  const p = planArrival({ sid: "s", route: "hand", brief: brief(two), held, cut: ms("16:19:05"), sentAt: ms("16:19:09") });
  assert.equal(p.kind, "bubble");
  assert.deepEqual(p.onHeardToEnd.heard, ["a", "b", "c"]);
  // A Lightning round stop never folds (Dec 9, 2026): the three play as they are (ownwords_1209).
  const r = planArrival({ sid: "s", route: "round", brief: brief(two), held, cut: ms("16:19:05"), sentAt: ms("16:19:09") });
  assert.deepEqual(r.say.map((x) => x.turn), ["a", "b", "c"]);
});

// ---- DeskBot: a reply that came while he was recording, then the round moved him on ----
const TALK = ms("16:00:53.369"); // button down, talk-begin
const SENT = ms("16:00:56.855"); // his send (the caught-up marker)
const PIN = turn("ext-5d2aeddc3b", "16:00:56.839", ["Got the cookie.", "Step 2 is open on Blue Mac now: type your 6-digit library card PIN into the box."], { needs: true, kind: "needs" });
const CONNECTED = turn("ext-4a082b9b09", "16:17:34.472", ["The library account is fully connected, renewals included.", "Your PIN worked."]);

test("DeskBot: the cut is when his talk began, from this session's own record (not the page's last talk)", () => {
  // Before: msgStartOf used the page's one busy stretch, by 4:19 PM another agent's talk, so it fell back to his send.
  assert.equal(messageStart({ sentAt: SENT, busyStart: ms("16:18:50") }), SENT);
  assert.equal(messageStart({ sentAt: SENT, busyStart: TALK }), TALK);
  assert.equal(sendCut({ ownSentAt: SENT, talkStart: TALK, anySentAt: ms("16:01:09.6") }), TALK, "the transcript's later stamp of the same message does not move it");
  assert.equal(beforeSendBlock({ turn_id: PIN.turn_id, index: 0, at: ms("16:00:56.839") }, TALK), null);
  assert.ok(beforeSendBlock({ turn_id: PIN.turn_id, index: 0, at: ms("16:00:56.839") }, SENT), "with the old cut it was refused");
});

test("DeskBot 4:19:10 PM: 'From earlier:' the PIN step, then 'To your latest:' the newest, both in full", () => {
  const p = planArrival({ sid: "cdb52da8", route: "round", brief: brief([PIN, CONNECTED]), cut: TALK, sentAt: SENT });
  assert.deepEqual(p.say.map((x) => [x.turn, x.lead || null]), [["ext-5d2aeddc3b", "earlier"], ["ext-4a082b9b09", "latest"]]);
  assert.equal(p.log.leads, "earlier,latest");
  // The caught-up marker lets the held one through only with the exception flag (app.js sayArrivalReply).
  assert.equal(mayPlayGeneral({ at: ms("16:00:56.839") }, SENT), false);
  assert.equal(mayPlayGeneral({ at: ms("16:00:56.839"), heldNeverHeard: true }, SENT), true);
});

test("DeskBot: held on this phone (it came during the hold here) it comes back the same way, and never if heard", () => {
  const held = [{ turn_id: PIN.turn_id, at: ms("16:00:55.2"), texts: PIN.texts, needs: true }];
  const p = planArrival({ sid: "cdb52da8", route: "round", brief: brief([CONNECTED]), held, cut: TALK, sentAt: SENT });
  assert.deepEqual(p.say.map((x) => [x.turn, x.lead || null]), [["ext-5d2aeddc3b", "earlier"], ["ext-4a082b9b09", "latest"]]);
  const heard = planArrival({ sid: "cdb52da8", route: "round", brief: brief([PIN, CONNECTED]), cut: TALK, sentAt: SENT, spoken: (t) => t === PIN.turn_id });
  assert.deepEqual(heard.say.map((x) => [x.turn, x.lead || null]), [["ext-4a082b9b09", null]], "heard to its end: not again, and no preface");
  // Only the reply that came while he was recording: no reply to his message yet, "From earlier:" alone.
  const alone = planArrival({ sid: "cdb52da8", route: "round", brief: brief([PIN]), cut: TALK, sentAt: SENT });
  assert.deepEqual(alone.say.map((x) => [x.turn, x.lead || null]), [["ext-5d2aeddc3b", "earlier"]]);
});

test("app.js wiring: the session's own talk start, talk_at to the bridge, the late look, the leads", () => {
  assert.match(app, /const talkAt = aside \? 0 : noteMsgStart\(id\)/, "sendText records when his talk for this message began");
  assert.match(app, /if \(own\?\.start\) return messageStart\(\{ sentAt: Math\.max\(sentAt, own\.sent\), busyStart: own\.start \}\)/, "msgStartOf uses it");
  assert.match(app, /saidAt: it\.order \?\? it\.created \?\? null, talkAt: it\.talkAt \?\? null/, "the post carries it");
  assert.match(api, /json\.talk_at = Math\.round\(talkAt\)/);
  assert.match(delivery, /\.\.\.\(talkAt \? \{ talkAt \} : \{\}\)/, "kept with the message record (a post after a reload)");
  assert.match(app, /sentAt: ownMsgOf\(sid\)\?\.sent \|\| readStore\.sentAt\(sid\)/, "the plan knows his send for the leads");
  assert.match(app, /\.\.\.\(k === first && item\.lead \? \{ lead: PREFACE_TEXT\[item\.lead\] \} : \{\}\)/, "the existing words, on the reply's first clip");
  assert.match(app, /const earlier = item\.lead === "earlier" \? \{ heldNeverHeard: true \} : \{\}/);
  assert.match(app, /if \(sid === state\.activeId && state\.arrival\?\.sid === sid\) setTimeout\(\(\) => arrivalLateLook\(sid, from\), 0\)/, "a fresher brief while he is there");
  assert.match(app, /void rapidScan\("arrival"\)/, "a fresh read a moment after arriving");
  assert.match(app, /clog\("arrival-late-reply"/);
});
