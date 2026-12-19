#!/bin/bash
# Unit test of the always-on mic (OwnMicPure.swift, 2026-11-19), compiled alone for macOS with
# the one speech owner (SpeechOwnerPure.swift): the route per setting, ten mixed presses on the
# always-on mic with the page suspended, a release always closes the mic, a press while muted
# records nothing, an interruption and a route change mid-press, the always-on session's
# arming, loss, recovery, mute and unmute (StandbyPlan), the battery meter, the pre-roll, the
# trust rule (nothing kept outside a press), the fallback to Push to Talk, and a fuzz.
#   ios/scripts/test-ownmic.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/OwnMicPure.swift" "$IOS/native/App/App/SpeechOwnerPure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
typealias E = OwnMicPress.Effect
func closes(_ fx: [E]) -> [OwnMicPress.Outcome] { fx.compactMap { if case .close(let o) = $0 { return o }; return nil } }
func fails_(_ fx: [E]) -> Bool { fx.contains { if case .failCue = $0 { return true }; return false } }
func isStale(_ o: OwnMicPress.Outcome?) -> Bool { if case .stale = o { return true }; return false }

// MARK: route per setting
let alive = OwnMicWorld(coreInput: true, inputFresh: true, audioAlive: true, interrupted: false, pttJoined: true, busy: false)
let asleep = OwnMicWorld(coreInput: false, audioAlive: false, interrupted: false, pttJoined: true, busy: false)
let warmOut = OwnMicWorld(coreInput: false, audioAlive: true, interrupted: false, pttJoined: true, busy: false)
check(OwnMicRoute.choose(.ptt, alive) == .ptt && OwnMicRoute.choose(.ptt, asleep) == .ptt, "ptt: always Push to Talk, as before")
check(OutsideCapture.parse(nil) == .always && OutsideCapture.parse("x") == .always && OutsideCapture.parse("ptt") == .ptt
      && OutsideCapture.parse("hybrid") == .always && OutsideCapture.parse("own") == .always, "setting: missing, unknown or the prototype's own/hybrid is always (the default); ptt goes back")
check(StandbyInput.parse(nil) == .phone && StandbyInput.parse("headset") == .headset && StandbyInput.parse("x") == .phone, "always-on input: the phone's mic unless headset is chosen")
check(OwnMicRoute.choose(.always, alive) == .frames, "always-on mic live: its frames (no new mic start)")
var stale_ = alive; stale_.inputFresh = false
check(OwnMicRoute.choose(.always, stale_) == .ptt && OwnMicRoute.fallbackWhy(stale_) == "the always-on mic gives no frames", "running but no frames lately: Push to Talk (the fallback)")
check(OwnMicRoute.choose(.always, asleep) == .ptt && OwnMicRoute.fallbackWhy(asleep) == "the always-on mic is not running", "always-on mic dead (app killed, a call): Push to Talk at once")
check(OwnMicRoute.choose(.always, warmOut) == .ptt, "only output running: Push to Talk (Apple: no background recording activation)")
var front = asleep; front.appActive = true
check(OwnMicRoute.choose(.always, front) == .start, "app in front, no live input: it may start the mic itself")
var noPtt = asleep; noPtt.pttJoined = false
check(OwnMicRoute.choose(.always, noPtt) == .refuse("the microphone is off until you open the app"), "no live mic and no channel: refused (never a forbidden background start)")
var call = alive; call.interrupted = true
check(OwnMicRoute.choose(.always, call) == .ptt, "a call has the audio: Push to Talk takes it")
var busy = alive; busy.busy = true
check(OwnMicRoute.choose(.always, busy) == .ptt, "another recording open (a transmission): Push to Talk sorts it out (orphan rule)")
var busyNo = busy; busyNo.pttJoined = false
check(OwnMicRoute.choose(.always, busyNo) == .refuse("another recording is open"), "another recording open, no channel: refused")
check(OwnMicRoute.fallback(.always, pttJoined: true, released: false) && !OwnMicRoute.fallback(.ptt, pttJoined: true, released: false)
      && !OwnMicRoute.fallback(.always, pttJoined: true, released: true) && !OwnMicRoute.fallback(.always, pttJoined: false, released: false),
      "fallback to Push to Talk: always mode, joined, still held")

// MARK: one plain press (frames)
var m = OwnMicPress(mode: .always)
check(m.down(at: 0) == [.decide] && m.phase == .deciding && !m.micOpen, "down: decide first (VoiceCore's status), mic not open yet")
check(m.decided(.frames) == [.barge, .open(.frames)] && m.micOpen, "frames: every voice stops, then the mic opens")
check(m.opened(at: 40) == [.live] && m.phase == .live, "opened: the cue gate hears live (bloop, then the tone)")
m.frame(at: 100, sound: true)
check(m.tick(at: 1000, held: true) == [], "held and frames coming: nothing")
let r1 = m.release(at: 3000, drop: false)
check(r1 == [.stopTone, .close(.send)] && !m.micOpen, "release: the tone stops and the mic closes, sent")
check(m.tick(at: 4000, held: false) == [] && m.release(at: 4100, drop: false) == [], "after the release: no tick acts, a second up does nothing")

