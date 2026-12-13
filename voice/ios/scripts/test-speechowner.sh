#!/bin/bash
# Unit test of the one speech owner (SpeechOwnerPure.swift), compiled alone for macOS: who may
# speak, at most once per device, a start he asked for stops the holder and waits for its
# silence, and (fuzzed) producers that obey the floor never sound together. The three phone
# reports of 2026-11-11 are replayed as cases.
#   ios/scripts/test-speechowner.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/SpeechOwnerPure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
func tok(_ v: SpeechVerdict) -> Int? {
    switch v { case .granted(let t): return t; case .afterStop(let t, _): return t; default: return nil }
}
func isWait(_ v: SpeechVerdict) -> Bool { if case .wait = v { return true }; return false }
func isDeny(_ v: SpeechVerdict) -> Bool { if case .deny = v { return true }; return false }
let S = "sid-1"
func reply(_ who: String, _ turn: String, sid: String = S) -> SpeechClaim { SpeechClaim(who: who, kind: .reply, sid: sid, turn: turn) }

// Report 2 (11:48 PM to 12:01 AM): the page, awake behind the lock screen, speaks the reply as it
// streams; the Action button's speaker asks for the same reply when the turn ends.
var a = SpeechArbiter()
var v = a.request(reply("page", "T1"), now: 0)
let p1 = tok(v)
check(p1 != nil && a.mayStart(p1!), "page asks first for its reply: granted, may start")
_ = a.sound("page", on: true, now: 0.1)
v = a.request(reply("action", "T1"), now: 20)
check(isDeny(v), "report 2: the Action button's speaker asks for the same reply: refused (spoken by page)")
check(a.holder == "page" && a.mayStart(p1!), "the page keeps the floor")
_ = a.sound("page", on: false, now: 25)
check(a.release(p1!), "the page releases at the end")
v = a.request(reply("action", "T1"), now: 30)
check(isDeny(v), "after the page finished: still refused (at most once per device)")
v = a.request(reply("bgvoice", "T1"), now: 30)
check(isDeny(v), "BgVoice too")
v = a.request(reply("ptt", "T1"), now: 30)
check(isDeny(v), "Push to Talk's speaker too")

// The other way round: the page was frozen; the native speaker said it; the page wakes.
a = SpeechArbiter()
v = a.request(reply("action", "T2"), now: 0)
let a2 = tok(v)!
check(a.mayStart(a2), "page frozen: the Action button's speaker gets the reply")
_ = a.sound("action", on: true, now: 0.2)
v = a.request(reply("page", "T2"), now: 5)
check(isDeny(v), "the page wakes and asks for the same reply: refused")
v = a.request(reply("page", "T3"), now: 5)
check(isWait(v), "the page asks for a newer reply while the native one speaks: it waits (no cut, no overlap)")
a.release(a2)
v = a.request(reply("page", "T3"), now: 6)
check(tok(v) != nil && a.mayStart(tok(v)!), "released: the page goes on")

// Report 1 (11:49:06 PM): Pause on the lock screen while the page spoke; the Action button's
// speaker started 0.6 s later. Now the paused page holds the floor: nothing else starts.
a = SpeechArbiter()
let p3 = tok(a.request(reply("page", "T4"), now: 0))!
_ = a.sound("page", on: true, now: 0)
a.report(p3, paused: true, now: 10)
_ = a.sound("page", on: false, now: 10)
v = a.request(reply("action", "T5"), now: 11)
check(isWait(v), "report 1: paused page holds the floor: another reply waits (\(v))")
v = a.request(reply("action", "T5"), now: 500)
check(isWait(v), "paused never goes stale: still waiting minutes later")
v = a.request(reply("action", "T4"), now: 500)
check(isDeny(v), "the paused reply itself: never by another speaker")
a.report(p3, paused: false, now: 501)
check(a.mayStart(p3), "Play: the same item goes on")

