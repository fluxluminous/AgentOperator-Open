#!/bin/bash
# Unit test of the multi-press grammar (PressGrammar, ButtonLinkPure.swift) and the talk button's
# use of it (ButtonRunner, ButtonLinkEngine in ButtonLinkCore.swift), from scripted press and
# release timelines (ms), bounce included:
#   hold = talk to the current target; one press = nothing; n presses = pinned agent n - 1;
#   n presses then a hold = select it and talk to it; more presses than pins = "no such agent".
#   ios/scripts/test-multipress.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
APP="$IOS/native/App/App"
cp "$APP/BLELabCore.swift" "$APP/ButtonLinkPure.swift" "$APP/ButtonLinkCore.swift" "$APP/ButtonActionsPure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
func check(_ ok: Bool, _ what: String) { print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
func spin(_ s: Double = 0.08) { RunLoop.main.run(until: Date().addingTimeInterval(s)) }

// MARK: PressGrammar alone. Script: "d0 u100 d250 u330" = down at 0, up at 100, ...; ticks are
// run at every deadline that falls before the next event, and at the end.
func run(_ script: String, timing: PressGrammar.Timing = PressGrammar.Timing()) -> [PressGrammar.Event] {
    var g = PressGrammar(timing: timing)
    var out: [PressGrammar.Event] = []
    let steps = script.split(separator: " ").map { (String($0.prefix(1)), Double($0.dropFirst())!) }
    for (kind, t) in steps {
        while let dl = g.deadline, dl <= t { out += g.tick(dl) }
        out += kind == "d" ? g.down(t) : g.up(t)
    }
    while let dl = g.deadline { out += g.tick(dl) }
    return out
}
typealias E = PressGrammar.Event

check(run("d0 u1200") == [.pressDown(prior: 0), .hold(prior: 0), .holdEnd(prior: 0, ms: 1200)], "hold: decided at 350 ms, ends at release")
check(run("d0 u120") == [.pressDown(prior: 0), .shortUp(count: 1), .presses(1)], "one press: a run of 1 (nothing selects)")
check(run("d0 u100 d250 u330") == [.pressDown(prior: 0), .shortUp(count: 1), .pressDown(prior: 1), .shortUp(count: 2), .presses(2)], "double press: presses(2)")
let five = run("d0 u90 d200 u280 d400 u480 d600 u690 d800 u880")
check(five.last == .presses(5) && five.filter { if case .presses = $0 { return true }; return false }.count == 1, "five fast presses: one run of 5")
check(run("d0 u100 d250 u330 d480 u1500") == [.pressDown(prior: 0), .shortUp(count: 1), .pressDown(prior: 1), .shortUp(count: 2), .pressDown(prior: 2), .hold(prior: 2), .holdEnd(prior: 2, ms: 1020)], "two presses then a hold: hold(prior 2), no presses event")
check(run("d0 u100 d600 u700") == [.pressDown(prior: 0), .shortUp(count: 1), .presses(1), .pressDown(prior: 0), .shortUp(count: 1), .presses(1)], "a gap over 400 ms: two single presses, never a double")
check(run("d0 u100 d499 u560", timing: .init(gapMs: 400)).last == .presses(2), "gap measured release to next down: 399 ms still chains")
check(run("d0 u100 d450 u520", timing: .init(gapMs: 500)).last == .presses(2), "gap setting 500 ms: 350 ms gap chains")
check(run("d0 u10 d200 u290", timing: .init(minPressMs: 20)) == [.pressDown(prior: 0), .shortUp(count: 0), .pressDown(prior: 0), .shortUp(count: 1), .presses(1)], "with a 20 ms floor set, a 10 ms blip is not a press")
check(run("d0 u0 d390 u391").last == .presses(2), "default: a 0 ms press counts (down and up in one delivery): his double press at 12:31:59")
check(run("d0 u599").contains(.presses(1)) && run("d0 u600").contains(.hold(prior: 0)), "599 ms is a press, 600 ms a hold")
// His Pryme, 2026-11-12: notifications land on a 390 ms grid (native receive times from his log).
check(run("d0 u390 d780 u781").last == .presses(2), "12:32:08: a 390 ms press then a 1 ms one, 390 ms apart: a double press (it was a hold and a blip)")
check(run("d0 u389").last == .presses(1), "12:33:13: one 390 ms press is one press, not a hold")
check(run("d0 u777").contains(.hold(prior: 0)), "12:33:15: two steps (777 ms) is a hold")
check(run("d0 u1 d391 u392 d782 u3000").contains(.holdEnd(prior: 2, ms: 2218)), "two quick presses then a hold on the grid: the hold knows its 2 presses")
var g = PressGrammar()
_ = g.down(0); _ = g.down(5)
check(g.up(100) == [.shortUp(count: 1)] && g.up(105) == [], "repeated down and up: ignored")
check(g.deadline == 550, "deadline: the gap end (450 ms) after the last release")
check(g.down(900) == [.presses(1), .pressDown(prior: 0)], "the gap tick came late: the run ends before the new down")
var h = PressGrammar()
_ = h.down(0); _ = h.up(80); _ = h.down(200); _ = h.up(260)
h.reset()
check(h.idle && h.deadline == nil && h.tick(10_000).isEmpty, "reset (link lost): forgotten, nothing selected")
check(PressGrammar.pinIndex(presses: 1) == nil && PressGrammar.pinIndex(presses: 2) == 0 && PressGrammar.pinIndex(presses: 6) == 4, "2 presses: pin 1 (index 0); 6 presses: pin 5")

// MARK: ButtonRunner: effects for the talk button
func fx(_ e: ButtonEffect) -> String {
    switch e {
    case .toPage(let d): return d ? "page-down" : "page-up"
    case .pageLinkLost: return "page-linklost"
    case .pageAction(let a): return "page-action:\(a)"
    case .begin(let q): return q ? "begin-quiet" : "begin"
    case .end(let drop): return drop ? "end-drop" : "end"
    case .stopSpeaking: return "stop"
    case .cancel: return "cancel"
    case .send(let q): return q ? "send-quiet" : "send"
    case .selectRole(let r): return "role:\(r)"
    case .repeatReply: return "repeat"
    case .fail: return "fail"
    case .preview(let i): return "preview:\(i)"
    case .select(let i, let say): return "select:\(i)\(say ? ":say" : "")"
    case .noSuchAgent(let n): return "nosuch:\(n)"
    case .restoreTarget: return "restore"
    case .pauseSpeaking: return "pause"
    case .resumeSpeaking: return "resume"
    case .pagePresses(let n): return "page-presses:\(n)"
    case .transport(let w): return "transport:\(w)"
    case .afterRelease(let n): return "after:\(n)"
    case .previewAgent(let k): return "preview:\(k)"
    case .selectAgent(let k, let say): return "agent:\(k)\(say ? ":say" : "")"
    case .cannotPick(let k, let q): return "cannot:\(k)\(q ? ":quiet" : "")"
    case .sentence(let d): return "sentence:\(d)"
    case .speedStep(let d): return "speed:\(d)"
    case .message(let d): return "message:\(d)"
    case .playTop: return "play-top"
    case .pauseOtherMedia: return "pause-others"
    case .afterTap: return "after-tap"
    case .afterJoin: return "after-join"
    case .pauseOthersAtDown: return "pause-others-down"
    case .parkSpeaking: return "park"
    }
}
// The grammar's pin checks below use the old double press (pinned agent 1), set by hand; the
// default (a swap to the previous agent, 2026-11-19) has its own checks after them.
let talk = ButtonSlots(press: nil, hold: "talk", counts: [2: "pin1"])
// Every run's first down also pauses another app's media (2026-12-12, "pause-others-down"): left out
// here unless keepDown, so the checks below stay about each press's own action; its own checks follow.
func runner(_ script: String, ctx: ButtonContext, slots: ButtonSlots = talk, keepDown: Bool = false) -> [String] {
    let all = runnerAll(script, ctx: ctx, slots: slots)
    return keepDown ? all : all.filter { $0 != "pause-others-down" }
}
func runnerAll(_ script: String, ctx: ButtonContext, slots: ButtonSlots) -> [String] {
    let r = ButtonRunner()
    var out: [String] = []
    let k = "dev|ptt"
    for s in script.split(separator: " ") {
        let kind = String(s.prefix(1)), t = Double(s.dropFirst())!
        while let dl = r.deadline(k), dl <= t { out += r.tick(k, t: dl, ctx: ctx).map(fx) }
        out += (kind == "d" ? r.down(k, t: t, slots: slots, ctx: ctx) : r.up(k, t: t, ctx: ctx)).map(fx)
    }
    while let dl = r.deadline(k) { out += r.tick(k, t: dl, ctx: ctx).map(fx) }
    return out
}
let locked = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, pinCount: 3)
let front = ButtonContext(pageAlive: true, lockTalkOn: false, lockTalkJoined: false, pinCount: 3)
let off = ButtonContext(pageAlive: false, lockTalkOn: false, lockTalkJoined: false, pinCount: 3)