// MARK: muted: a press records nothing (MutedPress.records false), in both modes
check(MutedPress.records == false && MutedPress.refuses(muted: true) && !MutedPress.refuses(muted: false), "the one line: a press while muted is refused")
var mu = OwnMicPress(mode: .always)
let mfx = mu.down(at: 0, muted: true)
check(mfx == [.mutedHint, .failCue("muted")] && mu.phase == .closed && !mu.micOpen, "muted, always mode: the muted vibration and the nothing-happened thud, no decide, no mic")
check(mu.decided(.frames) == [] && mu.opened(at: 10) == [] && !mu.micOpen, "muted: a late decision or open does nothing")
check(mu.release(at: 900, drop: false) == [] && !mu.micOpen, "muted: its release does nothing")
var mp = OwnMicPress(mode: .ptt)
check(mp.down(at: 0, muted: true) == [.mutedHint, .failCue("muted")] && mp.phase == .closed, "muted, ptt mode: refused too (Push to Talk never begins)")
check(mp.down(at: 5000, muted: false) == [] && mp.phase == .idle, "unmuted, ptt mode: Push to Talk as before")
var mm2 = OwnMicPress(mode: .always)
_ = mm2.down(at: 0); _ = mm2.decided(.frames); _ = mm2.opened(at: 20); mm2.frame(at: 200, sound: true)
let mutedMid = mm2.muted()
check(closes(mutedMid) == [.stale("muted while recording")] && !mm2.micOpen, "muted mid-press: the mic closes now, what was said is kept unsent")

// MARK: ten mixed presses on the always-on mic, the page suspended: each release closes the mic
enum Kind { case framesShort, framesLong, frames2, framesCancel, quickTap, lostUp, routeKeep, deadToPTT, muted, refuse }
let kinds: [Kind] = [.framesShort, .frames2, .quickTap, .framesLong, .deadToPTT, .framesCancel, .lostUp, .routeKeep, .muted, .refuse]
var t = 10_000.0
var own = OwnMicPress(mode: .always)
var sent = 0, stale = 0, ptt = 0, refused = 0, discarded = 0
for (i, k) in kinds.enumerated() {
    var mm = own
    var fx = mm.down(at: t, muted: k == .muted)
    switch k {
    case .framesShort, .framesLong, .frames2, .routeKeep, .framesCancel, .lostUp:
        fx += mm.decided(.frames); fx += mm.opened(at: t + 30); mm.frame(at: t + 100, sound: true)
    case .deadToPTT:
        fx += mm.decided(.ptt) // the always-on mic was lost (a call earlier): Push to Talk
    case .quickTap, .muted:
        break // released while deciding / refused at the down
    case .refuse:
        fx += mm.decided(.refuse("a call or another app has the audio"))
    }
    let hold: Double = k == .framesLong ? 20_000 : k == .quickTap ? 80 : 1500
    if k == .routeKeep { check(mm.route(inputGone: false, hfp: false) == [] && mm.micOpen, "press \(i + 1): AirPods connected mid-press, an input stays: keeps recording") }
    var s = t + 1000
    while s < t + hold { mm.frame(at: s, sound: true); _ = mm.tick(at: s, held: true); s += 1000 }
    if k == .lostUp {
        let next = mm.down(at: t + hold + 500)
        check(closes(next) == [.stale("the mic was left open after a release")] && next.last == .decide, "press \(i + 1): its up was lost; the next press closes it unsent first")
        stale += 1
        _ = mm.release(at: t + hold + 600, drop: false)
        check(!mm.micOpen, "press \(i + 1): closed")
        own = mm
        t += hold + 5000
        continue
    }
    let rel = mm.release(at: t + hold, drop: k == .framesCancel)
    fx += rel
    check(!mm.micOpen, "press \(i + 1) (\(k)): the release closed the mic")
    for o in closes(fx) { switch o { case .send: sent += 1; case .discard: discarded += 1; case .stale: stale += 1 } }
    if fx.contains(.beginPTT) { ptt += 1; check(mm.phase == .idle, "press \(i + 1): Push to Talk had it; its release went there") }
    if k == .refuse || k == .quickTap || k == .muted { refused += 1; check(fails_(fx), "press \(i + 1) (\(k)): never silent, the refusal cue") }
    if k == .muted { check(fx.contains(.mutedHint) && !fx.contains(where: { if case .open = $0 { return true }; return false }), "press \(i + 1): muted, nothing opened") }
    own = mm
    t += hold + 5000
}
check(sent == 4 && ptt == 1 && discarded == 1 && stale == 1 && refused == 3, "ten presses: 4 sent, 1 to Push to Talk, 1 cancelled, 1 left open kept unsent, 3 refused (sent \(sent) ptt \(ptt) cancelled \(discarded) stale \(stale) refused \(refused))")

