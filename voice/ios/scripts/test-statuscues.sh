#!/bin/bash
# Unit test of a message's status sounds away from the page (ActionTalkPure.swift: StatusMeaning,
# StatusPlan, StatusLedger; played by ActionTalk.swift StatusCues), compiled on its own with a test
# main (macOS). The rules must be the page's (app.js onDelivered, onFailed, the quiet done cue,
# sendText's shh, send_retry; sendcues.js; statesound.js), and each sound plays once per message.
#   ios/scripts/test-statuscues.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
{
    cat "$IOS/native/App/App/ActionTalkPure.swift"
    cat <<'SWIFT'
var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }

// 1. The files: the page's own cue for each meaning (the in-app sound, ios/www/cues).
let want: [StatusMeaning: String] = [.sending: "sending", .shh: "shh", .retry: "send_retry", .delivered: "received", .failed: "send_failed", .done: "typed"]
for m in StatusMeaning.allCases { check(m.file == want[m], "\(m.rawValue) plays \(want[m] ?? "?").wav, the page's cue for it") }
check(Set(StatusMeaning.allCases.map(\.file)).count == StatusMeaning.allCases.count, "one file per meaning")
for m in StatusMeaning.allCases { check(StatusMeaning.of(file: m.file) == m, "the page's cue name \(m.file) maps back to \(m.rawValue)") }
check(StatusMeaning.of(file: "btn_press") == nil && StatusMeaning.of(file: "alert") == nil, "other cues are not status cues")

// 2. Switches, as the page in front: wait sounds off silences the ticks, shh, retry and delivered
// (cues.chime without force) but not failed or done (force); talk-back muted silences the ticks,
// the retry, failed and done, but not delivered or shh (the page plays those muted too).
func a(_ m: StatusMeaning, wait: Bool, muted: Bool, busy: Bool = false) -> Bool { m.allowed(waitOn: wait, muted: muted, busy: busy) }
for m in StatusMeaning.allCases { check(a(m, wait: true, muted: false), "\(m.rawValue): plays with everything on") }
check(!a(.sending, wait: false, muted: false) && !a(.shh, wait: false, muted: false) && !a(.retry, wait: false, muted: false) && !a(.delivered, wait: false, muted: false),
      "wait sounds off: no ticks, shh, retry or delivered")
check(a(.failed, wait: false, muted: false) && a(.done, wait: false, muted: false), "wait sounds off: failed and done still play (force)")
check(!a(.sending, wait: true, muted: true) && !a(.retry, wait: true, muted: true) && !a(.failed, wait: true, muted: true) && !a(.done, wait: true, muted: true),
      "muted: no ticks, retry, failed or done")
check(a(.delivered, wait: true, muted: true) && a(.shh, wait: true, muted: true), "muted: delivered and shh still play (as in the app)")
check(!a(.sending, wait: true, muted: false, busy: true) && !a(.retry, wait: true, muted: false, busy: true), "recording or speech: no tick, no retry stumble")
check(a(.delivered, wait: true, muted: false, busy: true) && a(.failed, wait: true, muted: false, busy: true), "one-shots play over a loop or speech (the page's one-shots are not arbitrated)")

// 3. Who plays what: the Action button keeps its own ticks and thinking; BgVoice its thinking; a
// confirm-only send has no ticks and no thinking.
check(StatusPlan.ticks(source: "ble", quiet: false) && StatusPlan.ticks(source: "system", quiet: false), "Bluetooth and lock screen sends: ticks here")
check(!StatusPlan.ticks(source: "action", quiet: false), "the Action button's ticks are its own (ActionSounds)")
check(!StatusPlan.ticks(source: "ble", quiet: true), "a confirm-only send: no ticks (its shh)")
check(StatusPlan.thinks(source: "ble", quiet: false, bgvoice: false), "thinking pad here after delivered")
check(!StatusPlan.thinks(source: "ble", quiet: false, bgvoice: true), "BgVoice armed: its thinking sound, not a second one")
check(!StatusPlan.thinks(source: "ble", quiet: true, bgvoice: false) && !StatusPlan.thinks(source: "action", quiet: false, bgvoice: false), "quiet or the Action button: no pad here")
check(StatusPlan.thinkingAllowed(waitOn: true, muted: false) && !StatusPlan.thinkingAllowed(waitOn: false, muted: false) && !StatusPlan.thinkingAllowed(waitOn: true, muted: true),
      "the pad follows wait sounds and mute (statesound.js)")

