#!/bin/bash
# Unit test of the background reply plan (BgVoicePure.swift), compiled alone for macOS: which
# turn is spoken, in what order, once each; thinking on and off; quiet, muted, held, cancel.
#   ios/scripts/test-bgvoice.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/BgVoicePure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
func says(_ a: [BgAction]) -> [String] { a.compactMap { if case .speak(let s) = $0 { return s.id } else { return nil } } }
func think(_ a: [BgAction]) -> Bool? { for x in a { if case .thinking(let on) = x { return on } }; return nil }
func fin(_ a: [BgAction]) -> String? { for x in a { if case .finish(let w) = x { return w } }; return nil }

// 1. Awaiting a reply, turn not started yet: thinking, then the first turn_start is his.
var p = BgTurnPlan(target: nil, awaiting: true, speakOn: true, thinkingOn: true, quiet: [], items: [])
check(think(p.start()) == true, "awaiting: thinking starts")
check(p.event("turn_start", turn: "T1").isEmpty, "turn_start adopts the turn, thinking goes on")
check(p.target == "T1", "target is the first turn after the hand-over")
var a = p.event("sentence", turn: "T1", index: 0, text: "Hello.")
check(think(a) == false && says(a) == ["T1:0"], "first sentence: thinking stops, sentence spoken")
check(says(p.event("sentence", turn: "T1", index: 1, text: "Two.")).isEmpty, "second waits for the first")
check(p.event("sentence", turn: "T1", index: 1, text: "Two.").isEmpty, "a duplicate is dropped")
check(says(p.event("sentence", turn: "T2", index: 0, text: "Other.")).isEmpty, "another turn is never spoken")
a = p.clipEnded(played: true)
check(says(a) == ["T1:1"] && think(a) == nil, "next sentence in order, no thinking between sentences")
check(p.event("turn_end", turn: "T1").isEmpty, "turn_end while speaking: no finish yet")
a = p.clipEnded(played: true)
check(fin(a) == "turn ended" && p.spoken == ["T1:0", "T1:1"], "finishes after the last sentence; spoken both")

// 2. Hand-over: the page's queue (the clip it was playing, with its buffer) plays first.
p = BgTurnPlan(target: "T5", awaiting: true, speakOn: true, thinkingOn: true, quiet: [],
               items: [BgSentence(turn: "T5", index: 2, text: "c", key: "k2", at: 1.5), BgSentence(turn: "T5", index: 3, text: "d")])
a = p.start()
check(says(a) == ["T5:2"] && think(a) == nil, "hand-over: the current clip first, no thinking")
if case .speak(let s)? = a.first { check(s.key == "k2" && s.at == 1.5, "it resumes from the page's buffer and position") } else { check(false, "speak first") }
check(p.event("sentence", turn: "T5", index: 3, text: "d").isEmpty, "a sentence the page handed over is not queued twice")
check(says(p.clipEnded(played: false)) == ["T5:3"], "a clip that did not finish is not counted spoken")
check(p.spoken.isEmpty, "nothing spoken yet")

// 3. Mid-turn connect: turn_open adopts.
p = BgTurnPlan(target: nil, awaiting: true, speakOn: true, thinkingOn: true, quiet: [], items: [])
_ = p.start()
_ = p.event("turn_open", turn: "T9")
check(p.target == "T9", "turn_open adopts the turn in progress")
check(fin(p.event("turn_end", turn: "T9")) == "turn ended", "a turn with no prose: thinking stops, finished")

// 4. Confirm-only (quiet) turn: no speech, thinking stops when the reply comes.
p = BgTurnPlan(target: "Q1", awaiting: true, speakOn: true, thinkingOn: true, quiet: ["Q1"], items: [])
check(think(p.start()) == true, "quiet: thinking while it runs")
a = p.event("sentence", turn: "Q1", index: 0, text: "Done.")
check(says(a).isEmpty && think(a) == false && fin(a) != nil, "quiet reply: nothing said, thinking stops, done")

