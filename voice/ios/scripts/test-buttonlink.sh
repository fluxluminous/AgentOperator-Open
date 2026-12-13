#!/bin/bash
# Unit test of the Bluetooth talk button link (ButtonLinkCore.swift) riding the Bluetooth lab's
# engine (BLELabCore.swift, the radio's one owner) over FakeButtonRadio: a button scripted like
# the expected Pryme BT-PTT-Z-SMART ("PTT-M...", FFE0/FFE1, 01 press, 00 release) and an unknown
# one for "Learn a button". The app side (Push to Talk, the page) is a recorder.
# Covers: suggestions never connect, his Allow, subscribe, press/release -> begin/end once each,
# bounce and repeated notifications, quick press, barge-in, release without press, disconnect
# mid-press (words kept) and reconnect, switch off or not joined (failure cue), the page path,
# other buttons locked, learn mode, the lab leaving his button alone, restore, radio off/on, forget.
#   ios/scripts/test-buttonlink.sh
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
// A fake clock for the link: its timers (debounce, hold and gap ticks, learn settle, retries)
// run on `clock` (ms), never on the wall clock, so a loaded Mac cannot fire one early or late.
// The fake radio still answers on the main queue after a few real ms: flush() lets those land
// by waiting for a marker queued behind them (a condition, not a guessed sleep).
var clock: Double = 1_000_000
var timers: [(at: Double, n: Int, body: () -> Void)] = []
var timerN = 0
func fakeAfter(_ s: TimeInterval, _ body: @escaping () -> Void) -> () -> Void {
    timerN += 1
    let n = timerN
    timers.append((clock + s * 1000, n, body))
    return { timers.removeAll { $0.n == n } }
}
/// Move the fake clock to ms, running each timer due on the way at its own time.
func advance(to ms: Double) {
    while let next = timers.filter({ $0.at <= ms }).min(by: { ($0.at, $0.n) < ($1.at, $1.n) }) {
        timers.removeAll { $0.n == next.n }
        clock = max(clock, next.at)
        next.body()
    }
    clock = max(clock, ms)
}
/// Let the main queue's pending work land: `rounds` hops of the fake radio (each hop a few ms).
func flush(_ rounds: Int = 3) {
    for _ in 0..<rounds {
        var done = false
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.012) { done = true }
        let end = Date().addingTimeInterval(30) // only a stuck main queue gets here
        while !done && Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.002)) }
    }
}
/// s seconds pass: the radio's queued answers land, and the fake clock moves on by s (after
/// the last notification's settle time).
var settleTo: Double = 0
func spin(_ s: Double = 0.08) { flush(8); advance(to: max(clock, settleTo) + s * 1000); flush(3) }
/// Real time, for parts on the wall clock (the lab's scan, a second engine): until cond, generously.
func waitUntil(_ s: Double, _ cond: () -> Bool) {
    let end = Date().addingTimeInterval(s)
    while !cond() && Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
}

final class Host: ButtonHost {
    var context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true)
    var log: [String] = []
    var downPauses = 0 // every run's first down pauses other media (2026-12-12); counted apart from log
    var speaking = false
    var stoppedWhileSpeaking = 0
    var answer: Bool? = true
    var asked: [String] = []
    var emitted: [(String, [String: Any])] = []
    var notes: [String] = []
    func perform(_ e: ButtonEffect, device: String, key: String, t: Double) {
        switch e {
        case .toPage(let d): log.append("page-\(d ? "down" : "up"):\(key)")
        case .pageLinkLost: log.append("page-linklost")
        case .pageAction(let a): log.append("page-action:\(a)")
        case .begin(let q): log.append(q ? "begin-quiet" : "begin"); if speaking { log.append("BARGE-FAIL") }
        case .end(let drop): log.append(drop ? "end-drop" : "end")
        case .stopSpeaking: if speaking { stoppedWhileSpeaking += 1 }; speaking = false; log.append("stop-speaking")
        case .cancel: log.append("cancel")
        case .send(let q): log.append(q ? "send-quiet" : "send")
        case .selectRole(let r): log.append("role:\(r)")
        case .repeatReply: log.append("repeat")
        case .fail(let why): log.append("fail:\(why)")
        case .preview(let i): log.append("preview:\(i)")
        case .select(let i, let say): log.append("select:\(i)\(say ? ":say" : "")")
        case .noSuchAgent(let n): log.append("nosuch:\(n)")
        case .restoreTarget: log.append("restore")
        case .pauseSpeaking: speaking = false; log.append("pause-speaking")
        case .resumeSpeaking: log.append("resume-speaking")
        case .pagePresses(let n): log.append("page-presses:\(n)")
        case .transport(let w): log.append("transport:\(w)")
        case .afterRelease(let n): log.append("after:\(n)")
        case .previewAgent(let k): log.append("preview:\(k)")
        case .selectAgent(let k, let say): log.append("agent:\(k)\(say ? ":say" : "")")
        case .cannotPick(let k, let q): log.append("cannot:\(k)\(q ? ":quiet" : "")")
        case .sentence(let d): log.append("sentence:\(d)")
        case .speedStep(let d): log.append("speed:\(d)")
        case .message(let d): log.append("message:\(d)")
        case .playTop: log.append("play-top")
        case .pauseOtherMedia: log.append("pause-others")
        case .afterTap: log.append("after-tap")
        case .afterJoin: log.append("after-join")
        case .pauseOthersAtDown: downPauses += 1
        case .parkSpeaking: log.append("park")
        }
    }
    func emit(_ name: String, _ data: [String: Any]) { emitted.append((name, data)) }
    func confirm(_ title: String, _ message: String, _ reply: @escaping (Bool?) -> Void) {
        asked.append(title)
        let a = answer
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.01) { reply(a) }
    }
    func note(_ event: String, _ data: [String: Any]) { notes.append(event) }
    var sounds: [String] = []
    func pressSound(_ s: PressSound, device: String, key: String) { sounds.append("\(key):\(s.rawValue)") }
}

let radio = FakeButtonRadio.bench()
let prefs = BLEMemoryPrefs()
let lab = BLELabEngine(transport: radio, prefs: prefs)
let host = Host()
let link = ButtonLinkEngine(transport: radio, prefs: prefs)
link.host = host
link.now = { clock }
link.after = fakeAfter
lab.peer = link
lab.peerOwns = { [weak link] id in link?.owns(id) ?? false }
link.labKnown = { lab.known[$0] }
link.labScanning = { (lab.status()["scanning"] as? Bool) ?? false }
let P = FakeButtonRadio.pryme, M = FakeButtonRadio.mystery