// MARK: interruption mid-press
var ip = OwnMicPress(mode: .always)
_ = ip.down(at: 0); _ = ip.decided(.frames); _ = ip.opened(at: 20); ip.frame(at: 300, sound: true)
let ifx = ip.interrupted()
check(closes(ifx) == [.stale("a call or Siri took the microphone")] && fails_(ifx) && !ip.micOpen,
      "a call mid-press: the mic closes now, the words so far kept unsent (Put back), the refusal cue")
check(ip.release(at: 5000, drop: false) == [] && !ip.micOpen, "his release after the call: nothing more")
var ipd = OwnMicPress(mode: .always)
_ = ipd.down(at: 0)
check(ipd.interrupted() == [.failCue("interrupted")] && ipd.phase == .closed, "a call while deciding: refused, nothing opened")

// MARK: route change mid-press
var rp = OwnMicPress(mode: .always)
_ = rp.down(at: 0); _ = rp.decided(.frames); _ = rp.opened(at: 20); rp.frame(at: 200, sound: true)
check(rp.route(inputGone: false, hfp: false) == [] && rp.micOpen, "AirPods out, phone mic takes over: keeps recording")
rp.frame(at: 900, sound: true)
let stall = rp.tick(at: 3000, held: true)
check(closes(stall) == [.stale("the microphone stopped")] && fails_(stall), "no frames for 2 s after the change (VoiceCore did not come back): closed unsent, refusal cue")
var rg = OwnMicPress(mode: .always)
_ = rg.down(at: 0); _ = rg.decided(.start); _ = rg.opened(at: 300)
let gone = rg.route(inputGone: true, hfp: false)
check(closes(gone) == [.stale("the microphone went away")] && !rg.micOpen, "the input went away: closed now, kept unsent")

// MARK: never left open (4524a2c rules)
var lo = OwnMicPress(mode: .always)
_ = lo.down(at: 0); _ = lo.decided(.frames); _ = lo.opened(at: 10); lo.frame(at: 50, sound: true)
lo.frame(at: 1000, sound: true)
check(lo.tick(at: 1000, held: false) == [] && lo.micOpen, "unheld 0 s: grace")
lo.frame(at: 2000, sound: true)
check(lo.tick(at: 2000, held: false) == [] && lo.micOpen, "unheld 1 s: grace")
lo.frame(at: 3000, sound: true)
check(closes(lo.tick(at: 3000, held: false)) == [.stale("the mic was left open")] && !lo.micOpen, "unheld 2 s: closed, kept unsent (never auto-sent)")
var cap = OwnMicPress(mode: .always)
_ = cap.down(at: 0); _ = cap.decided(.frames); _ = cap.opened(at: 10)
var tt = 1000.0
var capFx: [E] = []
while cap.micOpen && tt <= 1_801_000 { cap.frame(at: tt, sound: true); capFx = cap.tick(at: tt, held: true); tt += 1000 }
check(closes(capFx) == [.send] && tt - 1000 == 1_800_000, "held 30 minutes: closed at the cap, his words sent as a release would (was 5 minutes until 2026-12-10)")
var capU = OwnMicPress(mode: .always)
_ = capU.down(at: 0); _ = capU.decided(.frames); _ = capU.opened(at: 10); capU.frame(at: 1_799_500, sound: true)
check(closes(capU.tick(at: 1_800_000, held: nil)) == [.stale("the mic was left open")], "30 minutes, held not known: kept unsent")

// MARK: fallback to Push to Talk when capture cannot start
var fb = OwnMicPress(mode: .always)
_ = fb.down(at: 0); _ = fb.decided(.start)
check(fb.failed("session !rec", pttJoined: true) == [.beginPTT] && fb.phase == .handedToPTT && !fb.micOpen, "in front, the start throws: Push to Talk takes the press")
check(fb.release(at: 2000, drop: false) == [] && fb.phase == .idle, "its release is Push to Talk's (the caller ends the transmission)")
var fbz = OwnMicPress(mode: .always)
_ = fbz.down(at: 0); _ = fbz.decided(.start); _ = fbz.opened(at: 200)
check(fbz.tick(at: 1200, held: true, pttJoined: true) == [], "own engine, 1 s of zeros: wait")
let z = fbz.tick(at: 1700, held: true, pttJoined: true)
check(z == [.stopTone, .close(.discard), .beginPTT] && fbz.phase == .handedToPTT, "own engine, 1.5 s of digital zeros: dropped, Push to Talk takes the press")
var fbh = OwnMicPress(mode: .always)
_ = fbh.down(at: 0); _ = fbh.decided(.start, hfp: true); _ = fbh.opened(at: 200)
check(fbh.tick(at: 1700, held: true, pttJoined: true) == [] && fbh.micOpen, "AirPods (HFP): zeros in a quiet room are normal for 3 s")
var fo = OwnMicPress(mode: .always)
_ = fo.down(at: 0); _ = fo.decided(.start)
let ff = fo.failed("session !rec", pttJoined: false)
check(ff == [.failCue("session !rec")] && fo.phase == .closed, "the start throws and no channel: the refusal cue")
var fr = OwnMicPress(mode: .always)
_ = fr.down(at: 0); _ = fr.decided(.start); _ = fr.release(at: 50, drop: false)
check(fr.failed("late", pttJoined: true) == [], "released before the failure came: no fallback begins (no orphan transmission)")
var ff2 = OwnMicPress(mode: .always)
_ = ff2.down(at: 0); _ = ff2.decided(.frames); _ = ff2.opened(at: 10)
check(ff2.tick(at: 1700, held: true, pttJoined: true) == [] && ff2.micOpen, "frames path: no dead check (VoiceCore's own guard watches its mic)")

