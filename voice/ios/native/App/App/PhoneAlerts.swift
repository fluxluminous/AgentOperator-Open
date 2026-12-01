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

    /// The page, on its way out (and when the setting changes).
    func configure(enabled on: Bool, cursor page: Double?) {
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
            guard self.enabled, self.timer == nil else { return }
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
                for a in pick.post { self.post(a) }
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

    // MARK: UNUserNotificationCenterDelegate

    /// In front: no notification (the page shows its banner).
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([])
    }

    /// A tap: open the app on that session (the page's listener, or the page asks at its return).
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        let sid = response.notification.request.content.userInfo["sid"] as? String ?? ""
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

    /// {enabled, cursor}: the page's setting and the newest alert it handled.
    @objc func configure(_ call: CAPPluginCall) {
        PhoneAlertsLink.shared.configure(enabled: call.getBool("enabled") ?? true, cursor: call.getDouble("cursor"))
        call.resolve()
    }

    /// {enabled, cursor, open?}
    @objc func state(_ call: CAPPluginCall) {
        call.resolve(PhoneAlertsLink.shared.state())
    }
}