func labRun(_ op: String, _ args: [String: Any] = [:], source: String = "agent") -> Result<[String: Any], BLEFail> {
    var out: Result<[String: Any], BLEFail>?
    lab.run(op: op, args: args, agent: "operator", source: source) { out = $0 }
    let end = Date().addingTimeInterval(60) // the lab's scan runs on the wall clock
    while out == nil && Date() < end { spin(0.02) }
    return out ?? .failure(BLEFail(code: "test", message: "no answer"))
}
func use(_ id: String) -> Result<[String: Any], BLEFail> {
    var out: Result<[String: Any], BLEFail>?
    link.use(id: id, name: nil) { out = $0 }
    for _ in 0..<250 where out == nil { spin(0.02) } // 5 s on the fake clock
    return out ?? .failure(BLEFail(code: "test", message: "no answer"))
}
/// One notification at clock ms, then let it land (and the debounce pass).
func send(_ hex: String, at ms: Double, id: String = P, char: String = "FFE1", settle: Double = 0.08) {
    precondition(ms >= clock, "the script's times go forward (\(ms) < \(clock))")
    advance(to: ms)
    _ = radio.send(id, hex, char: char)
    flush()
    settleTo = ms + settle * 1000 // passes unless the next notification comes sooner
}
func take() -> [String] { advance(to: settleTo); flush(); let l = host.log; host.log = []; return l }

// 1. Scan from the lab screen: suggestions, never a connection
radio.start()
spin()
_ = labRun("scan", ["seconds": 1], source: "owner")
spin()
let sug = (link.status()["suggested"] as? [[String: Any]] ?? []).compactMap { $0["name"] as? String }
check(sug.contains("PTT-M1A2B") && sug.contains("Mystery Btn"), "scan: both buttons suggested (\(sug))")
check(radio.connectCalls.isEmpty, "suggested devices are never connected")

// 2. Allow
host.answer = false
if case .failure(let f) = use(P) { check(f.code == "denied", "Deny: not added") } else { check(false, "Deny: not added") }
check(!link.owns(P) && radio.connectCalls.isEmpty, "denied: not saved, not connected")
host.answer = true
if case .success = use(P) { check(true, "Allow: added") } else { check(false, "Allow: added") }
spin(0.2)
check(host.asked.last == "Use 'PTT-M1A2B' as your talk button?", "the on-phone question names it")
check(link.owns(P) && radio.connected.contains(P), "connected after Allow")
check(radio.notifying[P] == ["FFE1"], "subscribed to FFE1 only (battery left alone)")
let dev = (link.status()["devices"] as? [[String: Any]])?.first
check(dev?["confidence"] as? String == "confirmed" && dev?["profile"] as? String == "Pryme BT-PTT-Z-SMART", "the SMART profile, confirmed on his device")
check(((link.status()["multipress"] as? [String: Any])?["grammar"] as? Int) == 2 && link.status()["pressSounds"] as? Bool == true, "status: grammar 2 (the page leaves the counting to the app) and the app sounds its own presses")
check(((dev?["buttons"] as? [[String: Any]]) ?? []).map { $0["key"] as? String ?? "" } == ["ptt", "ch_up", "ch_down"], "its three buttons listed")
check(!(link.status()["suggested"] as? [[String: Any]] ?? []).contains { $0["id"] as? String == P }, "no longer suggested once his")

// 3. Press and release, switch on and joined (phone locked: the page is frozen)
_ = take()
host.downPauses = 0
send("01", at: 2_000_000)
send("00", at: 2_001_200)
check(take() == ["begin", "stop-speaking", "end"], "press, release: begin once, end once; held past 600 ms the reply stops (talking)")
check(host.downPauses == 1, "the hold's down asked once to pause other media (2026-12-12; \(host.downPauses))")

// 4. Duplicate notifications and a bounce
send("01", at: 2_010_000, settle: 0.01)
send("01", at: 2_010_005, settle: 0.01)
send("00", at: 2_010_010, settle: 0.005)
send("01", at: 2_010_020, settle: 0.02) // within the debounce: the button stayed down
send("00", at: 2_011_000)
send("00", at: 2_011_005)
check(take() == ["begin", "stop-speaking", "end"], "duplicates and a 10 ms bounce: still one begin, one end")

// 5. Quick press: dropped
send("01", at: 2_020_000)
send("00", at: 2_020_200)
check(take() == ["begin", "end-drop"], "a 200 ms press: begin then end with drop, and the reply is not stopped (a tap pauses, never stops)")

// 6. Barge-in: a reply is speaking
host.speaking = true
host.context.speech = .playing
send("01", at: 2_030_000)
send("00", at: 2_031_000)
check(take() == ["pause-speaking", "begin", "end"], "press while speaking: the reply pauses at the down (before the recording) and keeps its place through the hold (rule G: only a sent message stops it)")
host.context.speech = .paused
send("01", at: 2_032_000)
send("00", at: 2_033_000)
check(take() == ["begin", "end"], "a hold over a reply he paused himself: no stop, it keeps its place (\(host.log))")
host.context.speech = .none

// 7. Release without press
send("00", at: 2_040_000)
check(take().isEmpty, "a release with no press: nothing")
check(link.runner.up("\(P)|ptt", t: 1, ctx: host.context).isEmpty, "runner: an up without its down is nothing")

// 8. Disconnect mid-press keeps the words, then it comes back
send("01", at: 2_050_000)
radio.vanish(P)
spin(0.1)
check(take() == ["begin", "end"], "link lost mid-press: the transmission ends (end, not drop: words kept)")
check(radio.pending.contains(P), "a pending connect is armed at once (reconnects when it reappears)")
radio.reappear(P)
spin(0.2)
check(radio.connected.contains(P) && radio.notifying[P] == ["FFE1"], "back: connected and subscribed again")
send("01", at: 2_060_000)
send("00", at: 2_061_000)
check(take() == ["begin", "stop-speaking", "end"], "after reconnect: press works")

// 9. Switch off (or not joined), page frozen: failure cue, never silent
host.context = ButtonContext(pageAlive: false, lockTalkOn: false, lockTalkJoined: false)
send("01", at: 2_070_000)
send("00", at: 2_071_000)
var l = take()
check(l.count == 1 && l[0].hasPrefix("fail:"), "switch off, locked: one failure cue (\(l))")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: false)
send("01", at: 2_080_000)
send("00", at: 2_081_000)
l = take()
check(l.count == 1 && l[0].contains("not ready"), "switch on, channel not joined: failure cue (\(l))")

// 10. Page path: switch off, app in front
host.context = ButtonContext(pageAlive: true, lockTalkOn: false, lockTalkJoined: false)
send("01", at: 2_090_000)
send("00", at: 2_091_000)
check(take() == ["page-down:ptt", "page-up:ptt"], "app in front, switch off: the page's hold path (the page pauses or stops the reply itself)")
send("01", at: 2_092_000)
radio.vanish(P)
spin(0.1)
check(take() == ["page-down:ptt", "page-linklost"], "page path, link lost mid-press: the page is told (its talk ends, words kept)")
radio.reappear(P)
spin(0.2)

