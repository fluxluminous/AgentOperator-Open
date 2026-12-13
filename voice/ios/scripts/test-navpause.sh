#!/bin/bash
# Unit test of the pause for navigation directions (NavPausePure.swift, 2026-12-01), compiled
# alone for macOS with NowPlayingPure.swift (NPState) and SpeechOwnerPure.swift: the setting, what counts as a direction,
# pause and resume after the beat, his command wins, the 20 s cap and its latch, skips, polling,
# and the latch for audio already playing when the reply starts (fix of 2026-12-01 evening),
# and where a nav resume starts (the interrupted sentence again, resumeAt).
#   ios/scripts/test-navpause.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/NavPausePure.swift" "$IOS/native/App/App/NowPlayingPure.swift" "$IOS/native/App/App/SpeechOwnerPure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
let R = NavPauseRules.self
let T = 1_800_000_000.0

// MARK: setting and prompt
check(NavPauseMode.parse(nil) == .driving && NavPauseMode.parse("bogus") == .driving && NavPauseMode.parse("off") == .off, "setting: unset or unknown is driving")
check(NavPauseMode.driving.on(driving: true) && !NavPauseMode.driving.on(driving: false), "driving: only while driving")
check(NavPauseMode.always.on(driving: false) && !NavPauseMode.off.on(driving: true), "always and off")
check(R.prompt(otherAudio: true, hint: false), "other audio, no hint: a direction")
check(R.prompt(otherAudio: true, hint: true), "other audio with the hint: a direction (a Maps direction sets both, Dec 1 drive)")
check(!R.prompt(otherAudio: false, hint: false) && !R.prompt(otherAudio: false, hint: true), "no other audio: nothing")
check(R.maxHoldSec == 20 && R.resumeBeatSec == 0.8 && R.pollSec == 0.25, "constants: 20 s cap, 0.8 s beat, 4 reads a second")
check(R.resumeAt(pausedAt: 2.7, nav: true) == 0, "nav resume: the interrupted sentence from its start")
check(R.resumeAt(pausedAt: 0.4, nav: true) == 0, "nav resume early in a sentence: still from its start")
check(R.resumeAt(pausedAt: 2.7, nav: false) == 2.7, "any other resume: from the spot")

// MARK: polling
check(NavPauseMachine.wantsPoll(enabled: true, reply: .playing, owner: "page", holding: false), "poll while a reply plays with the setting on")
check(!NavPauseMachine.wantsPoll(enabled: false, reply: .playing, owner: "page", holding: false), "setting off or not driving: no poll")
check(!NavPauseMachine.wantsPoll(enabled: true, reply: .paused, owner: "page", holding: false), "a reply he paused: no poll")
check(!NavPauseMachine.wantsPoll(enabled: true, reply: .none, owner: nil, holding: false), "nothing playing: no poll")
check(NavPauseMachine.wantsPoll(enabled: false, reply: .paused, owner: "bgvoice", holding: true), "our own pause: keep polling to resume it")

// MARK: pause, then resume after the beat
func step(_ m: inout NavPauseMachine, _ t: Double, _ p: Bool, reply: NPState, owner: String? = "bgvoice", enabled: Bool = true, active: Bool = false, talk: Bool = false) -> NavAct {
    m.step(now: T + t, prompt: p, enabled: enabled, reply: reply, owner: owner, appActive: active, talkOpen: talk)
}
var m = NavPauseMachine()
check(step(&m, 0, false, reply: .playing) == .none, "no direction: nothing")
check(step(&m, 0.25, true, reply: .playing) == .pause(owner: "bgvoice"), "a direction during a reply: pause at once")
check(m.holding, "holds its pause")
check(step(&m, 0.5, true, reply: .playing) == .none && m.holding, "owner not yet reported paused: wait (settle)")
check(step(&m, 0.75, true, reply: .paused) == .none, "direction still speaking: stay paused")
check(step(&m, 3.0, false, reply: .paused) == .none, "direction ended: the beat starts")
check(step(&m, 3.5, false, reply: .paused) == .none, "0.5 s: not yet")
check(step(&m, 3.75, true, reply: .paused) == .none, "a second direction in the beat: still paused")
check(step(&m, 4.0, false, reply: .paused) == .none, "clear again: the beat restarts")
check(step(&m, 4.8, false, reply: .paused) == .resume(owner: "bgvoice", heldMs: 4550, cap: false), "0.8 s clear: resume from the spot")
check(!m.holding, "hold gone")
check(step(&m, 5.0, false, reply: .playing) == .none, "playing again: nothing more")

// page and action owners
m = NavPauseMachine()
check(step(&m, 0, true, reply: .playing, owner: "page", active: true) == .pause(owner: "page"), "page in front: paused")
m = NavPauseMachine()
check(step(&m, 0, true, reply: .playing, owner: "action") == .pause(owner: "action"), "Action button reply: paused")

// MARK: his command wins
m = NavPauseMachine()
_ = step(&m, 0, true, reply: .playing)
check(m.otherCommand() == .drop(owner: "bgvoice", why: "command") && !m.holding, "his tap or button: the pause is his now")
check(step(&m, 2, false, reply: .paused) == .none, "no resume after his command")
check(m.otherCommand() == .none, "a command with no hold: nothing")
m = NavPauseMachine()
_ = step(&m, 0, true, reply: .playing)
_ = step(&m, 0.25, true, reply: .paused)
check(step(&m, 2, true, reply: .playing) == .drop(owner: "bgvoice", why: "resumed"), "he resumed it himself: hold dropped")
m = NavPauseMachine()
_ = step(&m, 0, true, reply: .playing)
check(step(&m, 2, true, reply: .none, owner: nil) == .drop(owner: "bgvoice", why: "ended"), "reply stopped: hold dropped")
m = NavPauseMachine()
_ = step(&m, 0, true, reply: .playing)
check(step(&m, 2, true, reply: .paused, owner: "page") == .drop(owner: "bgvoice", why: "owner"), "another owner: hold dropped")

