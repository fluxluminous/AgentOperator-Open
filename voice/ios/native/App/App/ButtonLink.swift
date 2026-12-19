// ButtonLink.swift: the owner's Bluetooth talk button (the Pryme BT-PTT-Z-SMART first) in the app.
// The logic is in ButtonLinkCore.swift (unit tested on a Mac, ios/scripts/test-buttonlink.sh)
// and ButtonLinkPure.swift (profiles, decoder, learning). This file adds:
//  - the host: what a button does here. Talk holds go to the page's own hold path whenever the
//    app is in front and the page listens; otherwise (locked, background, page frozen) to Apple
//    Push to Talk (PushToTalkLink). Stop speaking and Cancel also work with the page frozen.
//  - the failure cue: two vibrations (and a haptic in front) when a press cannot record, so a
//    pocket press never fails silently.
//  - the plugin Capacitor.Plugins.ButtonLink for the page (buttonmap.js, buttonlab.js).
//  - multi-press (PressGrammar): n presses select pinned agent n - 1 as the button's target. The
//    page sends its ordered pins (setPins); a selection is the app's active session too: the
//    page switches to it when awake ("select" event) or on its next wake (status().selection).
//    Confirmed by ear (ButtonSay): the agent's name in its own voice from a cached clip, else
//    n - 1 beeps; "no such agent" is a low falling pair. Talk-back muted: a vibration, no voice.
//  - press counts (2026-11-19): each count is what the page's map says (ButtonSlots.counts);
//    by default a double press swaps to the agent he talked to before the current one (the
//    page's recent list, setPins recent; a button selection goes first too), n >= 3 presses
//    pick pinned agent n - 1. "agent:<sid>" picks that agent (setPins agents).
//
// Radio: the Bluetooth lab's one CBCentralManager (BLECentral) through the lab engine, which
// forwards every radio event here (BLELabEngine.peer). What iOS allows in the background, with
// bluetooth-central in UIBackgroundModes and the central's restore id:
//  - a connected button's notifications wake the app (about 10 s of run time per event);
//  - a connect to a known button stays pending with no time limit and completes when it comes
//    back in range, also in the background or after iOS ended the app (state restoration
//    relaunches it); so every disconnect re-arms a connect and no scan is needed;
//  - a background scan only reports devices advertising a service asked for; this file never
//    scans in the background;
//  - none of it survives the owner force-quitting the app (nor does Push to Talk).

import AVFoundation
import AudioToolbox
import CallKit
import Capacitor
import Foundation
import UIKit

final class ButtonLink: ButtonHost {
    static let shared = ButtonLink()
    let engine: ButtonLinkEngine
    weak var plugin: ButtonLinkPlugin?
    private var bg = UIBackgroundTaskIdentifier.invalid
    private var bgEnd: DispatchWorkItem?
    private var downAt: Double? // ms, the button press that began the transmission now
    private var talking = false
    private var pausedAtT: Double? // the press (its t) whose down paused a reply (.pauseSpeaking, before its .begin)
    private var heldReply: Bool? // the talk now kept a paused reply: true when this press paused it (resumed if nothing is said)
    private var lastEndAt: Double? // ms since 1970: when the last talk's release stopped its recording
    private var joinFromT: Double? // a slipped finger joined (afterJoin): the next talk records from that release
    private var talkTarget = TalkTargetKeeper() // a press count's pin, for the capture beginning at that same down only
    /// The page's last word on whether it is taking words (setMap listening), and when; older than 60 s: forgotten.
    var pageListening: (on: Bool, at: Date)?
    /// A talk that failed under his thumb: its fail cue again while the key stays down (DeadPressRepeat).
    private var deadRepeat = DeadPressRepeat()
    private var deadTimer: DispatchWorkItem?
    /// A long talk's end cue, held for its slip window (SlipCue, HoldSlip; the page's endCueOnSettle).
    private var slipCue = SlipCue()
    private var slipCueWork: DispatchWorkItem?
    /// The newest reply this app got away from the page (BgVoice said it, a reply pushed to the
    /// locked phone), for a single press's latest message (ReplyRecord.latest). Memory only.
    private var heardAway: ReplyRecord?
    /// The page's latest message a press said last (its sameKey): a press after says only its newest reply.
    private var saidTopKey: String?

    private init() {
        let lab = BLELab.shared.engine
        engine = ButtonLinkEngine(transport: lab.transport, prefs: BLEDefaults())
        engine.host = self
        engine.labKnown = { [weak lab] in lab?.known[$0] }
        engine.labScanning = { [weak lab] in (lab?.status()["scanning"] as? Bool) ?? false }
        lab.peer = engine
        lab.peerOwns = { [weak engine] id in engine?.owns(id) ?? false }
        OmiPendant.shared.attach(engine) // the Omi pendant's microphone and motor (OmiPendant.swift)
        PushToTalkLink.shared.buttonObserver = { [weak self] kind, d in self?.fromPTT(kind, d) }
        // The open-mic watchdog (PushToTalkLink.watchOpen): a button's transmission is held only
        // while its talk is (down to release, cancel or failure).
        PushToTalkLink.shared.pressHeld = { [weak self] source in source == "ble" ? (self?.talking ?? false) : nil }
        // App teardown: a repeating fail cue never outlives the app.
        NotificationCenter.default.addObserver(forName: UIApplication.willTerminateNotification, object: nil, queue: .main) { [weak self] _ in
            self?.deadRepeatStop("teardown")
        }
    }

    /// AppDelegate: with a button saved, the radio starts and the button gets its pending connect.
    static func launch() {
        shared.engine.boot()
    }

    // MARK: host

    var context: ButtonContext {
        noteSwitch(why: "press")
        // A paused reply from before a message he sent since is over (2026-12-03): it ends here,
        // so the press sees nothing paused (never resumes it) and goes on to what is newer.
        NowPlayingLink.shared.endIfOld(why: "press")
        readOtherAudio()
        let ptt = PushToTalkLink.shared
        let pins = engine.store.pins
        let cur = LockTalkSettings.targetSid ?? (engine.store.mapState["talkTo"] as? [String: Any])?["sid"] as? String
        // pageDeaf: the selftest's frozen page (simtest-buttonlink.js), never set on his phone.
        return ButtonContext(pageAlive: UIApplication.shared.applicationState == .active && (plugin?.listening ?? false) && !ptt.pageDeaf,
                             lockTalkOn: LockTalkSettings.enabled && ptt.supported, lockTalkJoined: ptt.joined,
                             pinCount: pins.count, recording: NativeDictation.open,
                             currentPin: cur.flatMap { s in pins.firstIndex { $0.sid == s } },
                             roles: Set(["operator", "lastSpoke"].filter { roleAgent($0) != nil }),
                             speech: speechNow,
                             swapReady: engine.store.swapTarget(current: currentSid) != nil,
                             knownAgents: Set(engine.store.agents.map(\.sid)),
                             topReady: latestToSay(peek: true) != nil,
                             pageListening: pageListening.map { $0.on && Date().timeIntervalSince($0.at) < 60 } ?? false,
                             doublePressNext: engine.store.mapState["doublePressNext"] as? Bool != false,
                             otherMedia: otherMediaNow,
                             pauseOthers: engine.store.mapState["pauseOtherMedia"] as? Bool != false,
                             othersPausedAtDown: othersAtDown != false)
    }

    // MARK: another app's media (a single tap pauses it, loop L-114)

    private let otherAudioQueue = DispatchQueue(label: "button.otheraudio", qos: .userInitiated)
    /// isOtherAudioPlaying as last read off the main thread (an audio server call, QA1715), and when.
    private var otherAudio: (on: Bool, at: Date)?
    private var otherAudioReading = false

    /// Read again (each press's context asks; the run's end, a gap later, sees the new value).
    private func readOtherAudio() {
        guard !otherAudioReading else { return }
        otherAudioReading = true
        otherAudioQueue.async { [weak self] in
            let on = AVAudioSession.sharedInstance().isOtherAudioPlaying && !PhoneCallWatch.active
            DispatchQueue.main.async {
                self?.otherAudio = (on, Date())
                self?.otherAudioReading = false
            }
        }
    }

    /// Another app's media plays now, as last read (older than 10 s: not known, so no).
    private var otherMediaNow: Bool {
        guard let o = otherAudio, Date().timeIntervalSince(o.at) < 10 else { return false }
        return o.on
    }

    /// This run's first-down pause of another app's media (2026-12-12): nil on the way, true it
    /// paused, false nothing played or iOS refused (then a single press does what it did before).
    private var othersAtDown: Bool? = false
    /// A single press's end that came while its down's pause was on the way: runs on its result.
    private var afterDownPause: (() -> Void)?
    private var downPauseSeq = 0

    /// Every run's first down (ButtonEffect.pauseOthersAtDown): another app's media, if any plays,
    /// pauses. Queued on the audio queue after the press's own work, never on the main thread.
    private func pauseOthersAtDown() {
        othersAtDown = nil
        afterDownPause = nil
        downPauseSeq += 1
        let seq = downPauseSeq
        AudioSessionGuard.shared.pauseOtherMedia(why: "button press", atDown: true) { [weak self] ok in
            guard let self, seq == self.downPauseSeq else { return } // a newer run's down took over
            if ok { self.otherAudio = (false, Date()) }
            if self.othersAtDown == nil {
                self.othersAtDown = ok
                if let f = self.afterDownPause { self.afterDownPause = nil; f() }
            }
        }
    }