// 5. Talk-back muted: nothing at all (the page passes no thinking sound either).
p = BgTurnPlan(target: nil, awaiting: true, speakOn: false, thinkingOn: false, quiet: [], items: [BgSentence(turn: "A", index: 0, text: "x")])
a = p.start()
check(says(a).isEmpty && think(a) == nil, "muted: no speech, no thinking")
a = p.event("sentence", turn: "M", index: 0, text: "Hi.")
check(says(a).isEmpty, "muted: a reply is not spoken")

// 6. Held (headset gone): stop, the rest stays for the page.
p = BgTurnPlan(target: "H", awaiting: true, speakOn: true, thinkingOn: true, quiet: [], items: [])
_ = p.start()
_ = p.event("sentence", turn: "H", index: 0, text: "a")
_ = p.event("sentence", turn: "H", index: 1, text: "b")
a = p.playHeld()
check(fin(a) == "held" && p.pending.count == 2 && p.spoken.isEmpty, "held: nothing spoken, both left for the page")
check(p.event("sentence", turn: "H", index: 2, text: "c").isEmpty, "after held: nothing more")

// 7. The page comes back mid-reply: cancel stops, counts only what finished.
p = BgTurnPlan(target: "C", awaiting: true, speakOn: true, thinkingOn: true, quiet: [], items: [])
_ = p.start()
_ = p.event("sentence", turn: "C", index: 0, text: "a")
_ = p.event("sentence", turn: "C", index: 1, text: "b")
_ = p.clipEnded(played: true)
a = p.cancel("page back")
check(fin(a) == "page back" && p.spoken == ["C:0"], "cancel: C:0 spoken, C:1 left for the page")

// 8. Already spoken here (the page's record): never again.
p = BgTurnPlan(target: "S", awaiting: false, speakOn: true, thinkingOn: true, quiet: [],
               items: [BgSentence(turn: "S", index: 0, text: "a"), BgSentence(turn: "S", index: 1, text: "b")], alreadySpoken: ["S:0"])
check(says(p.start()) == ["S:1"], "a sentence the page already spoke is skipped")
check(fin(p.clipEnded(played: true)) == "nothing awaited", "not awaiting: done after the hand-over")

// 9. Not awaiting and nothing handed over: done at once, no thinking.
p = BgTurnPlan(target: nil, awaiting: false, speakOn: true, thinkingOn: true, quiet: [], items: [])
a = p.start()
check(think(a) == nil && fin(a) == "nothing awaited", "nothing in flight: finished at once")

// 10. External turns (someone else typed in the terminal) are not adopted.
p = BgTurnPlan(target: nil, awaiting: true, speakOn: true, thinkingOn: true, quiet: [], items: [])
_ = p.start()
_ = p.event("turn_start", turn: "X", external: true)
check(p.target == nil, "an external turn is not his")
check(says(p.event("sentence", turn: "X", index: 0, text: "x", external: true)).isEmpty, "its sentences are not spoken")

// 11. speakExternal: real replies of other turns in the session are spoken; no-ops and twins not.
p = BgTurnPlan(target: "T1", awaiting: true, speakOn: true, thinkingOn: false, quiet: [], items: [], speakExternal: true)
_ = p.start()
check(says(p.event("sentence", turn: "R1", index: 0, text: "Done.", external: true)).isEmpty, "external short sentence waits")
a = p.event("turn_end", turn: "R1")
check(says(a).isEmpty && p.dropped == ["R1"], "a no-op external reply is dropped")
a = p.event("sentence", turn: "R2", index: 0, text: "I checked the build and", external: true)
check(says(a).isEmpty, "still short: waits")
a = p.event("sentence", turn: "R2", index: 1, text: "found two failing tests in the parser module.", external: true)
check(says(a) == ["R2:0"], "long enough: spoken from its first sentence")
a = p.clipEnded(played: true)
check(says(a) == ["R2:1"], "then in order")
_ = p.event("turn_end", turn: "R2")
a = p.clipEnded(played: true)
check(fin(a) == nil, "does not finish by itself with speakExternal")
a = p.event("sentence", turn: "R3", index: 0, text: "All three agents reported back fine.", external: true)
check(says(a).isEmpty, "a short real reply waits for its end")
a = p.event("turn_end", turn: "R3")
check(says(a) == ["R3:0"], "short but real: spoken at its end")
_ = p.clipEnded(played: true)
_ = p.event("sentence", turn: "R4", index: 0, text: "All three agents reported back fine.", external: true)
a = p.event("turn_end", turn: "R4")
check(says(a).isEmpty && p.dropped.last == "R4", "a twin of the previous short reply is dropped")
var q = BgTurnPlan(target: "T1", awaiting: true, speakOn: true, thinkingOn: false, quiet: [], items: [])
_ = q.start()
check(says(q.event("sentence", turn: "R9", index: 0, text: "A long real reply from a routine that matters a lot.", external: true)).isEmpty,
      "without speakExternal: other turns stay unspoken (as before)")