check(runner("d0 u1500", ctx: locked) == ["begin", "stop", "end"], "locked: hold talks to the current target, no selection; the reply stops once it is a hold")
check(runner("d0 u120", ctx: locked) == ["begin", "end-drop"], "locked: a single press with nothing speaking drops its capture, nothing else")
check(runner("d0 u100 d250 u330", ctx: locked) == ["begin", "end-drop", "begin", "end-drop", "select:0:say"], "double press: pinned agent 1, said")
check(runner("d0 u100 d250 u330 d450 u520", ctx: locked).last == "select:1:say", "triple press: pinned agent 2")
check(runner("d0 u100 d250 u330 d450 u520", ctx: locked).contains("preview:0"), "the third down aims its capture at pin 1 already (it could be a hold)")
check(runner("d0 u100 d250 u330 d450 u1600", ctx: locked) == ["begin", "end-drop", "begin", "end-drop", "preview:0", "begin", "stop", "select:0", "end", "select:0:say"], "two presses then a hold: pin 1 selected at 600 ms, the hold talks to it, its name after release")
let four = runner("d0 u90 d200 u280 d400 u480 d600 u690", ctx: locked)
check(four.last == "select:2:say", "4 presses with 3 pins: pinned agent 3")
check(runner("d0 u90 d200 u280 d400 u480 d600 u690 d800 u880", ctx: locked).last == "nosuch:5", "5 presses with 3 pins: no such agent")
let fourOk = runner("d0 u90 d200 u280 d400 u480 d600 u690", ctx: ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, pinCount: 4))
check(fourOk.last == "select:2:say", "4 presses with 4 pins: pinned agent 3")
let noPins = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, pinCount: 0)
check(runner("d0 u100 d250 u330", ctx: noPins).last == "nosuch:2", "no pins: a double press says no such agent")
let over = runner("d0 u90 d200 u280 d400 u480 d600 u690 d800 u880 d1000 u2100", ctx: locked)
check(over.suffix(1) == ["nosuch:5"] && over.filter { $0 == "begin" }.count == 5, "5 presses then a hold with 3 pins: no such agent, that hold records nothing")
check(runner("d0 u100 d250 u1500", ctx: locked) == ["begin", "end-drop", "begin", "stop", "end"], "one press then a hold: a plain talk (single press ignored)")
check(runner("d0 u100 d250 u330", ctx: front) == ["page-down", "page-up", "page-down", "page-up", "page-presses:2"], "app in front, switch off: the page records and drops, and decides the run's end (the single tap rule, every press count)")

// MARK: press counts (Casey, 2026-11-19): each count settable. Defaults version 2 (that evening):
// n presses pick pinned agent n - 1, a double press pinned agent 1. His map, saved before, keeps
// double = swap written out (the page writes every count out to the app: buttonmap.js appMap).
let dflt = ButtonSlots(press: nil, hold: "talk")
let his = ButtonSlots(press: nil, hold: "talk", counts: [2: "swap"])
var swapCtx = locked; swapCtx.swapReady = true
check(dflt.pressAction(2) == "pin1" && dflt.pressAction(3) == "pin2" && dflt.pressAction(10) == "pin9" && dflt.pressAction(11) == nil, "defaults: n presses pick pinned agent n - 1 (double: pinned agent 1)")
check(runner("d0 u100 d250 u330", ctx: locked, slots: dflt).last == "select:0:say", "fresh install, locked, a double press: pinned agent 1, its name said")
check(his.pressAction(2) == "swap" && his.pressAction(3) == "pin2", "his map: double swaps, triple pinned agent 2")
check(runner("d0 u100 d250 u330", ctx: swapCtx, slots: his).last == "agent:swap:say", "locked, a double press: swap to the previous agent, its name said")
check(runner("d0 u100 d250 u330 d450 u520", ctx: swapCtx, slots: his).last == "select:1:say", "triple press: still pinned agent 2")
check(runner("d0 u100 d250 u330", ctx: locked, slots: his).last == "cannot:swap", "no previous agent: nothing changes, said in a few words")
// Speaking with the double press next setting off (on, a playing reply's double press is the next message, below).
var swapSpeaking = swapCtx; swapSpeaking.speech = .playing; swapSpeaking.doublePressNext = false
check(runner("d0 u100 d250 u330", ctx: swapSpeaking, slots: his).suffix(2) == ["park", "agent:swap:say"], "speaking: the reply is set aside with its place as the agent is picked (rule F), never stopped")
var noSwapSpeaking = locked; noSwapSpeaking.speech = .playing; noSwapSpeaking.doublePressNext = false
check(runner("d0 u100 d250 u330", ctx: noSwapSpeaking, slots: his).suffix(2) == ["resume", "cannot:swap:quiet"], "speaking, no previous agent: the reply goes on, a tone only")
var noSwapPaused = locked; noSwapPaused.speech = .paused
check(runner("d0 u100 d250 u330", ctx: noSwapPaused, slots: his).suffix(2) == ["end-drop", "cannot:swap:quiet"], "paused by him, no previous agent: a tone only, his pause kept (no resume)")
check(runner("d0 u100 d250 u330", ctx: noSwapPaused, slots: ButtonSlots(press: nil, hold: "talk", counts: [2: "none"])).last == "end-drop", "paused by him, double press set to Nothing: nothing, his pause kept")
check(runner("d0 u100 d250 u330 d450 u1500", ctx: swapCtx, slots: his).contains("preview:swap") && runner("d0 u100 d250 u330 d450 u1500", ctx: swapCtx, slots: his).last == "agent:swap:say", "two presses then a hold: talks to the previous agent")
let custom = ButtonSlots(press: nil, hold: "talk", counts: [2: "stop", 3: "agent:flow", 4: "none"])
var named = locked; named.knownAgents = ["flow"]
check(runner("d0 u100 d250 u330", ctx: named, slots: custom).last == "stop", "a double press set to Stop speaking")
check(runner("d0 u100 d250 u330 d450 u520", ctx: named, slots: custom).last == "agent:agent:flow:say", "a triple press set to one agent")
check(runner("d0 u100 d250 u330 d450 u520", ctx: locked, slots: custom).last == "cannot:agent:flow", "that agent not here: nothing changes")
check(runner("d0 u90 d200 u280 d400 u480 d600 u690", ctx: named, slots: custom).last == "end-drop", "4 presses set to Nothing: nothing after the run")
check(ButtonSlots.counts(["2": "pin1", "3": NSNull(), "4": "fly", "1": "stop", "11": "stop", "5": "agent:a-1"]) == [2: "pin1", 3: "none", 5: "agent:a-1"], "the page's presses read: counts 2 to 10, allowed actions, agents, null is Nothing")
check(ButtonMapRead.slots(["devices": ["d": ["buttons": ["ptt": ["hold": "talk", "presses": ["2": "pin1"]]]]]], device: "d", key: "ptt", keys: ["ptt"], main: "ptt").pressAction(2) == "pin1", "the map's press counts reach the runner")
let r2 = ButtonRunner()
_ = r2.down("dev|ch_up", t: 0, slots: ButtonSlots(press: "swap", hold: nil), ctx: swapCtx)
check(r2.up("dev|ch_up", t: 120, ctx: swapCtx).map(fx) == ["agent:swap:say"], "Swap on another button, locked")
let mem = ButtonStore(prefs: BLEMemoryPrefs())
mem.recent = [ButtonPin(sid: "flow", name: "TideOS"), ButtonPin(sid: "od", name: "Operator Lab")]
check(mem.swapTarget(current: "flow")?.sid == "od", "the store: from TideOS the swap goes to Operator Lab")
mem.touchRecent(ButtonPin(sid: "od", name: "Operator Lab"))
check(mem.swapTarget(current: "od")?.sid == "flow" && mem.recent.count == 2, "a selection goes first: the next swap goes back (a toggle, locked)")
check(mem.swapTarget(current: nil)?.sid == "od" && ButtonStore(prefs: BLEMemoryPrefs()).swapTarget(current: "x") == nil, "nothing on record: no previous agent")

