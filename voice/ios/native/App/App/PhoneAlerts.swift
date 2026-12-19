import Foundation
import UIKit
import UserNotifications
import Capacitor

// Phone alerts (2026-11-26): the fleet's attention alerts (priority 2 and 3) as a silent pop-up.
// In front the page shows them in its alert banner (web/phonealerts.js). While the app runs in
// the background (it often does: background audio, the always-on mic, a reply playing) this asks
// the bridge every 15 s (GET api/alerts?since=<cursor>) and posts each new alert as a local
// notification: title who it is from, body the short text. No sound (content.sound stays nil),
// no badge, interruption level active (a normal banner; never time sensitive or critical).
// A tap opens the app on that session. No Apple push server or key: a closed or frozen app gets
// nothing until it is opened again, when the page shows the newest alert it missed.
//
// - Permission: notifications are asked for once, alert only (no sound, no badge), the first time
//   the app comes to the front with this on and iOS has not been asked yet. Never in the background.
// - The page hands over its cursor and the setting (configure) when it goes away and takes the
//   cursor back (state) when it returns, so one alert pops up once, here or there.
// - In front, a notification is never shown (willPresent: none); the page has the banner.
// - Logs (NativeEventLog -> client.log) carry ids and counts, never the words.
//
// Allow and Deny (2026-12-01): a prompt alert (kind "prompt": a session stopped at a permission
// prompt) carries no words. The shell reads that prompt itself (GET api/sessions/<sid>/screen
// with the paired device token the page hands over in configure) and, when the bridge offers a
// notice, posts it with the prompt's words and two buttons (category ao.prompt). Allow needs the
// phone unlocked (authenticationRequired); Deny works from the lock screen. Neither opens the
// app: iOS wakes it in the background, it posts api/sessions/<sid>/answer {fingerprint, choice}
// (the card's own route, same checks: the pane must still show that prompt), then a short
// follow-up notification says what happened, including "nothing was sent" for a stale one.
// Still no Apple push for alerts: the prompt is only seen while the app runs in the background.

final class PhoneAlertsLink: NSObject, UNUserNotificationCenterDelegate {
    static let shared = PhoneAlertsLink()

    private let defaults = UserDefaults.standard
    private let kEnabled = "phoneAlerts.enabled", kCursor = "phoneAlerts.cursor", kSeen = "phoneAlerts.seen", kAsked = "phoneAlerts.asked"
    private let q = DispatchQueue(label: "phonealerts")
    private var timer: DispatchSourceTimer?
    private var observers: [NSObjectProtocol] = []
    private var polling = false
    private var pendingOpen: String? // a tapped notification's session, until the page asks
    var emitOpen: ((String) -> Bool)? // the plugin: true when a page listener took it

    var enabled: Bool {
        get { defaults.object(forKey: kEnabled) == nil ? true : defaults.bool(forKey: kEnabled) }
        set { defaults.set(newValue, forKey: kEnabled) }
    }
    var cursor: Double {
        get { defaults.double(forKey: kCursor) }
        set { defaults.set(newValue, forKey: kCursor) }
    }
    private var seen: [String] {
        get { defaults.stringArray(forKey: kSeen) ?? [] }
        set { defaults.set(newValue, forKey: kSeen) }
    }