var m = BgTurnPlan(target: "T1", awaiting: true, speakOn: false, thinkingOn: false, quiet: [], items: [], speakExternal: true)
_ = m.start()
check(says(m.event("sentence", turn: "R9", index: 0, text: "A long real reply from a routine that matters a lot.", external: true)).isEmpty,
      "talk-back muted: nothing")

// 9. System media controls (NowPlaying.swift): pause holds, resume goes on, next skips the turn, previous restarts it.
var mp = BgTurnPlan(target: "T1", awaiting: true, speakOn: true, thinkingOn: true, quiet: [], items: [])
_ = mp.start()
_ = mp.event("sentence", turn: "T1", index: 0, text: "One.")
_ = mp.event("sentence", turn: "T1", index: 1, text: "Two.")
a = mp.pause()
check(mp.paused && mp.playing?.id == "T1:0" && says(a).isEmpty, "pause: the clip playing stays current, nothing new starts")
check(says(mp.event("sentence", turn: "T1", index: 2, text: "Three.")).isEmpty, "paused: a new sentence waits")
a = mp.clipEnded(played: true)
check(says(a).isEmpty && mp.spoken == ["T1:0"], "paused: a clip that ended anyway counts, the next waits")
a = mp.resume()
check(says(a) == ["T1:1"] && !mp.paused, "resume: the next sentence in order")
check(mp.resume().isEmpty, "resume twice: nothing")
a = mp.restartTurn()
check(says(a) == ["T1:0"] && mp.pending.map(\.id) == ["T1:1", "T1:2"], "previous: the turn again from its first sentence, then the rest once")
_ = mp.event("turn_end", turn: "T1")
a = mp.skipTurn()
check(fin(a) == "turn ended" && mp.skipped.contains("T1") && mp.pending.isEmpty, "next with no other turn: finishes, the rest is skipped")
var mq = BgTurnPlan(target: "T1", awaiting: true, speakOn: true, thinkingOn: true, quiet: [], items: [], speakExternal: true)
_ = mq.start()
_ = mq.event("sentence", turn: "T1", index: 0, text: "One.")
_ = mq.event("sentence", turn: "T1", index: 1, text: "Two.")
_ = mq.event("sentence", turn: "R1", index: 0, text: "A long real reply from a routine that matters a lot.", external: true)
a = mq.skipTurn()
check(says(a) == ["R1:0"], "next: the next turn queued")
check(mq.event("sentence", turn: "T1", index: 2, text: "Three.").isEmpty, "a skipped turn's later sentence is never said")
// 10. Side keys (2026-11-19): a sentence back or on within the turn speaking.
var sk = BgTurnPlan(target: "T1", awaiting: true, speakOn: true, thinkingOn: false, quiet: [], items: [], speakExternal: true)
_ = sk.start()
for i in 0..<4 { _ = sk.event("sentence", turn: "T1", index: i, text: "Sentence \(i).") }
_ = sk.event("sentence", turn: "R1", index: 0, text: "A long real reply from a routine that matters a lot.", external: true)
check(sk.playing?.id == "T1:0", "side keys: the first sentence plays")
a = sk.sentenceBack()
check(says(a) == ["T1:0"] && sk.pending.first?.id == "T1:1", "back at the first sentence: it again, from its start")
a = sk.sentenceForward()
check(says(a) == ["T1:1"] && sk.spoken.contains("T1:0"), "on: the next sentence (the skipped one counts as said)")
_ = sk.clipEnded(played: true)
check(sk.playing?.id == "T1:2", "plays on in order")
a = sk.sentenceBack()
check(says(a) == ["T1:1"] && sk.pending.prefix(2).map(\.id) == ["T1:2", "T1:3"], "back mid-sentence: the sentence before, then this one, then the rest")
a = sk.sentenceBack()
check(says(a) == ["T1:0"] && sk.pending.prefix(3).map(\.id) == ["T1:1", "T1:2", "T1:3"], "back again: one more sentence back, then on in order")
a = sk.sentenceBack()
check(says(a) == ["T1:0"] && sk.pending.prefix(3).map(\.id) == ["T1:1", "T1:2", "T1:3"] && !sk.pending.contains { $0.id == "T1:0" }, "back at the first sentence: it again, no other turn")
_ = sk.clipEnded(played: true)
_ = sk.clipEnded(played: true)
check(sk.playing?.id == "T1:2", "plays on in order to the third")
_ = sk.sentenceForward()
check(sk.playing?.id == "T1:3", "on to the last")
a = sk.sentenceForward()
check(says(a) == ["R1:0"], "past the last sentence: the turn is over, the next reply goes on")
check(!sk.pending.contains { $0.id.hasPrefix("T1:") }, "nothing of the skipped turn is said again")
// 11. A double press of Left (2026-11-21): a message back, never by sentence.
a = sk.turnBack()
check(says(a) == ["T1:0"] && sk.pending.prefix(4).map(\.id) == ["T1:1", "T1:2", "T1:3", "R1:0"], "message back: the turn before from its start, then this one again (\(sk.pending.map(\.id)))")
var tb = BgTurnPlan(target: "T1", awaiting: true, speakOn: true, thinkingOn: false, quiet: [], items: [], speakExternal: true)
_ = tb.start()
_ = tb.event("sentence", turn: "T1", index: 0, text: "Only one.")
_ = tb.event("sentence", turn: "T1", index: 1, text: "And two.")
_ = tb.clipEnded(played: true)
a = tb.turnBack()
check(says(a) == ["T1:0"] && tb.pending.first?.id == "T1:1", "message back with no turn before: this one from its start")
var sk2 = BgTurnPlan(target: "T1", awaiting: true, speakOn: true, thinkingOn: false, quiet: [], items: [])
_ = sk2.start()
_ = sk2.event("sentence", turn: "T1", index: 0, text: "Only.")
_ = sk2.event("turn_end", turn: "T1")
a = sk2.sentenceForward()
check(fin(a) == "turn ended", "on past the only sentence of the target: finished as if it ended")
var mt = BgTurnPlan(target: "T1", awaiting: true, speakOn: true, thinkingOn: true, quiet: [], items: [])
check(think(mt.start()) == true, "thinking while awaiting")
a = mt.pause()
check(think(a) == false, "pause during thinking: the status sound stops with it (no reply yet)")
a = mt.event("sentence", turn: "T1", index: 0, text: "One.")
check(says(a).isEmpty && think(a) == nil, "paused: the first sentence waits, no thinking")
a = mt.resume()
check(says(a) == ["T1:0"], "resume: it speaks")
a = mt.cancel("remote stop")
check(fin(a) == "remote stop" && mt.pending.map(\.id) == ["T1:0"], "stop: finishes, the clip stays pending for the page")