// MARK: the single tap (Casey, 2026-11-12): pause a reply being spoken, resume a paused one, else nothing
var speaking = locked; speaking.speech = .playing
var pausedCtx = locked; pausedCtx.speech = .paused
var offSpeaking = off; offSpeaking.speech = .playing
var frontSpeaking = front; frontSpeaking.speech = .playing
check(runner("d0 u120", ctx: speaking) == ["pause", "begin", "end-drop"], "locked, a reply speaking: one tap pauses it at the down, before the capture, and nothing more (no stop)")
check(runner("d0 u0", ctx: pausedCtx) == ["begin", "end-drop", "resume"], "locked, paused: one tap resumes it when the run ends")
// Casey, 2026-11-26: a double press while a reply plays is the next message (buttonmap.js
// talkPressAction), whatever it is set to; never stopped, no agent picked. "Paused should count
// as not speaking": paused, it does what the double press is set to. The setting off: always that.
let swapMap = ButtonSlots(press: nil, hold: "talk", counts: [2: "swap", 3: "pin1", 4: "pin2", 10: "pin8"])
var swapPlaying = swapCtx; swapPlaying.speech = .playing
var swapPaused = swapCtx; swapPaused.speech = .paused
var nextOff = speaking; nextOff.doublePressNext = false
var swapPlayingOff = swapPlaying; swapPlayingOff.doublePressNext = false
check(runner("d0 u100 d250 u330", ctx: speaking) == ["pause", "begin", "end-drop", "begin", "end-drop", "message:1"], "speaking, double press: paused at once, then the next message")
check(runner("d0 u100 d250 u330", ctx: speaking, slots: dflt).suffix(1) == ["message:1"], "the default map (nothing stored), speaking: the next message")
check(runner("d0 u100 d250 u330", ctx: swapPlaying, slots: swapMap).suffix(1) == ["message:1"], "double press set to swap, speaking: the next message all the same")
check(runner("d0 u100 d250 u330", ctx: speaking, slots: ButtonSlots(press: nil, hold: "talk", counts: [2: "pin2"])).suffix(1) == ["message:1"], "double press set to pinned agent 2, speaking: the next message")
check(runner("d0 u100 d250 u330", ctx: pausedCtx).suffix(2) == ["park", "select:0:say"], "paused, double press: pinned agent 1 (the default), the paused reply parked; not the next message")
check(runner("d0 u100 d250 u330", ctx: swapPaused, slots: swapMap).suffix(2) == ["park", "agent:swap:say"], "paused, double press set to swap: the swap")
check(runner("d0 u100 d250 u330", ctx: { var c = locked; c.speech = .paused; c.pinCount = 0; return c }()).last == "nosuch:2", "paused, no pinned agent 1: no such agent (not a silent nothing)")
check(runner("d0 u100 d250 u330", ctx: locked, slots: dflt).last == "select:0:say", "nothing speaking: pinned agent 1, as before")
check(runner("d0 u100 d250 u330", ctx: swapCtx, slots: swapMap).last == "agent:swap:say", "nothing speaking, set to swap: the swap")
check(runner("d0 u100 d250 u330", ctx: nextOff).suffix(2) == ["park", "select:0:say"], "the setting off, speaking: what the double press is set to (pinned agent 1)")
check(runner("d0 u100 d250 u330", ctx: swapPlayingOff, slots: swapMap).suffix(2) == ["park", "agent:swap:say"], "the setting off, speaking, set to swap: the swap")
check(runner("d0 u100 d250 u330 d450 u520", ctx: speaking).suffix(2) == ["park", "select:1:say"], "speaking, triple press: pinned agent 2, unchanged")
check(runner("d0 u100 d250 u330 d450 u520", ctx: swapPlaying, slots: swapMap).suffix(2) == ["park", "select:0:say"], "his map, speaking, triple press: pinned agent 1")
check(runner("d0 u90 d200 u280 d400 u480 d600 u690", ctx: swapPlaying, slots: swapMap).suffix(2) == ["park", "select:1:say"], "his map, 4 presses: pinned agent 2")
let hisRaw: [String: Any] = ["2": "swap", "3": "pin1", "4": "pin2", "5": "pin3", "6": "pin4", "7": "pin5", "8": "pin6", "9": "pin7", "10": "pin8"]
check(ButtonSlots.counts(hisRaw) == [2: "swap", 3: "pin1", 4: "pin2", 5: "pin3", 6: "pin4", 7: "pin5", 8: "pin6", 9: "pin7", 10: "pin8"], "his personal map (swap, then pinned agents 1 to 8) reads whole")
check(runner("d0 u100 d250 u330", ctx: frontSpeaking).last == "page-presses:2", "app in front: the page decides it (buttonmap.js runPress)")
// Lightning round away from the app (the owner, 2026-12-13: a double press on the home screen took
// him to the operator, his own double press). The page sends the round's counts while it is on
// (buttonmap.js roundPresses): 2 the round's next agent ("agent:<sid>", null with nobody ready),
// 3 "rapidFire"; doublePressNext off. This shell as built acts on them, no new build.
func readSlots(_ presses: [String: Any]) -> ButtonSlots {
    ButtonMapRead.slots(["devices": ["d": ["buttons": ["ptt": ["hold": "talk", "presses": presses]]]]], device: "d", key: "ptt", keys: ["ptt"], main: "ptt")
}
let hisOperator = readSlots(["2": "operator", "3": "pin2"])
let roundNext = readSlots(["2": "agent:nx", "3": "rapidFire"])
let roundNobody = readSlots(["2": NSNull(), "3": "rapidFire"])
var roundLocked = locked; roundLocked.knownAgents = ["nx"]; roundLocked.roles = ["operator"]; roundLocked.doublePressNext = false
// Background (home screen) and locked are the same context to the runner (pageAlive false): the
// page is not in front. Lock screen talk on in both, as on his phone.
var roundBg = locked; roundBg.knownAgents = ["nx"]; roundBg.roles = ["operator"]; roundBg.doublePressNext = false
var roundBgSpeaking = roundBg; roundBgSpeaking.speech = .playing
var roundFront = front; roundFront.knownAgents = ["nx"]; roundFront.roles = ["operator"]
var roundOffLocked = locked; roundOffLocked.roles = ["operator"]
check(runner("d0 u100 d250 u330", ctx: roundOffLocked, slots: hisOperator).last == "role:operator", "round off, locked: his double press (the operator), unchanged")
check(runner("d0 u100 d250 u330", ctx: roundLocked, slots: roundNext).last == "agent:agent:nx:say", "round on, locked: a double press goes to the round's next agent, its name said")
check(runner("d0 u100 d250 u330", ctx: roundBg, slots: roundNext).last == "agent:agent:nx:say", "round on, background: the round's next agent, never the operator")
check(runner("d0 u100 d250 u330", ctx: roundBgSpeaking, slots: roundNext).suffix(2) == ["park", "agent:agent:nx:say"], "round on, a reply playing away: still the round's next agent (not the next message)")
check(runner("d0 u100 d250 u330", ctx: roundFront, slots: roundNext).last == "page-presses:2", "round on, in front: the page decides (its rapidNext)")
check(!runner("d0 u100 d250 u330", ctx: roundBg, slots: roundNobody).contains { $0.hasPrefix("role:") || $0.hasPrefix("select:") || $0.hasPrefix("agent:") }, "round on, nobody ready, away: nobody is picked (no operator, no pin)")
check(runner("d0 u100 d250 u330", ctx: roundBgSpeaking, slots: roundNobody).last == "resume", "round on, nobody ready, a reply playing away: it goes on")
check(runner("d0 u100 d250 u330 d450 u520", ctx: roundLocked, slots: roundNext).last == "fail", "round on, locked, triple press: the failure thud, never his pinned agent 2")
check(runner("d0 u100 d250 u330 d450 u520", ctx: roundFront, slots: roundNext).last == "page-presses:3", "round on, in front, triple press: the page leaves the round")
check(runner("d0 u1500", ctx: roundBg, slots: roundNext) == ["begin", "stop", "end"], "round on, background: a hold talks to the current target, as off")
// Rule F: switching away parks; anything else that is not an agent still stops the reply.
check(runner("d0 u100 d250 u330 d450 u520", ctx: pausedCtx).suffix(2) == ["park", "select:1:say"], "paused, triple press: the paused reply is parked")
check(runner("d0 u100 d250 u330 d450 u1500", ctx: speaking).contains("park") && !runner("d0 u100 d250 u330 d450 u1500", ctx: speaking).contains("stop"),
      "speaking, two presses then a hold: the reply is parked as the hold picks pin 1, not stopped")
