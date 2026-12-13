// BgVoice.swift: the shell speaks for the page while it is away (2026-11-11, background audio).
//
// The cause (his phone, build 2611111351): when the page handed its audio to WebKit on the way
// to the background, nothing native rendered and iOS froze the page for the whole absence: the
// thinking sound, the bridge stream and the reply all stopped until he came back. The page fix
// (d5119f1) keeps native audio whenever a conversation is live; this makes the turn itself
// native, so it never depends on WebKit keeping a page awake:
//
//  - arm (page, on the way to hidden, with a turn in flight or a reply playing): the session,
//    voice and speed, the turn it waits for, what it had queued (with the buffer of the clip
//    it was playing), the thinking sound (WAV) and the rules (speak, quiet turns).
//  - The shell plays the thinking loop through VoiceCore's player (real audio, so iOS keeps the
//    app running under the audio background mode), opens its own stream to the bridge
//    (/api/sessions/{sid}/stream, the page's WebSocket), fetches each sentence from /api/tts with
//    the page's voice and speed and plays it, in order, once.
//  - After the thinking cap, until the turn ends, a silent loop keeps the app running (switch:
//    silentHold; a personal ad hoc build, see the handoff for the App Store trade-off).
//  - disarm (page, back in front): stop at once and answer what was spoken ("turn:index"), so
//    the page marks it heard and never says it again.
//  - Telemetry (no words): bgvoice-arm, -stream, -thinking, -reply, -heartbeat (every 30 s in
//    the background, armed or not, so a log says how long the app stayed alive), -disarm.
//
// Rules (BgVoicePure.swift): only the awaited turn; quiet and muted say nothing; a play VoiceCore
// holds (headset gone) stops everything.

import AVFoundation
import Capacitor
import Foundation
import UIKit

@objc(BgVoicePlugin)
public class BgVoicePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "BgVoicePlugin"
    public let jsName = "BgVoice"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "arm", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sentence", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "disarm", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "statusCue", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "statusCues", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        BgVoice.shared.startLifecycle()
    }

    @objc func arm(_ call: CAPPluginCall) {
        let items: [BgSentence] = (call.getArray("items") as? [[String: Any]] ?? []).compactMap { d in
            guard let t = d["turn"] as? String, let i = (d["index"] as? NSNumber)?.intValue, let x = d["text"] as? String else { return nil }
            NativeSpeaker.notePhonemes(text: x, d["ph"]) // the Mac's phonemes (web/bgvoice.js handoverPayload)
            return BgSentence(turn: t, index: i, text: x, key: d["key"] as? String, at: (d["at"] as? NSNumber)?.doubleValue ?? 0)
        }
        // His name (the page's userName), for "a question about him" in the ack rule (BgAck).
        if let n = call.getString("name"), !n.isEmpty { BgVoice.userName = String(n.prefix(40)) }
        let job = BgVoice.Job(
            sid: call.getString("sid") ?? "",
            base: call.getString("base"),
            voice: call.getString("voice"),
            speed: call.getDouble("speed") ?? 1,
            rate: Float(call.getDouble("rate") ?? 1),
            target: call.getString("turn"),
            awaiting: call.getBool("awaiting") ?? false,
            speak: call.getBool("speak") ?? true,
            quiet: Set(call.getArray("quiet") as? [String] ?? []),
            spoken: Set(call.getArray("spoken") as? [String] ?? []),
            items: items,
            thinking: call.getString("thinking").flatMap { Data(base64Encoded: $0) },
            thinkingVolume: Float(call.getDouble("thinkingVolume") ?? 1),
            capMs: call.getInt("capMs") ?? 180_000,
            maxMinutes: call.getInt("maxMinutes") ?? 15,
            silentHold: call.getBool("silentHold") ?? true,
            live: call.getBool("live") ?? false,
            speakExternal: call.getBool("speakExternal") ?? false, // real replies of other turns too (BgVoicePure)
            title: call.getString("title"), // the agent's name for the lock screen (NowPlaying.swift)
            // Side key speed steps (web/bgvoice.js): the speed now, his normal one, and the turn a
            // step was made on in the page (an older page sends none: the rate as before).
            speedNow: call.getDouble("speedNow"),
            normal: call.getDouble("normal"),
            speedReply: call.getString("speedReply"))
        // The page's messages still on their way: their delivered and failed sounds are the app's now.
        let pending = call.getArray("pending") as? [[String: Any]] ?? []
        let sid = job.sid
        StatusCues.on { $0.expect(pending, sid: sid) }
        BgVoice.shared.arm(job) { call.resolve($0) }
    }

    /// A sentence the page received while hidden (if it runs at all): the shell's stream may
    /// have missed it (connected a moment later). Duplicates are dropped.
    @objc func sentence(_ call: CAPPluginCall) {
        NativeSpeaker.notePhonemes(text: call.getString("text"), call.getArray("ph"))
        BgVoice.shared.pageEvent(call.getString("type") ?? "sentence", turn: call.getString("turn"),
                                 index: call.getInt("index"), text: call.getString("text"))
        call.resolve()
    }

    @objc func disarm(_ call: CAPPluginCall) {
        BgVoice.shared.disarm(why: call.getString("why") ?? "page") { call.resolve($0) }
    }

    @objc func status(_ call: CAPPluginCall) {
        BgVoice.shared.status { call.resolve($0) }
    }

    /// The hidden page hands over one of its status cues for a message ({name, key}: received,
    /// send_failed, typed, shh, send_retry): the app plays it once per key (StatusCues).
    @objc func statusCue(_ call: CAPPluginCall) {
        let name = call.getString("name") ?? "", key = call.getString("key") ?? ""
        StatusCues.on { call.resolve($0.fromPage(file: name, key: key)) }
    }

    /// What the status sounds did (checks): away, waiting, ticking, thinking, output, log.
    @objc func statusCues(_ call: CAPPluginCall) {
        StatusCues.on { call.resolve($0.status()) }
    }
}

/// The process-wide reply speech token (ReplySpeechOwners in BgVoicePure.swift), any thread:
/// exactly one native speaker of a session's reply while the page is away.
final class ReplySpeech {
    static let shared = ReplySpeech()
    private let lock = NSLock()
    private var o = ReplySpeechOwners()

    private func with<T>(_ f: (inout ReplySpeechOwners) -> T) -> T { lock.lock(); defer { lock.unlock() }; return f(&o) }

    /// BgVoice armed for sid (nil: disarmed); a speaker it displaces stops at once.
    func bgArmed(_ sid: String?) {
        guard let gone = with({ $0.bgArmed(sid) }) else { return }
        DispatchQueue.main.async {
            if gone == "action" { MainActor.assumeIsolated { ActionTalk.shared.reply.cancel(why: "bgvoice") } }
            if gone == "ptt" { PushToTalkLink.shared.stopReply(why: "bgvoice") }
            NativeEventLog.shared.send("reply-owner", ["displaced": gone, "by": "bgvoice"])
        }
    }