// Reply speech: one speaker per session's reply (phone test 2026-11-11: two voices at once).
// A tiny scheduler: every speaker asks mayPlay before each player; count players per session.
var o = ReplySpeechOwners()
var players: [String: Set<String>] = [:]
func play(_ who: String, _ sid: String) { if o.mayPlay(who, sid: sid) { players[sid, default: []].insert(who) } }
// 1. BgVoice armed for S, an Action button send in S: BgVoice speaks it, nobody else.
check(o.bgArmed("S") == nil, "arm: nothing displaced")
check(o.assign(sid: "S", from: "action") == "bgvoice", "send while BgVoice armed: BgVoice speaks the reply")
play("bgvoice", "S"); play("action", "S"); play("ptt", "S"); play("bgvoice", "S")
check(players["S"] == ["bgvoice"], "6:29 PM case: one player for the reply (\(players["S"] ?? []))")
// 2. Not armed (cold launch by an intent): the Action button speaks, Push to Talk does not.
o = ReplySpeechOwners(); players = [:]
check(o.assign(sid: "S", from: "action") == "action", "not armed: the sender's speaker")
play("action", "S"); play("ptt", "S")
check(players["S"] == ["action"], "not armed: one player (\(players["S"] ?? []))")
// 3. The page hands over (BgVoice arms) while the Action button speaks: it is displaced.
check(o.bgArmed("S") == "action", "arm displaces the Action button's speaker")
check(!o.mayPlay("action", sid: "S") && o.mayPlay("bgvoice", sid: "S"), "after the takeover only BgVoice plays")
// 4. Other sessions are separate; release frees; disarm leaves others alone.
o = ReplySpeechOwners()
_ = o.bgArmed("S")
check(o.assign(sid: "T", from: "action") == "action", "send in another session: its own speaker")
check(o.mayPlay("action", sid: "T") && o.mayPlay("bgvoice", sid: "S"), "each session one speaker")
_ = o.bgArmed(nil)
check(o.holder("S") == nil && o.holder("T") == "action", "disarm frees BgVoice's session only")
o.release("ptt", sid: "T")
check(o.holder("T") == "action", "release by a non-holder changes nothing")
o.release("action", sid: "T")
check(o.holder("T") == nil && o.mayPlay("ptt", sid: "T"), "released: free for the next")
// 5. Re-armed for another session: the old one is freed.
o = ReplySpeechOwners()
_ = o.bgArmed("S"); _ = o.bgArmed("U")
check(o.holder("S") == nil && o.holder("U") == "bgvoice", "re-armed elsewhere: old session freed")

