// NavPause.swift: the shell of the pause for navigation directions (2026-12-01). Rules in
// NavPausePure.swift (ios/scripts/test-navpause.sh).
//
// Read-only on the audio session: it reads isOtherAudioPlaying and
// secondaryAudioShouldBeSilencedHint about four times a second, only while a reply plays with
// the setting on (or while it holds its own pause). It never sets the category, mode, options,
// route or activation. Pause and resume go through NowPlayingLink.handle (by "nav"), the same
// path as the lock screen's Pause and Play; by "nav", the page and BgVoice resume at the start of
// the interrupted sentence (NavPauseRules.resumeAt), the Action button's reply from its spot.
//
// Logs: nav-audio {otherAudio, hint, appState, reply, owner} whenever a reading or the app state
// changes (one drive shows whether the values move in the background and locked), and nav-pause
// {act, owner, why, ms, otherAudio, hint, appState, locked} for each pause, resume, drop and skip
// (a skip names its reason: latched, off, owner, page away, talk; once per stretch of audio).

import AVFoundation
import UIKit

final class NavPause {
    static let shared = NavPause()

    // All state on the main thread.
    private var machine = NavPauseMachine()
    private var timer: DispatchSourceTimer?
    private let q = DispatchQueue(label: "agentoperator.navpause", qos: .utility)
    private var reply: NPState = .none
    private var owner: String?
    private var lastLogged = ""

    private static func now() -> Double { Date().timeIntervalSince1970 }

    private func enabledNow() -> Bool {
        let st = ActionStore.load()
        return NavPauseMode.parse(st.pauseForNav).on(driving: st.driving || DrivingMotion.shared.drivingNow)
    }

    private static var locked: Bool { !UIApplication.shared.isProtectedDataAvailable }

    private static func appState() -> String {
        switch UIApplication.shared.applicationState {
        case .active: return "active"
        case .background: return "background"
        default: return "inactive"
        }
    }

    /// From NowPlayingLink.refresh (main thread): the reply as the lock screen shows it. Only
    /// starts or stops the poll; never acts on the reply from here.
    func replyChanged(_ st: NPState, owner: String?) {
        reply = st
        self.owner = owner
        update()
    }

    /// Any command other than ours reached the reply (main thread, NowPlayingLink.handle).
    func otherCommand() {
        let a = machine.otherCommand()
        if a != .none { perform(a, other: nil, hint: nil) }
        update()
    }

    private func update() {
        let want = NavPauseMachine.wantsPoll(enabled: machine.holding || enabledNow(), reply: reply, owner: owner, holding: machine.holding)
        if want, timer == nil {
            machine.pollStarted() // other audio on the first reading predates the reply: latched
            let t = DispatchSource.makeTimerSource(queue: q)
            t.schedule(deadline: .now(), repeating: NavPauseRules.pollSec, leeway: .milliseconds(50))
            t.setEventHandler { [weak self] in
                // Two plain reads; nothing on the session is changed.
                let s = AVAudioSession.sharedInstance()
                let other = s.isOtherAudioPlaying
                let hint = s.secondaryAudioShouldBeSilencedHint
                DispatchQueue.main.async { self?.feed(other: other, hint: hint) }
            }
            timer = t
            t.resume()
        } else if !want, let t = timer {
            t.cancel()
            timer = nil
        }
    }

    private func feed(other: Bool, hint: Bool) {
        guard timer != nil else { return }
        let app = Self.appState()
        let locked = Self.locked
        let key = "\(other)/\(hint)/\(app)/\(locked)"
        if key != lastLogged {
            lastLogged = key
            NativeEventLog.shared.send("nav-audio", ["otherAudio": other, "hint": hint, "appState": app, "locked": locked,
                                                     "reply": reply.rawValue, "owner": owner ?? ""])
        }
        let a = machine.step(now: Self.now(), prompt: NavPauseRules.prompt(otherAudio: other, hint: hint),
                             enabled: enabledNow(), reply: reply, owner: owner,
                             appActive: app == "active", talkOpen: NativeTalk.shared.isOpen)
        if a != .none { perform(a, other: other, hint: hint) }
        update()
    }

    private func perform(_ a: NavAct, other: Bool?, hint: Bool?) {
        var log: [String: Any] = ["appState": Self.appState(), "locked": Self.locked]
        if let other { log["otherAudio"] = other }
        if let hint { log["hint"] = hint }
        switch a {
        case .none: return
        case .pause(let o):
            log["act"] = "pause"; log["owner"] = o
            NativeEventLog.shared.send("nav-pause", log)
            NowPlayingLink.shared.handle(.pause, by: "nav")
        case .resume(let o, let ms, let cap):
            log["act"] = cap ? "resume-cap" : "resume"; log["owner"] = o; log["ms"] = ms
            NativeEventLog.shared.send("nav-pause", log)
            NowPlayingLink.shared.handle(.play, by: "nav")
        case .drop(let o, let why):
            log["act"] = "drop"; log["owner"] = o; log["why"] = why
            NativeEventLog.shared.send("nav-pause", log)
        case .skip(let o, let why):
            log["act"] = "skip"; log["owner"] = o; log["why"] = why
            NativeEventLog.shared.send("nav-pause", log)
        }
    }
}