// 10b. His phone, 2026-11-12: lock screen talk on and joined, lock, press, unlock, press. In
// front the page takes the press again (Push to Talk there fought the page's mic: silence).
host.context = ButtonContext(pageAlive: true, lockTalkOn: true, lockTalkJoined: true)
send("01", at: 2_093_000)
send("00", at: 2_094_000)
check(take() == ["page-down:ptt", "page-up:ptt"], "switch on, app in front: the page's hold path, as with it off")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true) // locked
send("01", at: 2_095_000)
send("00", at: 2_096_000)
check(take() == ["begin", "stop-speaking", "end"], "switch on, locked (or in the background unlocked: the same context): Push to Talk")
host.context = ButtonContext(pageAlive: true, lockTalkOn: true, lockTalkJoined: true) // unlocked, visible
send("01", at: 2_097_000)
send("00", at: 2_098_000)
check(take() == ["page-down:ptt", "page-up:ptt"], "unlocked again: the page at once, not Push to Talk")

// 11. Other buttons by the map
link.setMap(["map": ["devices": [P: ["buttons": ["ptt": ["hold": "quiet"], "ch_up": ["press": "next"], "ch_down": ["press": "stop", "hold": "cancel"]]]]]])
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true)
send("01", at: 2_100_000)
send("00", at: 2_101_000)
check(take() == ["begin-quiet", "stop-speaking", "end"], "silent send: a quiet transmission")
send("10", at: 2_110_000)
send("00", at: 2_110_150)
check(take() == ["nosuch:2"], "locked: Next pinned agent with no pins: the no-such-agent cue")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, pinCount: 3, currentPin: 2)
send("10", at: 2_111_000)
send("00", at: 2_111_150)
check(take() == ["select:0:say"], "locked: Next pinned agent from the last pin wraps to the first, its name said")
link.setMap(["map": ["devices": [P: ["buttons": ["ptt": ["hold": "talk"], "ch_up": ["press": "handsfree", "hold": "prev"], "ch_down": ["press": "sendQuiet", "hold": "operator"]]]]], "agents": ["operator": ["sid": "op"]]])
send("10", at: 2_112_000)
send("00", at: 2_112_150)
l = take()
check(l.count == 1 && l[0] == "fail:Hands-free on or off needs the app open", "locked: hands-free needs the app, failure cue and why (\(l))")
send("10", at: 2_112_800)
send("00", at: 2_113_900) // 1.1 s: past the side hold line (1 s)
check(take() == ["select:1:say"], "locked: Previous pinned agent (held) from pin 3: pin 2")
send("08", at: 2_114_000)
send("00", at: 2_114_150)
l = take(); check(l == ["fail:nothing is being dictated"], "locked: Send silently with nothing open: the cue says so (\(l))")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, recording: true)
send("08", at: 2_115_000)
send("00", at: 2_115_150)
l = take(); check(l == ["send-quiet"], "locked: Send silently ends the recording another button (or the Action button) started (\(l))")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, roles: ["operator"])
send("08", at: 2_115_800)
send("00", at: 2_116_900)
check(take() == ["role:operator"], "locked: Talk to the operator (held), from the page's copy")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true)
send("08", at: 2_117_000)
send("00", at: 2_118_050)
l = take()
check(l == ["fail:Talk to the operator: not known yet, open the app once"], "locked: the operator never seen: says so (\(l))")
link.setMap(["map": ["devices": [P: ["buttons": ["ptt": ["hold": "quiet"], "ch_up": ["press": "toggle", "hold": "repeat"], "ch_down": ["press": "stop", "hold": "cancel"]]]]]])
send("10", at: 2_118_200)
send("00", at: 2_118_350)
l = take(); check(l == ["stop-speaking", "begin"], "locked: Tap to start: a transmission begins on the tap (\(l))")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, recording: true)
send("10", at: 2_119_000)
send("00", at: 2_119_150)
l = take(); check(l == ["send"], "locked: the next tap sends it (\(l))")
host.context = ButtonContext(pageAlive: false, lockTalkOn: false, lockTalkJoined: false)
send("10", at: 2_119_500)
send("00", at: 2_119_650)
l = take()
check(l.count == 1 && l[0].hasPrefix("fail:lock screen talk is off"), "locked, switch off: Tap to start says why (\(l))")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true)
send("10", at: 2_119_800)
send("00", at: 2_119_800 + 1100)
check(take() == ["repeat"], "locked: Repeat the last reply (held) runs natively")
send("08", at: 2_121_000) // after the 1.1 s hold above (its release is at 2_120_900)
send("00", at: 2_121_150)
check(take() == ["stop-speaking"], "locked: channel down press stops speaking natively")
send("08", at: 2_130_000)
send("00", at: 2_131_100)
check(take() == ["cancel"], "locked: channel down held cancels natively")
host.context = ButtonContext(pageAlive: true, lockTalkOn: true, lockTalkJoined: true)
send("10", at: 2_140_000)
send("00", at: 2_140_150)
check(take() == ["page-down:ch_up", "page-up:ch_up"], "app in front: channel up goes to the page")
send("01", at: 2_150_000)
send("00", at: 2_151_000)
check(take() == ["page-down:ptt", "page-up:ptt"], "switch on, app in front: talk goes to the page (Push to Talk only when it cannot)")
link.setMap(["map": ["devices": [P: ["buttons": ["ptt": ["press": "stop", "hold": "talk"]]]]]])
send("01", at: 2_160_000)
send("00", at: 2_160_100, settle: 2)
check(take() == ["page-down:ptt", "page-up:ptt", "page-presses:1"], "a talk button's press slot is not used (presses are the multi-press grammar): a tap is down and up to the page, its run end the page's (the single tap rule)")
link.setMap([:])
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true)
// No map yet (a device the page has not seen): the catalogue's defaults, as the page's.
check(link.slots(P, "ptt") == ButtonSlots(press: nil, hold: "talk") && link.slots(P, "ch_up") == ButtonSlots(press: "playPrev", hold: "speedDown", counts: [2: "msgPrev"])
      && link.slots(P, "ch_down") == ButtonSlots(press: "playNext", hold: "speedUp", counts: [2: "msgNext"]), "unmapped SMART: hold to talk, Left goes back (hold slower, double a message back), Right skips forward (hold faster, double a message on)")
// A fresh install (no map pushed yet): the press counts are the catalogue's defaults version 2
// (ButtonActionsPure.swift, the same as buttonactions.js): a double press is pinned agent 1.
let fresh = link.slots(P, "ptt")
check(fresh.counts.isEmpty && fresh.pressAction(2) == "pin1" && fresh.pressAction(3) == "pin2" && fresh.pressAction(1) == nil,
      "fresh install, no map: double press pinned agent 1, triple pinned agent 2, a single press nothing (defaults v2)")