// Report 3 (11:58:11 PM): Previous on the lock screen restarted the page's reply; the native
// speaker joined 1.2 s later. Previous is the page's own next item; the native one is refused.
a = SpeechArbiter()
_ = tok(a.request(reply("page", "T6"), now: 0))!
v = a.request(SpeechClaim(who: "page", kind: .previous, sid: S, turn: "T6"), now: 20)
let p6 = tok(v)!
check(a.mayStart(p6) && a.holder == "page", "report 3: Previous on the page's reply: the page keeps the floor")
check(isDeny(a.request(reply("action", "T6"), now: 21)), "report 3: the native speaker asks for that reply: refused")

// Report 4 (2026-11-12 10:42, build 2611120258): a message from the lock screen (Action button,
// shortcut). The page, awake behind the lock screen, took the floor for the reply at 10:42:35
// and never made a sound; it released "idle" at 10:43:15. The reply was marked spoken by the
// page at the grant, so the native speaker would have been refused: nobody could say it.
// Now a reply counts as started only once its producer is heard.
a = SpeechArbiter()
let s1 = tok(a.request(reply("page", "39cd"), now: 0))!
check(a.mayStart(s1), "report 4: the page asks for the reply: granted")
check(isWait(a.request(reply("action", "39cd"), now: 2)), "report 4: before any sound, another speaker asking for it waits (not refused)")
a.release(s1)
v = a.request(reply("action", "39cd"), now: 40)
check(tok(v) != nil, "report 4: the page released without a sound: the native speaker may say it (\(v))")

// Rule 8, the same report with the app away: the page's VoiceCore player was started but never
// rendered; 4 s after its grant the page loses the floor, is refused that reply while away, and
// the shell's background voice says it once the page confirmed its silence. One voice throughout.
a = SpeechArbiter()
a.away = true
let w1 = tok(a.request(reply("page", "R8"), now: 0))!
_ = a.sound("page", on: true, now: 0.4, heard: false) // VoiceCore play() reported, nothing rendered
check(!a.silent(w1, now: 3.9), "rule 8: 3.9 s after the grant: not yet silent")
check(a.silent(w1, now: 4.0), "rule 8: a VoiceCore start that never renders is not heard: silent at 4 s")
let d1 = a.dropSilent(w1, now: 4.0)
check(d1?.token == w1 && a.holder == nil && !a.mayStart(w1), "rule 8: the silent page loses the floor")
_ = a.sound("page", on: false, now: 4.1)
check(isDeny(a.request(reply("page", "R8"), now: 4.2)), "rule 8: the page asking for that reply again while away: refused (silent here)")
let b8 = tok(a.request(reply("bgvoice", "R8"), now: 4.2))!
check(!a.mayStart(b8), "rule 8: BgVoice is granted the reply but waits for the page's silence")
check(a.confirm(w1) && a.mayStart(b8), "rule 8: the page confirmed: BgVoice may start")
_ = a.sound("bgvoice", on: true, now: 4.5, heard: false)
check(a.spokenBy(reply("x", "R8")) == nil, "rule 8: started, not yet rendered: not counted as said")
a.heard("bgvoice", now: 4.9)
check(a.spokenBy(reply("x", "R8")) == "bgvoice", "rule 8: rendered: said by BgVoice")
check(!a.silent(b8, now: 60) && a.dropSilent(b8, now: 60) == nil, "rule 8: heard: never dropped")
var nb = SpeechArbiter()
nb.away = true
let n8 = tok(nb.request(reply("bgvoice", "N8"), now: 0))!
check(!nb.silent(n8, now: 30), "rule 8: a native speaker still fetching or starting is not dropped (the page only)")
check(isDeny(a.request(reply("action", "R8"), now: 61)), "rule 8: the Action button's speaker may not say it again")
a.away = false
check(a.silentBy.isEmpty, "rule 8: back in front, the silent marks are cleared")

// Rule 8 never touches what he asked for, a paused reply, or the app in front (the wrapper only
// asks while away; silent() itself only looks at the grant).
a = SpeechArbiter()
a.away = true
let r8 = tok(a.request(SpeechClaim(who: "page", kind: .replay, sid: S, turn: "Q8"), now: 0))!
check(!a.silent(r8, now: 30), "rule 8: a replay he asked for is not dropped")
a.release(r8)
let p8 = tok(a.request(reply("page", "P8"), now: 0))!
a.report(p8, paused: true, now: 1)
check(!a.silent(p8, now: 30), "rule 8: a paused reply is not dropped")
a.report(p8, paused: false, now: 31)
_ = a.sound("page", on: true, now: 31.2) // an AVAudioPlayer or WebKit start: heard at once
check(!a.silent(p8, now: 60), "rule 8: heard (a player that is audible as it starts): never dropped")