// MARK: quick tap and cancel
var q = OwnMicPress(mode: .always)
_ = q.down(at: 0)
check(q.release(at: 60, drop: false) == [.failCue("released before the microphone opened")] && !q.micOpen, "quick tap before the mic opened: the nothing-recorded cue, nothing open")
check(q.decided(.frames) == [] && !q.micOpen, "the late decision after that release opens nothing")
var c = OwnMicPress(mode: .always)
_ = c.down(at: 0); _ = c.decided(.frames); _ = c.opened(at: 10)
check(c.release(at: 900, drop: true) == [.stopTone, .close(.discard)], "Cancel: closed, nothing kept")

// MARK: a press over a reply paused at it (2026-11-19, locked: a single tap paused the reply, the
// barge at that same down stopped it for good, the next tap's Play went to another reply)
var ph = OwnMicPress(mode: .always)
check(ph.down(at: 0, replyHeld: true) == [.decide] && ph.replyHeld, "down over a paused reply: decide first, the reply is held")
check(ph.decided(.frames) == [.bargeKeepHeld, .open(.frames)], "the paused reply keeps the floor and its place; the rest gives way, then the mic opens")
_ = ph.opened(at: 20)
check(ph.release(at: 380, drop: true) == [.stopTone, .close(.discard)] && !ph.replyHeld, "the tap's dropped capture: the reply stays paused (the next Play goes on from there)")
var phs = OwnMicPress(mode: .always)
_ = phs.down(at: 0, replyHeld: true); _ = phs.decided(.start); _ = phs.opened(at: 200); phs.frame(at: 400, sound: true)
check(phs.release(at: 3000, drop: false) == [.awaitHeld, .stopTone, .close(.send)], "a hold's release that sends: the paused reply waits for the recording's fate, set up before the close")
var pht = OwnMicPress(mode: .always)
_ = pht.down(at: 0, replyHeld: true); _ = pht.decided(.frames); _ = pht.opened(at: 10)
check(pht.tick(at: OwnMicPress.maxOpenMs, held: true) == [.awaitHeld, .stopTone, .close(.send)], "held past the cap (sent): waits the same way")
var phl = OwnMicPress(mode: .always)
_ = phl.down(at: 0, replyHeld: true); _ = phl.decided(.frames); _ = phl.opened(at: 10)
check(!phl.interrupted().contains(.stopHeld) && !phl.interrupted().contains(.awaitHeld), "kept unsent (a call took the mic): the reply stays paused")
var phn = OwnMicPress(mode: .always)
_ = phn.down(at: 0, replyHeld: true); _ = phn.decided(.frames); _ = phn.release(at: 300, drop: true)
_ = phn.down(at: 1000)
check(phn.decided(.frames) == [.barge, .open(.frames)], "the next press with nothing paused barges as before")
var php = OwnMicPress(mode: .always)
_ = php.down(at: 0, replyHeld: true)
check(php.decided(.ptt) == [.beginPTT], "handed to Push to Talk: no barge here (its tap gate barges only a hold)")