link.setMap(["map": ["devices": [P: ["buttons": ["ptt": ["hold": "talk"]]]]]])
check(link.slots(P, "ptt").pressAction(2) == "pin1", "a map with no presses written: still the v2 defaults (double: pinned agent 1)")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, pinCount: 2)
send("01", at: 2_165_000); send("00", at: 2_165_100)
send("01", at: 2_165_250); send("00", at: 2_165_330, settle: 0.6)
l = take(); check(l.last == "select:0:say", "fresh install, locked: a double press picks pinned agent 1 by ear (\(l))")
link.setMap([:])
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true)
// Rule A: the reply on top of the page's screen, as setMap gives it (feature detected).
check(link.store.top == nil, "no top reply pushed: none (the single press thuds as before)")
link.setMap(["top": ["sid": "s1", "turn_id": "t9", "texts": ["One.", " ", "Two."], "voice": "af_heart", "speed": 1.2]])
let top = link.store.top
check(top?.sid == "s1" && top?.turn == "t9" && top?.toSay.map(\.text) == ["One.", "Two."] && top?.toSay.map(\.index) == [0, 2] && top?.voice == "af_heart" && top?.speed == 1.2,
      "a top reply pushed: its sentences in order with their indices, blanks dropped, voice and speed kept")
check(ReplyRecord(page: ["sid": "s1", "turn_id": "t9", "texts": []]) == nil && ReplyRecord(page: ["texts": ["x"], "turn_id": "t"]) == nil,
      "no words or no session: no top reply")