    /// A single tap's pause of another app's media (SingleTap). When iOS refuses it (or nothing
    /// was playing by then), the tap does what it did before: the latest message, else the thud.
    private func pauseOtherMedia() {
        // The run's first down paused it already (2026-12-12): that was this press. Still on the way:
        // wait for it. It found nothing or iOS refused: as before (try now, else the latest message).
        if othersAtDown == true { PushToTalkLink.tele("button-pause-others", ["ok": true, "atDown": true, "appState": PushToTalkLink.appState()]); return }
        if othersAtDown == nil { afterDownPause = { [weak self] in self?.pauseOtherMedia() }; return }
        holdTime()
        AudioSessionGuard.shared.pauseOtherMedia(why: "button tap") { [weak self] ok in
            guard let self else { return }
            self.otherAudio = (false, Date())
            if !ok {
                if let r = self.latestToSay(peek: false) {
                    self.sayReply(r, why: r.turn.hasPrefix("latest-") ? "latest-page" : "latest-heard")
                } else if self.pressSoundsOn {
                    MainActor.assumeIsolated { _ = ActionTalk.shared.cues.button(.nothing) }
                }
            }
            PushToTalkLink.tele("button-pause-others", ["ok": ok, "appState": PushToTalkLink.appState()])
            self.releaseTimeSoon()
        }
    }

    /// Says a kept reply away from the page (rule A's top reply, rule F's parked one) through
    /// BgVoice, the speaker a lock screen Play goes to: its sentences in order from `from`.
    private func sayReply(_ r: ReplyRecord, why: String) {
        holdTime()
        let title = r.name ?? (engine.store.pins + engine.store.recent + engine.store.agents).first { $0.sid == r.sid }?.name
        BgVoice.shared.playReply(sid: r.sid, turn: r.turn, lines: r.toSay.map { ($0.index, $0.text) },
                                 voice: r.voice, speed: r.speed, title: title)
        PushToTalkLink.tele("button-say-reply", ["why": why, "from": r.from, "lines": r.toSay.count, "appState": PushToTalkLink.appState()])
        releaseTimeSoon()
    }

    /// The reply as a press sees it: the lock screen's (NowPlaying). A reply set aside by a switch
    /// no longer counts as paused (rule F, 2026-11-19, replaced 2026-12-01: a switch clears it).
    private var speechNow: ButtonSpeech {
        ButtonSpeech(rawValue: NowPlayingLink.shared.replyState.rawValue) ?? .none
    }

    private var switchWatch = SwitchWatch()

    /// When the current session (the talk target, by any route) differs from the one
    /// seen last, a paused reply stops for good and replies parked by older builds are forgotten,
    /// so a later single press says the latest reply of the session he switched to.
    func noteSwitch(why: String) {
        guard switchWatch.moved(to: currentSid) else { return }
        let paused = NowPlayingLink.shared.replyState == .paused
        if paused { NowPlayingLink.shared.handle(.stop, by: "switch") }
        if !engine.store.parked.isEmpty { engine.store.parked = [] }
        PushToTalkLink.tele("button-switch-clears", ["why": why, "paused": paused, "appState": PushToTalkLink.appState()])
    }

    /// A switch of agents with a reply speaking or paused: until 2026-12-01 it was set aside with its
    /// place (rule F); now a switch clears the pause place (the owner), so the reply stops for good.
    private func parkReply(device: String, key: String, t: Double) {
        perform(.stopSpeaking, device: device, key: key, t: t)
    }

    /// The agent a talk goes to now (the lock screen talk target, else the page's copy).
    private var currentSid: String? {
        LockTalkSettings.targetSid ?? (engine.store.mapState["talkTo"] as? [String: Any])?["sid"] as? String
    }

    /// "swap" (the agent before the current one) or "agent:<sid>" (one the page named), as a pin.
    private func agentFor(_ k: String) -> ButtonPin? {
        if k == "swap" { return engine.store.swapTarget(current: currentSid) }
        guard k.hasPrefix("agent:") else { return nil }
        let sid = String(k.dropFirst(6))
        return engine.store.agents.first { $0.sid == sid }
    }