// A reply said again away from the page (a button's single press, rule A; a parked one, rule F):
// its sentences in order from where it starts, nothing awaited, finished after the last.
let again = BgSentence.reply(turn: "R1", lines: [(3, "Four."), (2, "Three."), (2, "dup"), (4, "  ")])
check(again.map(\.id) == ["R1:2", "R1:3"] && again.map(\.text) == ["Three.", "Four."], "replay items: index order, repeats and blanks dropped")
p = BgTurnPlan(target: "R1", awaiting: false, speakOn: true, thinkingOn: false, quiet: [], items: again)
a = p.start()
check(says(a) == ["R1:2"] && think(a) == nil, "replay: the first sentence at once, no thinking sound")
check(says(p.clipEnded(played: true)) == ["R1:3"], "then the next")
check(fin(p.clipEnded(played: true)) == "nothing awaited" && p.spoken == ["R1:2", "R1:3"], "then it ends; the page learns both were heard")
p = BgTurnPlan(target: "R1", awaiting: false, speakOn: false, thinkingOn: false, quiet: [], items: again)
check(says(p.start()).isEmpty && p.finished != nil, "talk-back muted: nothing is said")

// No new speech while a talk the app records is open (2026-11-28, hold-no-playback native half)
p = BgTurnPlan(target: "H1", awaiting: false, speakOn: true, thinkingOn: true, quiet: [],
               items: [BgSentence(turn: "H1", index: 0, text: "One."), BgSentence(turn: "H1", index: 1, text: "Two.")])
