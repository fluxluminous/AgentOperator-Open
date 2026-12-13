#!/bin/bash
# Unit test of the system media controls' decisions (NowPlayingPure.swift), compiled alone for
# macOS: what the lock screen shows, who answers each command, what it does.
#   ios/scripts/test-nowplaying.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/NowPlayingPure.swift" "$IOS/native/App/App/SpeechOwnerPure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }

var m = NowPlayingModel()
check(m.shown == .none, "nothing speaking: nothing shown")
for c in NPCommand.allCases { check(m.decide(c, appActive: false).handler == .ignore, "nothing speaking: \(c.rawValue) ignored (status sounds are not media)") }

m.page = .playing
m.pageSkips = SpeechSkips(next: true, previous: true)
check(m.shown == .playing && m.rate == 1 && m.who == "page", "page speaking (an older page, no floor asked): shown playing, rate 1, the page answers")
m.owner = "page"
var d = m.decide(.pause, appActive: true)
check(d == NPDecision(handler: .page, act: "pause", nativePause: false), "foreground pause: the page's transport")
d = m.decide(.pause, appActive: false)
check(d == NPDecision(handler: .page, act: "pause", nativePause: true), "background pause: the page, and the clip pauses natively now")
check(m.decide(.toggle, appActive: false).act == "pause", "toggle while playing: pause (one AirPods press)")
check(m.decide(.play, appActive: true).handler == .ignore, "play while playing: nothing")
check(m.decide(.stop, appActive: false) == NPDecision(handler: .page, act: "stop", nativePause: true), "background stop: page plus native pause")
check(m.decide(.next, appActive: false) == NPDecision(handler: .page, act: "next", nativePause: false), "next: the page")
check(m.decide(.previous, appActive: true).act == "previous", "previous: the page")

m.page = .paused
check(m.shown == .paused && m.rate == 0, "paused: shown paused, rate 0")
check(m.decide(.toggle, appActive: false).act == "resume", "toggle while paused: resume")
check(m.decide(.play, appActive: false) == NPDecision(handler: .page, act: "resume", nativePause: false), "play while paused: resume, no native pause")
check(m.decide(.pause, appActive: false).handler == .ignore, "pause while paused: nothing")

m.page = .playing
m.pageBackend = "webkit"
check(m.shown == .none, "WebKit plays it: WebKit's own card, not ours")
m.pageBackend = "native"

// Next and Previous only when there is one (Casey, 11:58 PM: Next with nothing next did nothing)
m.pageSkips = SpeechSkips(next: false, previous: true)
check(m.skips == SpeechSkips(next: false, previous: true), "page with nothing next: Next greyed out")
check(m.decide(.next, appActive: false).handler == .ignore, "Next with nothing next: ignored")
check(m.decide(.previous, appActive: false).handler == .page, "Previous: the page")
m.pageSkips = SpeechSkips(next: true, previous: false)
check(m.decide(.previous, appActive: false).handler == .ignore, "nothing previous: ignored")

// The floor's holder answers (one owner): BgVoice holds it, the page's stale state does not matter
m.owner = "bgvoice"
m.native["bgvoice"] = NPState.none
check(m.shown == .none, "BgVoice holds the floor, nothing speaking yet: nothing shown")
check(m.decide(.pause, appActive: false).handler == .ignore, "BgVoice thinking: pause ignored")
m.native["bgvoice"] = .playing
m.nativeSkips["bgvoice"] = SpeechSkips(next: false, previous: true)
check(m.decide(.pause, appActive: false) == NPDecision(handler: .native, act: "pause", nativePause: false, who: "bgvoice"), "BgVoice speaking: native pause, to BgVoice")
check(m.decide(.next, appActive: false).handler == .ignore, "BgVoice, nothing next: Next ignored")
check(m.decide(.previous, appActive: false) == NPDecision(handler: .native, act: "previous", nativePause: false, who: "bgvoice"), "BgVoice: Previous says it again through BgVoice")
m.native["bgvoice"] = .paused
check(m.decide(.toggle, appActive: false) == NPDecision(handler: .native, act: "resume", nativePause: false, who: "bgvoice"), "BgVoice paused: toggle resumes natively")
m.owner = "action"
m.native["action"] = .playing
m.nativeSkips["action"] = SpeechSkips(next: false, previous: true)
check(m.decide(.pause, appActive: false) == NPDecision(handler: .native, act: "pause", nativePause: false, who: "action"), "the Action button's reply holds the floor: pause goes to it, not the page")
check(m.decide(.previous, appActive: false).who == "action", "Previous: through the Action button's speaker")
m.owner = "page"
m.page = .none
check(m.shown == .none, "the page holds the floor with nothing playing: nothing shown")
m.owner = "bgvoice"
m.native["bgvoice"] = .playing
m.interrupted = true
check(m.shown == .paused && m.rate == 0, "interrupted (call, Siri): shown paused")
check(m.decide(.play, appActive: false).act == "resume", "interrupted: play resumes")
m.interrupted = false