    /// "operator" or "lastSpoke" as the page last told the app (setMap's agents), as a pin.
    private func roleAgent(_ role: String) -> ButtonPin? {
        guard let a = (engine.store.mapState["agents"] as? [String: Any])?[role] as? [String: Any],
              let sid = a["sid"] as? String, !sid.isEmpty else { return nil }
        let voice = (a["voice"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        return ButtonPin(sid: sid, name: String(((a["name"] as? String) ?? "").prefix(60)), voice: voice, speed: (a["speed"] as? NSNumber)?.doubleValue)
    }

    func perform(_ e: ButtonEffect, device: String, key: String, t: Double) {
        switch e {
        case .toPage(let down):
            plugin?.send("button", ["device": device, "button": key, "phase": down ? "down" : "up", "t": t])
        case .pageLinkLost:
            plugin?.send("linkLost", ["device": device])
        case .pageAction(let a):
            plugin?.send("action", ["action": a, "device": device, "button": key, "t": t])
        case .begin(let quiet):
            deadRepeatStop("new talk")
            slipCueFlush("new talk") // a held end cue of the talk before plays first (none after a join)
            holdTime()
            let ptt = PushToTalkLink.shared
            if let p = talkTarget.begin(at: t) {
                if p.sid != LockTalkSettings.targetSid { ptt.setTarget(sid: p.sid, name: p.name) }
            } else if let to = engine.store.mapState["talkTo"] as? [String: Any], let sid = to["sid"] as? String, !sid.isEmpty,
               sid != LockTalkSettings.targetSid {
                ptt.setTarget(sid: sid, name: to["name"] as? String)
            }
            downAt = t
            talking = true
            watchNative(.listening, cue: .listening)
            // The always-on mic (OwnMic.swift, setting outside_capture, default "always") when it is
            // live, else Push to Talk. Muted: refused there in either mode (MutedPress).
            // The reply this press paused at its down (just before, same t) or one already paused:
            // the press keeps it where it is (OwnMicPress.replyHeld).
            let held = pausedAtT == t || NowPlayingLink.shared.replyState == .paused
            // He had paused it himself before this press (talkpause.js talkKeepsPause): a hold that
            // says nothing keeps it paused there; one this press paused resumes (rule G).
            let resumes = pausedAtT == t
            heldReply = held ? resumes : nil
            pausedAtT = nil
            // A slipped finger's talk (afterJoin) records from the earlier release (the always-on
            // mic's pre-roll ring), so nothing said between the release and the hold line is lost.
            let from = joinFromT
            joinFromT = nil
            if OwnMicLink.shared.begin(quiet: quiet, t: t, replyHeld: held, heldResumes: resumes, fromT: from) {
                // its own failures say so (fromPTT "dead"); a hand-over begins Push to Talk there
            } else if !ptt.talk(true, source: "ble", quiet: quiet) {
                talking = false
                fail("the lock screen talk button is not ready", device: device)
                deadRepeatStart("the lock screen talk button is not ready") // as the always-on mic's fallback says it
            }
            PushToTalkLink.tele("button-begin", ["quiet": quiet, "appState": PushToTalkLink.appState(), "lagMs": Int(Date().timeIntervalSince1970 * 1000 - t)])
        case .end(let drop):
            deadRepeatStop("released")
            listenDrop("released")
            talking = false
            // The hold-back (the page's buttonHoldBackSec): the recording this release ends waits a
            // moment for a tap (silent), taps (cancel) or a new hold (it goes now). Opened before
            // the release: the always-on mic's recording finishes at once.
            // A long talk's window is at least the slip window (HoldSlip), so a press held again continues it.
            if !drop { PushToTalkLink.shared.holdBackOpen(ms: engine.runner.releaseWindow("\(device)|\(key)").ms) }
            lastEndAt = Date().timeIntervalSince1970 * 1000
            if !OwnMicLink.shared.release(drop: drop) {
                // Push to Talk recorded it: a reply this hold kept paused follows its fate (only a
                // sent message stops it), as on the always-on mic (rule G).
                if !drop, let resumes = heldReply { OwnMicLink.shared.followHeld(resumes: resumes) }
                PushToTalkLink.shared.talk(false, discard: drop)
            }
            heldReply = nil
            watchNative(drop ? .idle : .sending, cue: drop ? .none : .sent)
            PushToTalkLink.tele("button-end", ["drop": drop, "heldMs": downAt.map { Int(t - $0) } ?? -1])
            downAt = nil
            releaseTimeSoon()
        case .stopSpeaking:
            PushToTalkLink.shared.stopReply(why: "button")
            NativeAudio.shared.pauseAllPlayers(why: "button")
            plugin?.send("action", ["action": "stop", "device": device, "button": key, "t": t])
        case .cancel:
            deadRepeatStop("cancelled")
            slipCueDrop()
            listenDrop("cancelled")
            // Whoever started it: this button, another one, the Action button, Siri, the lock screen.
            let what = NativeDictation.act("cancel", why: "button")
            if what == "ptt" || what == "own" || what == "recent" || what == "held", !context.pageAlive { NativeDictation.cancelCue() } // the Action button's own cancel plays its cue
            if talking { talking = false; downAt = nil; releaseTimeSoon() }
            plugin?.send("action", ["action": "cancel", "device": device, "button": key, "t": t, "native": what])
        case .send(let quiet):
            deadRepeatStop("sent")
            listenDrop("sent")
            let what = NativeDictation.act(quiet ? "quiet" : "send", why: "button")
            PushToTalkLink.tele("button-send", ["quiet": quiet, "what": what, "appState": PushToTalkLink.appState()])
            talking = false
            downAt = nil
            releaseTimeSoon()
            if what == "nothing" { fail("nothing is being dictated", device: device) }
        case .selectRole(let role):
            guard let p = roleAgent(role) else { return fail("\(role == "operator" ? "the operator" : "the agent that last spoke") is not known yet; open the app once", device: device) }
            selectAgent(p, index: -1, say: true)
        case .repeatReply:
            holdTime()
            let sid = LockTalkSettings.targetSid ?? (engine.store.mapState["talkTo"] as? [String: Any])?["sid"] as? String
            MainActor.assumeIsolated { ActionTalk.shared.repeatForButton(sid: sid) }
            releaseTimeSoon()
        case .fail(let why):
            fail(why, device: device)
        case .preview(let i):
            guard let p = pin(i) else { return }
            talkTarget.setPreview(p, at: t)
            if context.pageAlive { // the page records (in front, switch or not): it switches first, silently
                plugin?.send("select", ["sid": p.sid, "name": p.name, "index": i, "say": false, "provisional": true])
            }
        case .select(let i, let say):
            select(i, say: say, t: t)
        case .noSuchAgent(let n):
            restoreTarget()
            holdTime()
            let pageAlive = context.pageAlive
            // In front the page's audio owns the session (re-activating it blips the route): a
            // haptic and the page's line; away, the tone.
            if pageAlive { ButtonCue.fail() } else { ButtonSay.shared.noSuchAgent() }
            PushToTalkLink.tele("button-multipress", ["n": n, "selected": "none", "pins": engine.store.pins.count,
                                                      "locked": Self.locked, "appState": PushToTalkLink.appState()])
            if pageAlive { plugin?.send("select", ["n": n, "none": true]) }
            releaseTimeSoon()
        case .restoreTarget:
            restoreTarget()
        case .pauseSpeaking:
            // The single tap rule: the lock screen's own pause (one speech owner: the page's
            // reply, BgVoice's, the Action button's; a Push to Talk reply stops), resumable.
            pausedAtT = t
            NowPlayingLink.shared.handle(.pause)
        case .resumeSpeaking:
            // The paused reply goes on in place; with none, the current agent's parked one goes on
            // from the sentence where it stopped (rule F), and the page is told it is not parked now.
            // (Rule F's parked reply no longer resumes: a switch clears it, 2026-12-01.)
            if NowPlayingLink.shared.replyState == .paused {
                NowPlayingLink.shared.handle(.play)
            }
        case .parkSpeaking:
            parkReply(device: device, key: key, t: t)
        case .pagePresses(let n):
            talkTarget.clear() // the page decides this run (and selects any agent itself)
            plugin?.send("presses", ["n": n, "device": device, "button": key, "t": t])
        case .transport(let what):
            // Go back / Skip forward (the catalogue's playPrev, playNext): the lock screen's own.
            NowPlayingLink.shared.handle(what == "previous" ? .previous : .next)
        case .sentence(let dir):
            // A side key while a reply speaks (2026-11-19): a sentence back or on, whoever says it.
            NowPlayingLink.shared.sideAct(dir < 0 ? "sentencePrev" : "sentenceNext") { _ in }
        case .message(let dir):
            // A double press of Left / Right while a reply speaks (2026-11-21): a message back or on.
            NowPlayingLink.shared.sideAct(dir < 0 ? "messagePrev" : "messageNext") { _ in }
        case .speedStep(let dir):
            // Held Right / Left while a reply speaks: 0.5x a step for the rest of that reply. A
            // native speaker answers here (a tick; at the limit the "nope" taps); the page buzzes itself.
            NowPlayingLink.shared.sideAct(dir > 0 ? "faster" : "slower") { r in
                if r == "stepped" { ButtonCue.speedTick() } else if r == "limit" { ButtonCue.speedLimit() }
            }
        case .playTop:
            // A single press with nothing speaking or paused (rule A, 2026-11-30): the latest
            // message (ReplyRecord.latest), from its start. None: the runner gave the thud.
            guard let r = latestToSay(peek: false) else { return }
            sayReply(r, why: r.turn.hasPrefix("latest-") ? "latest-page" : "latest-heard")
        case .pauseOtherMedia:
            // A single tap, nothing of ours speaking or paused, another app's media playing
            // (SingleTap, loop L-114): it pauses. Never started again by us, never a call.
            pauseOtherMedia()
        case .pauseOthersAtDown:
            pauseOthersAtDown()
        case .afterTap:
            // A tap began inside the hold-back window: the held message waits for its taps.
            PushToTalkLink.shared.holdBackExtend()
            slipCue.press(at: Self.nowMs()) // a long talk's end cue waits for what this press is
            slipCueArmTimer()
        case .afterJoin:
            slipCueJoin()
            // The first press inside the window, held: a slipped finger (2026-11-22). The held
            // message goes on in the talk beginning now (.begin follows): one message at its release.
            let joined = PushToTalkLink.shared.holdBackJoin()
            if joined, let e = lastEndAt, Date().timeIntervalSince1970 * 1000 - e < Double(StandbyPlan.ringMs - 200) { joinFromT = e }
            PushToTalkLink.tele("button-after", ["join": joined, "fromMs": joinFromT.map { Int(Date().timeIntervalSince1970 * 1000 - $0) } ?? -1])
        case .afterRelease(let n):
            // Taps right after a talk's release, the page frozen (holdback.js): one sends the held
            // message silently (its "shh" at the send), two or more cancel it (deleted, the falling
            // cancel cue), a new hold (0) lets it go now. Nothing held any more: the soft thud.
            let v: HoldBackGate.Verdict = n == 0 ? .send : n == 1 ? .quiet : .cancel
            if v == .cancel { slipCueDrop() } else { slipCueFlush("decided") }
            let held = PushToTalkLink.shared.holdBackDecide(v)
            if held && v == .cancel { NativeDictation.cancelCue() }
            if !held && n > 0 && pressSoundsOn { MainActor.assumeIsolated { _ = ActionTalk.shared.cues.button(.nothing) } }
            PushToTalkLink.tele("button-after", ["taps": n, "held": held, "verdict": v.rawValue])
        case .previewAgent(let k):
            guard let p = agentFor(k) else { return }
            talkTarget.setPreview(p, at: t)
            if context.pageAlive {
                plugin?.send("select", ["sid": p.sid, "name": p.name, "say": false, "provisional": true])
            }
        case .selectAgent(let k, let say):
            guard let p = agentFor(k) else { return fail(k == "swap" ? "no previous agent" : "that agent is not here now", device: device) }
            selectAgent(p, index: -1, say: say)
        case .cannotPick(let k, let quiet):
            // Nobody to go to: nothing changes. In front the page says why; away a few words
            // (a cached clip in the system voice), or with a reply going on (quiet) or talk-back
            // muted only the "no such agent" tone.
            holdTime()
            let words = k == "swap" ? "No previous agent." : "That agent is not here now."
            lastPick = ["sid": "", "confirm": "none", "action": k, "quiet": quiet, "at": Date().timeIntervalSince1970 * 1000]
            if context.pageAlive { ButtonCue.fail() } else if quiet { ButtonSay.shared.noSuchAgent() } else { ButtonSay.shared.phrase(words) }
            PushToTalkLink.tele("button-multipress", ["action": k, "selected": "none", "quiet": quiet, "locked": Self.locked, "appState": PushToTalkLink.appState()])
            releaseTimeSoon()
        }
    }

    // MARK: multi-press selection

    private static var locked: Bool { !UIApplication.shared.isProtectedDataAvailable }

    private func pin(_ i: Int) -> ButtonPin? {
        let pins = engine.store.pins
        return i >= 0 && i < pins.count ? pins[i] : nil
    }

    /// Pinned agent i becomes the button's target (and the app's active session). say: the
    /// final word of a gesture, confirmed by ear (the page says it when awake, else the app).
    private func select(_ i: Int, say: Bool, t: Double) {
        guard let p = pin(i) else { return }
        selectAgent(p, index: i, say: say)
    }

    /// An agent becomes the button's target (and the app's active session): a pinned one (index
    /// i), or the operator or the agent that last spoke (index -1). say: confirmed by ear.
    private func selectAgent(_ p: ButtonPin, index i: Int, say: Bool) {
        talkTarget.clear()
        engine.store.selectTarget(p, index: i, at: Date().timeIntervalSince1970 * 1000)
        engine.store.touchRecent(p) // a choice: a swap from it comes back here
        PushToTalkLink.shared.setTarget(sid: p.sid, name: p.name)
        let pageAlive = context.pageAlive
        if pageAlive { plugin?.send("select", ["sid": p.sid, "name": p.name, "index": i, "n": i + 2, "say": say]) }
        guard say else { return }
        let decided = Date().timeIntervalSince1970 * 1000
        var data: [String: Any] = ["n": i + 2, "selected": i + 1, "pins": engine.store.pins.count, "locked": Self.locked,
                                   "appState": PushToTalkLink.appState(), "gapMs": Int(engine.runner.timing.gapMs)]
        if pageAlive {
            data["confirm"] = "page"
            lastPick = ["sid": p.sid, "confirm": "page", "at": decided]
            PushToTalkLink.tele("button-multipress", data)
            return
        }
        holdTime()
        ButtonSay.shared.name(p, index: i) { [weak self] how in
            // Last press to the confirmation is about gapMs + toAudioMs (the run ends gapMs after it).
            data["confirm"] = how
            data["toAudioMs"] = Int(Date().timeIntervalSince1970 * 1000 - decided)
            self?.lastPick = ["sid": p.sid, "confirm": how, "at": decided]
            PushToTalkLink.tele("button-multipress", data)
            self?.releaseTimeSoon()
        }
    }

    /// A capture aimed at a pin turned out not to select it: the target goes back.
    private func restoreTarget() {
        guard talkTarget.preview != nil else { return }
        talkTarget.clear()
        let to = engine.store.mapState["talkTo"] as? [String: Any]
        let sid = to?["sid"] as? String
        PushToTalkLink.shared.setTarget(sid: sid, name: to?["name"] as? String)
        if context.pageAlive, let sid, !sid.isEmpty {
            plugin?.send("select", ["sid": sid, "name": to?["name"] as? String ?? "", "say": false, "provisional": true])
        }
    }

    /// The page's ordered pins (setPins), the agents he has been talking to (newest first) and
    /// the ones a press count names: kept, and their name clips fetched for offline use.
    /// recent / agents nil: an older page that sends pins only (kept as they were).
    func setPins(_ pins: [ButtonPin], recent: [ButtonPin]? = nil, agents: [ButtonPin]? = nil) {
        engine.store.pins = pins
        if let recent { engine.store.recent = recent }
        if let agents { engine.store.agents = agents }
        var all = pins
        for p in engine.store.recent.prefix(3) + engine.store.agents where !all.contains(where: { $0.clipKey == p.clipKey }) { all.append(p) }
        ButtonSay.shared.prefetch(all)
    }

    func emit(_ name: String, _ data: [String: Any]) { plugin?.send(name, data) }

    func confirm(_ title: String, _ message: String, _ reply: @escaping (Bool?) -> Void) {
        #if targetEnvironment(simulator)
        // Selftest only (ios/scripts/simtest-buttonlink.sh): the simulator's dialog has no one to tap it.
        if ProcessInfo.processInfo.environment["FV_BUTTON_AUTOALLOW"] == "1" { return reply(true) }
        #endif
        BLEConfirm.ask(title, message, reply)
    }

    func note(_ event: String, _ data: [String: Any]) { PushToTalkLink.tele(event, data) }

    /// A press or release the app handled itself (the page frozen, the phone locked, a talk
    /// through Push to Talk): its sound, at once, as a cue (never speech: no floor asked, mixed,
    /// through the current output, kept out of the recording by VoiceCore's voice processing).
    /// Off with the page's switch (setMap's pressSounds, Settings > Bluetooth buttons).
    /// A talk through Push to Talk (.listen): the listening cue, once the route is ready (listenArm).
    /// The page's pressSounds switch (on unless set off).
    var pressSoundsOn: Bool { engine.store.mapState["pressSounds"] as? Bool != false }

    func pressSound(_ s: PressSound, device: String, key: String) {
        guard pressSoundsOn else { return }
        if s == .listen { return listenArm() }
        // The up that ends a talk through Push to Talk (the transmission is still on: the release
        // sound comes before the stop): as in the app, the release tap and then the hold's end,
        // listen_stop (app.js: the page plays both when a button's hold is released).
        // listen_stop answers the mic-open bloop: a press released before its bloop (the cue's gate
        // still waiting: a quick tap, or iOS still holding the mic) opened no mic, so no falling
        // bloop; the nothing-recorded thud follows (sixteenth build simulator test, 2026-11-19).
        // The own mic (OwnMic.swift) ends a talk the same way.
        let endsTalk = s == .release && (PushToTalkLink.shared.transmitting || OwnMicLink.shared.micOpen) && listen == nil
        // A long talk on the always-on mic (HoldSlip, 2026-11-30): listen_stop waits for its slip
        // window, so a press held again in it continues the message without "it went" in between.
        // Push to Talk ends its transmission at the release (the session may go with it): as before.
        let w = engine.runner.releaseWindow("\(device)|\(key)")
        let slip = endsTalk && OwnMicLink.shared.micOpen && !PushToTalkLink.shared.transmitting && w.long && w.ms > 0
        MainActor.assumeIsolated {
            ActionTalk.shared.cues.button(s)
            if endsTalk && !slip { ActionTalk.shared.cues.page("listen_stop") }
        }
        if slip { slipCueArm(ms: w.ms) }
    }

    // MARK: a long talk's end cue (SlipCue)

    private func slipCuePlay(_ why: String) {
        PushToTalkLink.tele("slip-cue", ["act": "play", "why": why])
        guard pressSoundsOn else { return }
        MainActor.assumeIsolated { ActionTalk.shared.cues.page("listen_stop") }
    }

    private func slipCueArm(ms: Double) {
        if slipCue.arm(at: Self.nowMs(), ms: ms) { slipCuePlay("older") }
        PushToTalkLink.tele("slip-cue", ["act": "wait", "ms": Int(ms)])
        slipCueArmTimer()
    }

    private func slipCueArmTimer() {
        slipCueWork?.cancel()
        slipCueWork = nil
        guard let d = slipCue.deadline else { return }
        let w = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.slipCueWork = nil
            if self.slipCue.tick(at: Self.nowMs()) { self.slipCuePlay("window") }
            self.slipCueArmTimer()
        }
        slipCueWork = w
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0.01, (d - Self.nowMs()) / 1000), execute: w)
    }

    private func slipCueFlush(_ why: String) {
        if slipCue.flush() { slipCuePlay(why) }
        slipCueArmTimer()
    }

    private func slipCueJoin() {
        if slipCue.pending { PushToTalkLink.tele("slip-cue", ["act": "join"]) }
        slipCue.join()
        slipCueArmTimer()
    }

    private func slipCueDrop() {
        if slipCue.pending { PushToTalkLink.tele("slip-cue", ["act": "drop"]) }
        slipCue.drop()
        slipCueArmTimer()
    }

    // MARK: the listening cue (PTTCueGate, 2026-11-16)

    private var listen: PTTCueGate?
    private var listenTimer: DispatchWorkItem?
    private var routeObserver: NSObjectProtocol?
    /// The last listening cue, for the selftest and the console: how, waitMs, afterActiveMs, out, volume.
    private(set) var lastListenCue: [String: Any] = [:]
    /// The last agent pick by a press count away from the page (selftest): sid, confirm (clip, beeps, vibrate, muted, page, none).
    private(set) var lastPick: [String: Any] = [:]

    private static func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }
    private static func outputPort() -> String { AVAudioSession.sharedInstance().currentRoute.outputs.first?.portType.rawValue ?? "none" }

    /// A down began a talk: the cue waits for the session, the microphone and a settled route.
    private func listenArm() {
        listenTimer?.cancel()
        ButtonCue.allowHapticsWhileRecording() // before the transmission: iOS drops vibrations while an app records
        listen = PTTCueGate(pressAt: Self.nowMs(), output: Self.outputPort())
        if routeObserver == nil {
            routeObserver = NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
                guard let self, self.listen != nil else { return }
                self.listen?.route(at: Self.nowMs(), output: Self.outputPort())
                self.listenCheck()
            }
        }
        listenCheck()
    }

    /// Push to Talk: the session is active for this button's transmission (how: activation, noactivation).
    private func listenActive(how: String) {
        guard listen != nil else { return }
        listen?.active(at: Self.nowMs(), how: how)
        listenCheck()
    }

    /// This press's recording went live (its own engine, or VoiceCore's frames): as good as the
    /// activation, whichever comes first.
    private func listenLive() {
        guard listen != nil else { return }
        listen?.live(at: Self.nowMs())
        listenCheck()
    }

    /// Released, failed or cancelled before the cue: no cue.
    private func listenDrop(_ why: String) {
        guard let g = listen else { return }
        listen = nil
        listenTimer?.cancel()
        let now = Self.nowMs()
        lastListenCue = ["how": "dropped", "why": why, "waitMs": Int(now - g.pressAt)]
        PushToTalkLink.tele("listen-cue", lastListenCue.merging(["out": g.output, "appState": PushToTalkLink.appState()]) { a, _ in a })
    }

    private func listenCheck() {
        guard listen != nil else { return }
        listenTimer?.cancel()
        let now = Self.nowMs()
        if listen?.activeAt != nil { listen?.input(muted: !PushToTalkLink.shared.micLive(), at: now) }
        guard let g = listen else { return }
        switch g.step(now: now) {
        case .drop:
            listen = nil
        case .wait(let ms):
            let w = DispatchWorkItem { [weak self] in self?.listenCheck() }
            listenTimer = w
            DispatchQueue.main.asyncAfter(deadline: .now() + max(0.01, ms / 1000), execute: w)
        case .play(let why):
            listen = nil
            listenPlay(g, why: why)
        }
    }

    /// The cue (ptt_listen: through the engine that records at full node volume; a plain player,
    /// louder at a low system volume, only when no engine runs) and one vibration (felt when the
    /// sound is not heard), kept out of the recording. Telemetry: listen-cue (the moment: gate,
    /// session, route, microphone), then listen-cue-out (how it played: capture, engine or
    /// player; node volume, voice processing and its ducking, what the node or player answered,
    /// the input mute and the route then).
    private func listenPlay(_ g: PTTCueGate, why: String) {
        let now = Self.nowMs()
        let session = Self.cueSession()
        let vol = AVAudioSession.sharedInstance().outputVolume
        let pv = PTTCueLevel.playerVolume(systemVolume: vol)
        let seq = (lastListenCue["seq"] as? Int ?? 0) + 1
        PushToTalkLink.shared.toneSignal = "\(g.activeHow ?? "none")/\(why)" // for tone-start: what opened the gate
        OmiPendant.shared.listening(why: "press") // the pendant as the talk mic: one buzz, a silent cue
        let report: ([String: Any]) -> Void = { [weak self] r in
            guard let self, self.lastListenCue["seq"] as? Int == seq else { return }
            let verdict = PTTCueReport.verdict(how: r["how"] as? String ?? "", ok: r["ok"] as? Bool ?? false,
                                               positionMs: r["positionMs"] as? Int)
            var out = r.merging(["verdict": verdict, "inputMuted": PushToTalkLink.inputMutedBySystem(),
                                 "route": Self.outputPort()]) { a, _ in a }
            if verdict == "refused" || verdict == "stalled" { // the player failed: the system sound path, never silent
                out["fallback"] = ButtonCue.listenSystemSound() ? "system" : "none"
            }
            self.lastListenCue["result"] = out
            PushToTalkLink.tele("listen-cue-out", out.merging(["seq": seq, "appState": PushToTalkLink.appState()]) { a, _ in a })
        }
        let ms: Double = MainActor.assumeIsolated {
            var m = 0.0
            if let url = ActionOut.bundled("ptt_listen"), let d = try? Data(contentsOf: url) {
                m = ActionTalk.shared.cues.listen(d, playerVolume: pv, report: report)
            }
            return m > 0 ? m : ActionTalk.shared.cues.button(.press) // never silent
        }
        let mute = PTTCueLevel.muteMs(cueMs: ms)
        PushToTalkLink.shared.cueMute(ms: mute)
        let allowed = ButtonCue.listenHaptic { [weak self] hapticMs in
            guard let self, self.lastListenCue["seq"] as? Int == seq else { return }
            self.lastListenCue["hapticMs"] = hapticMs
            PushToTalkLink.tele("listen-cue-haptic", ["seq": seq, "ms": hapticMs, "ran": ButtonCue.vibrated(ms: hapticMs),
                                                      "appState": PushToTalkLink.appState()])
        }
        lastListenCue = ["seq": seq, "how": why, "waitMs": Int(now - g.pressAt), "afterActiveMs": g.activeAt.map { Int(now - $0) } ?? -1,
                         "micAfterActiveMs": g.micAt.flatMap { m in g.activeAt.map { Int(m - $0) } } ?? -1,
                         "out": g.output, "expected": g.expected ?? "", "systemVolume": Double(vol), "playerVolume": Double(pv),
                         "muteMs": Int(mute), "cueMs": Int(ms), "session": session,
                         "inputMuted": session["inputMuted"] as? Bool ?? false, "hapticsAllowed": allowed]
        PushToTalkLink.tele("listen-cue", lastListenCue.merging(["appState": PushToTalkLink.appState()]) { a, _ in a })
    }

    /// The audio session as the cue meets it: whose it is, where it goes, whether iOS holds the
    /// microphone, and whether another app (Maps) is speaking or asks us to be quiet.
    static func cueSession() -> [String: Any] {
        let s = AVAudioSession.sharedInstance()
        let r = s.currentRoute
        return ["cat": s.category.rawValue.replacingOccurrences(of: "AVAudioSessionCategory", with: ""),
                "mode": s.mode.rawValue.replacingOccurrences(of: "AVAudioSessionMode", with: ""),
                "opts": s.categoryOptions.rawValue,
                "outs": r.outputs.map { $0.portType.rawValue }.joined(separator: ","),
                "ins": r.inputs.map { $0.portType.rawValue }.joined(separator: ","),
                "volume": Double(s.outputVolume), "otherAudio": s.isOtherAudioPlaying,
                "silenceHint": s.secondaryAudioShouldBeSilencedHint,
                "inputMuted": PushToTalkLink.inputMutedBySystem(),
                "haptics": s.allowHapticsAndSystemSoundsDuringRecording,
                "pttSession": PushToTalkLink.shared.sessionLive,
                "outLatencyMs": Int((s.outputLatency * 1000).rounded()), "rate": Int(s.sampleRate)]
    }

    // MARK: Push to Talk events for a transmission a button began

    private func fromPTT(_ kind: String, _ d: [String: Any]) {
        if kind == "dead" { // recorded nothing (also after release): never silent; the refusal cue is fail()'s
            let held = talking
            if talking { talking = false; downAt = nil; releaseTimeSoon() }
            let reason = d["reason"] as? String ?? "nothing was recorded; press again"
            fail(reason, device: "")
            if held { deadRepeatStart(reason) } // still under his thumb: the same cue again until he lets go
            return
        }
        if kind == "live" { deadRepeatStop("recovered") } // a recording really started: never a fail cue over it
        guard let t0 = downAt else { return }
        if kind == "active" { return listenActive(how: d["how"] as? String ?? "activation") }
        if kind == "live" {
            listenLive()
            // Latency truth: button down (notification in) to the mic recording.
            PushToTalkLink.tele("button-live", ["downToLiveMs": Int(Date().timeIntervalSince1970 * 1000 - t0), "capture": d["capture"] ?? "",
                                                "appState": PushToTalkLink.appState()])
        } else if kind == "fail" {
            let held = talking
            downAt = nil
            talking = false
            fail("could not record (\(d["op"] ?? "?"): \(d["reason"] ?? "?"))", device: "")
            if held { deadRepeatStart("capture failed") }
        }
    }

    // MARK: a dead press under his thumb: the fail cue again until the release (DeadPressRepeat)

    private func deadRepeatStart(_ why: String) {
        let held = engine.runner.talking
        guard DeadPressRepeat.wanted(held: held, reason: why), deadRepeat.start(at: Self.nowMs()) else { return }
        holdTime() // the app keeps running while it sounds, locked too
        PushToTalkLink.tele("button-dead-repeat", ["phase": "start", "why": why, "everyMs": Int(DeadPressRepeat.everyMs),
                                                   "appState": PushToTalkLink.appState()])
        deadRepeatNext()
    }

    private func deadRepeatNext() {
        deadTimer?.cancel()
        let w = DispatchWorkItem { [weak self] in self?.deadRepeatTick() }
        deadTimer = w
        DispatchQueue.main.asyncAfter(deadline: .now() + DeadPressRepeat.everyMs / 1000, execute: w)
    }

    private func deadRepeatTick() {
        let recording = PushToTalkLink.shared.transmitting || OwnMicLink.shared.micOpen
        switch deadRepeat.tick(at: Self.nowMs(), held: engine.runner.talking, recording: recording) {
        case .play:
            failCueAgain()
            deadRepeatNext()
        case .stop(let why):
            deadRepeatStop(why)
        }
    }

    private func deadRepeatStop(_ why: String) {
        deadTimer?.cancel()
        deadTimer = nil
        guard let r = deadRepeat.stop(at: Self.nowMs()) else { return }
        PushToTalkLink.tele("button-dead-repeat", ["phase": "stop", "why": why, "count": r.count, "ms": r.ms,
                                                   "appState": PushToTalkLink.appState()])
        releaseTimeSoon()
    }

    /// fail()'s cue again, exactly: the two vibrations (the error haptic in front) and, away from
    /// the app, the btn_nothing thud. No new log line, page message or watch state per repeat.
    private func failCueAgain() {
        ButtonCue.fail()
        guard pressSoundsOn, UIApplication.shared.applicationState != .active else { return }
        MainActor.assumeIsolated { _ = ActionTalk.shared.cues.button(.nothing) }
    }

    // MARK: a watch that shows the agent (PineTime with Agent Operator firmware)

    /// The page sends the agent's name and state while it runs (pinewatch.js, setWatch); with
    /// the page frozen the app says it here: a press listening, a release sent, a native send
    /// thinking, the reply (PTTReplyWatch, BgVoice) replied. Nothing happens with no watch.
    func setWatch(_ s: WatchStatus) { engine.setWatch(s) }

    /// The name the watch shows when the app speaks for the page: the button's target.
    private var watchName: String {
        if let p = talkTarget.preview { return p.name }
        if let n = (engine.store.mapState["talkTo"] as? [String: Any])?["name"] as? String, !n.isEmpty { return n }
        return engine.watch?.name ?? ""
    }

    func watchNative(_ state: WatchStatus.State, cue: WatchStatus.Cue = .none, preview: String = "") {
        guard !(engine.watchIds.isEmpty) else { return }
        engine.setWatch(WatchStatus(name: watchName, state: state, cue: cue, preview: preview))
    }

    /// The latest message for a single press away (rule A): the app's own newer reply, else the
    /// page's (its newest reply alone once said). peek: only asking (topReady), nothing noted.
    private func latestToSay(peek: Bool) -> ReplyRecord? {
        let page = engine.store.top
        // Since 2026-12-03: never a reply from before his newest message to its session (sent by
        // this app while the page was frozen), and the page's word without a top ("nothing new
        // since his message") beats an older reply this app heard away (OldReplies).
        let r = ReplyRecord.latest(page: page, heard: heardAway, current: currentSid, saidBefore: page.map { $0.sameKey == saidTopKey } ?? false,
                                   judged: engine.store.judged, sent: engine.store.sentMarks)
        if !peek, let r, let page, r.turn == page.turn { saidTopKey = page.sameKey }
        return r
    }

    /// His message went out through this app (Push to Talk's outbox: a button, the Action button,
    /// Siri, the lock screen, hands-free away; any thread): the replies of that session so far are
    /// old for every general control (the owner, 2026-12-03), and a reply paused now never goes on.
    static func noteSent(sid: String) {
        let at = Date().timeIntervalSince1970 * 1000
        DispatchQueue.main.async {
            shared.engine.store.noteSent(sid, at: at)
            if let h = shared.heardAway, h.sid == sid, h.at <= at { shared.heardAway = nil }
            NowPlayingLink.shared.noteSent()
        }
    }

    /// A reply this app got away from the page (any thread): BgVoice began saying it, or a reply
    /// was pushed to the locked phone. A single press with nothing speaking says it again (rule A).
    static func noteHeardAway(sid: String?, turn: String?, lines: [(Int, String)], voice: String?, speed: Double?, name: String?) {
        guard let sid, !sid.isEmpty, let turn, !turn.isEmpty else { return }
        var seen = Set<Int>()
        let ls = lines.compactMap { i, t -> ReplyRecord.Line? in
            let x = t.trimmingCharacters(in: .whitespacesAndNewlines)
            return !x.isEmpty && seen.insert(i).inserted ? ReplyRecord.Line(index: i, text: x) : nil
        }
        guard !ls.isEmpty else { return }
        let at = Date().timeIntervalSince1970 * 1000
        DispatchQueue.main.async {
            if let h = shared.heardAway, h.sid == sid, h.turn == turn, h.lines.count >= ls.count { return } // the same reply, nothing new
            shared.heardAway = ReplyRecord(sid: sid, turn: turn, lines: ls, voice: voice, speed: speed, name: name, at: at)
        }
    }

    /// A reply arrived natively (any thread): the watch shows it and buzzes.
    static func watchReply(_ text: String?) {
        DispatchQueue.main.async { shared.watchNative(.replied, cue: .replied, preview: text ?? "") }
    }

    /// A native send reached the bridge (any thread): the agent is working.
    static func watchThinking() {
        DispatchQueue.main.async { shared.watchNative(.thinking) }
    }

    // MARK: failure cue

    private func fail(_ why: String, device: String) {
        listenDrop("failed")
        PushToTalkLink.shared.stopTone(why: "failed")
        PushToTalkLink.tele("button-fail", ["why": why, "appState": PushToTalkLink.appState()])
        watchNative(.failed, cue: .failed)
        ButtonCue.fail()
        // Away from the app the page cannot sound it: the app's own "came to nothing" thud, the
        // page's btn_nothing (presssound.js: a talk that recorded nothing, a mic not ready).
        let sounds = engine.store.mapState["pressSounds"] as? Bool != false
        DispatchQueue.main.async {
            guard sounds, UIApplication.shared.applicationState != .active else { return }
            MainActor.assumeIsolated { _ = ActionTalk.shared.cues.button(.nothing) }
        }
        plugin?.send("failed", ["reason": why, "device": device])
    }

    /// The headset mic is lost (NativeAudio's silent-input ladder, V-068): fail()'s existing
    /// cue, once per outage, nothing new: the two vibrations (the error haptic in front) and the
    /// btn_nothing thud. The page does not know of it, so the thud plays in front too. Main.
    func micLostCue() {
        ButtonCue.fail()
        guard pressSoundsOn else { return }
        MainActor.assumeIsolated { _ = ActionTalk.shared.cues.button(.nothing) }
    }

    // MARK: background time (a press wakes the app for a few seconds; Push to Talk needs them)

    private func holdTime() {
        bgEnd?.cancel()
        guard bg == .invalid else { return }
        bg = UIApplication.shared.beginBackgroundTask(withName: "button-talk") { [weak self] in self?.releaseTime() }
    }

    private func releaseTimeSoon() {
        bgEnd?.cancel()
        let w = DispatchWorkItem { [weak self] in self?.releaseTime() }
        bgEnd = w
        DispatchQueue.main.asyncAfter(deadline: .now() + 5, execute: w) // the send holds its own task
    }

    private func releaseTime() {
        if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid }
    }
}

