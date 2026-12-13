// SpeechOwner.swift: the one speech owner on the phone (2026-11-12). Rules in SpeechOwnerPure.swift.
//
// Every producer of speech asks here before it makes a sound, and is refused at the player
// itself without the floor:
//  - the page (Capacitor.Plugins.SpeechOwner: claim / report / release / reset); its clips play
//    through VoiceCore's players, and AgentAudio.play refuses a page speech clip whose grant is
//    not the current one (ENOTOWNER), so a page that missed a revoke cannot sound;
//  - BgVoice, ActionReply, PTTReplyWatcher and the spoken name cue ask through claim() and check
//    mayStart() right before each player starts.
// A start he asked for stops the holder first (its stop handler), and is told to go only once
// that producer confirmed it is silent (or after a short deadline: a frozen page cannot sound).
// The native side is the authority whenever the shell runs; the page defers to it.
//
// Invariant: VoiceCore's players (the page's speech clips, BgVoice's) and the AVAudioPlayer
// speakers report when they start and stop sounding. Two producers sounding at once is logged
// as speech-overlap and the one without the floor is stopped.
//
// Telemetry (no words): speech-owner {act: grant | wait | deny | preempt | confirm | release |
// revoke | reset | stale | silent, who, kind, sid, turn, by, why, token, ms}, speech-overlap
// {who, with, holder, stopped}. silent (rule 8): away, the holder of a reply was not heard
// within mustSoundWithin of its grant and lost the floor.

import Capacitor
import Foundation
import UIKit

enum SpeechAnswer: Equatable {
    case go(Int)
    case wait(String)
    case deny(String)
}

final class SpeechOwner {
    static let shared = SpeechOwner()
    private let lock = NSLock()
    private var a = SpeechArbiter()
    /// Producer -> stop it now (why, then call done once it is silent). Called on the main thread.
    private var stoppers: [String: (String, @escaping () -> Void) -> Void] = [:]
    private var slotOwners: [String: String] = [:] // VoiceCore player id -> producer (speech only)
    private var pending: [Int: (SpeechAnswer) -> Void] = [:] // granted after a stop: told when it may start
    /// The page's speech players (AgentAudio ids), to silence natively when it loses the floor.
    private var pageSlots: Set<String> = []
    func pageIds() -> Set<String> { lock.lock(); defer { lock.unlock() }; return pageSlots }
    /// Main thread: the holder changed (NowPlaying routes the lock screen to it).
    var onHolder: ((String?) -> Void)?
    /// Main thread: the holder changed, for the status sounds (StatusCues: no thinking pad or
    /// sending tick over a reply, as the page's statesound.js).
    var onHolderStatus: ((String?) -> Void)?
    /// Main thread: to the page ({type: revoked, token, by, why}).
    var emit: (([String: Any]) -> Void)?
    static let confirmDeadline: Double = 0.8

    private func with<T>(_ f: (inout SpeechArbiter) -> T) -> T { lock.lock(); defer { lock.unlock() }; return f(&a) }
    private static func now() -> Double { Date().timeIntervalSince1970 }