a = p.talk(true)
check(a.isEmpty && p.talkHolding, "armed while a talk is open: held")
a = p.start()
check(says(a).isEmpty && think(a) == nil && fin(a) == nil, "held: nothing said, no thinking sound, not finished")
check(p.pending.map(\.id) == ["H1:0", "H1:1"] && p.spoken.isEmpty, "held: both sentences kept, none marked heard")
a = p.talk(false)
check(says(a) == ["H1:0"] && !p.talkHolding, "talk over, message gone: the first held sentence starts")
check(says(p.clipEnded(played: true)) == ["H1:1"], "then the next, in order")
check(fin(p.clipEnded(played: true)) != nil && p.spoken == ["H1:0", "H1:1"], "then it ends; both heard, nothing dropped")
// Awaiting a reply while held: no thinking sound; the reply's sentences wait
p = BgTurnPlan(target: nil, awaiting: true, speakOn: true, thinkingOn: true, quiet: [], items: [])
_ = p.talk(true)
a = p.start()
check(think(a) == nil && says(a).isEmpty, "held, awaiting: no thinking sound over his talk")
_ = p.event("turn_start", turn: "R")
a = p.event("sentence", turn: "R", index: 0, text: "Reply.")
check(says(a).isEmpty && p.pending.count == 1, "a reply sentence during the talk waits")
a = p.event("turn_end", turn: "R")
check(fin(a) == nil && says(a).isEmpty, "the turn ends during the talk: still held, not finished")
a = p.talk(false)
check(says(a) == ["R:0"], "released: the reply goes")
// Speech already playing at the press: unchanged
p = BgTurnPlan(target: "P", awaiting: false, speakOn: true, thinkingOn: false, quiet: [],
               items: [BgSentence(turn: "P", index: 0, text: "A."), BgSentence(turn: "P", index: 1, text: "B.")])
_ = p.start()
a = p.talk(true)
check(a.isEmpty && !p.talkHolding, "a clip playing when the talk opens: left alone (today's rules)")
check(says(p.clipEnded(played: true)) == ["P:1"], "and it goes on as before")
// Thinking already on when a talk opens on a plan that is not speaking: it stops
p = BgTurnPlan(target: nil, awaiting: true, speakOn: true, thinkingOn: true, quiet: [], items: [])
_ = p.start()
check(think(p.talk(true)) == false, "thinking on, a talk opens: the thinking sound stops")
check(think(p.talk(false)) == true, "talk over, still awaiting: thinking again")
check(p.talk(false).isEmpty, "a second close: nothing")