/// A press that could not record: two short vibrations (distinct from Push to Talk's tones), and
/// an error haptic when the app is in front. Vibration from the background is not verified on
/// the phone yet.
enum ButtonCue {
    /// iOS drops vibrations and system sounds while an app records unless the session allows
    /// them (Apple: AVAudioSession.allowHapticsAndSystemSoundsDuringRecording, off by default).
    /// A property, not an activation: set before the transmission, once.
    static func allowHapticsWhileRecording() {
        let s = AVAudioSession.sharedInstance()
        guard !s.allowHapticsAndSystemSoundsDuringRecording else { return }
        try? SessionTrace.run("setAllowHapticsAndSystemSoundsDuringRecording(true)", who: "button.cue") {
            try s.setAllowHapticsAndSystemSoundsDuringRecording(true)
        }
    }

    /// The listening vibration (one): the system vibration (AudioServicesPlaySystemSound
    /// kSystemSoundID_Vibrate), the one kind iOS may play from the background (feedback generators
    /// and Core Haptics run only in front), with system sounds allowed while recording. done:
    /// how long iOS took to finish it (ms, main thread). Returns whether the session allows it.
    @discardableResult
    static func listenHaptic(_ done: @escaping (Int) -> Void) -> Bool {
        allowHapticsWhileRecording()
        let t0 = Date()
        AudioServicesPlaySystemSoundWithCompletion(kSystemSoundID_Vibrate) {
            let ms = Int(Date().timeIntervalSince(t0) * 1000)
            DispatchQueue.main.async { done(ms) }
        }
        return AVAudioSession.sharedInstance().allowHapticsAndSystemSoundsDuringRecording
    }