// 4. The page's tick schedule (sendcues.js SEND_SCHEDULE): 0.4 s, 4.9 s, then every 8 s, none after 2 min.
var ticks: [Double] = []
var i = 0
while let t = StatusPlan.tickAt(i) { ticks.append(t); i += 1 }
check(Array(ticks.prefix(3)) == [0.4, 4.9, 12.9], "first ticks at 0.4, 4.9, 12.9 s (\(ticks.prefix(3)))")
check(ticks.last! < 120 && ticks.last! + 8 >= 120 && StatusPlan.tickAt(i) == nil, "last tick before the 2 min cap (\(ticks.last!) s), then none")
check(zip(ticks.dropFirst(2), ticks.dropFirst(1)).allSatisfy { abs($0 - $1 - 8) < 1e-9 }, "every 8 s after the second")
check(StatusPlan.firstTickWaitS == 5 && StatusPlan.thinkCapS == 180 && StatusPlan.tickCapS == 120, "the page's 5 s, 3 min and 2 min marks")

// 5. The bridge's delivery states (delivery.py).
check(StatusPlan.outcome("queued") == .pending && StatusPlan.outcome("typing") == .pending, "queued and typing: on its way")
check(StatusPlan.outcome("delivered") == .delivered && StatusPlan.outcome("failed") == .failed, "delivered, failed")
check(StatusPlan.outcome(nil) == nil && StatusPlan.outcome("unknown") == nil, "no state (an older bridge) or unknown: not a delivery state")

// 6. Never an activation of our own: a sound only on an output already live.
check(!StatusPlan.canSound(engine: false, pttSession: false, actionSession: false), "nothing live: no sound (it would stop his music)")
check(StatusPlan.canSound(engine: true, pttSession: false, actionSession: false) && StatusPlan.canSound(engine: false, pttSession: true, actionSession: false)
      && StatusPlan.canSound(engine: false, pttSession: false, actionSession: true), "VoiceCore's engine, Push to Talk's session or the Action button's: sound")

// 6b. The delivery poll: 1 s for the ticks' 2 min; after that only while the always-on mic keeps
// the app running (every 5 s, up to 30 min); never forever.
check(StatusPlan.pollEvery(ageS: 0, appKeptAlive: false) == 1 && StatusPlan.pollEvery(ageS: 119, appKeptAlive: false) == 1, "first 2 min: every 1 s")
check(StatusPlan.pollEvery(ageS: 121, appKeptAlive: false) == nil, "after 2 min with no always-on mic: no more polling (the app may be suspended)")
check(StatusPlan.pollEvery(ageS: 121, appKeptAlive: true) == 5 && StatusPlan.pollEvery(ageS: 1799, appKeptAlive: true) == 5, "always-on mic live: every 5 s after 2 min")
check(StatusPlan.pollEvery(ageS: 1800, appKeptAlive: true) == nil, "never past 30 min")

// 7. Once per message across the page and the app.
var l = StatusLedger()
check(l.first(.delivered, key: "u1", now: 0), "first delivered for u1 plays")
check(!l.first(.delivered, key: "u1", now: 1), "the page's own delivered for u1 (handed over) does not play twice")
check(l.first(.failed, key: "u1", now: 2) && l.first(.delivered, key: "u2", now: 2), "another meaning, another message: play")
check(l.cued("u1") == ["received", "send_failed"] && l.cued("u2") == ["received"] && l.cued("u3").isEmpty, "cued lists the page's cue names per message (\(l.cued("u1")))")
check(l.first(.done, key: "turn:T1", now: 3) && l.cued("turn:T1") == ["typed"] && !l.first(.done, key: "turn:T1", now: 4), "done keyed by turn, once")
check(l.first(.delivered, key: "u1", now: StatusLedger.keepS + 10), "remembered for 30 min, then forgotten")
var big = StatusLedger()
for k in 0..<(StatusLedger.maxN + 50) { _ = big.first(.delivered, key: "k\(k)", now: Double(k)) }
check(big.played.count <= StatusLedger.maxN && big.cued("k0").isEmpty && big.cued("k\(StatusLedger.maxN + 49)") == ["received"], "at most \(StatusLedger.maxN) kept, the oldest go first")

print(fails == 0 ? "PASS \(n) checks" : "FAIL \(fails) of \(n)")
exit(fails == 0 ? 0 : 1)
SWIFT
} > "$TMP/main.swift"
xcrun swiftc -O -o "$TMP/t" "$TMP/main.swift"
"$TMP/t"