// MARK: away, a hold over a reply that says nothing resumes it (2026-11-19)
// in the app an empty hold resumes it, 03ac9ab; away it was stopped for good at the release)
typealias HA = HeldTalkWait.Act
do {
    var w = HeldTalkWait(uid: "U1", at: 0)
    check(w.event(type: "end", uid: "U1", kept: false, now: 400) == .resume, "too short or no voice (the recording dropped): resumed")
    w = HeldTalkWait(uid: "U1", at: 0)
    check(w.event(type: "end", uid: "U1", kept: true, now: 300) == nil, "kept for sending: nothing yet")
    check(w.event(type: "failed", uid: "U1", op: "stt", reason: "empty", now: 1500) == .resume, "transcribed empty (he said nothing): resumed")
    w = HeldTalkWait(uid: "U1", at: 0)
    check(w.event(type: "discarded", uid: "U1", now: 1500) == .resume, "noise taken for words, thrown away: resumed")
    w = HeldTalkWait(uid: "U1", at: 0)
    check(w.event(type: "recording", uid: "U1", now: 300) == .wait && w.event(type: "offer", uid: "U1", now: 400) == .wait, "kept, on its way: wait")
    check(w.event(type: "sent", uid: "U1", now: 2000) == .stop, "his words went out: stopped for good")
    w = HeldTalkWait(uid: "U1", at: 0)
    check(w.event(type: "failed", uid: "U1", op: "send", reason: "http-500", now: 2000) == .stop, "a send that failed for good (he said something): stopped")
    w = HeldTalkWait(uid: "U1", at: 0)
    check(w.event(type: "stale", uid: "U1", now: 2000) == .keep, "kept for him to look at: stays paused")
    w = HeldTalkWait(uid: "U1", at: 0)
    check(w.event(type: "sent", uid: "U2", now: 2000) == nil && w.event(type: "end", uid: "U9", kept: false, now: 2100) == nil, "another recording's events: nothing")
    check(w.event(type: "state", uid: nil, now: 2200) == nil && w.event(type: "begin", uid: "U3", now: 2300) == nil, "a state report or another press's begin: nothing")
    var nu = HeldTalkWait(uid: nil, at: 0)
    check(nu.event(type: "end", uid: "U5", kept: true, now: 300) == nil && nu.uid == "U5", "the recording not known at the close: learnt from its first event")
    check(nu.event(type: "sent", uid: "U6", now: 900) == nil && nu.event(type: "sent", uid: "U5", now: 1000) == .stop, "then only its own events count")
    var nf = HeldTalkWait(uid: nil, at: 0)
    check(nf.event(type: "failed", uid: nil, op: "capture", reason: "x", now: 100) == .resume, "nothing was recorded at all: resumed")
    var old = HeldTalkWait(uid: "U1", at: 0)
    check(old.event(type: "failed", uid: "U1", op: "stt", reason: "empty", now: HeldTalkWait.maxMs + 1) == .keep, "an outcome after 3 minutes: stays paused, never a late resume")
    check(HeldTalkWait(uid: "", at: 0).uid == nil, "an empty uid is no uid")
    // Rule G (2026-11-19): a reply he had paused himself before the hold keeps its place.
    var own = HeldTalkWait(uid: "U1", at: 0, resumes: false)
    check(own.event(type: "end", uid: "U1", kept: false, now: 10) == .keep, "his own pause, the hold said nothing: kept paused where it is, never resumed")
    own = HeldTalkWait(uid: "U1", at: 0, resumes: false)
    check(own.event(type: "discarded", uid: "U1", now: 10) == .keep, "his own pause, the hold cancelled (or taken back by two taps): kept paused")
    own = HeldTalkWait(uid: "U1", at: 0, resumes: false)
    check(own.event(type: "recording", uid: "U1", now: 10) == .wait && own.event(type: "sent", uid: "U1", now: 20) == .stop, "his own pause, a message sent: it stops")
    var nown = HeldTalkWait(uid: nil, at: 0, resumes: false)
    check(nown.event(type: "end", uid: "P9", kept: true, now: 5) == nil && nown.uid == "P9" && nown.event(type: "sent", uid: "P9", now: 9) == .stop,
          "Push to Talk's recording (no uid at the release): adopted at its end, a send stops it (ButtonLink followHeld)")
}
// The press sequence: a tap keeps it paused (dropped, no wait); a hold that sends waits.
var hw = OwnMicPress(mode: .always)
_ = hw.down(at: 0, replyHeld: true); _ = hw.decided(.frames); _ = hw.opened(at: 20); hw.frame(at: 500, sound: false)
let hwr = hw.release(at: 1800, drop: false)
check(hwr.first == .awaitHeld && !hwr.contains(.stopHeld), "a hold over the held reply that went silent: wait for the verdict, never stopped at the release")
var ht = OwnMicPress(mode: .always)
_ = ht.down(at: 0, replyHeld: true); _ = ht.decided(.frames); _ = ht.opened(at: 20)
check(!ht.release(at: 250, drop: true).contains(.awaitHeld), "a single tap's release: no wait (it stays paused, the next tap resumes it)")
var hn = OwnMicPress(mode: .always)
_ = hn.down(at: 0); _ = hn.decided(.frames); _ = hn.opened(at: 20)
check(!hn.release(at: 2000, drop: false).contains(.awaitHeld), "nothing was held: nothing waits (the barge stopped it, as before)")