    /// The native producers answer from the start (an intent can launch the app with no page).
    /// Stop handlers run on the main thread; each calls done once its sound has stopped.
    init() {
        slotOwners["bgv-speech"] = "bgvoice"
        slotOwners["action-name"] = "cue" // the agent's name at the start of a talk (ActionCues)
        stoppers["bgvoice"] = { why, done in BgVoice.shared.yieldFloor(why: why, done: done) }
        stoppers["action"] = { why, done in
            MainActor.assumeIsolated { ActionTalk.shared.reply.cancel(why: "floor: " + why) } // AVAudioPlayer.stop is immediate
            done()
        }
        stoppers["ptt"] = { why, done in
            PushToTalkLink.shared.stopReply(why: "floor: " + why)
            done()
        }
        stoppers["cue"] = { _, done in
            ButtonSay.shared.stop()
            NativeAudio.shared.async("speech owner: cue stops") { NativeAudio.shared.stop(id: "action-name"); done() }
        }
        // Rule 8 (away): the arbiter refuses a producer the reply it held silently until the app
        // is in front again.
        let nc = NotificationCenter.default
        nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.with { $0.away = true }
        }
        nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.with { $0.away = false }
        }
        DispatchQueue.main.async { [weak self] in
            let away = UIApplication.shared.applicationState == .background
            self?.with { $0.away = away }
        }
    }

    func register(_ who: String, stop: @escaping (String, @escaping () -> Void) -> Void) {
        lock.lock(); stoppers[who] = stop; lock.unlock()
    }

    var holder: String? { with { $0.holder } }
    func mayStart(_ token: Int) -> Bool { with { $0.mayStart(token) } }
    func holds(_ who: String, _ token: Int?) -> Bool { guard let token else { return false }; return with { $0.mayStart(token) && $0.holder == who } }

    /// Ask for the floor. done (main thread): go(token), wait(why) or deny(why).
    func claim(_ c: SpeechClaim, done: @escaping (SpeechAnswer) -> Void) {
        // The own mic is open (OwnMic.swift): an automatic reply waits for his release (asked
        // again, as for a held floor); what he asks for himself still goes.
        if c.kind == .reply, OwnMicLink.micOpenNow { return DispatchQueue.main.async { done(.wait("own mic open")) } }
        // The speaker gate (SpeakerGate.swift): his headset went away and he has not chosen the
        // speaker. The page and BgVoice play through VoiceCore, whose player holds them and tells
        // the page (audioRouteLost); the other producers (AVAudioPlayer speakers) wait here.
        if c.who != "page", c.who != "bgvoice", !SpeakerGuard.shared.allows("floor:" + c.who) {
            return DispatchQueue.main.async { done(.wait("headset gone")) }
        }
        let v = with { $0.request(c, now: Self.now()) }
        var e: [String: Any] = ["who": c.who, "kind": c.kind.rawValue, "sid": c.sid, "turn": c.turn]
        switch v {
        case .granted(let t):
            e["act"] = "grant"; e["token"] = t
            log(e)
            holderChanged()
            if c.kind == .reply { watchSilence(t) }
            // A producer told to stop (a revoke a moment ago) has not confirmed yet: wait for it.
            lock.lock()
            let now = a.mayStart(t)
            if !now { pending[t] = done }
            lock.unlock()
            if now { DispatchQueue.main.async { done(.go(t)) } }
        case .wait(let why):
            DispatchQueue.main.async { done(.wait(why)) } // not logged: a waiter asks again often
        case .deny(let why):
            e["act"] = "deny"; e["why"] = why
            log(e)
            DispatchQueue.main.async { done(.deny(why)) }
        case .afterStop(let t, let old):
            e["act"] = "preempt"; e["token"] = t; e["stop"] = old.claim.who; e["stopKind"] = old.claim.kind.rawValue
            log(e)
            lock.lock(); pending[t] = done; lock.unlock()
            holderChanged()
            stopProducer(old, why: "\(c.who) \(c.kind.rawValue)")
            if c.kind == .reply { watchSilence(t) }
        }
    }

    /// Rule 8 (SpeechOwnerPure.swift): with the app in the background or locked, the holder of an
    /// automatic reply must be heard within mustSoundWithin seconds of its grant, else it loses
    /// the floor: it is stopped (the page is told "revoked" by "silent" and hands the reply to the
    /// shell's background voice) and refused that reply while away. 2026-11-12 10:42: the page
    /// held the floor for a reply 40 s behind the lock screen and nothing was heard.
    private func watchSilence(_ token: Int) {
        let wait = with { $0.mustSoundWithin }
        DispatchQueue.main.asyncAfter(deadline: .now() + wait + 0.05) { [weak self] in
            guard let self, UIApplication.shared.applicationState != .active else { return }
            guard let g = self.with({ $0.dropSilent(token, now: Self.now()) }) else { return }
            self.log(["act": "silent", "who": g.claim.who, "kind": g.claim.kind.rawValue, "sid": g.claim.sid, "turn": g.claim.turn,
                      "token": g.token, "ms": Int((Self.now() - g.at) * 1000)])
            self.holderChanged()
            self.stopProducer(g, why: "silent")
        }
    }

    #if targetEnvironment(simulator)
    func setMustSound(_ s: Double) { with { $0.mustSoundWithin = max(0.5, s) } }
    #endif

    /// VoiceCore (engine queue): a speech player rendered its frames, so it is heard (rule 7).
    func rendered(_ id: String) {
        lock.lock(); let who = slotOwners[id]; lock.unlock()
        guard let who else { return }
        with { $0.heard(who, now: Self.now()) }
    }

    /// Tell a producer to stop; the floor waits for its confirm (or the deadline).
    private func stopProducer(_ g: SpeechGrant, why: String) {
        let tok = g.token
        let who = g.claim.who
        let stop: ((String, @escaping () -> Void) -> Void)? = { lock.lock(); defer { lock.unlock() }; return stoppers[who] }()
        var once = false
        let ol = NSLock()
        let confirm: (Bool) -> Void = { [weak self] forced in
            ol.lock(); let first = !once; once = true; ol.unlock()
            guard first, let self else { return }
            self.confirmed(tok, who: who, forced: forced)
        }
        DispatchQueue.main.async {
            if let stop { stop(why) { confirm(false) } } else { confirm(false) }
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.confirmDeadline) { confirm(true) }
        }
    }

    private func confirmed(_ token: Int, who: String, forced: Bool) {
        let (ready, cur): (Bool, Int?) = with { ($0.confirm(token), $0.current?.token) }
        log(["act": "confirm", "who": who, "token": token, "forced": forced])
        guard ready, let cur else { return }
        lock.lock(); let go = pending.removeValue(forKey: cur); lock.unlock()
        if let go { DispatchQueue.main.async { go(.go(cur)) } }
    }

    /// The producer is done with its turn on the floor.
    func release(_ token: Int?, who: String, why: String = "") {
        guard let token else { return }
        let held = with { $0.release(token) }
        lock.lock(); let waiter = pending.removeValue(forKey: token); lock.unlock()
        if let waiter { DispatchQueue.main.async { waiter(.wait("released")) } }
        if held {
            log(["act": "release", "who": who, "token": token, "why": why])
            holderChanged()
        }
    }

    /// The holder's state (alive, paused or not).
    func report(_ token: Int, paused: Bool) { with { $0.report(token, paused: paused, now: Self.now()) } }

    /// A talk starts (VoiceBarge): the floor is free; its holder is told to stop (the page drops
    /// its queue as on a hold). The callers stop the native players themselves.
    func revokeAll(why: String) {
        guard let g = with({ $0.revokeAll() }) else { return }
        log(["act": "revoke", "who": g.claim.who, "token": g.token, "why": why])
        holderChanged()
        stopProducer(g, why: why)
    }

    /// The page arms BgVoice on its way to the background (from page to bgvoice), and disarms it
    /// on return (back). The giver flushed its queue first; its players are silenced to be sure.
    func handOver(from: String, to: String) {
        let g = with { $0.handOver(from: from, to: to) }
        log(["act": "handover", "who": from, "to": to, "token": g?.token ?? 0])
        guard g != nil else { return }
        holderChanged()
        if from == "page" {
            let ids = pageIds()
            NativeAudio.shared.async("speech owner: page handed over") { for id in ids { NativeAudio.shared.stop(id: id) } }
        }
    }

    /// The page loaded again: whatever it held is gone.
    func reset(_ who: String) {
        if let g = with({ $0.reset(who) }) {
            log(["act": "reset", "who": who, "token": g.token])
            holderChanged()
        }
        if who == "page" { lock.lock(); pageSlots = []; lock.unlock() }
    }

    // MARK: the page's players (AgentAudio, engine queue)

    /// AgentAudio.play for a page speech clip: allowed only with the current page grant.
    func pagePlay(id: String, grant: Int?) -> Bool {
        lock.lock()
        pageSlots.insert(id)
        slotOwners[id] = "page"
        let ok = grant.map { a.mayStart($0) && a.holder == "page" } ?? false
        lock.unlock()
        if !ok { log(["act": "refused", "who": "page", "token": grant ?? -1, "holder": holder ?? ""]) }
        return ok
    }

    /// VoiceCore (engine queue): a player started (on) or stopped sounding. Started is not heard
    /// yet: rendered() says so once its frames move (rule 7).
    func slot(_ id: String, on: Bool, heard: Bool = false) {
        lock.lock(); let who = slotOwners[id]; lock.unlock()
        guard let who else { return }
        sound(who, on: on, heard: heard)
    }

    /// A speech player of `who` starts or stops sounding (any thread). heard: audible as it
    /// starts (an AVAudioPlayer, the page's WebKit audio).
    func sound(_ who: String, on: Bool, heard: Bool = true) {
        guard let o = with({ $0.sound(who, on: on, now: Self.now(), heard: heard) }) else { return }
        // Two voices at once: never meant to happen. Loud, and the one without the floor stops.
        let stopWho = o.holder == o.who ? o.with : [o.who]
        CAPLog.print("SpeechOwner: OVERLAP \(o.who) with \(o.with) holder \(o.holder ?? "none")")
        log(["act": "overlap", "who": o.who, "with": o.with.joined(separator: ","), "holder": o.holder ?? "", "stopped": stopWho.joined(separator: ",")], ev: "speech-overlap")
        for w in stopWho {
            let stop: ((String, @escaping () -> Void) -> Void)? = { lock.lock(); defer { lock.unlock() }; return stoppers[w] }()
            DispatchQueue.main.async { stop?("overlap") { } }
            with { _ = $0.sound(w, on: false, now: Self.now()) }
        }
    }

    func status() -> [String: Any] {
        with {
            ["holder": $0.holder ?? "", "token": $0.current?.token ?? 0, "paused": $0.current?.paused ?? false,
             "heard": $0.current?.heard ?? false, "away": $0.away,
             "sounding": $0.sounding.keys.sorted(), "spoken": $0.spoken.count, "stopping": $0.stopping.count] as [String: Any]
        }
    }

    /// The automatic reply on the floor now and whether its producer is sounding (any thread;
    /// VoiceCore's reply-link telemetry, ReplyLinkMeter in MicRecoveryPure.swift).
    func replyNow() -> (reply: ReplyLinkMeter.Reply, sounding: Bool)? {
        with { a in
            guard let g = a.current, g.claim.kind == .reply else { return nil }
            return (ReplyLinkMeter.Reply(token: g.token, who: g.claim.who, turn: g.claim.turn), a.sounding[g.claim.who] != nil)
        }
    }

    private func holderChanged() {
        let h = holder
        DispatchQueue.main.async { self.onHolder?(h); self.onHolderStatus?(h) }
    }

    private func log(_ d: [String: Any], ev: String = "speech-owner") {
        NativeEventLog.shared.send(ev, d)
    }
}

