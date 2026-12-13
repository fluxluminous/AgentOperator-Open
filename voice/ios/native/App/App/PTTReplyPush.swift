// PTTReplyPush.swift: a reply to a Lock Screen (Push to Talk) message is spoken with the phone
// locked and the app suspended (2026-11-12). On whenever lock screen talk is (no switch since
// 2026-11-12: LockTalkSettings.enabled, PushToTalkLink.swift).
//
// WRITTEN, NOT COMPILED: no xcodebuild or simulator run yet (the slot was taken). The pure
// parts (PTTReplyPushPure.swift) pass ios/scripts/test-pttpush.sh. See the handoff
// ptt-reply-push-2026-11-12.md before building.
//
// How it works:
//  - Token: iOS hands the channel's ephemeral push token to the channel manager
//    (receivedEphemeralPushToken). It goes to the bridge (POST api/ptt/token, with the
//    paired device token the page handed over through PushToTalk.setAuth) whenever it is new,
//    and again once a day. The switch off: DELETE api/ptt/token.
//  - Await: after a native send from the Lock Screen whose reply this phone would speak
//    (PushToTalkLink.sendNative: not quiet, not the Action button, BgVoice not holding it),
//    POST api/ptt/await {session_id, turn_id}. {push: true}: the bridge will push when the
//    reply is ready and the phone is still away; the old 25 s watcher is skipped. Anything
//    else (no key on the Mac, no token, no network): the watcher runs exactly as before.
//    App in front again: DELETE api/ptt/await (the page speaks from then on).
//  - Push: incomingPushResult (PushToTalkLink.swift) answers at once with the agent as the
//    active speaker; iOS activates the audio session for us. Here: GET api/ptt/reply/<turn>
//    (the bridge's own sentences), api/tts per sentence (the session's voice and speed, the
//    next one fetched while one plays), AVAudioPlayer through the channel's session, then the
//    speaker is cleared and the sentences heard are reported (api/sessions/<sid>/receipts), so
//    the page does not say them again when he opens the app.
//  - One voice: the single reply speaker (ReplySpeech, BgVoice.swift) is asked before every
//    sentence; in front, the page speaks (the push is let go at once); his own transmission
//    stops it.
// Telemetry (no words, no tokens): ptt-push-token, ptt-push-await, ptt-push-in, ptt-push-reply.

import AVFoundation
import Security
import UIKit

// MARK: the paired device token (Keychain)

/// The token this phone got when it was paired (the page keeps it, approvals.js). The page hands
/// it over (PushToTalk.setAuth) so the app can call the paired-device routes while the page is
/// frozen. This device only, readable after the first unlock (a push comes with the phone locked).
enum PTTAuth {
    private static let service = "agentoperator.bridge-device-token"
    private static let account = "bridge"

    private static var base: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    static func set(_ token: String?) {
        let t = (token ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if t == (get() ?? "") { return }
        SecItemDelete(base as CFDictionary)
        guard !t.isEmpty else { return }
        var add = base
        add[kSecValueData as String] = Data(t.utf8)
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(add as CFDictionary, nil)
    }

    static func get() -> String? {
        var q = base
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data,
              let s = String(data: d, encoding: .utf8), !s.isEmpty else { return nil }
        return s
    }
}

// MARK: HTTP to the bridge's paired-device routes

enum PTTPushHTTP {
    /// done(status, JSON) on the main thread; status 0: no network, no bridge URL or not paired.
    static func call(_ method: String, _ path: String, json: [String: Any]? = nil, timeout: TimeInterval = 10,
                     _ done: @escaping (Int, Any?) -> Void) {
        guard let base = NativeEventLog.shared.baseURL, let url = URL(string: path, relativeTo: base),
              let auth = PTTAuth.get() else { return DispatchQueue.main.async { done(0, nil) } }
        var r = URLRequest(url: url, timeoutInterval: timeout)
        r.httpMethod = method
        r.setValue("Device \(auth)", forHTTPHeaderField: "Authorization")
        r.setValue(NativeEventLog.shared.userAgent, forHTTPHeaderField: "User-Agent")
        if let json, let body = try? JSONSerialization.data(withJSONObject: json) {
            r.httpBody = body
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        URLSession.shared.dataTask(with: r) { data, resp, err in
            let code = err == nil ? ((resp as? HTTPURLResponse)?.statusCode ?? 0) : 0
            let j = data.flatMap { try? JSONSerialization.jsonObject(with: $0) }
            DispatchQueue.main.async { done(code, j) }
        }.resume()
    }

    /// The sentences heard (bridge indices) for the page's receipts. No auth (same as the page).
    static func heard(base: URL, sid: String, turn: String, indices: [Int], _ done: @escaping () -> Void) {
        let enc = sid.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? sid
        guard let url = URL(string: "api/sessions/\(enc)/receipts", relativeTo: base),
              let body = try? JSONSerialization.data(withJSONObject: ["turn_id": turn, "heard": indices]) else { return done() }
        var r = URLRequest(url: url, timeoutInterval: 6)
        r.httpMethod = "POST"
        r.httpBody = body
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue(NativeEventLog.shared.userAgent, forHTTPHeaderField: "User-Agent")
        URLSession.shared.dataTask(with: r) { _, _, _ in DispatchQueue.main.async { done() } }.resume()
    }
}

// MARK: the reply push

final class PTTReplyPush: NSObject, AVAudioPlayerDelegate {
    static let shared = PTTReplyPush()

