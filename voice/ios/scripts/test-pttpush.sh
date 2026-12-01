#!/bin/bash
# Unit test of the pure parts of Push to Talk replies on a locked phone (PTTReplyPushPure.swift):
# the push payload, the token hex, the aps-environment read from the profile, when to play or
# skip a push (no second voice), when to send the token to the bridge, and the reply plan
# (bridge sentence indices, caps, heard list). Compiled alone for macOS (the app has no XCTest
# target), like test-ptt.sh and test-bgvoice.sh.
#   ios/scripts/test-pttpush.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/PTTReplyPushPure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }

// Payload
var p = PTTPushPayload.parse(["aps": [String: Any](), "activeSpeaker": "Quill", "sid": "sess-a", "turn": "abc123def456"], fallbackName: "Operator")
check(p == PTTPushPayload(speaker: "Quill", sid: "sess-a", turn: "abc123def456", test: false), "payload: speaker, session, turn")
p = PTTPushPayload.parse(["aps": [String: Any]()], fallbackName: "Operator")
check(p.speaker == "Operator" && p.sid == nil && p.turn == nil && !p.test, "no speaker: the channel's name; no turn")
p = PTTPushPayload.parse(["activeSpeaker": "Agent Operator", "test": true], fallbackName: "x")
check(p.test && p.turn == nil, "a test push")
p = PTTPushPayload.parse(["activeSpeaker": "  ", "turn": "../etc", "sid": "a b"], fallbackName: "Op")
check(p.speaker == "Op" && p.turn == nil && p.sid == nil, "odd ids are dropped, blank speaker falls back")
p = PTTPushPayload.parse(["activeSpeaker": String(repeating: "x", count: 99)], fallbackName: "Op")
check(p.speaker.count == 40, "speaker capped at 40")

// Token
check(PTTPushToken.hex(Data([0x00, 0x0f, 0xab, 0xff])) == "000fabff", "token hex, lowercase, zero padded")

// aps-environment from the embedded profile
func profile(_ env: String?) -> Data {
    var s = "0\u{82}\u{01}garbage<?xml version=\"1.0\"?><plist><dict><key>Entitlements</key><dict>"
    if let env { s += "<key>aps-environment</key>\n\t\t<string>\(env)</string>" }
    s += "<key>com.apple.developer.push-to-talk</key><true/></dict></dict></plist>\u{00}\u{ff}tail"
    return s.data(using: .isoLatin1)!
}
check(PTTApsEnvironment.from(profile: profile("development")) == "development", "development profile: sandbox")
check(PTTApsEnvironment.from(profile: profile("production")) == "production", "ad hoc profile: production")
check(PTTApsEnvironment.from(profile: profile(nil)) == "production", "no aps key: production")
check(PTTApsEnvironment.from(profile: nil) == "production", "no profile (App Store): production")

// Play or skip
check(PTTPushPolicy.onPush(enabled: true, appActive: false, holder: nil, hasTurn: true, test: false) == .play, "locked, nobody speaking it: play")
check(PTTPushPolicy.onPush(enabled: true, appActive: false, holder: "ptt", hasTurn: true, test: false) == .play, "the ptt speaker holds it: play")
check(PTTPushPolicy.onPush(enabled: true, appActive: true, holder: nil, hasTurn: true, test: false) == .skip("foreground"), "app in front: the page speaks")
check(PTTPushPolicy.onPush(enabled: true, appActive: false, holder: "bgvoice", hasTurn: true, test: false) == .skip("bgvoice-speaks"), "BgVoice holds it: no second voice")
check(PTTPushPolicy.onPush(enabled: true, appActive: false, holder: "action", hasTurn: true, test: false) == .skip("action-speaks"), "the Action button's speaker holds it")
check(PTTPushPolicy.onPush(enabled: false, appActive: false, holder: nil, hasTurn: true, test: false) == .skip("off"), "switch off: nothing")
check(PTTPushPolicy.onPush(enabled: true, appActive: false, holder: nil, hasTurn: false, test: false) == .skip("no-turn"), "no turn: nothing to fetch")
check(PTTPushPolicy.onPush(enabled: true, appActive: false, holder: nil, hasTurn: false, test: true) == .play, "test push plays")
check(PTTPushPolicy.onPush(enabled: true, appActive: false, holder: nil, hasTurn: true, test: false, talkBack: false) == .skip("muted"), "talk-back muted: nothing said")
check(PTTPushPolicy.onPush(enabled: true, appActive: false, holder: "ptt", hasTurn: false, test: true, talkBack: false) == .skip("muted"), "muted: not even the test push")