    func assign(sid: String, from who: String) -> String { with { $0.assign(sid: sid, from: who) } }
    func mayPlay(_ who: String, sid: String) -> Bool { with { $0.mayPlay(who, sid: sid) } }
    func holder(_ sid: String) -> String? { with { $0.holder(sid) } }
    func release(_ who: String, sid: String) { with { $0.release(who, sid: sid) } }
}

/// The talks the app records are open (NativeTalkGate in BgVoicePure.swift), any thread: no
/// speech starts in BgVoice while one is (the page holds its own: web/nativehold.js). Fed by the
/// PushToTalk plugin's "ptt" events and the page's done; BgVoice sweeps it while it waits.
final class NativeTalk {
    static let shared = NativeTalk()
    private let lock = NSLock()
    private var gate = NativeTalkGate()

    private static func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }
    private func with<T>(_ f: (inout NativeTalkGate) -> T) -> T { lock.lock(); defer { lock.unlock() }; return f(&gate) }

    var isOpen: Bool { with { $0.open(now: Self.nowMs()) } }

    /// A "ptt" event (PushToTalk plugin), any thread.
    func event(_ d: [String: Any]) {
        guard let type = d["type"] as? String, type != "state" else { return }
        let now = Self.nowMs()
        let (was, closed, open) = with { g -> (Bool, Bool, Bool) in
            let was = g.open(now: now)
            let closed = g.event(type, uid: d["uid"] as? String, kept: d["kept"] as? Bool, now: now)
            return (was, closed, g.open(now: now))
        }
        if open && !was { BgVoice.shared.talkChanged(open: true, why: type) }
        if closed || (was && !open) { BgVoice.shared.talkChanged(open: false, why: type) }
    }

    /// The page is done with a clip it took (PushToTalkLink.done), any thread.
    func pageDone(_ uid: String) {
        if with({ $0.done(uid) }) { BgVoice.shared.talkChanged(open: false, why: "page done") }
    }

    /// The app's own store (main thread): talks it no longer has, or sent, are over.
    func sweep() {
        let ptt = PushToTalkLink.shared
        let now = Self.nowMs()
        let closed = with { g -> Bool in
            let c = g.sweep(now: now) { ptt.talkState($0) }
            return c || (!g.talks.isEmpty && !g.open(now: now))
        }
        if closed { BgVoice.shared.talkChanged(open: false, why: "sweep") }
    }
}

final class BgVoice: NSObject, URLSessionWebSocketDelegate {
    static let shared = BgVoice()
    /// His name as the page sent it at arm (BgAck.asksHim); the page's own default otherwise.
    nonisolated(unsafe) static var userName = ""

    struct Job {
        let sid: String
        let base: String?
        let voice: String?
        let speed: Double
        let rate: Float // playback rate over the synthesized speed (the page's speed control)
        let target: String?
        let awaiting: Bool
        let speak: Bool
        let quiet: Set<String>
        let spoken: Set<String>
        let items: [BgSentence]
        let thinking: Data?
        let thinkingVolume: Float
        let capMs: Int
        let maxMinutes: Int
        let silentHold: Bool
        let live: Bool
        var speakExternal = false
        var title: String? = nil
        var speedNow: Double? = nil
        var normal: Double? = nil
        var speedReply: String? = nil
        var replay = false // a reply said again by a press (playReply): never noted as the newest reply
    }

    private let q = DispatchQueue(label: "bgvoice")
    private var job: Job?
    private var plan: BgTurnPlan?
    private var gen = 0 // one job at a time; late callbacks of an older one are ignored
    private var armedAt = Date()
    private var firstAudioMs: Int?
    private var spokenCount = 0
    private var ws: URLSessionWebSocketTask?
    private var wsSession: URLSession?
    private var wsUp = false
    private var pingTimer: DispatchSourceTimer?
    private var capTimer: DispatchSourceTimer?
    private var maxTimer: DispatchSourceTimer?
    private var thinkingOn = false
    private var silentOn = false
    private var speechKey: String?
    private var prefetch: [String: AVAudioPCMBuffer] = [:] // sentence id -> decoded clip
    private var fetching: Set<String> = []
    private var heartbeat: DispatchSourceTimer?
    private var bgSince: Date?
    private var observers: [NSObjectProtocol] = []
    // System media controls (NowPlaying.swift): a pause holds the clip here (key, position).
    private var pausedAt: Double?
    private var stoppedByRemote = false
    private var clipGen = 0 // bumps when Next or Previous replaces the clip, so a late fetch is dropped
    private var carried: [String] = [] // spoken by earlier plans of this hand-over (adoptNativeTurn)
    // The speech floor (SpeechOwner.swift): the grant for the turn being said, and that turn.
    private var floor: Int?
    private var floorTurn: String?
    // A side key's speed steps (2026-11-19): the speed for one turn only; the next turn is back at normal.
    private var tempSpeed: Double?
    private var tempTurn: String?
    // The last sentence skip (dir, the turn it was in, when): a double press's message skip starts there.
    private var sentenceSkipped: (dir: Int, turn: String, at: Date)?
    // A Bluetooth switch set the turn aside (park): not paused here any more, the button keeps it.
    private var parkedAway = false
    // A talk the app records held this plan's speech (NativeTalk): since when, and its sweep.
    private var talkSince: Date?
    private var talkSweep: DispatchSourceTimer?

    private static let thinkId = "bgv-think"
    private static let speechId = "bgv-speech"
    private static let silenceKey = "bgv-silence"

    // MARK: lifecycle heartbeat (armed or not)