    /// Whether a vibration most likely ran, from how long iOS took to finish it: a played system
    /// vibration lasts about 400 ms; one iOS dropped finishes at once (the 11:50 PM presses: 24
    /// and 2 ms, and he felt nothing). A reading, not a proof.
    static func vibrated(ms: Int) -> Bool { ms >= 200 }

    private static var listenSound: SystemSoundID = 0

    /// The listening cue as a system sound, when the player refused or stalled. Returns false
    /// when the file cannot be registered.
    @discardableResult
    static func listenSystemSound() -> Bool {
        if listenSound == 0 {
            guard let url = ActionOut.bundled("ptt_listen"),
                  AudioServicesCreateSystemSoundID(url as CFURL, &listenSound) == noErr else { return false }
        }
        guard SpeakerGuard.shared.allows("button-listen") else { return true } // held: a sound, not on the speaker
        AudioServicesPlaySystemSound(listenSound)
        return true
    }

    /// Muted ("Muted: mic and voice off"): a talk press records nothing. After the refusal's thud
    /// and two buzzes (fail), three quick taps say why (no voice: muted means no speech).
    static func muted() {
        for i in 0..<3 {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.0 + Double(i) * 0.15) {
                AudioServicesPlaySystemSound(1519) // a short "peek" tap (Taptic Engine)
            }
        }
    }

    /// A speed step clicked in (a side key held while a reply speaks): one short "peek" tap.
    static func speedTick() { AudioServicesPlaySystemSound(1519) }

    /// The speed cannot go further: the gentle "nope" (three faint pulses, the Taptic Engine's own).
    static func speedLimit() { AudioServicesPlaySystemSound(1521) }

    static func fail() {
        AudioServicesPlaySystemSound(kSystemSoundID_Vibrate)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { AudioServicesPlaySystemSound(kSystemSoundID_Vibrate) }
        if UIApplication.shared.applicationState == .active {
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }
}