    /// AppDelegate, every launch: the delegate first, so a tap that launched the app is not lost.
    func launch() {
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().setNotificationCategories([Self.promptCategory()])
        guard observers.isEmpty else { return }
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.startPolling()
        })
        observers.append(nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.stopPolling()
        })
        observers.append(nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.askOnce()
        })
    }

    /// Allow (unlocked phone only) and Deny (also from the lock screen). Neither opens the app.
    private static func promptCategory() -> UNNotificationCategory {
        let allow = UNNotificationAction(identifier: PhoneAlertsPure.allowAction, title: "Allow", options: [.authenticationRequired])
        let deny = UNNotificationAction(identifier: PhoneAlertsPure.denyAction, title: "Deny", options: [])
        return UNNotificationCategory(identifier: PhoneAlertsPure.promptCategory, actions: [allow, deny],
                                      intentIdentifiers: [], options: [])
    }

    /// The page, on its way out (and when the setting changes). `token`: this device's pairing
    /// token, so the shell can read a prompt and answer it while the page is frozen.
    func configure(enabled on: Bool, cursor page: Double?, token: String? = nil) {
        if let t = token, !t.isEmpty, t != PTTAuth.get() { PTTAuth.set(t) }
        q.async {
            self.enabled = on
            self.cursor = PhoneAlertsPure.merge(cursor: self.cursor, page: page)
            if !on { self.stopPolling() }
        }
    }

    /// The page, back in front: the cursor, and a tapped notification's session (taken once).
    func state() -> [String: Any] {
        q.sync {
            var d: [String: Any] = ["enabled": enabled, "cursor": cursor]
            if let s = pendingOpen { d["open"] = s }
            pendingOpen = nil
            return d
        }
    }

    private func askOnce() {
        guard enabled, !defaults.bool(forKey: kAsked) else { return }
        UNUserNotificationCenter.current().getNotificationSettings { st in
            guard st.authorizationStatus == .notDetermined else { return }
            DispatchQueue.main.async {
                guard UIApplication.shared.applicationState == .active else { return }
                self.defaults.set(true, forKey: self.kAsked)
                UNUserNotificationCenter.current().requestAuthorization(options: [.alert]) { granted, _ in
                    NativeEventLog.shared.send("phone-alerts-permission", ["granted": granted])
                }
            }
        }
    }

    private func startPolling() {
        q.async {
            // A store copy does not poll from the background (StoreRulesPure.swift): seen when opened.
            guard self.enabled, self.timer == nil, StoreRules.backgroundAlertPoll(store: ShellSettings.storeBuild) else { return }
            let t = DispatchSource.makeTimerSource(queue: self.q)
            t.schedule(deadline: .now() + .seconds(PhoneAlertsPure.pollEveryS), repeating: .seconds(PhoneAlertsPure.pollEveryS))
            t.setEventHandler { [weak self] in self?.poll() }
            t.resume()
            self.timer = t
        }
    }

    private func stopPolling() {
        q.async {
            self.timer?.cancel()
            self.timer = nil
        }
    }

    /// One look at the bridge (on q). Only while the app runs; a frozen app's timer does not fire.
    private func poll() {
        guard enabled, !polling else { return }
        NativeEventLog.shared.ensureBaseURL()
        guard let base = NativeEventLog.shared.baseURL, let url = PhoneAlertsPure.pollURL(base: base, cursor: cursor) else { return }
        polling = true
        var r = URLRequest(url: url, timeoutInterval: 8)
        r.setValue(NativeEventLog.shared.userAgent, forHTTPHeaderField: "User-Agent")
        URLSession.shared.dataTask(with: r) { [weak self] body, resp, _ in
            guard let self else { return }
            self.q.async {
                self.polling = false
                guard (resp as? HTTPURLResponse)?.statusCode == 200, let body,
                      let j = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { return }
                let pick = PhoneAlertsPure.pick(PhoneAlertsPure.parse(j), cursor: self.cursor, seen: self.seen,
                                                enabled: self.enabled, now: Date().timeIntervalSince1970)
                guard !pick.post.isEmpty else { return }
                self.cursor = pick.cursor
                self.seen = pick.seen
                for a in pick.post {
                    if PhoneAlertsPure.wantsPrompt(a) { self.postPrompt(a) } else { self.post(a) }
                }
            }
        }.resume()
    }

    private func post(_ a: PhoneAlert) {
        let c = UNMutableNotificationContent()
        c.title = PhoneAlertsPure.title(a)
        c.body = a.text
        c.sound = nil // silent, always
        c.interruptionLevel = .active
        c.threadIdentifier = "agent-alerts"
        c.userInfo = ["sid": a.sid, "alert": a.id]
        let req = UNNotificationRequest(identifier: PhoneAlertsPure.identifier(a), content: c, trigger: nil)
        UNUserNotificationCenter.current().add(req) { err in
            NativeEventLog.shared.send("phone-alert-posted", ["id": a.id, "priority": a.priority, "ok": err == nil])
        }
    }

    /// A prompt alert: read the prompt and post it with Allow and Deny, else the plain alert.
    private func postPrompt(_ a: PhoneAlert) {
        PTTPushHTTP.call("GET", PhoneAlertsPure.sessionPath(a.sid, "screen"), timeout: 8) { [weak self] code, j in
            guard let self else { return }
            guard code == 200, let n = PhoneAlertsPure.notice(screen: j, sid: a.sid) else {
                NativeEventLog.shared.send("phone-prompt-notice", ["id": a.id, "buttons": false, "code": code])
                return self.post(a)
            }
            let c = UNMutableNotificationContent()
            c.title = n.title
            c.body = n.body.isEmpty ? a.text : n.body
            c.sound = nil // silent, as every alert
            c.interruptionLevel = .active
            c.threadIdentifier = "agent-alerts"
            c.categoryIdentifier = PhoneAlertsPure.promptCategory
            c.userInfo = PhoneAlertsPure.userInfo(n, alert: a.id)
            let req = UNNotificationRequest(identifier: PhoneAlertsPure.identifier(a), content: c, trigger: nil)
            UNUserNotificationCenter.current().add(req) { err in
                NativeEventLog.shared.send("phone-prompt-notice", ["id": a.id, "buttons": true, "ok": err == nil])
            }
        }
    }

    /// A button: answer through the card's route, then say what happened. done() when finished.
    private func answer(_ p: PhoneAlertsPure.Pressed, alert: String, done: @escaping () -> Void) {
        NativeEventLog.shared.ensureBaseURL()
        var bg = UIBackgroundTaskIdentifier.invalid
        bg = UIApplication.shared.beginBackgroundTask(withName: "prompt-answer") {
            if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid }
        }
        PTTPushHTTP.call("POST", PhoneAlertsPure.sessionPath(p.sid, "answer"), json: PhoneAlertsPure.answerBody(p), timeout: 20) { code, j in
            let o = PhoneAlertsPure.outcome(p, status: code, json: j)
            NativeEventLog.shared.send("phone-prompt-answer", ["id": alert, "allow": p.allow, "code": code, "sent": o.sent])
            let c = UNMutableNotificationContent()
            c.title = o.title
            c.body = o.body
            c.sound = nil
            c.interruptionLevel = .active
            c.threadIdentifier = "agent-alerts"
            c.userInfo = ["sid": p.sid]
            let req = UNNotificationRequest(identifier: "ao.answer." + alert, content: c, trigger: nil)
            UNUserNotificationCenter.current().add(req) { _ in
                done()
                if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid }
            }
        }
    }

    // MARK: UNUserNotificationCenterDelegate

    /// In front: no notification (the page shows its banner).
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([])
    }

    /// A tap: open the app on that session (the page's listener, or the page asks at its return).
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        if let p = PhoneAlertsPure.pressed(action: response.actionIdentifier, info: info) {
            // His own tap on Allow or Deny: the one way this answers a prompt.
            return DispatchQueue.main.async {
                self.answer(p, alert: info["alert"] as? String ?? "", done: completionHandler)
            }
        }
        let sid = info["sid"] as? String ?? ""
        if !sid.isEmpty, response.actionIdentifier == UNNotificationDefaultActionIdentifier {
            DispatchQueue.main.async {
                if self.emitOpen?(sid) != true { self.q.async { self.pendingOpen = sid } }
            }
        }
        completionHandler()
    }
}

@objc(PhoneAlertsPlugin)
public class PhoneAlertsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PhoneAlertsPlugin"
    public let jsName = "PhoneAlerts"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "configure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "state", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        PhoneAlertsLink.shared.emitOpen = { [weak self] sid in
            guard let self, self.hasListeners("open") else { return false }
            self.notifyListeners("open", data: ["sid": sid])
            return true
        }
    }

    /// {enabled, cursor, token?}: the page's setting, the newest alert it handled, its pairing token.
    @objc func configure(_ call: CAPPluginCall) {
        PhoneAlertsLink.shared.configure(enabled: call.getBool("enabled") ?? true, cursor: call.getDouble("cursor"),
                                         token: call.getString("token"))
        call.resolve()
    }

    /// {enabled, cursor, open?}
    @objc func state(_ call: CAPPluginCall) {
        call.resolve(PhoneAlertsLink.shared.state())
    }
}