// Casey, 2026-12-03: [the owner's words, omitted]
// A reply shown when a message is sent from the app is old: it may
// pause, never go on (lock screen, CarPlay, headset, a button's tap, the nav pause's own resume).
var o = NowPlayingModel()
o.owner = "bgvoice"; o.native["bgvoice"] = .paused; o.settle()
check(!o.oldReply && o.decide(.play, appActive: false).act == "resume", "paused, nothing sent: Play resumes")
o.sent(); o.settle()
check(o.oldReply && o.pausedOld && o.pressState == .none && o.shown == .paused, "a message sent while it was paused: old, a press sees nothing paused")
check(o.decide(.play, appActive: false) == NPDecision(handler: .native, act: "stop", nativePause: false, who: "bgvoice"), "Play on an old reply: it ends, never resumes")
check(o.decide(.toggle, appActive: false).act == "stop", "toggle (one AirPods press, CarPlay): it ends too")
check(o.decide(.pause, appActive: false).handler == .ignore && o.decide(.stop, appActive: false).act == "stop", "pause on it: nothing to do; Stop ends it")
o.native["bgvoice"] = NPState.none; o.settle()
check(!o.oldReply, "it ended: the mark goes with it")
o.native["bgvoice"] = .playing; o.settle(); o.native["bgvoice"] = .paused; o.settle()
check(!o.pausedOld && o.decide(.play, appActive: false).act == "resume", "the reply to his message, paused: Play resumes it")
var p2 = NowPlayingModel()
p2.owner = "page"; p2.page = .playing; p2.settle()
p2.sent(); p2.settle()
check(p2.oldReply && !p2.pausedOld && p2.pressState == .playing, "a reply still speaking when a queued message went: it may be paused")
p2.page = .paused; p2.settle()
check(p2.pausedOld && p2.decide(.play, appActive: false) == NPDecision(handler: .page, act: "stop", nativePause: true), "paused after that: Play ends it (the page's clip too, natively)")
p2.owner = "action"; p2.native["action"] = .paused; p2.settle()
check(!p2.oldReply && p2.decide(.play, appActive: false).act == "resume", "another speaker's reply: not marked")
var n2 = NowPlayingModel()
n2.sent(); n2.settle()
check(!n2.oldReply, "nothing shown when he sent: nothing is old")
n2.owner = "bgvoice"; n2.native["bgvoice"] = .playing; n2.interrupted = true; n2.settle()
n2.sent(); n2.settle()
check(n2.pausedOld && n2.decide(.play, appActive: false).act == "stop", "held by an interruption when he sent: Play ends it")

m.enabled = false
check(m.shown == .none, "switch off: nothing shown")
check(m.decide(.toggle, appActive: false).handler == .ignore, "switch off: commands ignored")

print(fails == 0 ? "PASS \(n) checks" : "FAIL \(fails) of \(n)")
exit(fails == 0 ? 0 : 1)
SWIFT
cd "$TMP"
swiftc -O -o nowplaying NowPlayingPure.swift SpeechOwnerPure.swift main.swift 2>&1 | grep -v "^$" || true
./nowplaying