// A start he asked for takes the floor, and waits for the old voice to be silent.
a = SpeechArbiter()
let b1 = tok(a.request(reply("bgvoice", "T7"), now: 0))!
_ = a.sound("bgvoice", on: true, now: 0)
v = a.request(SpeechClaim(who: "page", kind: .replay, sid: S, turn: "T7"), now: 3)
guard case .afterStop(let r1, let stop) = v else { fatalError("replay should take the floor") }
check(stop.token == b1 && stop.claim.who == "bgvoice", "replay he asked for: BgVoice is told to stop")
check(!a.mayStart(r1) && !a.mayStart(b1), "until BgVoice confirms: neither may sound")
check(a.confirm(b1) && a.mayStart(r1), "BgVoice confirmed silence: the replay may start")
check(a.holder == "page", "the page holds the floor")
let c1 = a.request(SpeechClaim(who: "cue", kind: .cue, sid: "", turn: ""), now: 4)
check(tok(c1) != nil && !a.mayStart(tok(c1)!), "a talk starts: the name cue waits for the page to stop")
_ = a.confirm(r1)
check(a.mayStart(tok(c1)!), "page silent: the name plays")

// A replay he asked for may say a reply again; an automatic one never does.
a = SpeechArbiter()
let x = tok(a.request(reply("action", "T8"), now: 0))!
a.release(x)
check(tok(a.request(SpeechClaim(who: "page", kind: .replay, sid: S, turn: "T8"), now: 1)) != nil, "he taps the bubble: said again")
a = SpeechArbiter()
let y = tok(a.request(SpeechClaim(who: "page", kind: .replay, sid: S, turn: "T9"), now: 0))!
a.release(y)
check(isDeny(a.request(reply("action", "T9"), now: 1)), "a reply he replayed counts as heard: the native one stays silent")

// The same producer moving on keeps the floor without a stop.
a = SpeechArbiter()
let q1 = tok(a.request(reply("page", "A"), now: 0))!
v = a.request(reply("page", "B"), now: 1)
if case .granted(let q2) = v { check(q2 != q1 && a.mayStart(q2) && !a.mayStart(q1), "page's queue to its next reply: new grant, the old one is void") } else { check(false, "page's next reply should be granted") }

// Stale holder: a page frozen or reloaded mid-reply (no sound, no word) can be taken over.
a = SpeechArbiter()
let f1 = tok(a.request(reply("page", "C"), now: 0))!
_ = a.sound("page", on: true, now: 0)
_ = a.sound("page", on: false, now: 2)
check(isWait(a.request(reply("action", "D"), now: 5)), "3 s after its last sound: still the page's")
v = a.request(reply("action", "D"), now: 11)
if case .afterStop(_, let st) = v { check(st.token == f1, "9 s silent, not paused: stale, the native reply takes over after the page confirms") } else { check(false, "stale page should be taken over (\(v))") }
a = SpeechArbiter()
let f2 = tok(a.request(reply("page", "E"), now: 0))!
_ = a.sound("page", on: true, now: 0)
check(isWait(a.request(reply("action", "F"), now: 60)), "still sounding a minute later: never stale")
_ = f2

// A reloaded page holds nothing.
a = SpeechArbiter()
_ = a.request(reply("page", "G"), now: 0)
check(a.reset("page") != nil && a.holder == nil, "page reset: the floor is free")

// Barge (a talk starts): everything stops, the next voice waits for the silence.
a = SpeechArbiter()
let g1 = tok(a.request(reply("page", "H"), now: 0))!
let rv = a.revokeAll()
check(rv?.token == g1 && a.holder == nil, "revoke: nobody holds the floor")
let g2 = tok(a.request(reply("action", "I"), now: 1))!
check(!a.mayStart(g2), "the next voice is granted but waits for the revoked one's silence")
_ = a.confirm(g1)
check(a.mayStart(g2), "silence confirmed: it may start")