/// The by-ear confirmation of a selection: the agent's spoken name in its own voice (a clip
/// made on the phone once (NativeSpeaker, since 2026-12-17) and cached on disk, so it plays at once and offline),
/// else n - 1 beeps; the "no such agent" tone; vibration when audio cannot start.
/// Locked: the app has the few seconds a Bluetooth notification gives it, and starts its own
/// audio (a mixable playback session when nothing else configured one).
final class ButtonSay: NSObject, AVAudioPlayerDelegate {
    static let shared = ButtonSay()
    private var player: AVAudioPlayer?
    private var fetching: Set<String> = []

    private var dir: URL {
        let d = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("button-names", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }
    private func file(_ p: ButtonPin) -> URL { dir.appendingPathComponent(p.clipKey + ".audio") }

    /// Fetch the clips not cached yet; drop clips no pin uses any more.
    func prefetch(_ pins: [ButtonPin]) {
        let phrases = ["No previous agent", "That agent is not here now"].map { ButtonPin(sid: "phrase", name: $0, voice: nil, speed: nil) }
        let keep = Set((pins + phrases).map { $0.clipKey + ".audio" })
        for f in (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? [] where !keep.contains(f) {
            try? FileManager.default.removeItem(at: dir.appendingPathComponent(f))
        }
        for p in pins { fetch(p) }
    }

    /// Names waiting to be made, one at a time (on the phone since 2026-12-17: a list of pins at
    /// once would queue on the one speech engine and hit each clip's 12 s cap). Main thread.
    private var waiting: [(ButtonPin, URL)] = []
    private var making = false

    private func fetch(_ p: ButtonPin) {
        let url = file(p)
        guard !p.name.isEmpty, !FileManager.default.fileExists(atPath: url.path), !fetching.contains(p.clipKey),
              let base = NativeEventLog.shared.baseURL else { return }
        fetching.insert(p.clipKey)
        waiting.append((p, url))
        makeNext(base)
    }

    private func makeNext(_ base: URL) {
        guard !making, !waiting.isEmpty else { return }
        making = true
        let (p, url) = waiting.removeFirst()
        PTTHTTP.tts(base: base, text: "\(p.name).", voice: p.voice, speed: p.speed, path: "native-name-clip") { data in
            DispatchQueue.main.async {
                self.fetching.remove(p.clipKey)
                if let data, (try? NativeAudio.decode(data)) != nil { try? data.write(to: url, options: .atomic) }
                PushToTalkLink.tele("button-name-clip", ["ok": data != nil, "where": "phone"])
                self.making = false
                self.makeNext(base)
            }
        }
    }

    /// The cached name clip of a pin, if fetched (the Action button says the target's name too).
    func cachedClip(_ p: ButtonPin) -> Data? { try? Data(contentsOf: file(p)) }

    /// Talk-back muted on the page (Action button settings, talkBack, 2026-11-17): nothing is said.
    private var muted: Bool { !ActionStore.load().talkBack }

    /// done(how) as the confirmation starts: "clip", "beeps", "vibrate" or "muted" (a vibration).
    func name(_ p: ButtonPin, index: Int, done: (String) -> Void) {
        if muted {
            vibrate(times: 1)
            return done("muted")
        }
        if let d = try? Data(contentsOf: file(p)), (try? AVAudioPlayer(data: d)) != nil {
            // A spoken cue: it asks the speech owner (SpeechOwner.swift), which silences any voice first.
            SpeechOwner.shared.claim(SpeechClaim(who: "cue", kind: .cue, sid: p.sid, turn: "")) { ans in
                guard case .go(let t) = ans else { return }
                self.cueToken = t
                if self.play(d) { SpeechOwner.shared.sound("cue", on: true) } else { SpeechOwner.shared.release(t, who: "cue", why: "failed") }
            }
            return done("clip")
        }
        fetch(p) // for next time
        if play(ButtonTones.wav(ButtonTones.count(index))) { return done("beeps") }
        vibrate(times: min(index + 1, 5))
        done("vibrate")
    }

    func noSuchAgent() {
        if play(ButtonTones.wav(ButtonTones.noSuchAgent)) { return }
        ButtonCue.fail()
    }

    /// A few words in the system voice ("No previous agent."): a clip fetched once and cached;
    /// until it is (or muted), the "no such agent" tone.
    func phrase(_ text: String) {
        let p = ButtonPin(sid: "phrase", name: text.hasSuffix(".") ? String(text.dropLast()) : text, voice: nil, speed: nil)
        if !muted, let d = try? Data(contentsOf: file(p)), (try? AVAudioPlayer(data: d)) != nil {
            SpeechOwner.shared.claim(SpeechClaim(who: "cue", kind: .cue, sid: "", turn: "")) { ans in
                guard case .go(let t) = ans else { return }
                self.cueToken = t
                if self.play(d) { SpeechOwner.shared.sound("cue", on: true) } else { SpeechOwner.shared.release(t, who: "cue", why: "failed") }
            }
            return
        }
        fetch(p) // for next time
        noSuchAgent()
    }

    private func play(_ data: Data) -> Bool {
        // The speaker gate (SpeakerGate.swift): his headset went away, not his choice.
        guard SpeakerGuard.shared.allows("button-say") else { return false }
        if NativeAudio.shared.engineHint {
            // One audio owner (build 18): the name and the beeps on VoiceCore's engine, with no
            // category change and no activation here (the session is the lock's, already active).
            player?.stop()
            player = nil
            engineSaying = true
            NativeAudio.shared.playClip(id: "button-say", data: data) { [weak self] _ in
                guard let self, self.engineSaying else { return }
                self.engineSaying = false
                self.cueDone("said")
            }
            return true
        }
        let s = AVAudioSession.sharedInstance()
        do {
            if s.category != .playAndRecord && s.category != .playback {
                // a mixable session may start in the background
                try SessionTrace.run("setCategory(playback,mix)", who: "button.say") { try s.setCategory(.playback, options: [.mixWithOthers]) }
            }
            // Push to Talk has the session active (a transmission, or the agent kept as the
            // speaker): it is the system's to activate (Apple), and it is active already.
            if !PushToTalkLink.shared.sessionLive {
                try SessionTrace.run("setActive(true)", who: "button.say") { try s.setActive(true) }
            }
            let p = try AVAudioPlayer(data: data)
            p.delegate = self
            player?.stop()
            player = p
            guard p.play() else { player = nil; return false }
            return true
        } catch {
            PushToTalkLink.tele("button-say-fail", ["err": error.localizedDescription, "appState": PushToTalkLink.appState()])
            return false
        }
    }

    func audioPlayerDidFinishPlaying(_ p: AVAudioPlayer, successfully flag: Bool) {
        DispatchQueue.main.async {
            if p === self.player { self.player = nil; self.cueDone("said") }
        }
    }

    private var cueToken: Int?

    /// The spoken name is over (or stopped): the floor goes back.
    private func cueDone(_ why: String) {
        guard let t = cueToken else { return }
        cueToken = nil
        SpeechOwner.shared.sound("cue", on: false)
        SpeechOwner.shared.release(t, who: "cue", why: why)
    }

    /// The speech owner gives the floor to another voice: the name stops now (main thread).
    private var engineSaying = false

    func stop() {
        guard cueToken != nil else { return }
        player?.stop()
        player = nil
        if engineSaying { engineSaying = false; NativeAudio.shared.stopClip(id: "button-say") }
        cueDone("stopped")
    }

    private func vibrate(times: Int) {
        for i in 0..<max(1, times) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.45 * Double(i)) { AudioServicesPlaySystemSound(kSystemSoundID_Vibrate) }
        }
    }
}