var parkedRec = top!; parkedRec.from = 2
check(parkedRec.toSay.map(\.text) == ["Two."], "from a sentence on: the rest only")
link.setMap([:])
check(link.store.top == nil, "the next map without one: the top reply is gone (the page records the latest)")
// Rule F: parked replies, one per agent, kept across a relaunch, resumed once, too old forgotten.
var pa = ReplyRecord(sid: "a", turn: "ta", lines: [.init(index: 3, text: "Three."), .init(index: 4, text: "Four.")], from: 3, at: 1_000)
link.store.park(pa)
link.store.park(ReplyRecord(sid: "b", turn: "tb", lines: [.init(index: 0, text: "B.")], at: 2_000))
pa.from = 4; pa.at = 3_000
link.store.park(pa)
check(link.store.parked.map(\.sid) == ["a", "b"] && link.store.parked(for: "a", now: 3_500)?.from == 4, "parked: one per agent, the newest place kept")
check(ButtonStore(prefs: prefs).parked(for: "b", now: 2_500)?.turn == "tb", "parked: kept across a relaunch")
check(link.store.parked(for: "a", now: 3_000 + ButtonStore.parkedMaxAgeMs + 1) == nil && link.store.parked(for: nil) == nil, "parked: too old, or no agent: none")
check(link.store.unpark("a")?.toSay.map(\.text) == ["Four."] && link.store.parked(for: "a", now: 3_500) == nil, "resumed: from the sentence where it stopped, then gone")
check(((link.status()["parked"] as? [[String: Any]]) ?? []).map { $0["sid"] as? String ?? "" } == ["b"], "status lists the parked replies for the page")
link.store.parked = []
// Left and Right, locked: the lock screen's back and skip.
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true)
send("10", at: 2_170_000)
send("00", at: 2_170_150)
send("08", at: 2_170_500) // over 950 ms before Right's next press (the down to down double window)
send("00", at: 2_170_650)
l = take(); check(l == ["transport:previous", "transport:next"], "locked: Left goes back, Right skips forward, natively (\(l))")
// Side keys, the page frozen (Casey, 2026-11-19; SideGesture): a reply speaking, Left / Right
// go a sentence back / on; held, the speed steps 0.5x at 1 s and every 0.8 s after; nothing
// speaking, a hold does nothing (the thud). Doubles and more: what the map says.
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, speech: .playing)
send("10", at: 2_171_300)
send("00", at: 2_171_450)
send("08", at: 2_171_600)
send("00", at: 2_171_750)
l = take(); check(l == ["sentence:-1", "sentence:1"], "locked, a reply speaking: Left a sentence back, Right a sentence on, at the release (\(l))")
host.sounds = []
send("08", at: 2_172_000)
advance(to: 2_172_821); flush()
check(host.log.isEmpty, "held Right: nothing at 821 ms (a tap on his ring's grid), before the 1 s hold line (\(host.log))")
advance(to: 2_173_010); flush()
check(host.log == ["speed:1"], "held Right: the first 0.5x clicks in at 1 s (\(host.log))")
advance(to: 2_173_820); flush()
check(host.log == ["speed:1", "speed:1"], "still held: another at 1.8 s (\(host.log))")
send("00", at: 2_173_900)
l = take(); check(l == ["speed:1", "speed:1"], "released at 1.9 s: two steps, the speed stays (\(l))")
check(host.sounds == ["ch_down:press", "ch_down:release"], "held Right: press, then release taken (\(host.sounds))")
send("10", at: 2_174_000)
send("00", at: 2_175_050)
l = take(); check(l == ["speed:-1"], "held Left 1 s: one step slower (\(l))")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true)
host.sounds = []
send("08", at: 2_175_200)
send("00", at: 2_176_250)
l = take(); check(l.isEmpty && host.sounds == ["ch_down:press", "ch_down:nothing"], "nothing speaking: a hold of Right does nothing, heard as the thud (\(l), \(host.sounds))")
link.setMap(["map": ["devices": [P: ["buttons": ["ptt": ["hold": "talk"], "ch_up": ["press": "playPrev", "hold": "speedDown", "presses": ["2": "stop", "3": "repeat"]], "ch_down": ["press": "playNext", "hold": "speedUp"]]]]]])
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, speech: .playing)
host.sounds = []
send("10", at: 2_176_500)
send("00", at: 2_176_600)
check(host.log.isEmpty, "a double press is set on Left: a single press waits out the gap (\(host.log))")
l = take(); advance(to: 2_177_100); flush(); l += take()
check(l.isEmpty, "... still waiting 500 ms after the release: under 950 ms from its down (\(l))")
advance(to: 2_177_460); flush(); l += take()
check(l == ["sentence:-1"], "... then is a single press (\(l))")
send("10", at: 2_177_550)
send("00", at: 2_177_650)
send("10", at: 2_178_040)
send("00", at: 2_178_140)
advance(to: 2_179_000); flush()
l = take(); check(l == ["stop-speaking"], "Left double press: Stop (from the map) (\(l))")
// His ring (2026-11-21 4:44 PM): the second down 735 ms after the first release, 777 ms after the
// first down: still a double (the down to down window), though past the 450 ms release gap.
send("10", at: 2_179_100)
send("00", at: 2_179_142)
send("10", at: 2_179_877)
send("00", at: 2_179_918)
advance(to: 2_180_900); flush()
l = take(); check(l == ["stop-speaking"], "ring double, 777 ms down to down: Stop (\(l))")
send("10", at: 2_181_000)
send("00", at: 2_181_100)
send("10", at: 2_181_400)
send("00", at: 2_181_500)
send("10", at: 2_181_800)
send("00", at: 2_181_900)
advance(to: 2_182_800); flush()
l = take(); check(l == ["repeat"], "Left triple press: Repeat (\(l))")
send("08", at: 2_182_850)
send("00", at: 2_182_950)
send("08", at: 2_183_100)
send("00", at: 2_183_200)
l = take(); check(l == ["sentence:1", "sentence:1"], "Right has no double set: each press acts at once (\(l))")
link.setMap([:])
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true)
// Rule C: Left and Right together, the page frozen (his Pryme, 8:22 PM: both down 2 ms apart,
// Left's bit drops 40 ms later while both are held, then both up). Hands-free cannot run away
// from the page: the failure, once; neither key's own action, nor the phantom up's.
host.sounds = []
send("10", at: 2_183_600, settle: 0.001)
send("18", at: 2_183_602, settle: 0.001)
send("08", at: 2_183_642, settle: 0.02)
send("00", at: 2_184_300)
l = take()
check(l == ["fail:Hands-free on or off needs the app open"], "chord away: the cannot-do-that failure once, no back, no skip (\(l))")
check(host.sounds == ["ch_up:press", "ch_down:press"], "chord away: both presses heard, no release sound after the failure (\(host.sounds))")
// A lone Left of 0 ms (down and up in one delivery) waits at most 80 ms for the other key.
send("10", at: 2_184_600, settle: 0)
send("00", at: 2_184_600, settle: 0)
advance(to: 2_184_660); flush()
check(host.log.isEmpty, "a lone 0 ms press: nothing yet 60 ms after its down (\(host.log))")
advance(to: 2_184_685); flush()
check(host.log == ["transport:previous"], "... and its own action by 80 ms (\(host.log))")
_ = take()
// The other key inside that wait: the chord after all (the first key's release was its).
send("10", at: 2_185_600, settle: 0)
send("00", at: 2_185_600, settle: 0)
send("08", at: 2_185_650, settle: 0.01)
send("00", at: 2_186_000)
l = take(); check(l == ["fail:Hands-free on or off needs the app open"], "the second key 50 ms after a 0 ms first: still the chord (\(l))")
host.context = ButtonContext(pageAlive: true, lockTalkOn: true, lockTalkJoined: true)
send("10", at: 2_186_600, settle: 0.001)
send("18", at: 2_186_602, settle: 0.001)
send("08", at: 2_186_642, settle: 0.02)
send("00", at: 2_187_300)
l = take(); check(!l.contains { $0.hasPrefix("fail") } && l.filter { $0.hasPrefix("page-down") }.count == 2, "app in front: the page does the chord (\(l))")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true)
// His saved map (2026-11-21 1:58 AM): Left press = Previous pinned agent, Right = Next. A reply
// speaking or paused: a single press still skips a sentence (not an agent); holds step the
// speed; nothing speaking: the saved press (a pin step).
link.setMap(["map": ["devices": [P: ["buttons": ["ptt": ["hold": "talk"], "ch_up": ["press": "prev", "hold": "speedDown"], "ch_down": ["press": "next", "hold": "speedUp"]]]]]])
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, pinCount: 3, currentPin: 1, speech: .playing)
send("10", at: 2_193_600)
send("00", at: 2_193_700)
send("08", at: 2_193_800)
send("00", at: 2_193_900)
l = take(); check(l == ["sentence:-1", "sentence:1"], "his map (prev / next), speaking: Left a sentence back, Right a sentence on (\(l))")
send("08", at: 2_194_000)
advance(to: 2_194_990); flush()
check(host.log.isEmpty, "his map, speaking: Right down 990 ms: no step yet (\(host.log))")
advance(to: 2_195_010); flush()
send("00", at: 2_195_100)
l = take(); check(l == ["speed:1"], "his map, speaking: Right held still steps faster (\(l))")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, pinCount: 3, currentPin: 1, speech: .paused)
send("10", at: 2_199_800)
send("00", at: 2_199_900)
l = take(); check(l == ["sentence:-1"], "his map, paused in place: Left a sentence back (\(l))")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, pinCount: 3, currentPin: 1)
send("10", at: 2_200_000)
send("00", at: 2_200_100)
send("08", at: 2_200_200)
send("00", at: 2_200_300)
l = take(); check(!l.isEmpty && !l.contains { $0.hasPrefix("sentence") }, "his map, nothing speaking: the saved presses (pins), no sentence skip (\(l))")
host.context = ButtonContext(pageAlive: true, lockTalkOn: true, lockTalkJoined: true, speech: .playing)
send("08", at: 2_200_400)
send("00", at: 2_200_500)
l = take(); check(l == ["page-down:ch_down", "page-up:ch_down"], "app in front: the page decides (\(l))")
// A double press of Left / Right = a message back / on (Casey, 2026-11-21). Speaking: the single
// press acts at its release (no wait), the second inside the gap skips a message; nothing
// speaking with an agent switch single: the run waits (a double never switches agent first).
link.setMap(["map": ["devices": [P: ["buttons": ["ptt": ["hold": "talk"], "ch_up": ["press": "prev", "hold": "speedDown", "presses": ["2": "msgPrev"]], "ch_down": ["press": "next", "hold": "speedUp", "presses": ["2": "msgNext"]]]]]]])
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, pinCount: 3, currentPin: 1, speech: .playing)
send("10", at: 2_200_600)
send("00", at: 2_200_700)
l = take(); check(l == ["sentence:-1"], "double set, speaking: Left's single acts at its release, no wait (\(l))")
send("10", at: 2_200_900)
send("00", at: 2_201_000)
l = take(); check(l == ["message:-1"], "... and the second press inside the gap: a message back (\(l))")
advance(to: 2_201_600); flush()
check(take().isEmpty, "the run's end adds nothing")
send("08", at: 2_201_700)
send("00", at: 2_201_800)
send("08", at: 2_202_000)
send("00", at: 2_202_100)
l = take(); check(l == ["sentence:1", "message:1"], "Right double: a sentence on, then a message on (\(l))")
advance(to: 2_202_600); flush()
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, pinCount: 3, currentPin: 1)
send("10", at: 2_202_700)
send("00", at: 2_202_800)
check(take().isEmpty, "nothing speaking, an agent single: it waits out the gap")
advance(to: 2_203_600); flush()
check(take().isEmpty, "... 900 ms from its down: still waiting (the down to down window, 950 ms)")
advance(to: 2_203_660); flush()
l = take(); check(l == ["select:0:say"], "... then is the saved press, a pin step (\(l))")
send("10", at: 2_203_700)
send("00", at: 2_203_750)
send("10", at: 2_203_950)
send("00", at: 2_204_000)
advance(to: 2_204_910); flush()
l = take(); check(l == ["transport:previous"], "nothing speaking, a double: the message back (lock screen's back), no agent switch (\(l))")
link.setMap(["map": ["devices": [P: ["buttons": ["ptt": ["hold": "talk"], "ch_up": ["press": "prev", "hold": "speedDown"], "ch_down": ["press": "next", "hold": "speedUp"]]]]]])
link.setMap([:])
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true)
// His Pryme reports one button at a time: holding talk, Left's down comes with talk's up in one
// notification (01 -> 10). Left acts on the live talk at its down (since 2026-11-19 it sends it
// silently, whatever it is mapped to: rule D); when Left goes up (00) the talk ends without
// sending again; talk reported again starts nothing.
link.setMap(["map": ["devices": [P: ["buttons": ["ptt": ["hold": "talk"], "ch_up": ["press": "cancel"], "ch_down": ["press": "sendQuiet"]]]]]])
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, recording: true)
_ = take()
send("01", at: 2_205_000)
send("10", at: 2_207_730, settle: 0.005)
send("00", at: 2_208_120)
l = take()
check(l.first == "begin" && l.contains("send-quiet") && !l.contains("cancel") && !l.contains("end") && !l.contains("end-drop"), "1:05 PM: Left (mapped to Cancel) sends the live talk silently at its down; its late end sends nothing (\(l))")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true)
send("01", at: 2_208_200) // the device reports talk again, right after: no new talk
send("00", at: 2_209_000)
l = take(); check(!l.contains("begin"), "the talk the device reports again right after starts nothing (\(l))")
send("01", at: 2_215_000) // later, a real new hold: talks
send("00", at: 2_216_000)
l = take(); check(l.contains("begin"), "a later hold talks as usual (\(l))")
link.setMap([:])
// Rule D: while the talk key is held, the page frozen, Left sends silently and Right cancels,
// whatever they are mapped to (here the defaults: back and skip), in either arrival order.
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, recording: true) // a transmission is open
host.sounds = []
send("01", at: 2_225_000)
send("10", at: 2_226_000, settle: 0.005) // talk up and Left down in one notification (talk up first)
send("00", at: 2_226_300, settle: 0.045)
l = take()
check(l.first == "begin" && l.contains("send-quiet") && !l.contains("end") && !l.contains("transport:previous") && !l.contains { $0.hasPrefix("fail") },
      "talk held, Left (talk up first): sent silently at its down, never Go back, no late end (\(l))")