// his own talking is never blocked
m = NavPauseMachine()
_ = step(&m, 0, true, reply: .playing)
_ = step(&m, 1, false, reply: .paused, talk: true)
check(step(&m, 1.8, false, reply: .paused, talk: true) == .drop(owner: "bgvoice", why: "talk"), "resume due while he talks: dropped, his talk decides")
m = NavPauseMachine()
check(step(&m, 0, true, reply: .playing, talk: true) == .skip(owner: "bgvoice", why: "talk"), "he is talking: no pause")

// MARK: the cap
m = NavPauseMachine()
_ = step(&m, 0, true, reply: .playing)
for i in 1..<80 { _ = step(&m, Double(i) * 0.25, true, reply: .paused) }
check(step(&m, 20, true, reply: .paused) == .resume(owner: "bgvoice", heldMs: 20000, cap: true), "20 s of other audio: resume anyway")
check(m.latched, "latched while that audio lasts")
check(step(&m, 20.25, true, reply: .playing) == .skip(owner: "bgvoice", why: "latched"), "still other audio: no new pause, skip logged")
check(step(&m, 30, true, reply: .playing) == .none, "a long stretch: still no pause")
check(step(&m, 31, false, reply: .playing) == .none && !m.latched, "other audio stopped: latch off")
check(step(&m, 32, true, reply: .playing) == .pause(owner: "bgvoice"), "the next direction pauses again")
m = NavPauseMachine()
_ = step(&m, 0, true, reply: .playing)
check(step(&m, 20, true, reply: .paused, talk: true) == .drop(owner: "bgvoice", why: "talk"), "cap while he talks: dropped, not resumed")

// MARK: left alone
m = NavPauseMachine()
check(step(&m, 0, true, reply: .playing, owner: "ptt") == .skip(owner: "ptt", why: "owner"), "Push to Talk reply: left alone (its pause would skip it)")
check(step(&m, 0.25, true, reply: .playing, owner: "ptt") == .none, "skip logged once per stretch")
_ = step(&m, 1, false, reply: .playing, owner: "ptt")
check(step(&m, 2, true, reply: .playing, owner: "ptt") == .skip(owner: "ptt", why: "owner"), "a new stretch logs again")
m = NavPauseMachine()
check(step(&m, 0, true, reply: .playing, owner: "page", active: false) == .skip(owner: "page", why: "page away"), "page away (may be frozen): left alone")
m = NavPauseMachine()
check(step(&m, 0, true, reply: .playing, enabled: false) == .skip(owner: "bgvoice", why: "off") && !m.holding, "setting off or not driving: no pause, skip logged")
check(step(&m, 0.25, true, reply: .paused) == .none, "a reply he paused: nothing")
m = NavPauseMachine()
check(step(&m, 0, true, reply: .paused) == .skip(owner: "bgvoice", why: "not playing"), "a reply not playing: skip logged")
m = NavPauseMachine()
check(step(&m, 0, true, reply: .playing, owner: nil) == .skip(owner: "", why: "no owner"), "no owner: skip logged")

// MARK: audio already playing when the reply starts (his music) is latched
m = NavPauseMachine()
m.pollStarted()
check(step(&m, 0, true, reply: .playing) == .skip(owner: "bgvoice", why: "latched: audio at start") && m.latched, "first reading with other audio: latched, skip logged")
check(step(&m, 0.25, true, reply: .playing) == .none && !m.holding, "music goes on: no pause, logged once")
check(step(&m, 30, true, reply: .playing) == .none, "a long stretch of music: still no pause")
check(step(&m, 31, false, reply: .playing) == .none && !m.latched, "music stopped: latch off")
check(step(&m, 32, true, reply: .playing) == .pause(owner: "bgvoice"), "then a direction pauses")
m = NavPauseMachine()
m.pollStarted()
check(step(&m, 0, false, reply: .playing) == .none && !m.latched, "first reading quiet: no latch")
check(step(&m, 0.25, true, reply: .playing) == .pause(owner: "bgvoice"), "other audio that starts during the reply: pause")
m = NavPauseMachine()
m.pollStarted()
_ = step(&m, 0, false, reply: .playing)
check(step(&m, 0.25, true, reply: .playing) == .pause(owner: "bgvoice"), "Dec 1 drive: Maps over silence (other audio and hint both true): pause")
_ = step(&m, 0.5, true, reply: .paused)
_ = step(&m, 3.5, false, reply: .paused)
check(step(&m, 4.3, false, reply: .paused) == .resume(owner: "bgvoice", heldMs: 4050, cap: false), "direction ended: resume from the spot")

print(fails == 0 ? "PASS (\(n) checks)" : "FAIL \(fails) of \(n)")
exit(fails == 0 ? 0 : 1)
SWIFT
swiftc -O -o "$TMP/test" "$TMP/NavPausePure.swift" "$TMP/NowPlayingPure.swift" "$TMP/SpeechOwnerPure.swift" "$TMP/main.swift" 2>&1 | grep -v "^$" || true
"$TMP/test"