check(runner("d0 u100 d250 u330", ctx: nextOff, slots: ButtonSlots(press: nil, hold: "talk", counts: [2: "repeat"])).suffix(2) == ["stop", "repeat"], "a double press set to Repeat (next message off): the reply stops, as before (not a switch)")
var opCtx = nextOff; opCtx.roles = ["operator"]
check(runner("d0 u100 d250 u330", ctx: opCtx, slots: ButtonSlots(press: nil, hold: "talk", counts: [2: "operator"])).suffix(2) == ["park", "role:operator"], "a double press set to the operator: a switch, parked")
// A parked reply of the current agent counts as paused (the host's ctx.speech): a single press resumes it.
check(runner("d0 u120", ctx: pausedCtx) == ["begin", "end-drop", "resume"], "back on that agent, a single press: resume (the host plays the parked reply from its sentence)")
// Rule G (2026-11-19, talkpause.js): a hold over a held reply keeps its place; only a message
// actually sent stops it (the host follows the recording's fate), so no Stop as talking starts.
check(runner("d0 u1500", ctx: speaking) == ["pause", "begin", "end"], "speaking, a hold: paused at the down, kept paused while talking (no stop)")
check(runner("d0 u1500", ctx: pausedCtx) == ["begin", "end"], "a reply he paused himself, a hold: kept where it is (no stop)")
check(runner("d0 u100 d250 u1500", ctx: pausedCtx) == ["begin", "end-drop", "begin", "end"], "a tap then a hold over his pause: still kept")
check(runner("d0 u120", ctx: offSpeaking) == ["pause"], "switch off and locked (no capture): a tap still pauses the reply")
check(runner("d0 u0", ctx: { var c = off; c.speech = .paused; return c }()) == ["resume"], "switch off and locked: a tap resumes a paused reply")
check(runner("d0 u120", ctx: frontSpeaking) == ["page-down", "page-up", "page-presses:1"], "app in front: the page pauses and decides (the app does not touch the reply)")
var tapRunner = ButtonRunner()
var ends: [String] = []
tapRunner.onRunEnd = { k, n, thud in ends.append("\(n):\(thud)") }
for (c, t0) in [(locked, 0.0), (speaking, 5000.0), (pausedCtx, 10000.0), (front, 15000.0)] {
    _ = tapRunner.down("dev|ptt", t: t0, slots: talk, ctx: c)
    _ = tapRunner.up("dev|ptt", t: t0 + 50, ctx: c)
    while let dl = tapRunner.deadline("dev|ptt") { _ = tapRunner.tick("dev|ptt", t: dl, ctx: c) }
}
check(ends == ["1:true", "1:false", "1:false", "1:false"], "the thud: only for a tap that did nothing here (nothing speaking; the page decides its own) (\(ends))")
check(PressSoundRule.acts(.pauseSpeaking) && PressSoundRule.acts(.resumeSpeaking) && !PressSoundRule.acts(.pagePresses(1)), "pause and resume act; the page's run end is not an act")
// Rule A (2026-11-19): nothing speaking or paused, the page recorded its top visible reply: a
// single press says it from its start (no thud); none recorded: the thud, as before.
var topCtx = locked; topCtx.topReady = true
check(runner("d0 u120", ctx: topCtx) == ["begin", "end-drop", "play-top"], "locked, nothing speaking, a top reply recorded: a single press plays it")
check(runner("d0 u120", ctx: { var c = off; c.topReady = true; return c }()) == ["play-top"], "switch off: the single press still plays it (nothing records)")
check(runner("d0 u120", ctx: { var c = speaking; c.topReady = true; return c }()) == ["pause", "begin", "end-drop"], "a reply speaking: the press pauses it, never the top reply")
check(runner("d0 u0", ctx: { var c = pausedCtx; c.topReady = true; return c }()).last == "resume", "a reply paused: the press resumes it in place, never the top reply")
check(runner("d0 u120", ctx: { var c = front; c.topReady = true; return c }()) == ["page-down", "page-up", "page-presses:1"], "app in front: the page decides (its own top reply)")
check(runner("d0 u100 d250 u330", ctx: topCtx).last == "select:0:say", "a double press: still pinned agent 1")
var topEnds: [String] = []
let topRunner = ButtonRunner()
topRunner.onRunEnd = { _, n, thud in topEnds.append("\(n):\(thud)") }
_ = topRunner.down("dev|ptt", t: 0, slots: talk, ctx: topCtx); _ = topRunner.up("dev|ptt", t: 50, ctx: topCtx)
while let dl = topRunner.deadline("dev|ptt") { _ = topRunner.tick("dev|ptt", t: dl, ctx: topCtx) }
check(topEnds == ["1:false"] && PressSoundRule.acts(.playTop), "the top reply plays: no thud, it acts (\(topEnds))")

// Rule A since 2026-11-30 (Casey): what
// that single press says (ReplyRecord.latest): the page's latest message (setMap top: two unheard
// replies in order, latest_from where the newest starts), or the app's own newer reply away.
let pageTop = ReplyRecord(page: ["sid": "a", "turn_id": "latest-unheard-t9", "texts": ["Old one.", "Older two.", "New one.", "New two."], "latest_from": 2, "voice": "v"], at: 1000)
check(pageTop?.latestFrom == 2 && pageTop?.toSay.map(\.text) == ["Old one.", "Older two.", "New one.", "New two."], "the page's latest message: all its sentences, the newest reply marked at 2")
check(ReplyRecord(page: ["sid": "a", "turn_id": NSNull(), "texts": ["One."]]) == nil, "no turn id: nothing (the old page's top never reached the app)")
check(ReplyRecord(page: ["sid": "a", "turn_id": "latest-latest-x", "texts": ["One."], "latest_from": 5])?.latestFrom == nil, "a latest_from past the end is ignored")
check(ReplyRecord.latest(page: pageTop, heard: nil, current: "a", saidBefore: false)?.toSay.count == 4, "first press: the whole run, in order")
check(ReplyRecord.latest(page: pageTop, heard: nil, current: "a", saidBefore: true)?.toSay.map(\.text) == ["New one.", "New two."], "a press after: only the newest reply")
let heardNew = ReplyRecord(sid: "a", turn: "t10", lines: [.init(index: 0, text: "Heard away.")], at: 2000)
let heardOld = ReplyRecord(sid: "a", turn: "t8", lines: [.init(index: 0, text: "Before the page.")], at: 500)
let heardOther = ReplyRecord(sid: "b", turn: "t11", lines: [.init(index: 0, text: "Another agent.")], at: 3000)
check(ReplyRecord.latest(page: pageTop, heard: heardNew, current: "a", saidBefore: false)?.turn == "t10", "a reply the app said away after the page's word: it is the latest")
check(ReplyRecord.latest(page: pageTop, heard: heardOld, current: "a", saidBefore: false)?.turn == pageTop?.turn, "one from before the page's word: the page's")
// 2026-12-01 (Casey):
// a press says the latest reply of the session he switched to, never another session's.
check(ReplyRecord.latest(page: pageTop, heard: heardOther, current: "b", saidBefore: false)?.turn == "t11", "page's record of a, app's own of b, current b: b's reply (not the page's session's)")
check(ReplyRecord.latest(page: pageTop, heard: nil, current: "b", saidBefore: false) == nil, "page's record of a, current b, nothing of b: nil (the thud), never a's")
check(ReplyRecord.latest(page: pageTop, heard: heardOther, current: nil, saidBefore: false)?.turn == pageTop?.turn, "no current session: the old rule (the page's, the app's own is another session's)")
check(ReplyRecord.latest(page: pageTop, heard: heardNew, current: "", saidBefore: false)?.turn == "t10", "an empty current session: the old rule")
var sw = SwitchWatch()
check(!sw.moved(to: "a"), "the first session seen: not a switch")
check(!sw.moved(to: "a") && !sw.moved(to: nil) && !sw.moved(to: ""), "the same one, or an unknown one: not a switch")
check(sw.moved(to: "b") && sw.last == "b", "a to b: a switch (the pause place is cleared)")
check(sw.moved(to: "a"), "back to a: a switch too (a's old place is not resumed)")
check(ReplyRecord.latest(page: nil, heard: heardOther, current: "b", saidBefore: false)?.turn == "t11", "no page record: the app's own for the current session")
check(ReplyRecord.latest(page: nil, heard: heardOther, current: "a", saidBefore: false) == nil, "no page record, the app's own is another session's: nothing (the thud)")
check(ReplyRecord.latest(page: nil, heard: nil, current: "a", saidBefore: false) == nil, "nothing at all: nil (the thud)")