check(host.sounds.suffix(2) == ["ch_up:press", "ch_up:release"], "Left over the talk: press, then release taken (\(host.sounds))")
send("01", at: 2_226_350) // the device reports talk again as Left goes up: starts nothing
send("00", at: 2_227_000)
l = take(); check(!l.contains("begin"), "the talk the device reports again after Left starts nothing (\(l))")
send("01", at: 2_235_000)
send("09", at: 2_236_000, settle: 0.001) // Right down while talk still held
send("08", at: 2_236_040, settle: 0.005) // the phantom talk up 40 ms later
send("00", at: 2_236_400, settle: 0.045)
l = take()
check(l.first == "begin" && l.contains("cancel") && !l.contains("end") && !l.contains("transport:next") && !l.contains { $0.hasPrefix("fail") },
      "talk held, Right (side first, then the phantom talk up): cancelled at its down, never Skip forward, no late end (\(l))")
send("01", at: 2_236_450)
send("00", at: 2_237_200)
l = take(); check(!l.contains("begin"), "after Right, the talk the device reports again starts nothing (\(l))")
link.setMap(["map": ["devices": [P: ["buttons": ["ptt": ["hold": "talk"], "ch_up": ["press": "repeat", "hold": "operator"], "ch_down": ["press": "stop"]]]]]])
send("01", at: 2_245_000)
send("09", at: 2_246_000, settle: 0.001)
send("08", at: 2_246_040, settle: 0.005)
send("00", at: 2_246_400)
l = take(); check(l.last == "cancel" && l.filter { $0 == "stop-speaking" }.count == 1, "Right mapped to Stop speaking: over a talk it still cancels (\(l))")
link.setMap([:])
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true)
send("10", at: 2_255_000)
send("00", at: 2_255_150)
l = take(); check(l == ["transport:previous"], "no talk held: Left is its own press again (\(l))")
link.setMap(["map": ["devices": [P: ["buttons": ["ptt": ["press": "talk", "hold": "fly"]]]]]])
check(link.slots(P, "ptt") == ButtonSlots(press: nil, hold: nil), "an action the catalogue does not allow there is nothing")
link.setMap([:])

// 12. The lab leaves his button alone
if case .failure(let f) = labRun("disconnect", ["id": P]) { check(f.code == "owned", "agents: refused on his button") } else { check(false, "agents: refused on his button") }
lab.setStopped(true)
spin(0.1)
check(radio.connected.contains(P), "Stop (agents) does not disconnect his button")
lab.setStopped(false)
check(!(lab.status()["connected"] as? [[String: Any]] ?? []).contains { $0["id"] as? String == P }, "the lab does not list it as its own connection")
check(radio.discoverCalls.filter { $0 == P }.count == radio.connectCalls.filter { $0 == P }.count, "one discovery per connection (the lab does not discover it too)")

// 13. Pairing asked: his button is not pairing-stopped by the lab
radio.devices[M]!.pairingFor = []
radio.devices[P]!.pairingFor = ["FFE1"]
radio.vanish(P); spin(0.05); radio.reappear(P); spin(0.2)
let d13 = (link.status()["devices"] as? [[String: Any]])?.first
check(d13?["pairing"] != nil && radio.connected.contains(P), "notify needs pairing: noted for him, still connected (the lab did not stop it)")
check(host.emitted.contains { $0.0 == "pairing" }, "the page is told to tap Pair")
radio.devices[P]!.pairingFor = []
radio.vanish(P); spin(0.05); radio.reappear(P); spin(0.2)
check(radio.notifying[P] == ["FFE1"], "paired: subscribed")
_ = take()

// 14. Learn an unknown button
if case .success = use(M) { check(true, "Mystery Btn added") } else { check(false, "Mystery Btn added") }
spin(0.2)
let dm = (link.status()["devices"] as? [[String: Any]])?.first { $0["id"] as? String == M }
check(dm?["confidence"] as? String == "none" && (radio.notifying[M] ?? []).isEmpty, "unknown: not recognised, nothing subscribed")
if case .success(let r) = link.learnStart(id: M, key: nil, label: nil, presses: 3) { check(r["key"] as? String == "b1", "learn starts (key b1)") } else { check(false, "learn starts") }
spin(0.1)
let VC = FakeButtonRadio.vendorChar
check(radio.notifying[M]?.contains(VC) == true && radio.notifying[M]?.contains("2A19") != true, "learn: listens to the vendor characteristic, not battery")
var t: Double = clock + 1000 // a second after learning starts (its 30 s timeout runs on the fake clock)
for i in 0..<3 {
    send("AA01", at: t, id: M, char: VC, settle: 0.01)
    if i == 1 { send("AA01", at: t + 5, id: M, char: VC, settle: 0.01) } // a duplicate
    send("AA00", at: t + 900, id: M, char: VC, settle: 0.02)
    t += 2000
}
check(take().isEmpty, "presses while learning act on nothing")
spin(1.2)
let done = host.emitted.last { $0.0 == "learn" && ($0.1["phase"] as? String) == "done" }?.1
check(done?["press"] as? String == "AA01" && done?["release"] as? String == "AA00", "learned: AA01 press, AA00 release (\(String(describing: done)))")
check(link.learning == nil, "learning ended by itself after the third release")
let progress = host.emitted.filter { $0.0 == "learn" && ($0.1["phase"] as? String) == "progress" }.compactMap { $0.1["presses"] as? Int }
check(progress.last == 3, "progress counted to 3")
let dm2 = (link.status()["devices"] as? [[String: Any]])?.first { $0["id"] as? String == M }
check(dm2?["confidence"] as? String == "learned" && ((dm2?["buttons"] as? [[String: Any]])?.first?["main"] as? Bool) == true, "a learned profile, its button is main")
send("AA01", at: 4_000_000, id: M, char: VC)
send("AA00", at: 4_001_000, id: M, char: VC)
check(take() == ["begin", "stop-speaking", "end"], "the learned button holds to talk (the default for a main button)")