    private enum Key {
        static let token = "ptt_push_token"                // the latest ephemeral token from iOS (hex)
        static let registered = "ptt_push_registered"      // the token the bridge last accepted
        static let registeredAt = "ptt_push_registered_at" // ms
    }

    /// The build's aps-environment (development: Apple's sandbox), read once from the profile.
    private lazy var environment: String = PTTApsEnvironment.from(
        profile: Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision").flatMap { try? Data(contentsOf: $0) })

    private var observers: [NSObjectProtocol] = []
    private var regInflight = false
    private var regAttempts = 0
    private var regTimer: DispatchWorkItem?
    private var awaited = false // an await was registered since the app was last in front

    var isRegistered: Bool { UserDefaults.standard.string(forKey: Key.registered) != nil }

    /// PushToTalkLink.launch (AppDelegate): send a pending token; tell the bridge when we are back.
    func launch() {
        observers.append(NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil,
                                                                queue: .main) { [weak self] _ in
            self?.cameBack()
            self?.register(why: "active")
        })
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.register(why: "launch") }
    }

    // MARK: token

    /// iOS gave the channel a (new) ephemeral push token. Main thread.
    func tokenChanged(_ t: Data) {
        UserDefaults.standard.set(PTTPushToken.hex(t), forKey: Key.token)
        regAttempts = 0
        register(why: "token")
    }

    /// The page handed over (or changed) the paired device token.
    func authChanged() { register(why: "auth") }

    /// The switch. Off: no more pushes to this phone.
    func enabledChanged(_ on: Bool) {
        if on { return register(why: "switch") }
        regTimer?.cancel()
        regTimer = nil
        cancel(why: "switch-off")
        guard isRegistered else { return }
        UserDefaults.standard.removeObject(forKey: Key.registered)
        UserDefaults.standard.removeObject(forKey: Key.registeredAt)
        PTTPushHTTP.call("DELETE", "api/ptt/token") { code, _ in PushToTalkLink.tele("ptt-push-token", ["op": "delete", "code": code]) }
    }