// MARK: press while a reply speaks (one owner of speech)
var arb = SpeechArbiter()
let claim = SpeechClaim(who: "ptt", kind: .reply, sid: "S", turn: "T1")
guard case .granted(let tok) = arb.request(claim, now: 0) else { fatalError("grant") }
_ = arb.sound("ptt", on: true, now: 0.1)
var sp = OwnMicPress(mode: .always)
_ = sp.down(at: 1000)
let dfx = sp.decided(.frames)
check(dfx.first == .barge, "a press while the reply speaks: the barge comes before the mic opens")
let revoked = arb.revokeAll() // the shell's VoiceBarge.now: SpeechOwner.revokeAll
check(revoked?.token == tok && !arb.mayStart(tok), "the reply loses the floor at the press")
_ = arb.sound("ptt", on: false, now: 1.1)
_ = sp.opened(at: 1050)
check(!sp.maySpeak, "mic open: no automatic reply may start (SpeechOwner answers wait)")
let next = SpeechClaim(who: "bgvoice", kind: .reply, sid: "S", turn: "T2")
// The shell asks SpeechOwner only when maySpeak; while the mic is open it answers wait itself.
_ = sp.release(at: 3000, drop: false)
check(sp.maySpeak, "released: replies may speak again")
if case .granted = arb.request(next, now: 3.1) { check(true, "the next reply gets the floor after the release") } else { check(false, "the next reply gets the floor after the release") }

// MARK: the always-on session (StandbyPlan)
var sb = StandbyPlan()
check(!sb.want && sb.ringMs == 0 && sb.phase == .off("not opened yet") && sb.fallback, "launched (a Bluetooth relaunch, a reboot): not armed, nothing starts, Push to Talk")
check(sb.on(.background) == .none && !sb.want, "in the background before ever opened: still nothing")
check(sb.on(.foreground) == .start && sb.want && sb.ringMs == 2000 && sb.phase == .starting, "opened: armed, the mic starts, the 2.0 s ring on")
check(sb.on(.live) == .none && sb.phase == .live && !sb.fallback, "frames arrive: live, presses take it")
check(sb.on(.background) == .none && sb.phase == .live, "to the background: it keeps running (never stopped by the hand-off)")
// interruption and recovery
check(sb.on(.interruptionBegan) == .none && sb.phase == .paused("a call, Siri or another app has the microphone") && sb.fallback && sb.interruptions == 1,
      "a call: paused, Push to Talk meanwhile")
check(sb.on(.interruptionEnded(shouldResume: true)) == .start, "the call ends with shouldResume, app away: one start attempt (a mixable session may try)")
check(sb.on(.lost("iOS refused the restart")) == .none && sb.phase == .paused("iOS refused the restart; it starts again when you open the app"),
      "refused in the background: paused until the app is opened, said in plain words")
check(sb.on(.foreground) == .start && sb.phase == .starting, "opened again: re-armed at once")
check(sb.on(.live) == .none && sb.recoveries >= 1 && sb.phase == .live, "back: live, the recovery counted (\(sb.recoveries))")
_ = sb.on(.background)
_ = sb.on(.interruptionBegan)
check(sb.on(.interruptionEnded(shouldResume: false)) == .none && sb.phase == .paused("a call or Siri took the microphone; it starts again when you open the app"),
      "a call ends without shouldResume in the background: waits for the app")
_ = sb.on(.foreground); _ = sb.on(.live)
// route changes and loss of input
check(sb.on(.lost("the input went away")) == .none && sb.phase == .paused("the input went away") && sb.fallback, "in front, the input lost (a route change with no mic): paused, said")
check(sb.on(.live) == .none && sb.phase == .live, "VoiceCore restarted it after the route change: live again")
// typing releases the mic to the keyboard
check(sb.on(.lost("typing")) == .none && sb.on(.typing(true)) == .none && sb.phase == .paused("the keyboard has the microphone"), "typing: the keyboard's dictation has the mic")
check(sb.on(.typing(false)) == .start, "typing over, in front: the always-on mic again")
_ = sb.on(.live)
// mute closes it, unmute restores
check(sb.on(.muted(true)) == .stop && !sb.want && sb.ringMs == 0 && sb.phase == .off("muted") && sb.fallback, "mute: the mic stops, the ring is dropped (0 ms kept), off while muted")
check(sb.on(.foreground) == .none && !sb.want, "muted and opened again: stays off")
check(sb.on(.muted(false)) == .start && sb.want && sb.ringMs == 2000, "unmute in front: started again")
_ = sb.on(.live)
_ = sb.on(.background)
check(sb.on(.muted(true)) == .stop, "mute in the background: stopped")
check(sb.on(.muted(false)) == .none && sb.phase == .paused("it starts when you open the app"),
      "unmute in the background: iOS forbids the start there; re-armed at the next foreground, and the text says so")
// A store copy without "Listen with the app closed" (StoreRules.micForegroundOnly, store gaps 2026-12-19)
var sbf = StandbyPlan(foregroundOnly: true)
check(sbf.on(.foreground) == .start && sbf.want, "store, background listening off: opened, the mic starts in front")
_ = sbf.on(.live)
check(sbf.on(.background) == .stop && !sbf.want && sbf.ringMs == 0 && sbf.phase == .off("app closed") && sbf.text == "Off while the app is closed",
      "store, background listening off: to the background, the mic stops and the ring is dropped")