// 15. Relearn a guessed SMART button
check(link.learnStart(id: P, key: "ch_up", label: nil, presses: 3).isSuccess, "relearn channel up on the SMART")
spin(0.05)
t = clock + 1000
for _ in 0..<3 { send("04", at: t, settle: 0.01); send("00", at: t + 700, settle: 0.02); t += 1500 }
spin(1.2)
let up = link.profile(P)?.buttons.first { $0.key == "ch_up" }
check(up?.mask == 4 && up?.confidence == "learned" && link.profile(P)?.buttons.first { $0.key == "ptt" }?.mask == 1, "channel up corrected to 0x04; talk unchanged")

// 16. Restore, radio off and on
host.log = []
radio.radio(.poweredOff)
spin(0.1)
check(!((link.status()["devices"] as? [[String: Any]])?.first?["connected"] as? Bool ?? true), "radio off: not connected")
radio.radio(.poweredOn)
spin(0.3)
check(radio.connected.contains(P) && radio.connected.contains(M), "radio on: both reconnect")
let before = radio.discoverCalls.count
link.transportRestored([(id: P, name: "PTT-M1A2B", connected: true)])
spin(0.1)
check(radio.discoverCalls.count == before + 1 && radio.notifying[P]?.contains("FFE1") == true, "state restoration: rediscovered and listening")

// 17. Boot at launch with a saved button
let r2 = FakeButtonRadio.bench()
let link2 = ButtonLinkEngine(transport: r2, prefs: prefs)
let lab2 = BLELabEngine(transport: r2, prefs: prefs)
lab2.peer = link2
lab2.peerOwns = { [weak link2] id in link2?.owns(id) ?? false }
link2.boot()
waitUntil(30) { r2.started && r2.connected.contains(P) } // link2 is on the wall clock
check(r2.started && r2.connected.contains(P), "launch with a saved button: the radio starts and connects it")

// 18. Blocked devices are never used; forget
r2.devices["X"] = FakeButtonRadio.Device(adv: BLEAdvert(id: "X", name: "Front Door Lock", localName: "Front Door Lock", rssi: -50, manufacturer: nil, services: [], txPower: nil, connectable: true), services: [])
link2.labKnown = { $0 == "X" ? r2.devices["X"]!.adv : nil }
var blockedOut: Result<[String: Any], BLEFail>?
link2.use(id: "X", name: nil) { blockedOut = $0 }
if case .failure(let f)? = blockedOut { check(f.code == "blocked", "a lock is refused without asking") } else { check(false, "a lock is refused without asking") }
check(link.forget(M), "forget")
spin(0.1)
check(!radio.connected.contains(M) && !radio.pending.contains(M), "forgotten: disconnected, no pending connect")
radio.reappear(M); spin(0.1)
check(!radio.connected.contains(M), "forgotten: does not come back")

// 19. PineTime with the Agent Operator firmware: a talk button that also shows the agent
let W = FakeButtonRadio.pinetime, WCHAR = "A0A00001-6167-4F70-9E2D-506954696D65", WDISP = "A0A00002-6167-4F70-9E2D-506954696D65"
radio.addPineTime()
host.log = []
link.setWatch(WatchStatus(name: "Operator", state: .thinking))
check(radio.writes.isEmpty || !radio.writes.contains { $0.id == W }, "no watch connected: nothing written")
var useW: Result<[String: Any], BLEFail>?
link.use(id: W, name: "InfiniTime") { useW = $0 }
for _ in 0..<250 where !(radio.notifying[W]?.contains(WCHAR) ?? false) { spin(0.02) }
check(useW?.isSuccess == true && link.profile(W)?.id == "pinetime-ao", "InfiniTime is the PineTime profile")
check(radio.notifying[W]?.contains(WCHAR) == true, "subscribed to the watch's button characteristic")
let ww = radio.writes.filter { $0.id == W }
check(ww.count == 2 && ww[0].char == "2A2B" && ww[0].data.count == 10, "on connect: the phone's time first (Current Time, 10 bytes)")
check(ww.count == 2 && ww[1].char == WDISP && ww[1].data == WatchStatus(name: "Operator", state: .thinking).bytes, "then what it shows now, with no cue")
check(link.watchIds == [W], "it counts as a watch")
check(((link.status()["watch"] as? [String: Any])?["connected"] as? Int) == 1, "status says one watch")
let t0 = clock + 100
send("01", at: t0, id: W, char: WCHAR)
send("03", at: t0 + 300, id: W, char: WCHAR)
send("02", at: t0 + 700, id: W, char: WCHAR)
send("00", at: t0 + 1200, id: W, char: WCHAR)
let wl = take()
check(wl.filter { $0 == "begin" }.count == 1 && wl.filter { $0 == "end" }.count == 1 && !wl.contains("end-drop"), "side down, touch too, side up, touch up: one talk, begun and sent (\(wl))")
let n0 = radio.writes.count
link.setWatch(WatchStatus(name: "Operator", state: .thinking))
check(radio.writes.count == n0, "the same status again with no cue: nothing written")
link.setWatch(WatchStatus(name: "Operator", state: .replied, cue: .replied, preview: "Done."))
link.setWatch(WatchStatus(name: "Operator", state: .replied, cue: .replied, preview: "Done."))
check(radio.writes.count == n0 + 2 && radio.writes.last?.data == WatchStatus(name: "Operator", state: .replied, cue: .replied, preview: "Done.").bytes, "a cue is written every time (each reply buzzes)")
check(link.watch == WatchStatus(name: "Operator", state: .replied, preview: "Done."), "kept without its cue, for the next connect")
check(link.forget(W), "forget the watch")
spin(0.1)
radio.addPineTime(stock: true)
var useS: Result<[String: Any], BLEFail>?
link.use(id: W, name: "InfiniTime") { useS = $0 }
for _ in 0..<100 { spin(0.02) }
let sdev = (link.status()["devices"] as? [[String: Any]])?.first { ($0["id"] as? String) == W }
check(useS?.isSuccess == true && (sdev?["problem"] as? String)?.contains("flash the Agent Operator firmware") == true, "stock InfiniTime: says to flash the firmware (\(sdev?["problem"] ?? "none"))")
check(link.watchIds.isEmpty, "stock InfiniTime is no watch")
_ = link.forget(W)

