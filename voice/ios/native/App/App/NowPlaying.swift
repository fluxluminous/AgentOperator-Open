// NowPlaying.swift: system media controls for agent speech (2026-11-11).
//
// The owner: [the owner's words, omitted]
// 
//
// While a reply speaks (or is paused mid-reply) the app publishes Now Playing info (title: the
// agent's name, artist: "Agent Operator", the app art; never the reply's words) and takes the
// remote commands: pause, play, togglePlayPause, stop, nextTrack, previousTrack. They come
// from Control Center, the lock screen, the Dynamic Island, headset buttons and CarPlay.
// Decisions are in NowPlayingPure.swift:
//  - the page owns playback while it holds the turn: the command goes to its transport
//    (event "remote"), so the state stays in one place; while the app is not active a pause
//    or stop also pauses the page's speaking clip natively at once (a frozen page acts later);
//  - BgVoice owns it while it holds a handed-over turn (page hidden): the command acts on
//    BgVoice's player at once and the page gets the result on return (BgVoice.disarm).
//
// The audio session is NOT touched (category, mode, options, activation): the owner, 2026-11-11,
// "Stability is of the utmost importance". Whether iOS shows the card for our call-style
// session (playAndRecord + voiceChat + voice processing) is only provable on the phone; see
// the handoff now-playing-2026-11-11.md. Registering targets and setting nowPlayingInfo have
// no audio session side effects.
//
// Switch: page localStorage "fleetvoice.nowPlaying" = "off" (sent with configure, remembered
// here); default on. Off: no targets, no card, exactly as before.
// Telemetry (no words): remote-command {cmd, handledBy, act, state, appState}, nowplaying
// {state, owner} on each change of what is shown.

import AVFoundation
import Capacitor
import MediaPlayer
import UIKit

@objc(NowPlayingPlugin)
public class NowPlayingPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NowPlayingPlugin"
    public let jsName = "NowPlaying"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "configure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "update", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "simulate", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        NowPlayingLink.shared.emit = { [weak self] data in
            self?.notifyListeners("remote", data: data)
        }
        NowPlayingLink.shared.start()
    }

    /// {on}: the page's switch.
    @objc func configure(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let on = call.getBool("on") { NowPlayingLink.shared.setEnabled(on) }
            call.resolve(NowPlayingLink.shared.status())
        }
    }

    /// The page's reply: {state: playing | paused | none, title, player (its native clip id), backend,
    /// next, previous (the bar's Next and Previous can act: the lock screen offers them)}.
    @objc func update(_ call: CAPPluginCall) {
        let st = NPState(rawValue: call.getString("state") ?? "none") ?? .none
        let title = call.getString("title")
        let player = call.getString("player")
        let backend = call.getString("backend") ?? "native"
        // An older page sends neither: both offered, as before.
        let skips = SpeechSkips(next: call.getBool("next") ?? true, previous: call.getBool("previous") ?? true)
        DispatchQueue.main.async {
            NowPlayingLink.shared.pageUpdate(st, title: title, player: player, backend: backend, skips: skips)
            call.resolve()
        }
    }

    @objc func status(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(NowPlayingLink.shared.status()) }
    }

    /// Self-test only (simulator: no Control Center to press): run a command's handler as iOS
    /// would ({cmd}), or read the published info back.
    @objc func simulate(_ call: CAPPluginCall) {
        #if targetEnvironment(simulator)
        DispatchQueue.main.async {
            if let c = call.getString("cmd").flatMap(NPCommand.init(rawValue:)) {
                let r = NowPlayingLink.shared.handle(c)
                return call.resolve(["result": r == .success ? "success" : "\(r.rawValue)", "status": NowPlayingLink.shared.status()])
            }
            call.resolve(NowPlayingLink.shared.status())
        }
        #else
        call.reject("simulator only", "EUNAVAILABLE")
        #endif
    }
}

final class NowPlayingLink {
    static let shared = NowPlayingLink()
    /// To the page (main thread): {cmd, act, id}.
    var emit: (([String: Any]) -> Void)?