    func startLifecycle() {
        guard observers.isEmpty else { return }
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.q.async { self?.backgrounded() }
        })
        observers.append(nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.q.async { self?.foregrounded() }
        })
        NativeAudio.shared.tap = { [weak self] name, data in
            guard name == "player", let id = data["id"] as? String, id.hasPrefix("bgv-") else { return }
            let type = data["type"] as? String ?? ""
            self?.q.async { self?.playerEvent(id: id, type: type, data: data) }
        }
    }

    private func backgrounded() {
        bgSince = Date()
        heartbeat?.cancel()
        let t = DispatchSource.makeTimerSource(queue: q)
        t.schedule(deadline: .now() + 30, repeating: 30)
        t.setEventHandler { [weak self] in self?.beat() }
        t.resume()
        heartbeat = t
    }

    private func foregrounded() {
        heartbeat?.cancel()
        heartbeat = nil
        if let s = bgSince { log("bgvoice-alive", ["phase": "foreground", "s": Int(Date().timeIntervalSince(s))]) }
        bgSince = nil
    }

    /// Every 30 s in the background: the app is still running (a frozen app sends nothing, so
    /// the last beat says how long it stayed alive).
    private func beat() {
        let since = bgSince.map { Int(Date().timeIntervalSince($0)) } ?? 0
        let armed = plan != nil && plan?.finished == nil
        let d: [String: Any] = ["phase": "background", "s": since, "armed": armed, "thinking": thinkingOn, "silent": silentOn,
                                "speaking": speechKey != nil, "spoken": spokenCount, "stream": wsUp]
        NativeAudio.shared.async("bgvoice beat") {
            var e = d
            let st = NativeAudio.shared.status()
            e["live"] = st["live"] ?? false
            e["running"] = st["running"] ?? false
            e["engine"] = st["engine"] ?? ""
            self.log("bgvoice-alive", e)
        }
    }

    // MARK: arm / disarm

    func arm(_ j: Job, carry: Bool = false, done: @escaping ([String: Any]) -> Void) {
        q.async {
            if !carry { self.carried = [] }
            ReplySpeech.shared.bgArmed(j.sid) // the one speaker of this session's replies
            let armedSid = j.sid
            StatusCues.on { $0.bgArmed(sid: armedSid) } // its thinking sound, not the status pad
            SpeechOwner.shared.handOver(from: "page", to: "bgvoice") // the page's reply goes on here, once
            if self.plan != nil { self.stopAll(why: "re-armed") }
            self.gen += 1
            self.job = j
            if !carry || j.speedReply != nil { // the page's step on the turn it hands over goes on here
                self.tempSpeed = j.speedReply != nil ? j.speedNow : nil
                self.tempTurn = j.speedReply
            }
            self.armedAt = Date()
            self.firstAudioMs = nil
            self.spokenCount = 0
            self.prefetch = [:]
            self.fetching = []
            self.pausedAt = nil
            self.stoppedByRemote = false
            self.parkedAway = false
            var p = BgTurnPlan(target: j.target, awaiting: j.awaiting, speakOn: j.speak, thinkingOn: j.thinking != nil,
                               quiet: j.quiet, items: j.items, alreadySpoken: j.spoken, speakExternal: j.speakExternal)
            p.name = BgVoice.userName
            // A talk the app records is open (a page iOS froze cannot know): nothing starts until
            // his message has gone (talkChanged), then the plan goes on as armed.
            let talkOpen = NativeTalk.shared.isOpen
            if talkOpen { _ = p.talk(true) }
            self.plan = p
            self.log("bgvoice-arm", ["live": j.live, "inflight": j.awaiting, "items": j.items.count, "thinking": j.thinking != nil,
                                     "speak": j.speak, "turnKnown": j.target != nil, "silentHold": j.silentHold, "speakExternal": j.speakExternal])
            NativeAudio.shared.async("bgvoice busy") { NativeAudio.shared.bgVoiceBusy = true }
            if j.awaiting { self.connect() }
            let mt = DispatchSource.makeTimerSource(queue: self.q)
            mt.schedule(deadline: .now() + .seconds(j.maxMinutes * 60))
            let g = self.gen
            mt.setEventHandler { [weak self] in
                guard let self, self.gen == g, var p = self.plan else { return }
                let acts = p.cancel("max \(j.maxMinutes) min")
                self.plan = p
                self.apply(acts)
            }
            mt.resume()
            self.maxTimer = mt
            if talkOpen {
                self.log("bgvoice-talk-wait", ["at": "arm", "items": p.pending.count, "inflight": j.awaiting])
                self.talkHeld()
            }
            let acts = p.start()
            self.plan = p
            self.apply(acts)
            done(["armed": true])
        }
    }

    func disarm(why: String, done: @escaping ([String: Any]) -> Void) {
        q.async {
            guard var p = self.plan else { return done(["armed": false, "spoken": []]) }
            let acts = p.cancel(why)
            self.plan = p
            self.apply(acts)
            // paused: a media command held the reply (the page holds it too, nothing is said);
            // stopped: Stop was pressed (the rest is not said); skipped: turns Next left.
            ReplySpeech.shared.bgArmed(nil)
            self.releaseFloor("disarm")
            SpeechOwner.shared.handOver(from: "bgvoice", to: "page") // the page says the rest
            let r: [String: Any] = ["armed": false, "spoken": self.carried + p.spoken, "finished": p.finished ?? why, "target": p.target ?? "",
                                    "ended": p.ended, "held": p.held, "pending": p.pending.map { $0.id },
                                    "paused": p.paused && !self.stoppedByRemote && !self.parkedAway, "stopped": self.stoppedByRemote, "skipped": Array(p.skipped),
                                    "parked": self.parkedAway] // a button's switch set the turn aside (ButtonLink status().parked)
            self.log("bgvoice-disarm", ["why": why, "spoken": p.spoken.count, "ms": Int(Date().timeIntervalSince(self.armedAt) * 1000),
                                        "finished": p.finished ?? why, "pending": p.pending.count])
            self.plan = nil
            self.job = nil
            self.pausedAt = nil
            NowPlayingLink.shared.nativeUpdate("bgvoice", state: .none, title: nil)
            self.carried = []
            done(r)
        }
    }

    /// A recording starts (VoiceBarge): what is being said stops for good (the rest stays unheard
    /// for the page, as a hold on the in-app mic leaves it); the plan ends. A native send then
    /// adopts the new turn (adoptNativeTurn).
    func barge(why: String) {
        q.async {
            guard var p = self.plan, p.finished == nil else { return }
            if p.talkHolding { return } // held for an open talk: nothing is being said, what waits is his to hear after
            let acts = p.cancel(why)
            self.plan = p
            self.apply(acts)
        }
    }

    /// A recording in sid went out natively (Action button, Push to Talk, Bluetooth button) while
    /// armed for sid: its reply is spoken here, by the one speaker (ReplySpeech). The same job is
    /// armed again, awaiting the next turn (what this plan spoke is kept for the page).
    /// quietTurn: a confirm-only send's turn (its reply is not said; the done cue at its end).
    func adoptNativeTurn(sid: String, quietTurn: String? = nil) {
        q.async {
            guard let j = self.job, j.sid == sid else { return }
            let before = self.plan?.spoken ?? []
            self.carried += before
            // The thinking sound until the reply: the page's (it hands one over only when a turn was
            // in flight at the hide), else the bundled one at the page's level (Action button settings).
            var think = j.thinking
            var vol = j.thinkingVolume
            let st = ActionStore.load()
            if think == nil, st.waitSounds, st.talkBack, let url = ActionOut.bundled("state_thinking") {
                think = try? Data(contentsOf: url)
                vol = st.soundVolume
            }
            if quietTurn != nil { think = nil } // a confirm-only send: no thinking sound (the page plays none)
            let quiet = quietTurn.map { j.quiet.union([$0]) } ?? j.quiet
            let nj = Job(sid: j.sid, base: j.base, voice: j.voice, speed: j.speed, rate: j.rate, target: nil, awaiting: true, speak: j.speak,
                         quiet: quiet, spoken: j.spoken.union(self.carried), items: [], thinking: think, thinkingVolume: vol,
                         capMs: j.capMs, maxMinutes: j.maxMinutes, silentHold: j.silentHold, live: j.live, speakExternal: j.speakExternal,
                         title: j.title)
            self.log("bgvoice-adopt", ["carried": before.count, "finished": self.plan?.finished ?? "", "thinking": think != nil])
            self.arm(nj, carry: true) { _ in }
        }
    }

    /// A reply said here with the page away, from its sentences (a Bluetooth button's single
    /// press: the reply on top of the page's screen, rule A; or one a switch set aside, rule F).
    /// Armed as a hand-over with nothing awaited: the one speaker of that session, the lock
    /// screen's Pause, Play and side keys work on it, and the page learns what was heard at
    /// disarm ("spoken", turn:index). Talk-back muted or the mic muted: nothing is said.
    func playReply(sid: String, turn: String, lines: [(Int, String)], voice: String?, speed: Double?, title: String?) {
        let items = BgSentence.reply(turn: turn, lines: lines)
        guard !sid.isEmpty, !items.isEmpty else { return }
        let st = ActionStore.load()
        let j = Job(sid: sid, base: nil, voice: voice, speed: speed ?? 1, rate: 1, target: turn, awaiting: false,
                    speak: st.talkBack && !OwnMicLink.muted, quiet: [], spoken: [], items: items, thinking: nil, thinkingVolume: 1,
                    capMs: 180_000, maxMinutes: 15, silentHold: true, live: false, speakExternal: false, title: title, replay: true)
        log("bgvoice-replay", ["lines": items.count, "from": items.first?.index ?? 0])
        arm(j) { _ in }
    }

    /// A Bluetooth button switched agents while this says (or holds paused) a reply (rule F): the
    /// turn is set aside with its place, not stopped for good. done (main thread): the record
    /// (the session, the turn, its sentences from the one it was on, voice, speed), or nil when
    /// nothing is being said. The plan ends here; disarm reports it as parked.
    func park(done: @escaping (ReplyRecord?) -> Void) {
        q.async {
            guard var p = self.plan, p.finished == nil, let j = self.job,
                  let cur = p.playing ?? (p.paused ? p.history.last : nil) else { return DispatchQueue.main.async { done(nil) } }
            var seen = Set<Int>()
            let lines = (p.history + p.pending).filter { $0.turn == cur.turn && $0.index >= cur.index }.sorted { $0.index < $1.index }
                .compactMap { s -> ReplyRecord.Line? in seen.insert(s.index).inserted ? ReplyRecord.Line(index: s.index, text: s.text) : nil }
            let speed = self.tempTurn == cur.turn ? (self.tempSpeed ?? j.speed) : j.speed
            let rec = ReplyRecord(sid: j.sid, turn: cur.turn, lines: lines, from: cur.index, voice: j.voice, speed: speed, name: j.title)
            self.parkedAway = true
            let acts = p.cancel("parked")
            self.plan = p
            self.apply(acts)
            self.log("bgvoice-park", ["from": cur.index, "lines": lines.count, "ended": p.ended])
            DispatchQueue.main.async { done(rec) }
        }
    }

    func status(done: @escaping ([String: Any]) -> Void) {
        q.async {
            let p = self.plan
            done(["speakExternal": true, "media": true, "statusCues": true, "paused": p?.paused ?? false, "armed": p != nil && p?.finished == nil, "spoken": p?.spoken ?? [], "target": p?.target ?? "", "thinking": self.thinkingOn,
                  "silent": self.silentOn, "stream": self.wsUp, "finished": p?.finished ?? ""])
        }
    }

    func pageEvent(_ type: String, turn: String?, index: Int?, text: String?) {
        q.async { self.event(type, turn: turn, index: index, text: text, external: false) }
    }

    // MARK: an open talk holds new speech (NativeTalk)

    /// A talk the app records opened (the first) or closed (the last), any thread.
    func talkChanged(open: Bool, why: String) {
        q.async {
            guard var p = self.plan, p.finished == nil else { return self.talkDone() }
            if open {
                let acts = p.talk(true)
                self.plan = p
                guard p.talkHolding else { return } // speech already going: as before
                self.log("bgvoice-talk-wait", ["at": why, "items": p.pending.count, "inflight": p.awaiting])
                self.talkHeld()
                self.apply(acts)
            } else if p.talkHolding {
                let heldMs = self.talkSince.map { Int(Date().timeIntervalSince($0) * 1000) } ?? -1
                self.talkDone()
                let acts = p.talk(false)
                self.plan = p
                self.log("bgvoice-talk-release", ["why": why, "items": p.pending.count + (p.playing != nil ? 1 : 0), "heldMs": heldMs])
                self.apply(acts)
            }
        }
    }

    /// Held (on q): a sweep every 2 s against the app's store, so a talk whose close was missed
    /// (or one past its caps) never holds the reply for good.
    private func talkHeld() {
        if talkSince == nil { talkSince = Date() }
        guard talkSweep == nil else { return }
        let t = DispatchSource.makeTimerSource(queue: q)
        t.schedule(deadline: .now() + 2, repeating: 2)
        t.setEventHandler { DispatchQueue.main.async { NativeTalk.shared.sweep() } }
        t.resume()
        talkSweep = t
    }

    private func talkDone() {
        talkSweep?.cancel()
        talkSweep = nil
        talkSince = nil
    }

    // MARK: plan actions

    private func event(_ type: String, turn: String?, index: Int?, text: String?, external: Bool,
                       declared: String? = nil, gated: Bool = false) {
        guard var p = plan, p.finished == nil else { return }
        let notes = p.ackNotes.count
        let acts = p.event(type, turn: turn, index: index, text: text, external: external, declared: declared, gated: gated)
        if type == "turn_end", let t = turn, t == p.target { ButtonLink.watchReply(text) } // a PineTime buzzes and shows it
        // An acknowledgement kept silent here (the page's "ack-silent", web/acksilent.js).
        for a in p.ackNotes.dropFirst(notes) {
            log("ack-silent", ["sid": job?.sid ?? "", "turn": a.turn, "silent": true, "how": a.how, "why": a.why, "where": "away-native"])
        }
        plan = p
        apply(acts)
    }

    private func apply(_ acts: [BgAction]) {
        for a in acts {
            switch a {
            case .thinking(let on): setThinking(on)
            case .speak(let s): speak(s)
            case .finish(let why): finished(why)
            }
        }
        report()
    }

    // MARK: system media controls (NowPlaying.swift)

    /// The reply state for the lock screen: status sounds (thinking, silence) are not media.
    private var mediaState: NPState {
        guard let p = plan, p.finished == nil else { return plan?.paused == true && !stoppedByRemote && !parkedAway ? .paused : .none }
        if p.paused { return .paused }
        return p.playing != nil || speechKey != nil ? .playing : .none
    }

    private func report() {
        let st = mediaState
        // Next: another turn is queued after this one; Previous: this turn can be said again.
        let cur = plan?.playing?.turn ?? plan?.history.last?.turn
        let skips = SpeechSkips(next: st != .none && (plan?.pending.contains { $0.turn != cur } ?? false), previous: st != .none && cur != nil)
        NowPlayingLink.shared.nativeUpdate("bgvoice", state: st, title: job?.title, skips: skips)
        if let f = floor { SpeechOwner.shared.report(f, paused: plan?.paused ?? false) }
    }

    /// The speech owner gives the floor to someone else (he asked for it, or two voices were
    /// heard): what is being said stops for good here (the rest stays unheard for the page).
    /// done once the player is silent (after the stop on the engine queue).
    func yieldFloor(why: String, done: @escaping () -> Void) {
        q.async {
            self.floor = nil // given away: not ours to release
            self.floorTurn = nil
            if var p = self.plan, p.finished == nil {
                let acts = p.cancel("floor: \(why)")
                self.plan = p
                self.apply(acts)
            }
            NativeAudio.shared.async("bgvoice yielded") {
                NativeAudio.shared.stop(id: Self.speechId)
                done()
            }
        }
    }

    /// Give the floor back (finished, stopped, disarmed).
    private func releaseFloor(_ why: String) {
        guard let f = floor else { return }
        floor = nil
        floorTurn = nil
        SpeechOwner.shared.release(f, who: "bgvoice", why: why)
    }

    /// The floor for this sentence's turn, then go (on q). Another producer speaking: ask again
    /// shortly; this reply already started elsewhere: the turn is not said here.
    private func withFloor(_ s: BgSentence, _ g: Int, _ go: @escaping () -> Void) {
        if let f = floor, floorTurn == s.turn, SpeechOwner.shared.holds("bgvoice", f) { return go() }
        guard let j = job else { return }
        SpeechOwner.shared.claim(SpeechClaim(who: "bgvoice", kind: .reply, sid: j.sid, turn: s.turn)) { [weak self] ans in
            guard let self else { return }
            self.q.async {
                guard self.gen == g, self.plan?.playing == s else {
                    if case .go(let t) = ans { SpeechOwner.shared.release(t, who: "bgvoice", why: "late") }
                    return
                }
                switch ans {
                case .go(let t):
                    self.floor = t
                    self.floorTurn = s.turn
                    go()
                case .wait:
                    self.q.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                        guard let self, self.gen == g, self.plan?.playing == s else { return }
                        self.withFloor(s, g, go)
                    }
                case .deny(let why):
                    self.log("bgvoice-error", ["what": "floor", "why": why])
                    guard var p = self.plan else { return }
                    let acts = p.skipTurn() // said by another speaker already: never twice
                    self.plan = p
                    self.apply(acts)
                }
            }
        }
    }

    /// A command from Control Center, the lock screen or a headset while this holds the turn
    /// (act: pause, resume, stop, next, previous). done (main thread): the state after.
    /// nav: the pause for navigation directions resumes (the sentence starts again, NavPauseRules.resumeAt).
    func remote(_ act: String, nav: Bool = false, done: @escaping (NPState) -> Void) {
        q.async {
            self.remoteNow(act, nav: nav)
            self.report()
            let st = self.mediaState
            DispatchQueue.main.async { done(st) }
        }
    }

    private func remoteNow(_ act: String, nav: Bool = false) {
        guard var p = plan, p.finished == nil, let j = job else { return }
        switch act {
        case "pause":
            let acts = p.pause()
            plan = p
            guard p.paused else { return }
            // The clip stops within one render buffer; its position is kept for Play. Always
            // asked: a play already on its way to the engine queue runs first (same queue).
            let g = gen
            NativeAudio.shared.async("bgvoice pause") {
                let t = (NativeAudio.shared.pause(id: Self.speechId)["time"] as? Double) ?? 0
                self.q.async { if self.gen == g { self.pausedAt = t } }
            }
            apply(acts)
            // Paused in the background with no live call: keep the app running (silence) so
            // Play works at once; the job's time limit still ends it.
            if j.silentHold, bgSince != nil { setSilent(true) }
        case "resume":
            // Only a pause made here is undone here; a clip an interruption holds is
            // resumed by VoiceCore (iOS's shouldResume, or the app opening).
            guard p.paused else { return }
            let acts = p.resume()
            plan = p
            setSilent(false)
            if let key = speechKey {
                let rate = rateFor(p.playing?.turn)
                let at = NavPauseRules.resumeAt(pausedAt: pausedAt ?? 0, nav: nav)
                if nav { log("nav-pause", ["act": "rewind", "owner": "bgvoice", "ms": Int((pausedAt ?? 0) * 1000 / Double(max(0.25, rate)))]) }
                let g = gen
                let f = floor
                NativeAudio.shared.async("bgvoice resume") {
                    guard let f, SpeechOwner.shared.holds("bgvoice", f) else { return } // the paused item lost the floor: silence
                    let r = NativeAudio.shared.play(id: Self.speechId, key: key, at: at, rate: rate, volume: 1, loop: false)
                    if case .failure(let e) = r { self.q.async { if self.gen == g { self.log("bgvoice-error", ["what": "resume", "code": e.code]) } } }
                }
            }
            pausedAt = nil
            apply(acts)
        case "stop":
            stoppedByRemote = true
            let acts = p.cancel("remote stop")
            plan = p
            apply(acts)
        case "next", "previous":
            // The clip playing (or held) ends here, not heard; the plan says what comes next.
            if speechKey != nil {
                speechKey = nil
                NativeAudio.shared.async("bgvoice cut") { NativeAudio.shared.stop(id: Self.speechId) }
            }
            pausedAt = nil
            clipGen += 1
            setSilent(false)
            let acts = act == "next" ? p.skipTurn() : p.restartTurn()
            plan = p
            apply(acts)
        default:
            break
        }
    }

    /// The player's rate for a sentence of this turn: a side key's speed on its turn; with a
    /// page step handed over, his normal speed for the other turns; else the page's rate (as before).
    private func rateFor(_ turn: String?) -> Float {
        guard let j = job else { return 1 }
        let synth = max(0.1, j.speed) // the page sends the speed each clip is made at
        if let t = turn, t == tempTurn, let s = tempSpeed { return Float(max(0.25, min(4, s / synth))) }
        if j.speedReply != nil, let n = j.normal { return Float(max(0.25, min(4, n / synth))) }
        return max(0.5, min(4, j.rate))
    }

    /// A side key while this says a reply (NowPlaying.sideAct): "sentencePrev" / "sentenceNext"
    /// (a sentence back or on within the turn; its speed stays), "faster" / "slower" (0.5x for
    /// the rest of the turn, live on the clip: AVAudioUnitTimePitch, pitch kept). done (main
    /// thread): "stepped", "limit", or "none".
    func sideAct(_ act: String, done: @escaping (String) -> Void) {
        let finish: (String) -> Void = { r in self.report(); DispatchQueue.main.async { done(r) } }
        q.async {
            guard let p = self.plan, p.finished == nil, let j = self.job, let cur = p.playing ?? (p.paused ? p.history.last : nil) else { return finish("none") }
            switch act {
            case "faster", "slower":
                let now = Double(self.rateFor(cur.turn)) * max(0.1, j.speed)
                let r = SideKeys.step(now, act == "faster" ? 1 : -1)
                if r.limit {
                    self.log("bgvoice-speed", ["dir": act, "limit": true, "speed": now])
                    return finish("limit")
                }
                self.tempSpeed = r.speed
                self.tempTurn = cur.turn
                let rate = self.rateFor(cur.turn)
                NativeAudio.shared.async("bgvoice speed") { NativeAudio.shared.setRate(id: Self.speechId, rate: rate) }
                self.log("bgvoice-speed", ["dir": act, "speed": r.speed])
                finish("stepped")
            case "sentencePrev", "sentenceNext":
                let g = self.gen
                let rate = Double(self.rateFor(cur.turn))
                NativeAudio.shared.async("bgvoice where") {
                    let t = (NativeAudio.shared.positionInfo(id: Self.speechId)["time"] as? Double) ?? 0
                    self.q.async {
                        guard self.gen == g, var p = self.plan, p.finished == nil else { return finish("none") }
                        let elapsedMs = (self.pausedAt ?? t) * 1000 / max(0.25, rate)
                        if self.speechKey != nil {
                            self.speechKey = nil
                            NativeAudio.shared.async("bgvoice cut") { NativeAudio.shared.stop(id: Self.speechId) }
                        }
                        self.pausedAt = nil
                        self.clipGen += 1
                        self.setSilent(false)
                        self.sentenceSkipped = (act == "sentenceNext" ? 1 : -1, cur.turn, Date())
                        let acts = act == "sentenceNext" ? p.sentenceForward() : p.sentenceBack()
                        self.plan = p
                        self.log("bgvoice-sentence", ["dir": act, "elapsedMs": Int(elapsedMs)])
                        self.apply(acts)
                        finish("stepped")
                    }
                }
            case "messageNext":
                // A double press of Right: its first press may have ended the turn already (Right on
                // its last sentence): then the next message is on, never two.
                if let s = self.sentenceSkipped, s.dir > 0, Date().timeIntervalSince(s.at) < 1.5, s.turn != cur.turn {
                    self.log("bgvoice-message", ["dir": act, "already": true])
                    return finish("stepped")
                }
                self.log("bgvoice-message", ["dir": act])
                self.remoteNow("next")
                finish("stepped")
            case "messagePrev":
                if self.speechKey != nil {
                    self.speechKey = nil
                    NativeAudio.shared.async("bgvoice cut") { NativeAudio.shared.stop(id: Self.speechId) }
                }
                guard var p = self.plan else { return finish("none") }
                self.pausedAt = nil
                self.clipGen += 1
                self.setSilent(false)
                let acts = p.turnBack()
                self.plan = p
                self.log("bgvoice-message", ["dir": act])
                self.apply(acts)
                finish("stepped")
            default:
                finish("none")
            }
        }
    }

    private func setThinking(_ on: Bool) {
        guard on != thinkingOn, let j = job else { return }
        thinkingOn = on
        log("bgvoice-thinking", ["on": on])
        capTimer?.cancel()
        capTimer = nil
        if on {
            guard let data = j.thinking else { return }
            let vol = j.thinkingVolume
            // Louder on a loudspeaker or in driving mode (CueLoud, 2026-11-30), on top of the page's
            // lockThinkingGainDb; the peak stays at most -12 dBFS.
            let db = CueLoudNow.plan(.thinking, who: "bgvoice").gainDb
            NativeAudio.decodeQueue.async {
                guard let plain = try? NativeAudio.decode(data) else { return self.log("bgvoice-error", ["what": "thinking decode"]) }
                let buf = CueLoudNow.louder(plain, db: db)
                // How loud the loop is and where it goes (2026-11-18: never heard on the lock screen;
                // the page's pad peaks at -45 dBFS with 95% of its energy under 300 Hz).
                self.log("bgvoice-thinking-level", ["peakDb": Int(PTTCueProbe.db(PTTCapture.peak(buf)).rounded()), "volume": Double(vol), "louderDb": db,
                                                    "route": AVAudioSession.sharedInstance().currentRoute.outputs.first?.portType.rawValue ?? "none",
                                                    "systemVolume": Double(AVAudioSession.sharedInstance().outputVolume)])
                NativeAudio.shared.async("bgvoice thinking") {
                    NativeAudio.shared.store(key: "bgv-thinking", buffer: buf)
                    self.q.async {
                        guard self.thinkingOn else { return }
                        NativeAudio.shared.async("bgvoice thinking play") {
                            if case .failure(let e) = NativeAudio.shared.play(id: Self.thinkId, key: "bgv-thinking", at: 0, rate: 1, volume: vol, loop: true) {
                                self.log("bgvoice-error", ["what": "thinking play", "code": e.code])
                            }
                        }
                    }
                }
            }
            let g = gen
            let t = DispatchSource.makeTimerSource(queue: q)
            t.schedule(deadline: .now() + .milliseconds(j.capMs))
            t.setEventHandler { [weak self] in
                guard let self, self.gen == g, self.thinkingOn else { return }
                // The page's cap: the sound stops; the app must still be running when the reply comes.
                self.thinkingOn = false
                self.log("bgvoice-thinking", ["on": false, "why": "cap"])
                NativeAudio.shared.async("bgvoice thinking stop") { NativeAudio.shared.stop(id: Self.thinkId) }
                if j.silentHold { self.setSilent(true) }
            }
            t.resume()
            capTimer = t
        } else {
            NativeAudio.shared.async("bgvoice thinking stop") { NativeAudio.shared.stop(id: Self.thinkId) }
        }
    }

    /// A silent loop through VoiceCore's player: iOS keeps an app running while it plays audio.
    private func setSilent(_ on: Bool) {
        guard on != silentOn else { return }
        silentOn = on
        log("bgvoice-keepalive", ["on": on])
        NativeAudio.shared.async("bgvoice silence") {
            if on {
                let f = AVAudioFormat(standardFormatWithSampleRate: 16000, channels: 1)!
                if let b = AVAudioPCMBuffer(pcmFormat: f, frameCapacity: 16000) {
                    b.frameLength = 16000
                    if let ch = b.floatChannelData { ch[0].update(repeating: 0, count: 16000) } // silence
                    NativeAudio.shared.store(key: Self.silenceKey, buffer: b)
                    _ = NativeAudio.shared.play(id: "bgv-silence", key: Self.silenceKey, at: 0, rate: 1, volume: 1, loop: true)
                }
            } else {
                NativeAudio.shared.stop(id: "bgv-silence")
            }
        }
    }

    private func speak(_ s: BgSentence) {
        guard let j = job else { return }
        guard ReplySpeech.shared.mayPlay("bgvoice", sid: j.sid) else { // never two voices (cannot happen while armed)
            log("bgvoice-error", ["what": "not-owner", "owner": ReplySpeech.shared.holder(j.sid) ?? ""])
            return finished("not owner")
        }
        // The newest reply away (2026-11-30): a single press with nothing speaking says it again
        // (ButtonLink.noteHeardAway). A press's own replay and the page's spoken lines ("say-") are not one.
        if !j.replay, !s.turn.hasPrefix("say-"), !s.turn.hasPrefix("latest-"), let p = plan {
            let all = (p.history + (p.playing.map { [$0] } ?? []) + [s] + p.pending).filter { $0.turn == s.turn }
            ButtonLink.noteHeardAway(sid: j.sid, turn: s.turn, lines: all.sorted { $0.index < $1.index }.map { ($0.index, $0.text) },
                                     voice: j.voice, speed: j.speed, name: j.title)
        }
        setSilent(false)
        let g = gen
        let c = clipGen
        let rate = rateFor(s.turn)
        let start: (String, Double) -> Void = { key, at in
            self.withFloor(s, g) { [weak self] in
                guard let self else { return }
                let tok = self.floor
                NativeAudio.shared.async("bgvoice play") {
                guard let tok, SpeechOwner.shared.holds("bgvoice", tok) else { // lost the floor meanwhile: never over another voice
                    return self.q.async { if self.gen == g { self.log("bgvoice-error", ["what": "floor lost"]) } }
                }
                let r = NativeAudio.shared.play(id: Self.speechId, key: key, at: at, rate: rate, volume: 1, loop: false)
                self.q.async {
                    guard self.gen == g, self.clipGen == c else { return }
                    switch r {
                    case .success(let info) where (info["held"] as? Bool) == true:
                        self.log("bgvoice-held", ["reason": "headset"])
                        self.speechKey = nil
                        var p = self.plan
                        let acts = p?.playHeld() ?? []
                        self.plan = p
                        self.apply(acts)
                    case .success:
                        self.speechKey = key
                        // The spoken log (bridge spokenlog.py, Dec 10): every line said, with its words. The
                        // bridge moves "spoken" events out of client.log into that file.
                        let said: [String: Any] = ["stage": "started", "kind": s.turn.hasPrefix("say-") ? "system" : "reply",
                                                   "sid": j.sid, "turn": s.turn, "index": s.index, "text": s.text,
                                                   "voice": j.voice ?? "", "path": "native-bgvoice", "by": j.replay ? "him" : "app"]
                        DispatchQueue.main.async { NativeEventLog.shared.send("spoken", said) }
                        if self.firstAudioMs == nil {
                            self.firstAudioMs = Int(Date().timeIntervalSince(self.armedAt) * 1000)
                        }
                    case .failure(let e):
                        self.log("bgvoice-error", ["what": "play", "code": e.code])
                        self.speechKey = nil
                        var p = self.plan
                        let acts = p?.clipEnded(played: false) ?? []
                        self.plan = p
                        self.apply(acts)
                    }
                }
                }
            }
        }
        // A clip that comes up while paused (Pause during its fetch) waits at its start; one
        // that comes up after Next or Previous replaced it is dropped.
        let play: (String, Double) -> Void = { key, at in
            self.q.async {
                guard self.gen == g, self.clipGen == c else { return }
                if self.plan?.paused == true {
                    self.speechKey = key
                    self.pausedAt = at
                    return
                }
                start(key, at)
            }
        }
        if let key = s.key {
            // The clip the page was playing: VoiceCore still has its buffer.
            NativeAudio.shared.async("bgvoice has") {
                let has = NativeAudio.shared.hasBuffer(key)
                self.q.async {
                    guard self.gen == g else { return }
                    if has { play(key, s.at) } else { self.fetchAndPlay(s, j, g, play) }
                }
            }
        } else {
            fetchAndPlay(s, j, g, play)
        }
    }

    private func fetchAndPlay(_ s: BgSentence, _ j: Job, _ g: Int, _ play: @escaping (String, Double) -> Void) {
        let key = "bgv-\(s.id)"
        let c = clipGen
        if let buf = prefetch.removeValue(forKey: s.id) {
            NativeAudio.shared.async("bgvoice store") {
                NativeAudio.shared.store(key: key, buffer: buf)
                play(key, 0)
            }
            prefetchNext(j, g)
            return
        }
        tts(s.text, j) { [weak self] buf in
            guard let self, self.gen == g else { return }
            guard let buf else {
                guard self.clipGen == c else { return } // Next or Previous replaced it meanwhile
                self.log("bgvoice-error", ["what": "tts"])
                var p = self.plan
                let acts = p?.clipEnded(played: false) ?? []
                self.plan = p
                return self.apply(acts)
            }
            NativeAudio.shared.async("bgvoice store") {
                NativeAudio.shared.store(key: key, buffer: buf)
                play(key, 0)
            }
            self.prefetchNext(j, g)
        }
    }

    /// The next sentence's clip while this one plays (one ahead).
    private func prefetchNext(_ j: Job, _ g: Int) {
        guard let next = plan?.pending.first, next.key == nil, prefetch[next.id] == nil, !fetching.contains(next.id) else { return }
        fetching.insert(next.id)
        tts(next.text, j) { [weak self] buf in
            guard let self, self.gen == g else { return }
            self.fetching.remove(next.id)
            if let buf { self.prefetch[next.id] = buf }
        }
    }

    private func playerEvent(id: String, type: String, data: [String: Any]) {
        guard id == Self.speechId, type == "ended" else { return }
        guard var p = plan, p.playing != nil else { return }
        speechKey = nil
        spokenCount += 1
        let acts = p.clipEnded(played: true)
        plan = p
        apply(acts)
    }

    private func finished(_ why: String) {
        let p = plan
        let sentences = p?.spoken.count ?? 0
        log("bgvoice-reply", ["why": why, "sentences": sentences, "firstAudioMs": firstAudioMs ?? -1,
                              "ms": Int(Date().timeIntervalSince(armedAt) * 1000), "pending": p?.pending.count ?? 0,
                              "targetSentences": p?.targetSentences ?? 0])
        stopAll(why: why)
    }

    /// Stop every sound and the stream (the plan and what it spoke stay for disarm).
    private func stopAll(why: String) {
        gen += 1 // late TTS answers and play results of this job are dropped
        releaseFloor(why)
        capTimer?.cancel(); capTimer = nil
        maxTimer?.cancel(); maxTimer = nil
        pingTimer?.cancel(); pingTimer = nil
        if thinkingOn { thinkingOn = false }
        setSilent(false)
        let hadSpeech = speechKey != nil
        speechKey = nil
        NativeAudio.shared.async("bgvoice stop") {
            NativeAudio.shared.stop(id: Self.thinkId)
            if hadSpeech { NativeAudio.shared.stop(id: Self.speechId) }
            NativeAudio.shared.bgVoiceBusy = false
        }
        if let w = ws {
            w.cancel(with: .goingAway, reason: nil)
            log("bgvoice-stream", ["state": "closed", "why": why])
        }
        ws = nil
        wsSession?.invalidateAndCancel()
        wsSession = nil
        wsUp = false
        talkDone()
    }

    // MARK: network (the bridge has no auth on the tailnet)

    private func baseURL(_ j: Job) -> URL? {
        if let b = NativeEventLog.shared.baseURL { return b }
        guard let s = j.base else { return nil }
        return URL(string: s.hasSuffix("/") ? s : s + "/")
    }

    private func tts(_ text: String, _ j: Job, done: @escaping (AVAudioPCMBuffer?) -> Void) {
        // Settings > Voice > On this phone (NativeSpeaker.swift): the sentence is made here, with
        // no network. nil (the setting is the Mac, a blend it cannot make, not loaded, failed): the bridge.
        NativeSpeaker.backgroundClip(text: text, voice: j.voice, speed: j.speed) { [weak self] wav in
            guard let self else { return }
            if let wav, let buf = try? NativeAudio.decode(wav) { return self.q.async { done(buf) } }
            self.bridgeTts(text, j, done: done)
        }
    }

    private func bridgeTts(_ text: String, _ j: Job, done: @escaping (AVAudioPCMBuffer?) -> Void) {
        guard let base = baseURL(j), let url = URL(string: "api/tts", relativeTo: base) else { return q.async { done(nil) } }
        var body: [String: Any] = ["text": text, "speed": j.speed, "path": "native-bgvoice"] // path: the bridge's spoken log
        if let v = j.voice { body["voice"] = v }
        var r = URLRequest(url: url, timeoutInterval: 30)
        r.httpMethod = "POST"
        r.httpBody = try? JSONSerialization.data(withJSONObject: body)
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue(NativeEventLog.shared.userAgent, forHTTPHeaderField: "User-Agent")
        var attempt = 0
        func go() {
            URLSession.shared.dataTask(with: r) { data, resp, err in
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                if let data, err == nil, (200..<300).contains(code), let buf = try? NativeAudio.decode(data) {
                    return self.q.async { done(buf) }
                }
                attempt += 1
                if attempt < 4 {
                    self.q.asyncAfter(deadline: .now() + .milliseconds(600 * attempt)) { go() }
                } else {
                    // The Mac is out of reach (no service): the phone voice, if it is on the phone,
                    // says what already arrived instead of the reply stopping here (2026-11-13).
                    NativeSpeaker.offlineClip(text: text, voice: j.voice, speed: j.speed) { wav in
                        let buf = wav.flatMap { try? NativeAudio.decode($0) }
                        self.q.async { done(buf) }
                    }
                }
            }.resume()
        }
        go()
    }

    private func connect() {
        guard let j = job, let base = baseURL(j), !j.sid.isEmpty,
              let u = URL(string: "api/sessions/\(j.sid)/stream", relativeTo: base),
              var c = URLComponents(url: u.absoluteURL, resolvingAgainstBaseURL: false) else {
            return log("bgvoice-stream", ["state": "no url"])
        }
        c.scheme = c.scheme == "http" ? "ws" : "wss"
        c.query = nil
        guard let url = c.url else { return }
        var r = URLRequest(url: url)
        r.setValue(NativeEventLog.shared.userAgent, forHTTPHeaderField: "User-Agent")
        let s = URLSession(configuration: .default, delegate: self, delegateQueue: nil)
        let t = s.webSocketTask(with: r)
        wsSession = s
        ws = t
        t.resume()
        receive(t, gen)
        let g = gen
        let p = DispatchSource.makeTimerSource(queue: q)
        p.schedule(deadline: .now() + 20, repeating: 20)
        p.setEventHandler { [weak self] in
            guard let self, self.gen == g, let w = self.ws else { return }
            w.send(.string("ping")) { _ in }
        }
        p.resume()
        pingTimer = p
    }

    private func receive(_ t: URLSessionWebSocketTask, _ g: Int) {
        t.receive { [weak self] result in
            guard let self else { return }
            self.q.async {
                guard self.gen == g, self.ws === t else { return }
                switch result {
                case .failure(let err):
                    self.wsUp = false
                    self.log("bgvoice-stream", ["state": "dropped", "err": String(describing: err).prefix(80).description])
                    self.ws = nil
                    // Once more after 2 s while the job runs (a sentence may be lost: the page has it on return).
                    if self.plan?.finished == nil {
                        self.q.asyncAfter(deadline: .now() + 2) { [weak self] in
                            guard let self, self.gen == g, self.plan?.finished == nil, self.ws == nil else { return }
                            self.connect()
                        }
                    }
                case .success(let m):
                    self.markUp(g)
                    var data: Data?
                    switch m {
                    case .string(let s): data = s.data(using: .utf8)
                    case .data(let d): data = d
                    @unknown default: data = nil
                    }
                    if let data, let ev = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let type = ev["type"] as? String {
                        if type == "sentence" { NativeSpeaker.notePhonemes(text: ev["text"] as? String, ev["ph"]) } // bridge phonemes.py
                        // A message's delivery (delivery.py) and a confirm-only turn's end: the page's
                        // received, send_failed and done sounds, here while it is away (StatusCues).
                        if type == "delivery", let id = ev["id"] as? String {
                            let st = ev["state"] as? String
                            StatusCues.on { $0.delivery(id: id, state: st) }
                        }
                        if type == "turn_end", ev["external"] as? Bool != true, let t = ev["turn_id"] as? String, self.job?.quiet.contains(t) == true {
                            StatusCues.on { $0.quietTurnEnded(t) }
                        }
                        // Acknowledgements (BgAck, 2026-12-06): the kind its agent declared, and
                        // whether a turn he did not start may be a silent "got it".
                        let gated = type == "turn_start" && BgAck.gated(origin: ev["origin"] as? String, followup: (ev["followup"] as? Bool) ?? false,
                                                                         quiet: (ev["quiet"] as? Bool) ?? false, attention: (ev["attention"] as? Bool) ?? false)
                        self.event(type, turn: ev["turn_id"] as? String, index: (ev["index"] as? NSNumber)?.intValue,
                                   text: ev["text"] as? String, external: (ev["external"] as? Bool) ?? false,
                                   declared: ev["declared"] as? String, gated: gated)
                    }
                    self.receive(t, g)
                }
            }
        }
    }

    private func markUp(_ g: Int) {
        guard gen == g, !wsUp else { return }
        wsUp = true
        log("bgvoice-stream", ["state": "connected", "ms": Int(Date().timeIntervalSince(armedAt) * 1000)])
    }

    /// The handshake finished (the bridge sends nothing until a turn moves).
    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        q.async {
            guard self.ws === webSocketTask else { return }
            self.markUp(self.gen)
        }
    }

    // MARK: log

    private func log(_ ev: String, _ d: [String: Any] = [:]) {
        NSLog("[bgvoice] \(ev) \(d)")
        DispatchQueue.main.async { NativeEventLog.shared.send(ev, d) }
    }
}