// (locked, or in another app). Away from the page (OldReplies, the page's
// mayPlayGeneral): a record from before his newest message to its session is old; the page's word
// without a top ("nothing newer than his message", setMap topSid) beats a reply the app heard before it.
check(OldReplies.fresh(at: 2000, sentAt: nil) && OldReplies.fresh(at: 2000, sentAt: 0), "no message sent by the app: a record may play")
check(OldReplies.fresh(at: 2000, sentAt: 1500) && !OldReplies.fresh(at: 1500, sentAt: 1500) && !OldReplies.fresh(at: 1000, sentAt: 1500), "only a record newer than his message")
check(ReplyRecord.latest(page: nil, heard: heardNew, current: "a", saidBefore: false)?.turn == "t10", "an older page (no topSid), no native send: as before")
check(ReplyRecord.latest(page: nil, heard: heardNew, current: "a", saidBefore: false, judged: PageJudged(sid: "a", at: 2500)) == nil,
      "the reported hole: the page said nothing newer for a after the app heard t10: nothing (the thud), never t10 again")
check(ReplyRecord.latest(page: nil, heard: heardNew, current: "a", saidBefore: false, judged: PageJudged(sid: "a", at: 1500))?.turn == "t10", "heard after the page's word: still the latest")
check(ReplyRecord.latest(page: nil, heard: heardNew, current: "a", saidBefore: false, judged: PageJudged(sid: "b", at: 2500))?.turn == "t10", "the page's word about another session leaves a's alone")
check(ReplyRecord.latest(page: nil, heard: heardNew, current: "a", saidBefore: false, sent: ["a": 2100]) == nil, "he sent to a (locked, Push to Talk) after the app heard t10: nothing")
check(ReplyRecord.latest(page: pageTop, heard: nil, current: "a", saidBefore: false, sent: ["a": 1200]) == nil, "the page's top from before his message (the page frozen since): nothing")
check(ReplyRecord.latest(page: pageTop, heard: nil, current: "a", saidBefore: true, sent: ["a": 1200]) == nil, "nor its newest reply alone on a second press")
check(ReplyRecord.latest(page: pageTop, heard: nil, current: "a", saidBefore: false, sent: ["a": 900])?.turn == pageTop?.turn, "the page's word after his message: it plays")
check(ReplyRecord.latest(page: pageTop, heard: heardNew, current: "a", saidBefore: false, sent: ["a": 1500])?.turn == "t10", "a reply heard away after his message: the latest, the stale top is not")
check(ReplyRecord.latest(page: pageTop, heard: heardNew, current: "a", saidBefore: false, sent: ["b": 5000])?.turn == "t10", "a message to another session leaves a alone")
let replyAfter = ReplyRecord(sid: "a", turn: "t12", lines: [.init(index: 0, text: "To your message.")], at: 3000)
check(ReplyRecord.latest(page: nil, heard: replyAfter, current: "a", saidBefore: false, judged: PageJudged(sid: "a", at: 2500), sent: ["a": 2100])?.turn == "t12",
      "the reply to his message, heard away after both: it is the latest")
let sentPrefs = BLEMemoryPrefs()
let sentStore = ButtonStore(prefs: sentPrefs)
sentStore.noteSent("a", at: 100); sentStore.noteSent("a", at: 50); sentStore.noteSent("", at: 70)
check(ButtonStore(prefs: sentPrefs).sentMarks == ["a": 100], "his sends per session survive a relaunch (the newest kept; no empty session)")
for i in 0..<50 { sentStore.noteSent("s\(i)", at: Double(1000 + i)) }
check(sentStore.sentMarks.count == ButtonStore.sentMax && sentStore.sentMarks["s49"] == 1049 && sentStore.sentMarks["a"] == nil, "kept to the newest \(ButtonStore.sentMax)")
sentStore.mapState = ["judgedSid": "a", "judgedAt": 7.0]
check(sentStore.judged == PageJudged(sid: "a", at: 7) && ButtonStore(prefs: BLEMemoryPrefs()).judged == nil, "the page's word (topSid) is read back from the map")

// Loop L-114 (Casey, 2026-12-03: a single tap pauses a song or movie, never plays, never a call):
// SingleTap's order: ours speaking (paused at the down), ours paused (resume), other media (pause
// it), the latest message, nothing (the thud).
check(SingleTap.decide(speech: .playing, otherMedia: true, pauseOthersOn: true, latestReady: true) == .keepPaused, "our reply speaking: paused at the down, other media left alone")
check(SingleTap.decide(speech: .paused, otherMedia: true, pauseOthersOn: true, latestReady: true) == .resume, "our reply paused: it resumes before anything else")
check(SingleTap.decide(speech: .none, otherMedia: true, pauseOthersOn: true, latestReady: true) == .pauseOtherMedia, "nothing of ours, music playing: pause it, not the latest message")
check(SingleTap.decide(speech: .none, otherMedia: true, pauseOthersOn: false, latestReady: true) == .playLatest, "the switch off: as before")
check(SingleTap.decide(speech: .none, otherMedia: false, pauseOthersOn: true, latestReady: true) == .playLatest, "no other media: the latest message")
check(SingleTap.decide(speech: .none, otherMedia: false, pauseOthersOn: true, latestReady: false) == .nothing, "nothing at all: the thud")
var musicCtx = locked; musicCtx.otherMedia = true; musicCtx.topReady = true
check(runner("d0 u120", ctx: musicCtx) == ["begin", "end-drop", "pause-others"], "locked, music playing: a single tap pauses it (no play)")
check(runner("d0 u120", ctx: { var c = off; c.otherMedia = true; return c }()) == ["pause-others"], "lock screen talk off: the tap still pauses it")
check(runner("d0 u120", ctx: { var c = speaking; c.otherMedia = true; return c }()) == ["pause", "begin", "end-drop"], "our reply speaking: the tap pauses ours only")
check(runner("d0 u0", ctx: { var c = pausedCtx; c.otherMedia = true; return c }()).last == "resume", "our reply paused: the tap resumes ours")
check(runner("d0 u120", ctx: { var c = front; c.otherMedia = true; return c }()) == ["page-down", "page-up", "page-presses:1"], "app in front: the page decides")
check(runner("d0 u120", ctx: { var c = musicCtx; c.pauseOthers = false; return c }()).last == "play-top", "switch off: the latest message, as before")
check(runner("d0 u100 d250 u330", ctx: musicCtx).last == "select:0:say", "a double press with music playing: still pinned agent 1")
check(runner("d0 u1500", ctx: musicCtx) == ["begin", "stop", "end"], "a hold with music playing: talks as always")
var heyMusic = musicCtx; heyMusic.pageListening = true
check(runner("d0 u120", ctx: heyMusic).last == "page-action:cancel", "the page taking words: the tap only cancels that")
// Every run's first down, the switch on, page in front or not; last,
// after the press's own effects (its talk starts first); once per run; never with the switch off.
check(runner("d0 u1500", ctx: musicCtx, keepDown: true) == ["begin", "pause-others-down", "stop", "end"], "a hold: pauses at its down, after the talk began")
check(runner("d0 u100 d250 u330", ctx: musicCtx, keepDown: true).filter { $0 == "pause-others-down" }.count == 1, "a double press: one pause, at the first down")
check(runner("d0 u120", ctx: { var c = front; c.otherMedia = true; return c }(), keepDown: true) == ["page-down", "pause-others-down", "page-up", "page-presses:1"], "app in front: pauses at the down, the page decides the rest")
check(runner("d0 u1500", ctx: { var c = off; c.otherMedia = true; return c }(), keepDown: true).first == "pause-others-down", "lock screen talk off: still pauses")
check(!runner("d0 u1500", ctx: { var c = musicCtx; c.pauseOthers = false; return c }(), keepDown: true).contains("pause-others-down"), "switch off: no pause at any down")
check(runner("d0 u1500", ctx: locked, keepDown: true).contains("pause-others-down"), "nothing known to play: still asked (the host checks on the audio queue; nothing playing: nothing changes)")
// A single press whose down paused it (or whose pause is on the way): that is its pause, never the latest message.
var pausedDown = musicCtx; pausedDown.othersPausedAtDown = true
check(runner("d0 u120", ctx: pausedDown) == ["begin", "end-drop", "pause-others"], "single press, paused at its down: the pause, no play (the host does nothing more)")
var pausedDownNoMedia = locked; pausedDownNoMedia.othersPausedAtDown = true; pausedDownNoMedia.topReady = true
check(runner("d0 u120", ctx: pausedDownNoMedia) == ["begin", "end-drop", "pause-others"], "on the way, cache says nothing plays: the host waits for the down's answer")
var downOff = pausedDown; downOff.pauseOthers = false
check(runner("d0 u120", ctx: downOff).last == "play-top", "switch off: a stale down result never counts")
check(runner("d0 u120", ctx: { var c = pausedDown; c.speech = .playing; return c }()) == ["pause", "begin", "end-drop"], "our reply speaking: ours paused at the down and kept paused, as before")
var musicEnds: [String] = []
let musicRunner = ButtonRunner()
musicRunner.onRunEnd = { _, n, thud in musicEnds.append("\(n):\(thud)") }
_ = musicRunner.down("dev|ptt", t: 0, slots: talk, ctx: musicCtx); _ = musicRunner.up("dev|ptt", t: 50, ctx: musicCtx)
while let dl = musicRunner.deadline("dev|ptt") { _ = musicRunner.tick("dev|ptt", t: dl, ctx: musicCtx) }
check(musicEnds == ["1:false"] && PressSoundRule.acts(.pauseOtherMedia), "pausing other media acts: no thud (\(musicEnds))")