// The page hands its reply to BgVoice on the way to the background, and gets it back.
a = SpeechArbiter()
_ = a.request(reply("page", "L"), now: 0)
_ = a.sound("page", on: true, now: 0)
check(a.handOver(from: "page", to: "bgvoice") != nil && a.holder == nil, "hand-over: the page's grant is dropped (it flushed)")
let h1 = tok(a.request(reply("bgvoice", "L"), now: 1))
check(h1 != nil && a.mayStart(h1!), "BgVoice finishes the page's reply (one speaker in two halves)")
check(isDeny(a.request(reply("action", "L"), now: 2)), "the Action button's speaker still may not say it")
a.release(h1!)
_ = a.handOver(from: "bgvoice", to: "page")
check(tok(a.request(reply("page", "L"), now: 3)) != nil, "back in front: the page says the rest")

// Invariant: two producers sounding at once is reported.
a = SpeechArbiter()
_ = a.request(reply("page", "J"), now: 0)
check(a.sound("page", on: true, now: 0) == nil, "one voice: no overlap")
let o = a.sound("action", on: true, now: 1)
check(o == SpeechOverlap(who: "action", with: ["page"], holder: "page"), "a second voice: overlap reported with the holder")
_ = a.sound("action", on: false, now: 1)
check(a.sound("page", on: true, now: 2) == nil, "the second gone: no overlap")

// At most once is per session and turn; replies of other sessions are separate.
a = SpeechArbiter()
let k1 = tok(a.request(reply("page", "K", sid: "s1"), now: 0))!
a.release(k1)
check(tok(a.request(reply("action", "K", sid: "s2"), now: 1)) != nil, "same turn id in another session: allowed")

// Memory is bounded.
a = SpeechArbiter()
for i in 0..<(SpeechArbiter.spokenMax + 50) {
    let t = tok(a.request(reply("page", "t\(i)"), now: Double(i)))!
    _ = a.sound("page", on: true, now: Double(i))
    _ = a.sound("page", on: false, now: Double(i))
    a.release(t)
}
check(a.spoken.count == SpeechArbiter.spokenMax, "spoken keys bounded (\(a.spoken.count))")

// Fuzz: producers that sound only with mayStart, stop when told, never sound together.
var rng = SystemRandomNumberGenerator()
let whos = ["page", "bgvoice", "action", "ptt", "cue"]
var overlaps = 0
var starts = 0
for _ in 0..<40 {
    a = SpeechArbiter()
    var playing: [String: Int] = [:] // who -> token while sounding
    var held: [String: Int] = [:]    // who -> token granted, not yet sounding
    var t = 0.0
    for _ in 0..<500 {
        t += Double.random(in: 0...3, using: &rng)
        let w = whos.randomElement(using: &rng)!
        switch Int.random(in: 0..<6, using: &rng) {
        case 0, 1: // ask
            let kinds: [SpeechKind] = [.reply, .reply, .reply, .replay, .previous, .resume, .cue]
            let c = SpeechClaim(who: w, kind: kinds.randomElement(using: &rng)!, sid: "s", turn: "t\(Int.random(in: 0..<8, using: &rng))")
            switch a.request(c, now: t) {
            case .granted(let k): held[w] = k
            case .afterStop(let k, let st):
                held[w] = k
                // the stopped producer goes silent, then confirms (the wrapper's stop handler)
                if playing[st.claim.who] != nil { playing[st.claim.who] = nil; _ = a.sound(st.claim.who, on: false, now: t) }
                held[st.claim.who] = nil
                _ = a.confirm(st.token)
            default: break
            }
        case 2, 3: // try to sound
            if let k = held[w], a.mayStart(k), playing[w] == nil {
                if a.sound(w, on: true, now: t) != nil { overlaps += 1 }
                playing[w] = k
                starts += 1
            }
        case 4: // finish
            if let k = playing[w] { playing[w] = nil; _ = a.sound(w, on: false, now: t); a.release(k); held[w] = nil }
        default: // revoke (a talk starts)
            if let g = a.revokeAll() {
                if playing[g.claim.who] != nil { playing[g.claim.who] = nil; _ = a.sound(g.claim.who, on: false, now: t) }
                held[g.claim.who] = nil
                _ = a.confirm(g.token)
            }
        }
        // a producer whose grant became void stops (its player checks mayStart before each clip)
        for (pw, k) in playing where a.current?.token != k { playing[pw] = nil; _ = a.sound(pw, on: false, now: t) }
        if playing.count > 1 { overlaps += 1 }
    }
}
check(overlaps == 0 && starts > 300, "fuzz: 20000 steps, \(starts) starts, \(overlaps) overlaps")