// 20. The Omi pendant (2026-11-21): its button as a talk key, its audio to the microphone hook,
// its motor; stock firmware (taps only) and ours (down, up, a sequence).
let O = FakeButtonRadio.omi, OB = FakeButtonRadio.omiButton, OA = FakeButtonRadio.omiAudio
func omiEv(_ code: UInt8, _ seq: UInt32) -> String {
    String(format: "%02X000000%02X%02X%02X%02X", code, seq & 0xFF, (seq >> 8) & 0xFF, (seq >> 16) & 0xFF, seq >> 24)
}
radio.addOmi()
var audioGot: [String] = []
var audioLinks: [Bool] = []
link.onAudio = { id, v in audioGot.append("\(id == O)/\(v.count)") }
link.onAudioLink = { id, on in if id == O { audioLinks.append(on) } }
host.log = []
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true, pinCount: 2)
var useO: Result<[String: Any], BLEFail>?
link.use(id: O, name: "Omi") { useO = $0 }
for _ in 0..<250 where !(radio.notifying[O]?.contains(OA) ?? false) { spin(0.02) }
check(useO?.isSuccess == true && link.profile(O)?.id == "omi-cv1", "Omi is the Omi pendant profile, no learning")
check(radio.notifying[O]?.contains(OB) == true && radio.notifying[O]?.contains(OA) == true, "listening to its button and its audio")
check(radio.notifying[O]?.count == 2, "and nothing else (not battery, not the firmware update service)")
check(audioLinks.last == true && link.audioIds == [O], "the microphone hook hears it linked")
var ot = clock + 1000
send("0100" + "AABBCCDD", at: ot, id: O, char: OA)
check(audioGot == ["true/6"] && take().isEmpty, "an audio notification goes to the microphone hook, never to the button")
// Ours: a hold talks for as long as it is held
ot = clock + 1000
send(omiEv(6, 1), at: ot, id: O, char: OB)
send(omiEv(7, 2), at: ot + 9000, id: O, char: OB, settle: 1)
var ol = take()
check(ol.contains("begin") && ol.last == "end" && !ol.contains("end-drop"), "our firmware: a 9 s hold is one talk, begun and sent (\(ol))")
let orow = (link.status()["devices"] as? [[String: Any]])?.first { ($0["id"] as? String) == O }
check(((orow?["pendant"] as? [String: Any])?["firmware"] as? String) == "custom" && ((orow?["pendant"] as? [String: Any])?["holds"] as? Bool) == true, "status: our firmware, holds")
ot = clock + 1000
send(omiEv(1, 3), at: ot, id: O, char: OB, settle: 1)
check(take().isEmpty, "our firmware's old single tap code does nothing (counted from downs and ups)")
// A lost up: the talk ends, then the next one begins
ot = clock + 1000
send(omiEv(6, 4), at: ot, id: O, char: OB)
send(omiEv(6, 6), at: ot + 3000, id: O, char: OB)
send(omiEv(7, 7), at: ot + 6000, id: O, char: OB, settle: 1)
ol = take()
check(ol.filter { $0 == "begin" }.count == 2 && ol.filter { $0.hasPrefix("end") }.count == 2, "a lost up: that talk ends and the next begins (\(ol))")
// Our firmware, a double press: what the map gives it (defaults v2: pinned agent 1)
ot = clock + 1000

send(omiEv(6, 8), at: ot + 1, id: O, char: OB)
send(omiEv(7, 9), at: ot + 100, id: O, char: OB)
send(omiEv(6, 10), at: ot + 250, id: O, char: OB)
send(omiEv(7, 11), at: ot + 330, id: O, char: OB, settle: 1)
ol = take()
check(ol.last == "select:0:say", "our firmware: a double press picks pinned agent 1 (\(ol))")
// The motor: one 100 ms buzz, and nothing ever written to the firmware update service
let w0 = radio.writes.count
check(link.buzz() == 1 && radio.writes.count == w0 + 1 && radio.writes.last?.char == FakeButtonRadio.omiHaptic && radio.writes.last?.data == Data([1]), "buzz: 1 to the haptic characteristic")
check(!radio.writes.contains { $0.char == FakeButtonRadio.smpChar }, "never a write to the firmware update service")
// Gone while held: the talk ends, the hook hears it
ot = clock + 1000
send(omiEv(6, 12), at: ot, id: O, char: OB)
spin(0.5)
radio.vanish(O)
spin(0.5)
ol = take()
check(ol.contains("begin") && (ol.contains("end") || ol.contains("end-drop")) && audioLinks.last == false, "the pendant went away while held: the talk ends, the microphone hook hears it (\(ol))")
// Stock firmware: a fresh link (a new decoder), taps only
radio.reappear(O)
for _ in 0..<250 where !(radio.notifying[O]?.contains(OB) ?? false) { spin(0.02) }
check(audioLinks.last == true, "back: linked again")
ot = clock + 1000
send("0200000000000000", at: ot, id: O, char: OB, settle: 1)
ol = take()
check(ol.last == "select:0:say", "stock double tap: a double press, pinned agent 1 (\(ol))")
ot = clock + 1000
host.context = ButtonContext(pageAlive: true, lockTalkOn: true, lockTalkJoined: true, pinCount: 2)
send("0100000000000000", at: ot, id: O, char: OB, settle: 1)
ol = take()
check(ol.prefix(2) == ["page-down:ptt", "page-up:ptt"], "stock single tap, app in front: a press to the page (\(ol))")
host.context = ButtonContext(pageAlive: false, lockTalkOn: true, lockTalkJoined: true)
let srow = (link.status()["devices"] as? [[String: Any]])?.first { ($0["id"] as? String) == O }
check(((srow?["pendant"] as? [String: Any])?["firmware"] as? String) == "stock" && ((srow?["pendant"] as? [String: Any])?["holds"] as? Bool) == false, "status: stock firmware, no hold")
check(link.forget(O), "forget the pendant")
spin(0.1)

print(fails == 0 ? "\nall passed" : "\n\(fails) failed")
exit(fails == 0 ? 0 : 1)
SWIFT
cat >> "$TMP/main.swift" <<'SWIFT'
extension Result { var isSuccess: Bool { if case .success = self { return true }; return false } }
SWIFT
swiftc -o "$TMP/t" "$TMP/BLELabCore.swift" "$TMP/ButtonLinkPure.swift" "$TMP/ButtonLinkCore.swift" "$TMP/ButtonActionsPure.swift" "$TMP/main.swift" 2>&1 | grep -E "error|warning: (var|init)" || true
"$TMP/t"