    private func register(why: String) {
        let d = UserDefaults.standard
        let now = Date().timeIntervalSince1970 * 1000
        guard !regInflight, let tok = d.string(forKey: Key.token),
              PTTPushPolicy.shouldRegister(enabled: LockTalkSettings.enabled, hasAuth: PTTAuth.get() != nil, token: tok,
                                           registered: d.string(forKey: Key.registered),
                                           registeredAt: d.object(forKey: Key.registeredAt) as? Double, now: now) else { return }
        regInflight = true
        let body: [String: Any] = ["token": tok, "environment": environment, "bundle": Bundle.main.bundleIdentifier ?? "",
                                   "channel": LockTalkSettings.channelUUID.uuidString]
        PTTPushHTTP.call("POST", "api/ptt/token", json: body) { [weak self] code, j in
            guard let self else { return }
            self.regInflight = false
            if code == 200 {
                d.set(tok, forKey: Key.registered)
                d.set(Date().timeIntervalSince1970 * 1000, forKey: Key.registeredAt)
                self.regAttempts = 0
                PushToTalkLink.tele("ptt-push-token", ["op": "set", "why": why, "env": self.environment,
                                                       "push": PTTPushPolicy.pushPromised(j)])
                return
            }
            self.regAttempts += 1
            PushToTalkLink.tele("ptt-push-token", ["op": "set", "why": why, "code": code, "attempt": self.regAttempts])
            guard code == 0 || code == 429 || code >= 500 else { return } // refused: wait for a new token or the switch
            // A Mac with no push set up (503 "not wired") or out of reach: a few quiet tries, then
            // wait for the next launch, new token or daily check, never a retry every 5 minutes forever.
            guard self.regAttempts < 6 else { self.regAttempts = 0; return }
            let w = DispatchWorkItem { [weak self] in self?.register(why: "retry") }
            self.regTimer?.cancel()
            self.regTimer = w
            DispatchQueue.main.asyncAfter(deadline: .now() + PTTPushPolicy.backoffMs(self.regAttempts) / 1000, execute: w)
        }
    }

    // MARK: await