// Register the token
let day = 24.0 * 3600 * 1000
check(PTTPushPolicy.shouldRegister(enabled: true, hasAuth: true, token: "aa", registered: nil, registeredAt: nil, now: 0), "new token: send")
check(!PTTPushPolicy.shouldRegister(enabled: true, hasAuth: true, token: "aa", registered: "aa", registeredAt: 1000, now: 2000), "same token, sent today: no")
check(PTTPushPolicy.shouldRegister(enabled: true, hasAuth: true, token: "aa", registered: "aa", registeredAt: 1000, now: 1000 + day + 1), "same token a day later: again")
check(PTTPushPolicy.shouldRegister(enabled: true, hasAuth: true, token: "bb", registered: "aa", registeredAt: 1000, now: 2000), "a new token from iOS: send")
check(!PTTPushPolicy.shouldRegister(enabled: false, hasAuth: true, token: "aa", registered: nil, registeredAt: nil, now: 0), "switch off: never")
check(!PTTPushPolicy.shouldRegister(enabled: true, hasAuth: false, token: "aa", registered: nil, registeredAt: nil, now: 0), "not paired: cannot")
check(!PTTPushPolicy.shouldRegister(enabled: true, hasAuth: true, token: nil, registered: nil, registeredAt: nil, now: 0), "no token from iOS yet")
check(PTTPushPolicy.backoffMs(1) == 2000 && PTTPushPolicy.backoffMs(4) == 60000 && PTTPushPolicy.backoffMs(50) == 300000, "backoff 2 s to 5 min")
check(PTTPushPolicy.pushPromised(["push": true]) && !PTTPushPolicy.pushPromised(["push": false, "why": "x"]) && !PTTPushPolicy.pushPromised(nil), "await answer")

// Reply plan
var plan = PTTReplyPlan(reply: ["sentences": [["index": 1, "text": "Second **bold**."], ["index": 0, "text": "First."], ["index": 2, "text": "  "]],
                                "text": "ignored"])
check(plan.lines == [.init(index: 0, text: "First."), .init(index: 1, text: "Second bold.")], "bridge sentences, in index order, cleaned, blanks dropped")
check(plan.current?.index == 0 && plan.upcoming?.index == 1, "current and the one to fetch next")
plan.played()
check(plan.heard == [0] && plan.current?.index == 1 && plan.upcoming == nil, "heard after it played")
plan.played()
plan.played()
check(plan.done && plan.heard == [0, 1], "done; each heard once")
plan = PTTReplyPlan(reply: ["sentences": [[String: Any]](), "text": "One here. Two there! Three? ```code```"])
check(plan.lines.map { $0.text } == ["One here.", "Two there!", "Three?"] && plan.lines.allSatisfy { $0.index == -1 }, "no sentence list: split the text, not reported")
plan.played()
check(plan.heard.isEmpty, "split lines are never reported heard")
let many = (0..<60).map { ["index": $0, "text": "Line \($0)."] as [String: Any] }
plan = PTTReplyPlan(reply: ["sentences": many])
check(plan.lines.count == 40 && plan.cut == 20, "capped at 40 lines; the rest stays unheard for the page")
let long = (0..<5).map { ["index": $0, "text": String(repeating: "a", count: 1500) + "."] as [String: Any] }
plan = PTTReplyPlan(reply: ["sentences": long])
check(plan.lines.count == 2 && plan.cut == 3, "capped at about 4000 characters")
plan = PTTReplyPlan(reply: ["sentences": [["index": 0, "text": String(repeating: "b", count: 5000)]]])
check(plan.lines.count == 1, "one very long first sentence is still spoken")
plan = PTTReplyPlan(reply: [:])
check(plan.isEmpty && plan.done && plan.current == nil, "nothing to say")
check(PTTSpeech.split("No end mark") == ["No end mark"] && PTTSpeech.split("") == [] && PTTSpeech.split("v1.2 is out. Yes.") == ["v1.2 is out.", "Yes."], "split edge cases")

print(fails == 0 ? "PASS \(n) checks" : "FAIL \(fails) of \(n)")
exit(fails == 0 ? 0 : 1)
SWIFT
swiftc -O -o "$TMP/test" "$TMP/PTTReplyPushPure.swift" "$TMP/main.swift" 2>&1 | grep -v "^$" || true
"$TMP/test"