// The page taking words (setMap listening),
// the app deciding the press (background, locked): a single press cancels it on the page, only.
var heyCtx = topCtx; heyCtx.pageListening = true
check(runner("d0 u120", ctx: heyCtx) == ["begin", "end-drop", "page-action:cancel"], "listening: a single press drops its capture and cancels the page's message; no play")
var heyPaused = heyCtx; heyPaused.speech = .paused
check(runner("d0 u120", ctx: heyPaused) == ["begin", "end-drop", "page-action:cancel"], "listening, a reply paused: no resume")
var heyPlaying = heyCtx; heyPlaying.speech = .playing
check(runner("d0 u120", ctx: heyPlaying) == ["begin", "end-drop", "page-action:cancel"], "listening, a reply speaking: left alone (no pause at the down)")
check(runner("d0 u100 d250 u330", ctx: heyCtx).last == "select:0:say", "listening, a double press: still pinned agent 1")
check(runner("d0 u1500", ctx: heyCtx) == ["begin", "stop", "end"], "listening, a hold: talks as before")
var heyPage = heyCtx; heyPage.pageAlive = true
check(runner("d0 u120", ctx: heyPage) == ["page-down", "page-up", "page-presses:1"], "the page in front decides it itself (buttonmap.js runEnd)")

// MARK: taps right after a talk's release (the 0.5 s hold-back window): about that message
// Rule E (2026-11-19): with the page frozen the message is held back; a tap inside the window
// starts no capture (after-tap holds the message for its taps).
check(runner("d0 u1500 d1890 u1891", ctx: locked) == ["begin", "stop", "end", "after-tap", "after:1"], "release, one tap inside the window: after:1 (silent), no capture, no pause, no agent")
check(runner("d0 u1500 d1890 u1891 d2280 u2281", ctx: locked) == ["begin", "stop", "end", "after-tap", "after-tap", "after:2"], "release, a double tap: after:2 (cancel), no capture, no pinned agent")
check(runner("d0 u1500 d1890 u1891 d2280 u2281 d2670 u2671", ctx: locked).last == "after:3", "three taps: still a cancel (2 or more)")
check(runner("d0 u1500 d2100 u2101", ctx: locked).last == "end-drop", "a tap after the window: the usual single tap (nothing speaking: nothing)")
check(runner("d0 u1500 d1890 u1891", ctx: front).suffix(1) == ["page-presses:1"], "app in front: the page decides (no select from the app)")
check(runner("d0 u1500 d1890 u3500", ctx: locked) == ["begin", "stop", "end", "after-tap", "after-join", "begin", "end"], "a new hold inside the window (a slipped finger): the held message goes on in this talk (from 600 ms), one message at its release")
// His 7:17 PM log (2026-11-22, BTECH b1): a 19 s hold, up 51 ms, held 1.7 s more: one message.
check(runner("d29107 u48263 d48314 u50015", ctx: locked) == ["begin", "stop", "end", "after-tap", "after-join", "begin", "end"], "7:17 PM: the 51 ms slip joins")
// His 5:29 PM log: a 499 ms press 0.5 s after a release, no speech: still a tap (silent).
check(runner("d54050 u64980 d65477 u65976", ctx: locked).suffix(2) == ["after-tap", "after:1"], "5:29 PM: a slow tap is still a tap")
check(runner("d0 u1500 d1700 u1830 d1990 u3990", ctx: locked) == ["begin", "stop", "end", "after-tap", "after-tap", "after:0", "begin", "end"], "taps first, then a hold: the held message goes now, the hold is its own message (as before)")
check(!runner("d0 u1500 d1700 u1830 d1990 u3990", ctx: locked).contains("after-join"), "taps first, then a hold: no join")
check(runner("d0 u1500 d1890 u3500 d3700 u3701", ctx: locked).suffix(2) == ["after-tap", "after:1"], "that new talk opens its own window: a tap after it is about it")
check(runner("d0 u1500 d1890 u1891", ctx: off).last == "fail", "switch off: the hold never talked, so no window: the tap after it is a plain tap")
check(runner("d0 u1500 d1890 u1891", ctx: { var c = locked; c.topReady = true; return c }()).last == "after:1", "a tap after a release is never the top reply")
var hb0 = ButtonRunner(); hb0.holdBackMs = 0
var hb0out: [String] = []
for (kind, t) in [("d", 0.0), ("u", 1500.0), ("d", 1600.0), ("u", 1601.0)] {
    while let dl = hb0.deadline("dev|ptt"), dl <= t { hb0out += hb0.tick("dev|ptt", t: dl, ctx: locked).map(fx) }
    hb0out += (kind == "d" ? hb0.down("dev|ptt", t: t, slots: talk, ctx: locked) : hb0.up("dev|ptt", t: t, ctx: locked)).map(fx)
}
while let dl = hb0.deadline("dev|ptt") { hb0out += hb0.tick("dev|ptt", t: dl, ctx: locked).map(fx) }
hb0out = hb0out.filter { $0 != "pause-others-down" }
check(!hb0out.contains("after-tap") && hb0out.suffix(2) == ["begin", "end-drop"], "hold-back 0 s: no window, a tap is a tap (\(hb0out))")
// A long talk let go by accident (HoldSlip, 2026-11-30): 3 s or more gets the slip window (0.5 s)
// whatever the hold-back; a press held again inside it continues the same message.
func runWith(_ hb: Double, _ slip: Double, _ script: String) -> (out: [String], r: ButtonRunner) {
    let r = ButtonRunner(); r.holdBackMs = hb; r.slipMs = slip
    var out: [String] = []
    let k = "dev|ptt"
    for s in script.split(separator: " ") {
        let kind = String(s.prefix(1)), t = Double(s.dropFirst())!
        while let dl = r.deadline(k), dl <= t { out += r.tick(k, t: dl, ctx: locked).map(fx) }
        out += (kind == "d" ? r.down(k, t: t, slots: talk, ctx: locked) : r.up(k, t: t, ctx: locked)).map(fx)
    }
    while let dl = r.deadline(k) { out += r.tick(k, t: dl, ctx: locked).map(fx) }
    return (out, r)
}
check(HoldSlip.longMs == 3000 && HoldSlip.defaultMs == 500 && HoldSlip.windowMs(sec: nil) == 500 && HoldSlip.windowMs(sec: 0) == 0 && HoldSlip.windowMs(sec: 9) == 2000 && HoldSlip.windowMs(sec: 0.74) == 700, "slip setting: 0.5 s default, 0 off, 2 s at most, tenths")
check(HoldSlip.releaseWindowMs(heldMs: 2999, holdBackMs: 0, slipMs: 500) == 0 && HoldSlip.releaseWindowMs(heldMs: 3000, holdBackMs: 0, slipMs: 500) == 500 && HoldSlip.releaseWindowMs(heldMs: 9000, holdBackMs: 1500, slipMs: 500) == 1500 && HoldSlip.releaseWindowMs(heldMs: 2000, holdBackMs: 500, slipMs: 500) == 500, "threshold: under 3 s the hold-back as before; 3 s or more at least the slip window")
let longJoin = runWith(0, 500, "d0 u3500 d3800 u5500")
check(longJoin.out.filter { $0 != "pause-others-down" } == ["begin", "stop", "end", "after-tap", "after-join", "begin", "end"], "hold-back 0, a 3.5 s talk, re-press 300 ms later and held: one message (\(longJoin.out))")
let longOnly = runWith(0, 500, "d0 u3500")
check(longOnly.r.releaseWindow("dev|ptt") == (500, true), "a 3.5 s talk's release: a 0.5 s window, long (its end cue waits)")
check(runWith(500, 500, "d0 u2000").r.releaseWindow("dev|ptt") == (500, false), "a 2 s talk: the hold-back, not long (its end cue at once)")
check(!runWith(0, 500, "d0 u2900 d3100 u4800").out.contains("after-tap"), "hold-back 0, a 2.9 s talk: no window (short holds unchanged)")
check(!runWith(0, 0, "d0 u5000 d5100 u7000").out.contains("after-tap"), "slip setting 0: off")
check(!runWith(0, 500, "d0 u3500 d4100 u6000").out.contains("after-join"), "a re-press after the 0.5 s window: its own message")
let longTap = runWith(0, 500, "d0 u3500 d3700 u3800")
check(longTap.out.filter { $0 != "pause-others-down" }.suffix(2) == ["after-tap", "after:1"], "a long talk, one tap inside its window: sent silently, no double-press action (\(longTap.out))")
check(!runWith(0, 500, "d0 u3500 d3700 u3800 d3950 u4050").out.contains(where: { $0.hasPrefix("select") }), "a long talk, two taps inside its window: a cancel, never a pinned agent")
let twice = runWith(0, 500, "d0 u3500 d3800 u4800 d5000 u6500")
check(twice.out.filter { $0 == "after-join" }.count == 2, "a slip continued for 1 s and slipped again: the whole talk counts, it joins again (\(twice.out))")
check(runner("d0 u1500 d1890 u1891", ctx: speaking).first == "pause" && !runner("d0 u1500 d1890 u1891", ctx: speaking).dropFirst().contains("pause"), "speaking: the talk's own down pauses; the tap after release does not")
check(runner("d0 u1000", ctx: locked, slots: ButtonSlots(press: "playPrev", hold: nil)) == ["transport:previous"] && runner("d0 u100", ctx: locked, slots: ButtonSlots(press: "playNext", hold: nil)) == ["transport:next"], "Go back and Skip forward, locked: the lock screen's back and skip")
check(runner("d0 u100 d250 u330 d450 u1500", ctx: front).suffix(5) == ["preview:0", "page-down", "select:0", "page-up", "select:0:say"], "page path: two presses then a hold")
check(runner("d0 u100 d250 u330", ctx: off) == ["select:0:say"], "switch off and locked: presses still select (no capture, no cue)")
check(runner("d0 u1200", ctx: off) == ["fail"], "switch off and locked: a hold gets the failure cue")
check(runner("d0 u100 d250 u330 d450 u1500", ctx: off) == ["select:0", "fail"], "switch off: two presses then a hold selects, then the failure cue for the talk")
let quiet = ButtonSlots(press: nil, hold: "quiet")
check(runner("d0 u100 d250 u330 d450 u1500", ctx: locked, slots: quiet).contains("begin-quiet"), "silent send button: same grammar, quiet capture")