// NativeTalkGate: open from begin until the message is sent (web/nativehold.js NativeTalks)
var g = NativeTalkGate()
check(!g.open(now: 0), "nothing yet: closed")
check(!g.event("begin", uid: "u1", kept: nil, now: 0) && g.open(now: 1), "begin: open")
check(!g.event("recording", uid: "u1", kept: nil, now: 1000) && g.open(now: 1001), "recorded, being sent: still open")
check(g.event("sent", uid: "u1", kept: nil, now: 2000) && !g.open(now: 2001), "sent: closed (the last one)")
_ = g.event("begin", uid: "u2", kept: nil, now: 0)
check(g.event("end", uid: "u2", kept: false, now: 500), "end with nothing kept: closed")
_ = g.event("begin", uid: "u3", kept: nil, now: 0)
check(g.event("discarded", uid: "u3", kept: nil, now: 500), "discarded: closed")
_ = g.event("begin", uid: "u4", kept: nil, now: 0)
check(g.event("failed", uid: "u4", kept: nil, now: 500), "send failed: closed")
_ = g.event("begin", uid: "u5", kept: nil, now: 0)
check(g.event("stale", uid: "u5", kept: nil, now: 500), "left open, kept unsent: closed")
check(!g.event("failed", uid: nil, kept: nil, now: 0) && !g.event("sent", uid: "other", kept: nil, now: 0), "events of no open talk: nothing")
_ = g.event("begin", uid: "a", kept: nil, now: 0)
_ = g.event("begin", uid: "b", kept: nil, now: 100)
check(!g.event("sent", uid: "b", kept: nil, now: 200) && g.open(now: 201), "two talks: one sent, the other still open")
check(g.event("sent", uid: "a", kept: nil, now: 300), "the last one sent: closed")
_ = g.event("begin", uid: "c", kept: nil, now: 0)
_ = g.event("recording", uid: "c", kept: nil, now: 1000)
check(g.open(now: 1000 + NativeTalkGate.sendMaxMs) && !g.open(now: 1001 + NativeTalkGate.sendMaxMs), "being sent past 30 s: taken as over")
_ = g.event("begin", uid: "d", kept: nil, now: 0)
check(g.open(now: NativeTalkGate.openMaxMs) && !g.open(now: NativeTalkGate.openMaxMs + 1), "recording with no word for 31 min (past the 30 minute hold cap): taken as over")
_ = g.event("begin", uid: "e", kept: nil, now: 0)
_ = g.event("recording", uid: "e", kept: nil, now: 10)
check(g.done("e"), "the page sent the clip it took: closed")
_ = g.event("begin", uid: "f", kept: nil, now: 0)
check(!g.sweep(now: 9000, state: { _ in "live" }) && g.talks["f"]?.sending == nil, "sweep: still recording, kept open")
check(!g.sweep(now: 3000, state: { _ in nil }) && g.open(now: 3000), "sweep: not in the store yet, inside the grace: kept")
check(g.sweep(now: 6000, state: { _ in nil }), "sweep: gone from the store after the grace: closed")
_ = g.event("begin", uid: "h", kept: nil, now: 0)
check(!g.sweep(now: 100, state: { _ in "uploading" }) && g.talks["h"]?.sending == 100, "sweep: uploading counts as being sent")
check(g.sweep(now: 200, state: { _ in "sent" }), "sweep: sent: closed")

// Acknowledgements (2026-12-06, web/acksilent.js in the shell): a declared [ack] is never spoken;
// a guessed one only when it answers his own message.
check(BgAck.toHisMessage(origin: nil) && BgAck.toHisMessage(origin: "him") && BgAck.toHisMessage(origin: "answer") && !BgAck.toHisMessage(origin: "result"),
      "his message: origin none, him or answer; a task's report is not")
check(BgAck.toHisMessage(origin: "agent", followup: true), "a voice follow-up is his")
check(BgAck.gated(origin: "agent", followup: false, quiet: false, attention: false) && !BgAck.gated(origin: "agent", followup: false, quiet: false, attention: true)
      && !BgAck.gated(origin: "him", followup: false, quiet: false, attention: false), "gated: not his, not marked for him")
check(BgAck.isShort(["Got it.", "Will do."]) && !BgAck.isShort(["One.", "Two.", "Three."]) && !BgAck.isShort([String(repeating: "word ", count: 50)]), "short: 200 characters, 2 sentences")
check(BgAck.isShort(["**Done.**"]), "short: markdown marks folded")
check(BgAck.asksHim(["Done.", "Want me to deploy it?"]) && !BgAck.asksHim(["I asked Casey whether to deploy?"], name: "Casey") && BgAck.asksHim(["I asked Casey whether to deploy?"]) && !BgAck.asksHim(["Got it."]),
      "asks him: a question in the last two sentences, not one about him")