/// Capacitor.Plugins.SpeechOwner: the page asks for the floor here (web/speechowner.js).
@objc(SpeechOwnerPlugin)
public class SpeechOwnerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SpeechOwnerPlugin"
    public let jsName = "SpeechOwner"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "claim", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "report", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "release", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "reset", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sound", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "simulate", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        SpeechOwner.shared.emit = { [weak self] d in self?.notifyListeners("speech", data: d) }
        // The page loses the floor: its speech players are silenced here at once (engine queue,
        // so a native voice queued after this starts only once they are), and the page is told
        // to drop its queue. A page playing through WebKit (no native players) confirms by
        // releasing; the deadline covers a frozen page (it cannot sound).
        SpeechOwner.shared.register("page") { why, done in
            let ids = SpeechOwner.shared.pageIds()
            SpeechOwner.shared.emit?(["type": "revoked", "by": why])
            NativeAudio.shared.async("speech owner: page stops") {
                for id in ids { _ = NativeAudio.shared.pause(id: id) }
                for id in ids { SpeechOwner.shared.slot(id, on: false) }
                done()
            }
        }
    }

    /// {kind, sid, turn}: {answer: go | wait | deny, token, why}.
    @objc func claim(_ call: CAPPluginCall) {
        let kind = SpeechKind(rawValue: call.getString("kind") ?? "reply") ?? .reply
        let c = SpeechClaim(who: "page", kind: kind, sid: call.getString("sid") ?? "", turn: call.getString("turn") ?? "")
        SpeechOwner.shared.claim(c) { ans in
            switch ans {
            case .go(let t): call.resolve(["answer": "go", "token": t])
            case .wait(let w): call.resolve(["answer": "wait", "why": w])
            case .deny(let w): call.resolve(["answer": "deny", "why": w])
            }
        }
    }

    /// {token, paused}: the page holds it (playing or paused).
    @objc func report(_ call: CAPPluginCall) {
        SpeechOwner.shared.report(call.getInt("token") ?? -1, paused: call.getBool("paused") ?? false)
        call.resolve(SpeechOwner.shared.status())
    }

    @objc func release(_ call: CAPPluginCall) {
        SpeechOwner.shared.release(call.getInt("token"), who: "page", why: call.getString("why") ?? "")
        call.resolve()
    }

    /// The page started (a load or reload): nothing of an older page holds the floor.
    @objc func reset(_ call: CAPPluginCall) {
        SpeechOwner.shared.reset("page")
        call.resolve(SpeechOwner.shared.status())
    }

    @objc func status(_ call: CAPPluginCall) { call.resolve(SpeechOwner.shared.status()) }

    /// {on}: the page's WebKit fallback playback (no native player to watch) starts or stops.
    @objc func sound(_ call: CAPPluginCall) {
        SpeechOwner.shared.sound("page", on: call.getBool("on") ?? false)
        call.resolve()
    }

    /// Simulator checks only (simtest-speechowner.js): act as a native producer, which a script
    /// cannot reach otherwise: {who, kind, sid, turn} claims, {release, who} releases,
    /// {sound: who, on} reports a player.
    @objc func simulate(_ call: CAPPluginCall) {
        #if targetEnvironment(simulator)
        let who = call.getString("who") ?? "action"
        if let t = call.getInt("release") {
            SpeechOwner.shared.release(t, who: who, why: "simulate")
            return call.resolve(SpeechOwner.shared.status())
        }
        if let w = call.getString("sound") {
            SpeechOwner.shared.sound(w, on: call.getBool("on") ?? false, heard: call.getBool("heard") ?? true)
            return call.resolve(SpeechOwner.shared.status())
        }
        if let s = call.getDouble("mustSound") { // rule 8's deadline, seconds (the checks shorten it)
            SpeechOwner.shared.setMustSound(s)
            return call.resolve(SpeechOwner.shared.status())
        }
        let kind = SpeechKind(rawValue: call.getString("kind") ?? "reply") ?? .reply
        SpeechOwner.shared.claim(SpeechClaim(who: who, kind: kind, sid: call.getString("sid") ?? "", turn: call.getString("turn") ?? "")) { ans in
            switch ans {
            case .go(let t): call.resolve(["answer": "go", "token": t])
            case .wait(let w): call.resolve(["answer": "wait", "why": w])
            case .deny(let w): call.resolve(["answer": "deny", "why": w])
            }
        }
        #else
        call.reject("simulator only", "EUNAVAILABLE")
        #endif
    }
}