// Other buttons: "Pinned agent K" as an action
let r = ButtonRunner()
_ = r.down("dev|ch_up", t: 0, slots: ButtonSlots(press: "pin2", hold: nil), ctx: locked)
check(r.up("dev|ch_up", t: 120, ctx: locked).map(fx) == ["select:1:say"], "a button mapped to Pinned agent 2: selects it, locked")
_ = r.down("dev|ch_up", t: 1000, slots: ButtonSlots(press: "pin5", hold: nil), ctx: locked)
check(r.up("dev|ch_up", t: 1120, ctx: locked).map(fx) == ["nosuch:6"], "Pinned agent 5 with 3 pins: no such agent")

// Link lost mid-run: the preview is undone; a talk in progress keeps its words
let rl = ButtonRunner()
let k = "dev|ptt"
_ = rl.down(k, t: 0, slots: talk, ctx: locked); _ = rl.up(k, t: 80, ctx: locked)
_ = rl.down(k, t: 200, slots: talk, ctx: locked); _ = rl.up(k, t: 280, ctx: locked)
_ = rl.down(k, t: 400, slots: talk, ctx: locked)
check(rl.linkLost(prefix: "dev|").map(fx) == ["restore", "end"], "link lost after two presses and a down: target restored, the capture ends with its words")
check(rl.deadline(k) == nil, "and the run is forgotten")

// MARK: the engine over the fake Pryme, real timers (bounce through the 40 ms debounce)
final class Host: ButtonHost {
    var context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, pinCount: 2, swapReady: true)
    var log: [String] = []
    func perform(_ e: ButtonEffect, device: String, key: String, t: Double) { log.append(fx(e)) }
    func emit(_ name: String, _ data: [String: Any]) {}
    func confirm(_ title: String, _ message: String, _ reply: @escaping (Bool?) -> Void) { DispatchQueue.main.async { reply(true) } }
    func note(_ event: String, _ data: [String: Any]) {}
    var sounds: [String] = []
    func pressSound(_ s: PressSound, device: String, key: String) { sounds.append("\(key):\(s.rawValue)") }
}
let t0 = Date()
let radio = FakeButtonRadio.bench()
let prefs = BLEMemoryPrefs()
let lab = BLELabEngine(transport: radio, prefs: prefs)
let host = Host()
let link = ButtonLinkEngine(transport: radio, prefs: prefs)
link.host = host
link.now = { 1_000_000 + Date().timeIntervalSince(t0) * 1000 } // wall clock: the engine's timers line up
lab.peer = link
lab.peerOwns = { [weak link] id in link?.owns(id) ?? false }
link.labKnown = { lab.known[$0] }
let P = FakeButtonRadio.pryme
radio.start(); spin()
var used = false
link.use(id: P, name: "PTT-M1A2B") { if case .success = $0 { used = true } }
let end = Date().addingTimeInterval(5)
while !used && Date() < end { spin(0.02) }
spin(0.2)
check(used && radio.notifying[P] == ["FFE1"], "engine: the fake Pryme is his button and subscribed")
/// Notifications at real pace (ms after `base`).
var base = Date()
func at(_ ms: Double, _ hex: String) {
    while Date().timeIntervalSince(base) < ms / 1000 { spin(0.002) } // run(until:) can return early
    _ = radio.send(P, hex)
}
host.log = []
base = Date()
at(0, "01"); at(90, "00"); at(100, "01"); at(105, "00") // a bounce inside the first press (10 ms apart)
at(110, "01"); at(120, "00")                              // ... and another: still one press
at(250, "01"); at(330, "00")
let settle = Date().addingTimeInterval(0.7)
while Date() < settle { spin(0.01) }
check(host.log.last == "select:0:say" && host.log.filter { $0 == "begin" }.count == 2, "engine, real timing with bounce: a double press picks pinned agent 1 once (the default; \(host.log))")
host.log = []
base = Date()
let t1: Double = 0
at(t1, "01"); at(t1 + 100, "00"); at(t1 + 250, "01"); at(t1 + 330, "00"); at(t1 + 450, "01"); at(t1 + 1300, "00")
let settle2 = Date().addingTimeInterval(0.6)
while Date() < settle2 { spin(0.01) }
check(host.log.contains("preview:0") && host.log.last == "select:0:say" && host.log.contains("end"), "engine: two presses then a hold talks to pinned agent 1 (\(host.log))")
link.setMap(["map": ["gapMs": 600]])
check(link.runner.timing.gapMs == 600, "the page's gap setting reaches the runner")
link.setMap(["map": ["gapMs": 400]])
check(link.runner.timing.gapMs == 450, "his saved 400 ms rises to the 450 ms floor (one 390 ms link step and a margin)")
link.setMap(["map": ["gapMs": 5000]])
check(link.runner.timing.gapMs == 800, "gap clamped to 800 ms")
link.setMap(["map": ["gapMs": 450]])