print(fails == 0 ? "PASS \(n) checks" : "FAIL \(fails) of \(n)")
exit(fails == 0 ? 0 : 1)
SWIFT
cd "$TMP"
swiftc -O -o speechowner SpeechOwnerPure.swift main.swift 2>&1 | grep -v "^$" || true
./speechowner

# Speech made on the phone (NativeSpeaker.swift, web/phonetts.js, 2026-11-12) is a clip source, not a
# producer: its clips sound only through the page's queue (asks the floor; the player refuses a clip
# without it, ENOTOWNER) or through BgVoice (asks the floor before each player start). These guards
# fail if either ever plays audio by itself, which would need its own place on the floor.
APP="$IOS/native/App/App"
WEB="$IOS/../web"
pf=0
guard() { if [ "$1" = 0 ]; then echo "ok   $2"; else echo "FAIL $2"; pf=1; fi; }
if [ -f "$APP/NativeSpeaker.swift" ]; then
    ! grep -nE "AVAudioPlayer|AVAudioEngine|AVAudioPlayerNode|AVSpeechSynthesizer|\.play\(" "$APP/NativeSpeaker.swift" >/dev/null; guard $? "phone speech: NativeSpeaker.swift has no player of its own"
    ! grep -nE "new Audio\(|\.play\(|AudioContext|speechSynthesis" "$WEB/phonetts.js" >/dev/null; guard $? "phone speech: phonetts.js has no player of its own"
    # Since 9ca7cac (a time budget per clip) the one phoneOrMac call sits in newClip's ask(), and
    # newClip is made only by ttsCached: the clip still reaches the page only through that cache.
    [ "$(grep -c "phoneOrMac(" "$WEB/app.js")" = 1 ] \
        && [ "$(grep -c "newClip(" "$WEB/app.js")" = 2 ] \
        && grep -q "} else e = newClip(key, text, opts);" "$WEB/app.js" \
        && awk '/^function newClip\(/{f=1} f&&/phoneOrMac\(/{hit=1} f&&/^}/{f=0} END{exit hit?0:1}' "$WEB/app.js" \
        && awk '/^function ttsCached\(/{f=1} f&&/newClip\(/{hit=1} f&&/^}/{f=0} END{exit hit?0:1}' "$WEB/app.js"
    guard $? "phone speech: the page's clips come only through ttsCached (the queue that asks the floor)"
    # Since offline-roundtrip (2026-11-13) bridgeTts() also asks NativeSpeaker.offlineClip when the
    # Mac is out of reach: still only a clip, played by BgVoice's own player (which checks the floor).
    # notePhonemes (2026-11-18) only keeps the Mac's phonemes of a sentence for a later clip: no sound.
    [ -z "$(grep -oE "NativeSpeaker\.[a-zA-Z]+\(" "$APP/BgVoice.swift" | grep -vE "^NativeSpeaker\.(backgroundClip|offlineClip|notePhonemes)\($")" ] \
        && grep -q "NativeSpeaker.backgroundClip" "$APP/BgVoice.swift"; guard $? "phone speech: BgVoice asks it only for a clip, in tts() (its player checks the floor)"
    [ -z "$(grep -lE "NativeSpeaker\.|AgentTTS" "$APP"/*.swift | grep -vE "/(NativeSpeaker|NativeSpeakerPure|BgVoice|FleetVoiceShell)\.swift$")" ]; guard $? "phone speech: no other native speaker uses it (ActionReply and Push to Talk replies stay on the Mac)"
fi
exit $pf