    // All state below on the main thread.
    private var model = NowPlayingModel()
    private var pageTitle: String?
    private var pagePlayer: String?
    private var nativeTitle: [String: String] = [:]
    private var targets: [(MPRemoteCommand, Any)] = []
    private var published: NPState = .none
    private var publishedSkips = SpeechSkips()
    private var publishedTitle = ""
    private var clearWork: DispatchWorkItem?
    private var observers: [NSObjectProtocol] = []
    private var seq = 0
    private lazy var artwork: MPMediaItemArtwork? = {
        guard let url = Bundle.main.url(forResource: "nowplaying", withExtension: "png", subdirectory: "public"),
              let img = UIImage(contentsOfFile: url.path) else { return nil }
        return MPMediaItemArtwork(boundsSize: img.size) { _ in img }
    }()

    private static let enabledKey = "fv.nowPlaying"

    /// The reply as the lock screen shows it (main thread): a talk button's single tap pauses or
    /// resumes it through handle(.pause / .play), the same as the lock screen (ButtonLink). A
    /// paused reply older than a message he sent since counts as nothing (NowPlayingModel.oldReply).
    var replyState: NPState { model.pressState }
    /// Who says that reply ("page", "bgvoice", "action", "ptt"), or nil (main thread).
    var replyOwner: String? { model.shown == .none ? nil : model.who }