/// The recording in progress in the app, whoever started it: a Push to Talk transmission (a
/// Bluetooth button's hold or tap, the lock screen talk button) or the app's own (the Action
/// button, Siri, the Lock Screen control). So one button can talk while another sends it,
/// sends it silently or cancels it (the catalogue's "This dictation" actions; the page's own
/// dictations are the page's: app.js dictationAct). Main thread.
enum NativeDictation {
    /// A message held back after a button's release (its hold-back window, or decided but its
    /// recording not finished yet) counts: Cancel and Send silently still reach it (holdback.js).
    static var open: Bool {
        PushToTalkLink.shared.transmitting || OwnMicLink.shared.micOpen || PushToTalkLink.shared.heldBack
            || MainActor.assumeIsolated { ActionTalk.shared.recording || ActionTalk.shared.starting }
    }

    /// kind: "send", "quiet" (sent, its reply not spoken), "cancel" (nothing sent), "text" (the
    /// app has no text field: nothing is done, "cannot"). Returns what it acted on: "ptt",
    /// "action", "recent" (cancel: the newest recording not yet with the bridge, under 30 s),
    /// "cannot", "own" (the own mic's press, OwnMic.swift) or "nothing".
    @discardableResult
    static func act(_ kind: String, why: String) -> String {
        let ptt = PushToTalkLink.shared
        let out: String
        if kind == "text" {
            out = open ? "cannot" : "nothing"
        } else if ptt.transmitting {
            if kind == "cancel" { ptt.discard(why: why) } else {
                if kind == "quiet" { ptt.markQuiet() }
                ptt.talk(false)
            }
            out = "ptt"
        } else if OwnMicLink.shared.micOpen {
            if kind == "quiet" { OwnMicLink.shared.markQuiet() }
            _ = OwnMicLink.shared.release(drop: kind == "cancel")
            out = "own"
        } else if MainActor.assumeIsolated({ () -> Bool in
            let a = ActionTalk.shared
            guard a.recording || a.starting else { return false }
            if kind == "cancel" { _ = a.cancel(why: "button-cancel") } else {
                if kind == "quiet" { PushToTalkLink.shared.markQuiet() }
                _ = a.stop(why: kind == "quiet" ? "button-quiet" : "button-send")
            }
            return true
        }) {
            out = "action"
        } else if ptt.heldBack, ptt.holdBackDecide(kind == "cancel" ? .cancel : kind == "quiet" ? .quiet : .send) {
            out = "held" // the message a button's release holds back: decided now
        } else if kind == "cancel" {
            out = ptt.discard(why: why) == "nothing" ? "nothing" : "recent"
        } else {
            out = "nothing"
        }
        PushToTalkLink.tele("dictation-act", ["kind": kind, "on": out, "why": why, "appState": PushToTalkLink.appState()])
        return out
    }

    /// The falling two-note cancel cue (the Action button's own sound), for a cancel away from the page.
    static func cancelCue() {
        MainActor.assumeIsolated { _ = ActionTalk.shared.cues.play(.cancelled) }
    }
}