check(sbf.on(.interruptionEnded(shouldResume: true)) == .none && !sbf.want, "store, off: a call ending in the background does not start it")
check(sbf.on(.muted(false)) == .none && !sbf.want, "store, off: unmute in the background does not start it")
check(sbf.on(.foreground) == .start && sbf.want, "store, off: back in front, the mic starts again")
_ = sbf.on(.live)
check(sbf.on(.foregroundOnly(false)) == .none && sbf.want, "store: background listening turned on in front: keeps running")
check(sbf.on(.background) == .none && sbf.phase == .live, "store, on: to the background, it keeps running")
check(sbf.on(.foregroundOnly(true)) == .stop && sbf.phase == .off("app closed"), "store: turned off while away: stopped at once")
check(StandbyPlan().foregroundOnly == false, "his copy: never foreground only")
check(sb.on(.foreground) == .start, "next foreground: started")
_ = sb.on(.live)
// the setting
check(sb.on(.mode(.ptt)) == .stop && sb.phase == .off("push to talk") && sb.ringMs == 0, "setting ptt: stopped, nothing kept, Push to Talk as before")
check(sb.on(.mode(.always)) == .start, "back to always in front: started")
_ = sb.on(.live)
check(sb.on(.permission(false)) == .stop && sb.phase == .off("no microphone permission"), "permission revoked: off")
check(sb.text == "Off: the app has no microphone permission", "plain words for Settings")
var sb2 = StandbyPlan(mode: .always); _ = sb2.on(.foreground); _ = sb2.on(.live)
check(sb2.text == "On: your button records at once outside the app", "live: plain words")
// hands-free and wake word are the page's: the plan never asks for the page's capture
var sb3 = StandbyPlan(); _ = sb3.on(.foreground); _ = sb3.on(.live)
for e: StandbyPlan.Event in [.background, .foreground, .interruptionBegan, .interruptionEnded(shouldResume: true), .typing(true), .typing(false)] {
    let a = sb3.on(e)
    if a != .none && a != .start && a != .stop { check(false, "unknown action") }
}
check(true, "the plan's only actions are start, stop and none: it never turns on wake word or hands-free, and sends nothing")

// MARK: battery and uptime (StandbyMeter)
var me = StandbyMeter()
let H = 3_600_000.0
me.sample(.init(t: 0, level: 0.90, onBattery: true, live: true))
me.sample(.init(t: H, level: 0.86, onBattery: true, live: true))      // 4 % in an hour, live
me.sample(.init(t: 2 * H, level: 0.84, onBattery: true, live: false)) // 2 % in an hour, live (the state at the start counts)
me.sample(.init(t: 3 * H, level: 0.83, onBattery: true, live: false)) // 1 % in an hour, idle
me.sample(.init(t: 4 * H, level: 0.95, onBattery: false, live: true)) // charging: not counted
me.sample(.init(t: 5 * H, level: 0.95, onBattery: true, live: true))  // started on charge: not counted
let rep = me.report(now: 5 * H)
check(rep["liveBatteryMin"] as? Int == 120 && rep["idleBatteryMin"] as? Int == 60 && rep["liveMin"] as? Int == 180, "meter: 2 h live on battery, 1 h idle on battery, the charger hour left out of the battery figures (3 h live in all) (\(rep))")
check(rep["livePctPerHour"] as? Double == 3.0 && rep["idlePctPerHour"] as? Double == 1.0 && rep["liveDropPct"] as? Double == 6.0, "meter: 3 %/h live against 1 %/h idle")
check(StandbyMeter.perHour(0.01, 300_000) == -1, "meter: under 10 minutes of data says -1, not a guess")

// MARK: pre-roll: what a press starts with
let ring = (0..<63).map { RingFrame(seq: 100 + $0, t: 1_000_000 + Double($0) * 32, n: 512) } // 2.0 s of 32 ms frames
let down = 1_000_000 + 62 * 32.0 - 300 // the down, 0.3 s before the newest frame (the press's queue hop)
let pick = PreRoll.pick(ring, fromT: down - StandbyPlan.preRollMs)
let pickedMs = Double(pick.frames.count) * 32
check(pickedMs >= 750 && pickedMs <= 850 && pick.frames.first!.t >= down - 500 && pick.last == 162,
      "pre-roll: 0.5 s before the down plus the 0.3 s to the press (\(Int(pickedMs)) ms), in order, ending at the newest frame")