    func start() {
        DispatchQueue.main.async { [self] in
            guard observers.isEmpty else { return }
            if UserDefaults.standard.object(forKey: Self.enabledKey) != nil {
                model.enabled = UserDefaults.standard.bool(forKey: Self.enabledKey)
            }
            let nc = NotificationCenter.default
            // Only watched (the shell's AudioSessionGuard and VoiceCore handle the session).
            observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
                let raw = (n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) ?? 0
                self?.setInterrupted(AVAudioSession.InterruptionType(rawValue: raw) == .began)
            })
            observers.append(nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                self?.setInterrupted(false)
            })
            // The lock screen talks to whoever holds the speech floor (SpeechOwner.swift).
            SpeechOwner.shared.onHolder = { [weak self] h in self?.setOwner(h) }
            model.owner = SpeechOwner.shared.holder
        }
    }

    /// His message went out through this app (Push to Talk's outbox, main thread): the reply
    /// shown now is old; it may pause, never go on (the owner, 2026-12-03).
    func noteSent() {
        model.sent()
        if model.oldReply { NativeEventLog.shared.send("nowplaying-old", ["state": model.shown.rawValue, "owner": model.who ?? ""]) }
    }

    /// An old reply still paused (a message sent since it began): it ends now and its place is
    /// dropped (a talk button's press, before it decides). True when one was ended.
    @discardableResult
    func endIfOld(why: String) -> Bool {
        guard model.pausedOld else { return false }
        handle(.stop, by: "old \(why)")
        return true
    }

    func setOwner(_ who: String?) {
        guard model.owner != who else { return }
        model.owner = who
        refresh()
    }

    // MARK: inputs (main thread)

    func setEnabled(_ on: Bool) {
        UserDefaults.standard.set(on, forKey: Self.enabledKey)
        guard on != model.enabled else { return }
        model.enabled = on
        NativeEventLog.shared.send("nowplaying-switch", ["on": on])
        refresh()
    }

    func pageUpdate(_ st: NPState, title: String?, player: String?, backend: String, skips: SpeechSkips = SpeechSkips(next: true, previous: true)) {
        model.page = st
        model.pageBackend = backend
        model.pageSkips = skips
        if let t = title, !t.isEmpty { pageTitle = t }
        pagePlayer = player
        refresh()
    }

    /// A native speaker (any thread): "bgvoice", "action" or "ptt", its reply state, and whether
    /// it has a next or previous item for the lock screen's buttons.
    func nativeUpdate(_ who: String, state: NPState, title: String?, skips: SpeechSkips = SpeechSkips()) {
        DispatchQueue.main.async { [self] in
            model.native[who] = state
            model.nativeSkips[who] = skips
            if let t = title, !t.isEmpty { nativeTitle[who] = t }
            refresh()
        }
    }

    private func setInterrupted(_ on: Bool) {
        guard on != model.interrupted else { return }
        model.interrupted = on
        refresh()
    }

    // MARK: the card and the targets

    private func refresh() {
        model.settle()
        let shown = model.shown
        NavPause.shared.replyChanged(shown, owner: model.who) // starts or stops its read-only poll (NavPause.swift)
        let w = model.who ?? "page"
        let title = (w == "page" ? pageTitle : nativeTitle[w] ?? pageTitle) ?? "Agent Operator"
        if shown == .none {
            guard published != .none, clearWork == nil else { return }
            let w = DispatchWorkItem { [weak self] in
                guard let self else { return }
                self.clearWork = nil
                guard self.model.shown == .none else { return }
                self.clear()
            }
            clearWork = w
            DispatchQueue.main.asyncAfter(deadline: .now() + NPClearDelay.seconds, execute: w)
            return
        }
        clearWork?.cancel()
        clearWork = nil
        arm()
        // Next and Previous only when the owner has one: greyed out otherwise (a press did nothing).
        let sk = model.skips
        let c = MPRemoteCommandCenter.shared()
        if c.nextTrackCommand.isEnabled != sk.next { c.nextTrackCommand.isEnabled = sk.next }
        if c.previousTrackCommand.isEnabled != sk.previous { c.previousTrackCommand.isEnabled = sk.previous }
        guard shown != published || title != publishedTitle || sk != publishedSkips else { return }
        publishedSkips = sk
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: title,
            MPMediaItemPropertyArtist: "Agent Operator",
            MPNowPlayingInfoPropertyPlaybackRate: shown == .playing ? 1.0 : 0.0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
        ]
        if let a = artwork { info[MPMediaItemPropertyArtwork] = a }
        let center = MPNowPlayingInfoCenter.default()
        center.nowPlayingInfo = info
        center.playbackState = shown == .playing ? .playing : .paused
        let changed = shown != published
        published = shown
        publishedTitle = title
        if changed { NativeEventLog.shared.send("nowplaying", ["state": shown.rawValue, "owner": w, "next": sk.next, "previous": sk.previous]) }
    }

    private func clear() {
        let center = MPNowPlayingInfoCenter.default()
        center.nowPlayingInfo = nil
        center.playbackState = .stopped
        disarm()
        if published != .none { NativeEventLog.shared.send("nowplaying", ["state": "none"]) }
        published = .none
        publishedTitle = ""
    }

    /// The targets exist only while something is shown, so a headset press between replies
    /// goes where it went before (another app's media), never to a reply here.
    private func arm() {
        guard targets.isEmpty else { return }
        let c = MPRemoteCommandCenter.shared()
        let cmds: [(MPRemoteCommand, NPCommand)] = [
            (c.pauseCommand, .pause), (c.playCommand, .play), (c.togglePlayPauseCommand, .toggle),
            (c.stopCommand, .stop), (c.nextTrackCommand, .next), (c.previousTrackCommand, .previous),
        ]
        for (cmd, name) in cmds {
            cmd.isEnabled = name == .next ? model.skips.next : name == .previous ? model.skips.previous : true
            let t = cmd.addTarget { [weak self] _ in
                // MediaPlayer calls handlers on the main thread.
                self?.handle(name) ?? .commandFailed
            }
            targets.append((cmd, t))
        }
    }

    private func disarm() {
        for (cmd, t) in targets { cmd.removeTarget(t) }
        targets.removeAll()
    }

    // MARK: commands (main thread)

    @discardableResult
    func handle(_ cmd: NPCommand, by: String = "") -> MPRemoteCommandHandlerStatus {
        let appActive = UIApplication.shared.applicationState == .active
        // by "nav": the pause for navigation directions (NavPause.swift). Anything else is his
        // command, and a nav pause it meets is his from now on (never resumed by nav).
        if by != "nav" { NavPause.shared.otherCommand() }
        let old = (cmd == .play || cmd == .toggle) && model.pausedOld // Play ends an old reply (NowPlayingModel.oldReply)
        let d = model.decide(cmd, appActive: appActive)
        var log: [String: Any] = ["cmd": cmd.rawValue, "act": d.act, "handledBy": d.handler.rawValue, "lock": AudioSessionGuard.shared.lock.rawValue,
                                  "appState": appActive ? "active" : UIApplication.shared.applicationState == .background ? "background" : "inactive",
                                  "interrupted": model.interrupted]
        if !by.isEmpty { log["by"] = by }
        if old { log["old"] = true }
        switch d.handler {
        case .ignore:
            log["state"] = model.shown.rawValue
            NativeEventLog.shared.send("remote-command", log)
            return model.shown == .none ? .noActionableNowPlayingItem : .success
        case .page:
            seq += 1
            if d.nativePause, let id = pagePlayer {
                NativeAudio.shared.async("remote pause") { _ = NativeAudio.shared.pause(id: id) }
                log["nativePause"] = true
            }
            // Shown at once; the page's own update confirms (or corrects) it.
            if d.act == "pause" { model.page = .paused } else if d.act == "resume" { model.page = .playing } else if d.act == "stop" { model.page = .none }
            refresh()
            log["state"] = model.shown.rawValue
            var ev: [String: Any] = ["cmd": cmd.rawValue, "act": d.act, "id": seq, "appActive": appActive]
            if !by.isEmpty { ev["by"] = by } // the page holds a nav resume while he records (app.js onRemote)
            emit?(ev)
            NativeEventLog.shared.send("remote-command", log)
            return .success
        case .native:
            log["owner"] = d.who
            let done: (NPState) -> Void = { st in
                var l = log
                l["state"] = st.rawValue
                NativeEventLog.shared.send("remote-command", l)
            }
            switch d.who {
            case "bgvoice": BgVoice.shared.remote(d.act, nav: by == "nav", done: done) // a nav resume starts the sentence again
            case "action": MainActor.assumeIsolated { done(ActionTalk.shared.reply.remote(d.act)) }
            case "ptt":
                if d.act == "pause" || d.act == "stop" { PushToTalkLink.shared.stopReply(why: "remote \(d.act)") }
                done(.none)
            default: done(model.shown)
            }
            return .success
        }
    }

    /// A side key while a reply speaks (ButtonLink, 2026-11-19): "sentencePrev", "sentenceNext",
    /// "messagePrev", "messageNext" (a double press, 2026-11-21),
    /// "faster" or "slower", to whoever says the reply (the floor's holder, as every command).
    /// done (main thread): "stepped", "limit", "page" (the page acts and answers itself), or "none".
    func sideAct(_ act: String, done: @escaping (String) -> Void) {
        let appActive = UIApplication.shared.applicationState == .active
        var log: [String: Any] = ["cmd": act, "act": act, "reply": model.shown.rawValue,
                                  "appState": appActive ? "active" : UIApplication.shared.applicationState == .background ? "background" : "inactive"]
        guard model.shown != .none, let w = model.who else {
            log["handledBy"] = "ignore"
            NativeEventLog.shared.send("remote-command", log)
            return done("none")
        }
        log["handledBy"] = w == "page" ? "page" : "native"
        if w == "page" {
            seq += 1
            emit?(["cmd": act, "act": act, "id": seq, "appActive": appActive])
            NativeEventLog.shared.send("remote-command", log)
            return done("page")
        }
        log["owner"] = w
        if w == "bgvoice" {
            BgVoice.shared.sideAct(act) { r in
                var l = log
                l["result"] = r
                NativeEventLog.shared.send("remote-command", l)
                done(r)
            }
            return
        }
        // The Action button's and Push to Talk's reply speakers: no sentence steps or speed yet.
        log["result"] = "none"
        NativeEventLog.shared.send("remote-command", log)
        done("none")
    }

    func status() -> [String: Any] {
        var d: [String: Any] = ["enabled": model.enabled, "shown": model.shown.rawValue, "published": published.rawValue,
                                "owner": model.who ?? "", "page": model.page.rawValue, "native": model.native.mapValues { $0.rawValue },
                                "next": model.skips.next, "previous": model.skips.previous,
                                "interrupted": model.interrupted, "targets": targets.count]
        if let info = MPNowPlayingInfoCenter.default().nowPlayingInfo {
            d["infoTitle"] = info[MPMediaItemPropertyTitle] as? String ?? ""
            d["infoArtist"] = info[MPMediaItemPropertyArtist] as? String ?? ""
            d["infoRate"] = info[MPNowPlayingInfoPropertyPlaybackRate] as? Double ?? -1
            d["infoKeys"] = info.keys.sorted()
        } else {
            d["infoTitle"] = NSNull()
        }
        return d
    }
}