// MARK: press sounds: the app sounds the presses it handles; the page sounds what it is handed
check(PressSoundRule.down([.pauseSpeaking, .preview(0), .begin(quiet: false)]) == .listen && PressSoundRule.down([.begin(quiet: true)]) == .listen,
      "a down that begins a Push to Talk transmission: the listening cue, played once the route is ready (2026-11-16)")
check(PressSoundRule.down([.cancel]) == .press && PressSoundRule.down([]) == .press && PressSoundRule.down([.stopSpeaking]) == .press,
      "any other down: the press tap at once")
check(PressSoundRule.up([], grammar: true, short: true) == .release, "a quick press of a talk button counts toward a run: taken")
check(PressSoundRule.up([.end(drop: false)], grammar: true, short: false) == .release, "a talk sent: taken")
check(PressSoundRule.up([], grammar: true, short: false) == .nothing, "a hold that could not talk (the failure came at 600 ms): nothing")
check(PressSoundRule.up([.fail("needs the app open")], grammar: false, short: true) == .nothing, "a press action that needs the app: nothing")
check(PressSoundRule.up([], grammar: false, short: true) == .nothing, "an unassigned button: nothing")
check(PressSoundRule.up([.cancel], grammar: false, short: true) == .release && PressSoundRule.up([.noSuchAgent(3)], grammar: false, short: true) == .nothing, "cancel: taken; no such agent: nothing")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, pinCount: 2)
host.sounds = []
host.log = []
base = Date()
at(0, "01"); at(1000, "00")               // locked, a held talk through Push to Talk
at(1800, "01"); at(1801, "00")            // a lone quick press (one delivery), past the hold-back window
let settle3 = Date().addingTimeInterval(0.8)
while Date() < settle3 { spin(0.01) }
check(host.sounds == ["ptt:listen", "ptt:release", "ptt:listen", "ptt:release", "ptt:nothing"], "locked: the listening cue (once the route is ready) and release for the talk; a single quick press: the same, then the thud at the run's end (\(host.sounds))")
check(host.log.filter { $0 == "end" }.count == 1 && host.log.contains("end-drop"), "the talk sent, the quick press dropped (\(host.log))")
host.sounds = []
base = Date()
at(0, "10"); at(100, "00")                // left (cancel), locked: nothing being dictated is the app's business
let settle4 = Date().addingTimeInterval(0.2)
while Date() < settle4 { spin(0.01) }
check(host.sounds == ["ch_up:press", "ch_up:release"], "locked: the left button's cancel is taken (\(host.sounds))")
host.context = ButtonContext(pageAlive: true, lockTalkOn: false, lockTalkJoined: false, pinCount: 2)
host.sounds = []
base = Date()
at(0, "01"); at(800, "00"); at(1000, "10"); at(1100, "00")
let settle5 = Date().addingTimeInterval(0.2)
while Date() < settle5 { spin(0.01) }
check(host.sounds.isEmpty, "app in front: every press goes to the page, which sounds it (never twice) (\(host.sounds))")
host.context = ButtonContext(pageAlive: false, lockTalkOn: false, lockTalkJoined: false, pinCount: 2)
host.sounds = []
base = Date()
at(0, "01"); at(1000, "00")
let settle6 = Date().addingTimeInterval(0.2)
while Date() < settle6 { spin(0.01) }
check(host.sounds == ["ptt:press", "ptt:nothing"], "locked with the switch off: the hold cannot talk: press, then the thud (\(host.sounds))")

// MARK: the talk target of a hold (TalkTargetKeeper, as ButtonLink.perform keeps it)
// Casey, 2026-11-22 17:51 to 18:00: in front, three presses (the page decided: pin 2); away, a
// tap, then 48 s later an 18 s hold. The third down had previewed pin 1 (the operator) and
// nothing cleared it, so every later background hold went to the operator, not the session on
// screen. Each begin's target: the pin's sid, or "screen" (the page's talk target).
func holdTargets(_ steps: [(script: String, ctx: ButtonContext)], pins: [ButtonPin]) -> [String] {
    let r = ButtonRunner()
    var keeper = TalkTargetKeeper()
    var out: [String] = []
    let k = "dev|ptt"
    func apply(_ effects: [ButtonEffect], _ t: Double) {
        for e in effects {
            switch e {
            case .preview(let i): keeper.setPreview(pins[i], at: t)
            case .select, .selectAgent, .restoreTarget, .pagePresses: keeper.clear()
            case .begin: out.append(keeper.begin(at: t)?.sid ?? "screen")
            default: break
            }
        }
    }
    for (script, ctx) in steps {
        for s in script.split(separator: " ") {
            let kind = String(s.prefix(1)), t = Double(s.dropFirst())!
            while let dl = r.deadline(k), dl <= t { apply(r.tick(k, t: dl, ctx: ctx), dl) }
            apply(kind == "d" ? r.down(k, t: t, slots: talk, ctx: ctx) : r.up(k, t: t, ctx: ctx), t)
        }
        while let dl = r.deadline(k) { apply(r.tick(k, t: dl, ctx: ctx), dl) }
    }
    return out
}
let twoPins = [ButtonPin(sid: "operator", name: "Agent Operator"), ButtonPin(sid: "dev", name: "OperatorLab")]
let frontPins = ButtonContext(pageAlive: true, lockTalkOn: true, lockTalkJoined: true, pinCount: 2)
let awayPins = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, pinCount: 2)
let misroute = holdTargets([("d0 u60 d200 u260 d400 u470", frontPins),       // three presses in front: the page picks
                            ("d48000 u48177", awayPins),                      // away: a short tap (dropped)
                            ("d96000 u114000", awayPins)], pins: twoPins)     // 48 s later an 18 s hold
check(misroute.last == "screen", "a hold long after a page-decided run goes to the session on screen, not pin 1 (\(misroute))")
check(holdTargets([("d0 u100 d250 u330 d450 u1600", awayPins)], pins: twoPins) == ["screen", "screen", "operator"], "two presses then a hold (away): that hold still goes to pin 1")
check(holdTargets([("d0 u100 d250 u330", awayPins), ("d60000 u62000", awayPins)], pins: twoPins).last == "screen", "a double press then, a minute later, a plain hold: the session on screen")
var stale = TalkTargetKeeper()
stale.setPreview(twoPins[0], at: 1000)
check(stale.begin(at: 1000)?.sid == "operator" && stale.begin(at: 50_000) == nil && stale.preview == nil, "a preview counts only for the down it was made at; a later begin drops it")

// MARK: pins and tones
let pins = ButtonPin.list([["sid": "a", "name": "Operator", "voice": "af_heart", "speed": 1.1], ["name": "no sid"], ["sid": "b", "name": "FitBot"]])
check(pins.map(\.sid) == ["a", "b"] && pins[0].voice == "af_heart" && pins[0].speed == 1.1, "pins from the page: entries without a session dropped")
check(pins[0].clipKey != ButtonPin(sid: "a", name: "Operator", voice: "am_adam", speed: 1.1).clipKey && pins[0].clipKey == ButtonPin(sid: "z", name: "operator", voice: "af_heart", speed: 1.1).clipKey, "clip key: follows name and voice, not the session id")
let w = ButtonTones.wav(ButtonTones.count(2))
check(w.starts(with: Array("RIFF".utf8)) && w.count == 44 + 2 * (3 * Int(ButtonTones.rate * 0.09) + 2 * Int(ButtonTones.rate * 0.11)), "3 beeps for pin 3: a WAV of the right length")
check(ButtonTones.count(0).filter { $0.0 > 0 }.count == 1 && ButtonTones.count(4).filter { $0.0 > 0 }.count == 5, "beeps: pin 1 one, pin 5 five")
let store = ButtonStore(prefs: prefs)
store.pins = pins
store.selectTarget(pins[1], index: 1, at: 42)
let again = ButtonStore(prefs: prefs)
check(again.pins == pins && (again.mapState["talkTo"] as? [String: Any])?["sid"] as? String == "b" && again.selection?["index"] as? Int == 1, "pins and the selection survive a relaunch; the talk target follows it")

print(fails == 0 ? "\nall passed" : "\n\(fails) failed")
exit(fails == 0 ? 0 : 1)
SWIFT
swiftc -o "$TMP/t" "$TMP/BLELabCore.swift" "$TMP/ButtonLinkPure.swift" "$TMP/ButtonLinkCore.swift" "$TMP/ButtonActionsPure.swift" "$TMP/main.swift" 2>&1 | grep -E "error" || true
"$TMP/t"