check(!BgAck.asksHim(["Run `ls?` now."]) && !BgAck.asksHim(["See https://x.y/a?b=1 for it."]), "asks him: code and links do not count")
check(BgAck.asksHim(["Hi Casey, ready?"], name: "Casey"), "asks him: a greeting with his name still asks him")
// A declared [ack] on the target: silent, the wait ends.
p = BgTurnPlan(target: "A1", awaiting: true, speakOn: true, thinkingOn: true, quiet: [], items: [])
_ = p.start()
a = p.event("sentence", turn: "A1", index: 0, text: "Got it, deferred.", declared: "ack")
check(says(a).isEmpty && think(a) == false && fin(a) == "nothing awaited", "declared ack on his turn: not spoken, thinking stops, done")
check(p.silentTurns.contains("A1") && p.ackNotes == [BgTurnPlan.AckNote(turn: "A1", how: "declared", why: "declared")], "declared ack: noted for the log")
// A headline first (no kind yet), then the turn declares [ack]: the headline was said, the rest is not.
p = BgTurnPlan(target: "A2", awaiting: true, speakOn: true, thinkingOn: false, quiet: [], items: [])
_ = p.start()
check(says(p.event("sentence", turn: "A2", index: 0, text: "Looking now.")) == ["A2:0"], "headline before the kind: spoken")
check(says(p.event("sentence", turn: "A2", index: 1, text: "Noted, later.", declared: "ack")).isEmpty, "the declared ack after it: silent")
check(says(p.event("sentence", turn: "A2", index: 2, text: "More.")).isEmpty, "and the rest of that turn")
check(fin(p.clipEnded(played: true)) == "nothing awaited", "the headline ends, nothing more")
// A guessed ack on his own turn (no gate: it answers his message): spoken.
p = BgTurnPlan(target: nil, awaiting: true, speakOn: true, thinkingOn: false, quiet: [], items: [])
_ = p.start()
_ = p.event("turn_start", turn: "H1", gated: false)
check(says(p.event("sentence", turn: "H1", index: 0, text: "Yes, it is deployed.")) == ["H1:0"], "a short answer to his message: spoken")
// Another turn (speakExternal), not his: a short "got it" stays silent; a longer one, or a question, is said.
p = BgTurnPlan(target: "T1", awaiting: false, speakOn: true, thinkingOn: false, quiet: [], items: [], speakExternal: true)
_ = p.start()
_ = p.event("turn_start", turn: "X1", external: true, gated: true)
check(says(p.event("sentence", turn: "X1", index: 0, text: "Reminder noted, will do it tomorrow.", external: true)).isEmpty, "other turn, short: held")
a = p.event("turn_end", turn: "X1", external: true)
check(says(a).isEmpty && p.ackNotes.last == BgTurnPlan.AckNote(turn: "X1", how: "guessed", why: "not-his-message"), "other turn ends short with no question: silent, guessed")
_ = p.event("turn_start", turn: "X2", external: true, gated: true)
check(says(p.event("sentence", turn: "X2", index: 0, text: "Quick check.", external: true)).isEmpty, "other turn, short so far: held")
check(says(p.event("sentence", turn: "X2", index: 1, text: "Should I ship the PCB order tonight?", external: true)) == ["X2:0"], "it asks him: released in order")
check(says(p.clipEnded(played: true)) == ["X2:1"], "then the question")
_ = p.clipEnded(played: true)
_ = p.event("turn_start", turn: "X3", external: true, gated: true)
check(says(p.event("sentence", turn: "X3", index: 0, text: "Done.", external: true, declared: "news")).isEmpty, "declared news: the old external rule still holds it while under 40 characters")
_ = p.event("turn_start", turn: "X4", external: true, gated: true)
_ = p.event("sentence", turn: "X4", index: 0, text: "Okay, on it now and more after this.", external: true)
a = p.event("turn_end", turn: "X4", external: true, declared: "ack")
check(says(a).isEmpty && p.ackNotes.last == BgTurnPlan.AckNote(turn: "X4", how: "declared", why: "declared"), "declared at turn_end: silent")
_ = p.event("turn_start", turn: "X5", external: true, gated: true)
let long = "The board order went in at noon, the fab confirmed the stackup, the panel ships Tuesday, and the stencil is included at no extra cost, which saves a week. Tracking comes tomorrow morning. Nothing is needed from you."
a = p.event("sentence", turn: "X5", index: 0, text: long, external: true)
check(says(a) == ["X5:0"], "other turn, long: said at once")

print(fails == 0 ? "PASS \(n) checks" : "FAIL \(fails) of \(n)")
exit(fails == 0 ? 0 : 1)
SWIFT
cd "$TMP"
swiftc -O -o bgvoice BgVoicePure.swift main.swift 2>&1 | grep -v "^$" || true
./bgvoice