check(!PreRoll.takesLive(seq: 162, after: pick.last) && PreRoll.takesLive(seq: 163, after: pick.last), "live frames after the replay: nothing doubled, nothing skipped")
check(PreRoll.pick(ring, fromT: 9_999_999).last == -1 && PreRoll.takesLive(seq: 1, after: -1), "nothing in the ring after fromT: live frames from the start")
let ringBytes = StandbyPlan.ringMs * 16 * 2
check(ringBytes == 64_000, "the ring: 2.0 s of 16 kHz 16-bit mono = 64000 bytes in RAM, nothing on disk")

// MARK: nothing captured is kept outside a press (the trust rule)
// The ring is the only thing held without a press; it is dropped when muted or set to ptt, and a
// press is the only reader (PreRoll.pick, into the press's own file).
var tr = StandbyPlan(); _ = tr.on(.foreground); _ = tr.on(.live)
check(tr.ringMs == 2000, "always-on: 2.0 s in RAM, overwritten continuously")
_ = tr.on(.muted(true))
check(tr.ringMs == 0, "muted: 0 ms held")
_ = tr.on(.muted(false)); _ = tr.on(.mode(.ptt))
check(tr.ringMs == 0, "Push to Talk setting: 0 ms held")

// MARK: fuzz: random event orders against the invariants
var seed: UInt64 = 0x5eed
func rnd(_ k: Int) -> Int { seed = seed &* 6364136223846793005 &+ 1442695040888963407; return Int((seed >> 33) % UInt64(k)) }
var bad = 0
var runs = 0
for _ in 0..<3000 {
    runs += 1
    var f = OwnMicPress(mode: rnd(2) == 0 ? .always : .ptt)
    var now = 0.0
    var held = false
    var opened = false
    for _ in 0..<40 {
        now += Double(rnd(3000))
        var fx: [E] = []
        let ev = rnd(9)
        switch ev {
        case 0: fx = f.down(at: now, muted: rnd(6) == 0, replyHeld: rnd(2) == 0); held = true
        case 1: fx = f.decided([.frames, .start, .ptt, .refuse("x")][rnd(4)], hfp: rnd(2) == 0)
        case 2: fx = f.opened(at: now)
        case 3: fx = f.failed("x", pttJoined: rnd(2) == 0)
        case 4: f.frame(at: now, sound: rnd(3) > 0)
        case 5: fx = f.release(at: now, drop: rnd(4) == 0); held = false
                if f.micOpen { bad += 1; print("FAIL fuzz: open after a release") }
        case 6: fx = f.tick(at: now, held: held ? true : (rnd(3) == 0 ? nil : false), pttJoined: rnd(2) == 0)
        case 7: fx = rnd(4) == 0 ? f.muted() : f.interrupted()
        default: fx = f.route(inputGone: rnd(4) == 0, hfp: rnd(2) == 0)
        }
        // A close always stops the tone first; at most one close per event; open only through .open.
        let cs = fx.indices.filter { if case .close = fx[$0] { return true }; return false }
        if cs.count > 1 { bad += 1; print("FAIL fuzz: two closes in one event \(fx)") }
        if let ci = cs.first, ci == 0 || fx[ci - 1] != .stopTone { bad += 1; print("FAIL fuzz: close without stopTone \(fx)") }
        if fx.contains(where: { if case .open = $0 { return true }; return false }) { opened = true }
        if f.micOpen && f.released { bad += 1; print("FAIL fuzz: mic open with the button released") }
        if f.maySpeak == f.micOpen { bad += 1; print("FAIL fuzz: maySpeak must be !micOpen") }
        if f.micOpen && !opened { bad += 1; print("FAIL fuzz: open without an open effect") }
        if ev == 6, f.micOpen, now - f.pressAt >= OwnMicPress.maxOpenMs { bad += 1; print("FAIL fuzz: open at a tick past the cap") }
        // A paused reply is never stopped by the press itself; a send waits for its fate, once,
        // set up right before that send's close.
        if fx.contains(.stopHeld) { bad += 1; print("FAIL fuzz: stopHeld from the press \(fx)") }
        let aw = fx.indices.filter { fx[$0] == .awaitHeld }
        if aw.count > 1 || (aw.first.map { i in !(i + 2 < fx.count && fx[i + 1] == .stopTone && fx[i + 2] == .close(.send)) } ?? false) { bad += 1; print("FAIL fuzz: awaitHeld not before a send's close \(fx)") }
        if fx.contains(.barge) && fx.contains(.bargeKeepHeld) { bad += 1; print("FAIL fuzz: two barges \(fx)") }
    }
}
check(bad == 0, "fuzz: \(runs) random runs of 40 events: release always closes, one close per event after the tone stops, maySpeak = !micOpen")

print(fails == 0 ? "PASS (\(n) checks)" : "FAIL \(fails) of \(n)")
exit(fails == 0 ? 0 : 1)
SWIFT
swiftc -O -o "$TMP/test" "$TMP/OwnMicPure.swift" "$TMP/SpeechOwnerPure.swift" "$TMP/main.swift" 2>&1 | grep -v "^$" || true
"$TMP/test"