    /// A native send from the Lock Screen went out (main thread). done(true): the bridge pushes
    /// the reply; done(false): keep today's behaviour (PTTReplyWatcher).
    func awaitReply(sid: String, turnId: String, name: String, done: @escaping (Bool) -> Void) {
        guard LockTalkSettings.enabled, !turnId.isEmpty, isRegistered, PTTAuth.get() != nil else { return done(false) }
        var bg = UIBackgroundTaskIdentifier.invalid
        bg = UIApplication.shared.beginBackgroundTask(withName: "ptt-push-await") {
            if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid }
        }
        PTTPushHTTP.call("POST", "api/ptt/await", json: ["session_id": sid, "turn_id": turnId, "name": name], timeout: 8) { [weak self] code, j in
            let push = code == 200 && PTTPushPolicy.pushPromised(j)
            if push { self?.awaited = true }
            let why = ((j as? [String: Any])?["why"] as? String).map { String($0.prefix(60)) } ?? ""
            PushToTalkLink.tele("ptt-push-await", ["push": push, "code": code, "why": why])
            done(push)
            if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid }
        }
    }

    private func cameBack() {
        ownPoll += 1 // in front the page speaks what comes
        guard awaited else { return }
        awaited = false
        PTTPushHTTP.call("DELETE", "api/ptt/await") { _, _ in }
    }

    // MARK: the always-on mic: the reply asked for by the app itself (OwnMic.swift, 2026-11-19)
    // With the always-on mic live the app keeps running in the background, so no push is needed:
    // POST api/ptt/await {deliver: "poll"} (the bridge then never pushes this turn), then GET
    // api/ptt/reply/<turn> every 2 s until the reply has ended (200) or the bridge says to skip it
    // (the page is alive, muted, nothing to say). It plays through the app's own session, exactly
    // as a pushed reply does. A push would have iOS activate a Push to Talk session, and that
    // session's end stops the always-on mic until the app is opened again.

    private var ownPoll = 0
    private var ownJob = false
    static let ownPollEvery: TimeInterval = 2
    static let ownPollMax: TimeInterval = 15 * 60

    /// done(true): polling (the reply plays here); done(false): an old bridge, use the push path.
    func awaitOwn(sid: String, turnId: String, name: String, done: @escaping (Bool) -> Void) {
        guard !turnId.isEmpty, PTTAuth.get() != nil else { return done(false) }
        PTTPushHTTP.call("POST", "api/ptt/await", json: ["session_id": sid, "turn_id": turnId, "name": name, "deliver": "poll"],
                         timeout: 8) { [weak self] code, j in
            let poll = code == 200 && ((j as? [String: Any])?["poll"] as? Bool ?? false)
            PushToTalkLink.tele("ptt-own-await", ["poll": poll, "code": code])
            guard poll, let self else { return done(false) }
            self.awaited = true
            self.ownPoll += 1
            done(true)
            self.pollOwn(sid: sid, turn: turnId, name: name, since: Date(), gen: self.ownPoll)
        }
    }

    private func pollOwn(sid: String, turn: String, name: String, since: Date, gen: Int) {
        guard gen == ownPoll else { return }
        let waited = Date().timeIntervalSince(since)
        guard waited < Self.ownPollMax else { return PushToTalkLink.tele("ptt-own-reply", ["spoken": false, "why": "timeout"]) }
        guard UIApplication.shared.applicationState != .active else { return } // the page speaks it
        PTTPushHTTP.call("GET", "api/ptt/reply/\(turn)", timeout: 8) { [weak self] code, j in
            guard let self, gen == self.ownPoll else { return }
            if code == 200, let r = j as? [String: Any] {
                if let skip = r["skip"] as? String {
                    return PushToTalkLink.tele("ptt-own-reply", ["spoken": false, "why": String(skip.prefix(40)), "waitMs": Int(waited * 1000)])
                }
                return self.incomingOwn(PTTPushPayload(speaker: name, sid: sid, turn: turn, test: false), reply: r)
            }
            if code == 401 || code == 400 { return PushToTalkLink.tele("ptt-own-reply", ["spoken": false, "why": "http-\(code)"]) }
            // 404: not ended yet. 0 or 5xx: no network or a bridge restart. Again in 2 s.
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.ownPollEvery) { [weak self] in
                self?.pollOwn(sid: sid, turn: turn, name: name, since: since, gen: gen)
            }
        }
    }

    /// The polled reply is ready: speak it on the app's own (always-on) session.
    private func incomingOwn(_ p: PTTPushPayload, reply r: [String: Any]) {
        if job != nil { cancel(why: "replaced") }
        gen += 1
        let holder = p.sid.flatMap { ReplySpeech.shared.holder($0) }
        let verdict = PTTPushPolicy.onPush(enabled: true, appActive: UIApplication.shared.applicationState == .active,
                                           holder: holder, hasTurn: p.turn != nil, test: false,
                                           talkBack: ActionStore.load().talkBack && !OwnMicLink.muted)
        if case .skip(let w) = verdict { return PushToTalkLink.tele("ptt-own-reply", ["spoken": false, "why": w]) }
        let plan = PTTReplyPlan(reply: r)
        if plan.isEmpty { return PushToTalkLink.tele("ptt-own-reply", ["spoken": false, "why": "empty"]) }
        PushToTalkLink.tele("ptt-own-reply", ["play": true, "lines": plan.lines.count, "appState": PushToTalkLink.appState()])
        job = Job(payload: p, at: Date())
        ownJob = true
        sessionActive = true // the always-on session is active: no activation to wait for
        if bg == .invalid {
            bg = UIApplication.shared.beginBackgroundTask(withName: "ptt-own-reply") { [weak self] in
                guard let self else { return }
                self.cancel(why: "no-time")
                if self.bg != .invalid { UIApplication.shared.endBackgroundTask(self.bg); self.bg = .invalid }
            }
        }
        if let sid = p.sid { _ = ReplySpeech.shared.assign(sid: sid, from: "ptt") }
        let my = gen
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.firstAudioTimeout) { [weak self] in
            guard let self, my == self.gen, let j = self.job, j.firstAudioMs == nil else { return }
            self.finish(why: "timeout-audio")
        }
        job?.plan = plan
        job?.voice = r["voice"] as? String
        job?.speed = (r["speed"] as? NSNumber)?.doubleValue
        Self.noteLatest(p, plan, r)
        fetchAhead(my)
    }

    /// The newest reply away (2026-11-30): a Bluetooth single press with nothing speaking says it
    /// again (ButtonLink.noteHeardAway). Lines the bridge did not number get their place.
    private static func noteLatest(_ p: PTTPushPayload, _ plan: PTTReplyPlan, _ r: [String: Any]) {
        let numbered = !plan.lines.contains { $0.index < 0 }
        let lines = plan.lines.enumerated().map { (numbered ? $0.element.index : $0.offset, $0.element.text) }
        ButtonLink.noteHeardAway(sid: p.sid, turn: p.turn, lines: lines, voice: r["voice"] as? String,
                                 speed: (r["speed"] as? NSNumber)?.doubleValue, name: p.speaker)
    }

    // MARK: a push came: speak the reply through the channel

    private struct Job {
        let payload: PTTPushPayload
        let at: Date
        var plan = PTTReplyPlan(lines: [])
        var voice: String?
        var speed: Double?
        var clips: [Int: Data] = [:] // plan position -> audio
        var fetching: Set<Int> = []
        var playing = false
        var played = 0
        var firstAudioMs: Int?
        var skip: String?
    }

    private var job: Job?
    private var gen = 0
    private var player: AVAudioPlayer?
    // The speech floor (SpeechOwner.swift, build 6 merge): asked once before the first sentence,
    // checked before every later one, released at the end. Same producer name as the watcher
    // ("ptt"): its stopper (PushToTalkLink.stopReply) also cancels this.
    private var floor: Int?
    private var claiming = false
    private var bg = UIBackgroundTaskIdentifier.invalid
    private var sessionActive = false // iOS activated the channel's session with nobody transmitting
    static let firstAudioTimeout: TimeInterval = 20

    /// From incomingPushResult (main thread). iOS has already been told the agent speaks.
    func incoming(_ p: PTTPushPayload) {
        if job != nil { cancel(why: "replaced") }
        ownJob = false
        gen += 1
        let my = gen
        let holder = p.sid.flatMap { ReplySpeech.shared.holder($0) }
        let verdict = PTTPushPolicy.onPush(enabled: LockTalkSettings.enabled, appActive: UIApplication.shared.applicationState == .active,
                                           holder: holder, hasTurn: p.turn != nil, test: p.test,
                                           talkBack: ActionStore.load().talkBack) // the page's Muted (talkback.js)
        var why = ""
        if case .skip(let w) = verdict { why = w }
        PushToTalkLink.tele("ptt-push-in", ["play": why.isEmpty, "why": why, "appState": PushToTalkLink.appState(), "test": p.test])
        job = Job(payload: p, at: Date())
        if bg == .invalid {
            bg = UIApplication.shared.beginBackgroundTask(withName: "ptt-push-reply") { [weak self] in
                guard let self else { return }
                self.cancel(why: "no-time")
                if self.bg != .invalid { UIApplication.shared.endBackgroundTask(self.bg); self.bg = .invalid } // now, not after a post
            }
        }
        if !why.isEmpty {
            // Someone else speaks it (or nobody should): let the speaker go at once.
            job?.skip = why
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
                guard let self, my == self.gen else { return }
                self.finish(why: why)
            }
            return
        }
        if let sid = p.sid { _ = ReplySpeech.shared.assign(sid: sid, from: "ptt") }
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.firstAudioTimeout) { [weak self] in
            guard let self, my == self.gen, let j = self.job, j.firstAudioMs == nil else { return }
            self.finish(why: j.plan.isEmpty ? "timeout-reply" : "timeout-audio")
        }
        if p.test {
            job?.plan = PTTReplyPlan(lines: [.init(index: -1, text: "Push to Talk replies are working.")])
            return fetchAhead(my)
        }
        guard let turn = p.turn else { return finish(why: "no-turn") }
        PTTPushHTTP.call("GET", "api/ptt/reply/\(turn)", timeout: 8) { [weak self] code, j in
            guard let self, my == self.gen else { return }
            guard code == 200, let r = j as? [String: Any] else { return self.finish(why: "reply-\(code)") }
            let plan = PTTReplyPlan(reply: r)
            if plan.isEmpty { return self.finish(why: "empty") }
            self.job?.plan = plan
            self.job?.voice = r["voice"] as? String
            self.job?.speed = (r["speed"] as? NSNumber)?.doubleValue
            Self.noteLatest(p, plan, r)
            self.fetchAhead(my)
        }
    }

    /// The current sentence and the next one: synthesized on the Mac (api/tts), as the page's.
    private func fetchAhead(_ my: Int) {
        guard let j = job, let base = NativeEventLog.shared.baseURL else { return finish(why: "no-bridge") }
        let wanted: [(Int, PTTReplyPlan.Line?)] = [(j.plan.pos, j.plan.current), (j.plan.pos + 1, j.plan.upcoming)]
        for (at, line) in wanted {
            guard let line, j.clips[at] == nil, !j.fetching.contains(at) else { continue }
            job?.fetching.insert(at)
            let synth = j.speed.map { NativeSpeakerPure.speedSplit($0).synth } // up to 4x: made at synth, played at rate
            PTTHTTP.tts(base: base, text: line.text, voice: j.voice, speed: synth, path: "native-ptt-reply") { [weak self] data in
                DispatchQueue.main.async {
                    guard let self, my == self.gen, self.job != nil else { return }
                    self.job?.fetching.remove(at)
                    guard let data else { return self.finish(why: "tts-failed") }
                    self.job?.clips[at] = data
                    self.playIfReady()
                }
            }
        }
    }

    private func playIfReady() {
        // Not over his own transmission (full duplex lets a push in while he talks): the end of
        // it announces the session again (PushToTalkLink.ended).
        guard sessionActive, !PushToTalkLink.shared.transmitting, !OwnMicLink.micOpenNow, player == nil, !engineClip, let j = job, j.skip == nil, !j.playing,
              j.plan.current != nil, let data = j.clips[j.plan.pos] else { return }
        if let sid = j.payload.sid, !ReplySpeech.shared.mayPlay("ptt", sid: sid) { // one voice per reply
            return finish(why: "\(ReplySpeech.shared.holder(sid) ?? "other")-speaks")
        }
        // The one speech owner: little time on a locked phone, so no waiting. Another voice, or
        // this reply said already, and it is not said here.
        if floor == nil {
            guard !claiming else { return }
            claiming = true
            let my = gen
            let claim = SpeechClaim(who: "ptt", kind: j.payload.test ? .cue : .reply, sid: j.payload.sid ?? "", turn: j.payload.turn ?? "")
            SpeechOwner.shared.claim(claim) { [weak self] ans in
                guard let self else { return }
                self.claiming = false
                guard my == self.gen else {
                    if case .go(let t) = ans { SpeechOwner.shared.release(t, who: "ptt", why: "late") }
                    return
                }
                guard case .go(let t) = ans, SpeechOwner.shared.holds("ptt", t) else { return self.finish(why: "floor") }
                self.floor = t
                self.playIfReady()
            }
            return
        }
        guard SpeechOwner.shared.holds("ptt", floor) else { return finish(why: "floor-lost") }
        // The speaker gate (SpeakerGate.swift): his headset went away, not his choice.
        guard SpeakerGuard.shared.allows("ptt-push") else { return finish(why: "speaker held") }
        if NativeAudio.shared.engineHint {
            // One audio owner (build 18): on VoiceCore's engine, the one that records, plays the cues
            // and holds the session; never a second player (Apple DTS for Push to Talk, forum 804205;
            // and voice processing ducks a player that is not its own output, forum 829753).
            engineClip = true
            job?.playing = true
            if job?.firstAudioMs == nil { job?.firstAudioMs = Int(Date().timeIntervalSince(j.at) * 1000) }
            SpeechOwner.shared.sound("ptt", on: true)
            let rate = j.speed.map { Float(NativeSpeakerPure.speedSplit($0).rate) } ?? 1
            let my = gen
            NativeAudio.shared.playClip(id: "ptt-reply", data: data, rate: rate) { [weak self] ok in
                guard let self, my == self.gen, self.engineClip else { return }
                self.engineClip = false
                self.clipEnded(ok: ok)
            }
            return
        }
        do {
            let p = try AVAudioPlayer(data: data)
            p.delegate = self
            if let s = j.speed { // the rest of the saved speed over the clip's (AVAudioPlayer: 0.5 to 2, pitch kept)
                p.enableRate = true
                p.rate = NativeSpeakerPure.speedSplit(s).rate
            }
            player = p
            job?.playing = true
            if job?.firstAudioMs == nil { job?.firstAudioMs = Int(Date().timeIntervalSince(j.at) * 1000) }
            p.play()
            SpeechOwner.shared.sound("ptt", on: true)
        } catch {
            finish(why: "play-error")
        }
    }

    func audioPlayerDidFinishPlaying(_ p: AVAudioPlayer, successfully ok: Bool) {
        DispatchQueue.main.async {
            guard p === self.player else { return }
            self.player = nil
            self.clipEnded(ok: ok)
        }
    }

    private var engineClip = false

    /// A sentence ended (the player's or the engine's). Main thread.
    private func clipEnded(ok: Bool) {
        do {
            SpeechOwner.shared.sound("ptt", on: false)
            guard ok, var j = self.job else { return self.finish(why: "play-error") }
            j.playing = false
            j.clips[j.plan.pos] = nil
            j.plan.played()
            j.played += 1
            self.job = j
            if j.plan.done { return self.finish(why: "played") }
            self.fetchAhead(self.gen)
            self.playIfReady()
        }
    }

    /// PushToTalkLink.activated with no transmission: true when a push owns this activation.
    func sessionActivated() -> Bool {
        sessionActive = true
        guard job != nil else { return false }
        playIfReady()
        return true
    }

    /// PushToTalkLink.deactivated: iOS took the session back (a call, his press, the speaker cleared).
    func sessionDeactivated() {
        sessionActive = false
        guard job != nil else { return }
        if player != nil || (job?.played ?? 0) > 0 { finish(why: "deactivated", clear: false) }
    }

    /// A Bluetooth button switched agents while this says a reply (rule F, main thread): it ends
    /// here and comes back as a record of what is left (from the sentence it was on), so switching
    /// back resumes it there. nil: nothing being said.
    func park() -> ReplyRecord? {
        guard let j = job, j.skip == nil, let sid = j.payload.sid, let turn = j.payload.turn, !j.plan.done else { return nil }
        let rest = j.plan.lines[j.plan.pos...]
        // Lines split here have no bridge index (-1): numbered by position, never reported as heard.
        let lines = rest.enumerated().map { ReplyRecord.Line(index: $0.element.index >= 0 ? $0.element.index : 100_000 + j.plan.pos + $0.offset, text: $0.element.text) }
        let rec = ReplyRecord(sid: sid, turn: turn, lines: lines, from: lines.first?.index ?? 0, voice: j.voice,
                              speed: j.speed, name: j.payload.speaker)
        finish(why: "parked")
        return rec
    }

    /// His transmission, a button's Stop speaking, the switch off, a newer push.
    func cancel(why: String) {
        guard job != nil else { return }
        finish(why: why)
    }

    private func finish(why: String, clear: Bool = true) {
        guard let j = job else { return }
        job = nil
        gen += 1
        if player != nil || engineClip { SpeechOwner.shared.sound("ptt", on: false) }
        player?.stop()
        player = nil
        if engineClip { engineClip = false; NativeAudio.shared.stopClip(id: "ptt-reply") }
        claiming = false
        if let f = floor { floor = nil; SpeechOwner.shared.release(f, who: "ptt", why: why) }
        let own = ownJob
        ownJob = false
        if own { sessionActive = false } // the always-on session was borrowed, not given by Push to Talk
        if clear && !own { PushToTalkLink.shared.setRemote(nil) { _ in } }
        PushToTalkLink.tele(own ? "ptt-own-reply" : "ptt-push-reply", ["spoken": j.played > 0, "why": why, "lines": j.played, "of": j.plan.lines.count,
                                               "cut": j.plan.cut, "firstAudioMs": j.firstAudioMs ?? -1,
                                               "ms": Int(Date().timeIntervalSince(j.at) * 1000), "test": j.payload.test])
        let end = { [weak self] in
            guard let self, self.job == nil, self.bg != .invalid else { return }
            UIApplication.shared.endBackgroundTask(self.bg)
            self.bg = .invalid
        }
        guard let sid = j.payload.sid else { return end() }
        if j.skip == nil { ReplySpeech.shared.release("ptt", sid: sid) }
        // Heard here: the page will not say these again when he opens the app.
        guard let turn = j.payload.turn, !j.plan.heard.isEmpty, let base = NativeEventLog.shared.baseURL else { return end() }
        PTTPushHTTP.heard(base: base, sid: sid, turn: turn, indices: j.plan.heard, end)
    }
}