/// A phone or FaceTime call is going on (CallKit's observer, read only): a button's tap never
/// touches it (loop L-114: never answers or hangs up), and other media is not paused then.
enum PhoneCallWatch {
    private static let observer = CXCallObserver()
    static var active: Bool { observer.calls.contains { !$0.hasEnded } }
}

// MARK: - plugin (Capacitor.Plugins.ButtonLink)

@objc(ButtonLinkPlugin)
public class ButtonLinkPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ButtonLinkPlugin"
    public let jsName = "ButtonLink"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setMap", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPins", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "dictation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "use", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "forget", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "find", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "learnStart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "learnStop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "simulate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setWatch", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTalkMic", returnType: CAPPluginReturnPromise),
    ]
    private var link: ButtonLink { ButtonLink.shared }

    /// The page listens for buttons (it is mounted and awake enough to have registered).
    var listening: Bool { hasListeners("button") }

    override public func load() {
        DispatchQueue.main.async { ButtonLink.shared.plugin = self }
    }

    func send(_ name: String, _ data: [String: Any]) { notifyListeners(name, data: data) }

    private func plain(_ o: JSObject?) -> [String: Any] {
        guard let o = o else { return [:] }
        if let d = try? JSONSerialization.data(withJSONObject: o), let v = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { return v }
        return o
    }

    private func answer(_ call: CAPPluginCall, _ r: Result<[String: Any], BLEFail>) {
        switch r {
        case .success(let d): call.resolve(["ok": true, "data": d])
        case .failure(let f): call.resolve(["ok": false, "code": f.code, "message": f.message])
        }
    }

    @objc func status(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.link.plugin = self
            var s = self.link.engine.status()
            s["lockTalk"] = ["enabled": LockTalkSettings.enabled, "joined": PushToTalkLink.shared.joined]
            s["listenCue"] = self.link.lastListenCue
            s["lastPick"] = self.link.lastPick
            call.resolve(s)
        }
    }

    /// {map, talkTo: {mode, sid, name}, agents: {operator, lastSpoke: {sid, name, voice, speed}}}:
    /// the page's map, kept for when the page is frozen.
    @objc func setMap(_ call: CAPPluginCall) {
        var m: [String: Any] = ["map": plain(call.getObject("map")), "talkTo": plain(call.getObject("talkTo")), "agents": plain(call.getObject("agents"))]
        if let on = call.getBool("pressSounds") { m["pressSounds"] = on } // the press and release sounds switch (pressSound)
        if let on = call.getBool("doublePressNext") { m["doublePressNext"] = on } // a playing reply: a double press is the next message
        if let s = call.getDouble("holdBackSec") { m["holdBackSec"] = s } // the hold-back window after a talk's release
        // {sid, turn_id, texts, latest_from, voice, speed, name?}: the page's latest message (rule A),
        // and when it came (an app's own reply away after it wins, ReplyRecord.latest).
        let now = Date().timeIntervalSince1970 * 1000
        if let top = call.getObject("top") { m["top"] = plain(top); m["topAt"] = now }
        // topSid (2026-12-03): the session the page judged, with a top or without one (nothing newer
        // than his last message there): stamped now, so a reply the app heard away before this word
        // is not "newer" than it (ReplyRecord.latest judged). An older page sends none.
        if let s = call.getString("topSid"), !s.isEmpty { m["judgedSid"] = s; m["judgedAt"] = now }
        // A single tap pauses another app's media (SingleTap; on unless the page sent it off).
        if let on = call.getBool("pauseOtherMedia") { m["pauseOtherMedia"] = on }
        // The page is taking words now (a "Hey" message): kept in memory, renewed every 20 s while on.
        let listening = call.getBool("listening")
        // The page took over replies the app parked (rule F): clearParked true (all) or [sid].
        let clearAll = call.getBool("clearParked") == true
        let clear = call.getArray("clearParked") as? [String] ?? []
        DispatchQueue.main.async {
            if clearAll { self.link.engine.store.parked = [] }
            for s in clear { self.link.engine.store.unpark(s) }
            if let listening { self.link.pageListening = (listening, Date()) }
            self.link.engine.setMap(m)
            self.link.noteSwitch(why: "page") // the page switched sessions: the pause place goes
            call.resolve()
        }
    }

    /// {pins: [{sid, name, voice, speed}], recent?: [...], agents?: [...]}: the pinned agents in
    /// his order (3 presses: the second), the agents he has been talking to, newest first (a
    /// double press swaps), and the agents a press count names.
    @objc func setPins(_ call: CAPPluginCall) {
        let list = { (k: String) -> [ButtonPin]? in (call.getArray(k) as? [JSObject]).map { ButtonPin.list($0.map { self.plain($0) }) } }
        let pins = list("pins") ?? []
        let recent = list("recent"), agents = list("agents")
        DispatchQueue.main.async {
            self.link.setPins(pins, recent: recent, agents: agents)
            call.resolve(["ok": true, "count": pins.count])
        }
    }

    /// {do: send | quiet | cancel | text}: the page found no dictation of its own, so the app's
    /// recording in progress (whoever started it) gets it. {acted: ptt | action | recent | cannot | nothing}.
    @objc func dictation(_ call: CAPPluginCall) {
        let kind = call.getString("do") ?? ""
        guard ["send", "quiet", "cancel", "text"].contains(kind) else { return call.resolve(["acted": "nothing"]) }
        DispatchQueue.main.async { call.resolve(["acted": NativeDictation.act(kind, why: "page")]) }
    }

    /// iOS asks Allow / Deny on the phone first.
    @objc func use(_ call: CAPPluginCall) {
        let id = call.getString("id") ?? ""
        let name = call.getString("name")
        DispatchQueue.main.async {
            self.link.engine.use(id: id, name: name) { r in
                // His button: lock screen talk joins now (no switch; iOS asks its permission the first time).
                if case .success(let d) = r, d["already"] == nil { PushToTalkLink.shared.buttonPaired() }
                self.answer(call, r)
            }
        }
    }

    @objc func forget(_ call: CAPPluginCall) {
        let id = call.getString("id") ?? ""
        DispatchQueue.main.async {
            let ok = self.link.engine.forget(id)
            PushToTalkLink.shared.sync(why: "button forgotten") // the last one gone: the channel is left
            call.resolve(["ok": ok])
        }
    }

    @objc func find(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.link.engine.find()
            call.resolve(self.link.engine.status())
        }
    }

    /// {id, key?, label?, presses?}
    @objc func learnStart(_ call: CAPPluginCall) {
        let id = call.getString("id") ?? ""
        let key = call.getString("key")
        let label = call.getString("label")
        let n = call.getInt("presses") ?? 3
        DispatchQueue.main.async { self.answer(call, self.link.engine.learnStart(id: id, key: key, label: label, presses: n)) }
    }

    /// {save}: false cancels.
    @objc func learnStop(_ call: CAPPluginCall) {
        let save = call.getBool("save") ?? true
        DispatchQueue.main.async { call.resolve(self.link.engine.learnStop(save: save)) }
    }

    /// {name, state: idle|listening|sending|thinking|replied|failed, cue?: listening|sent|replied|failed,
    /// preview?}: what a watch shows (PineTime). {ok, watches}: how many watches are connected.
    @objc func setWatch(_ call: CAPPluginCall) {
        var o: [String: Any] = ["name": call.getString("name") ?? "", "state": call.getString("state") ?? ""]
        if let c = call.getString("cue") { o["cue"] = c }
        if let p = call.getString("preview") { o["preview"] = p }
        guard let s = WatchStatus(page: o) else { return call.resolve(["ok": false, "why": "bad state"]) }
        DispatchQueue.main.async {
            self.link.setWatch(s)
            call.resolve(["ok": true, "watches": self.link.engine.watchIds.count])
        }
    }

    /// {mic: "pendant" | "headset"}: which microphone a talk uses while an Omi pendant is linked
    /// (Settings > Connect a button). Answers {ok, mic}.
    @objc func setTalkMic(_ call: CAPPluginCall) {
        let m = TalkMic.parse(call.getString("mic"))
        DispatchQueue.main.async {
            OmiPendant.shared.setTalkMic(m)
            call.resolve(["ok": true, "mic": m.rawValue])
            self.send("devices", self.link.engine.status())
        }
    }

    /// Selftest only (simulator, FV_BLE_FAKE=buttons or omi): {op: send|vanish|reappear|writes, id, hex, char}.
    @objc func simulate(_ call: CAPPluginCall) {
        let op = call.getString("op") ?? ""
        let id = call.getString("id") ?? FakeButtonRadio.pryme
        let hex = call.getString("hex") ?? ""
        let ch = call.getString("char") ?? "FFE1"
        DispatchQueue.main.async {
            guard let r = self.link.engine.transport as? FakeButtonRadio else { return call.resolve(["ok": false, "why": "not the fake radio"]) }
            switch op {
            case "send": call.resolve(["ok": r.send(id, hex, char: ch)])
            case "vanish": r.vanish(id); call.resolve(["ok": true])
            case "reappear": r.reappear(id); call.resolve(["ok": true])
            // What the app wrote to a device (the pendant's motor), as characteristic and hex.
            case "writes": call.resolve(["ok": true, "writes": r.writes.filter { $0.id == id }.map { ["char": $0.char, "hex": $0.data.map { String(format: "%02X", $0) }.joined()] }])
            default: call.resolve(["ok": false])
            }
        }
    }
}
