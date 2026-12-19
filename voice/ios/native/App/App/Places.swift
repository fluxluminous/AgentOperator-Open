import Foundation
import CoreLocation
import UIKit
import Capacitor

// Places (2026-11-22): region monitoring for the owner's named places (the shop, home), so agents
// hear when he arrives or leaves. Decisions live in PlacesPure.swift (test-places.sh).
//
// - Region monitoring only (CLCircularRegion, up to 20): iOS wakes or relaunches the app when he
//   crosses a place's edge, even with the app closed. No continuous GPS, near-zero battery, no
//   location trail kept anywhere.
// - Off by default. Nothing here asks for location until he turns Places on in Settings
//   (enable()): first "while using the app", then the upgrade to Always, which background
//   region alerts need. A launch never prompts.
// - Each enter / exit is queued here (UserDefaults) and posted to the bridge
//   (POST api/places/event): place name, kind, time and the last fix's accuracy, never a
//   coordinate. A post that cannot reach the bridge (off the tailnet) stays queued and goes on
//   the next event, launch, sync or app open.
// - currentFix(): one fix on request, for "save this spot" (the app open in front only).
// - Logs (NativeEventLog -> client.log) carry place names and outcomes only.

final class PlacesLink: NSObject, CLLocationManagerDelegate {
    static let shared = PlacesLink()

    private let defaults = UserDefaults.standard
    private let kEnabled = "places.enabled", kWanted = "places.wanted", kQueue = "places.queue", kDevice = "places.device"
    private var manager: CLLocationManager?
    private var fixWaiters: [(CLLocation?, String?) -> Void] = []
    private var flushing = false
    private var askAlwaysAfterGrant = false // set only by enable(): a launch never prompts
    var emit: (([String: Any]) -> Void)?

    var enabled: Bool {
        get { defaults.bool(forKey: kEnabled) }
        set { defaults.set(newValue, forKey: kEnabled) }
    }

    private var wanted: [PlaceSpec] {
        get { (defaults.data(forKey: kWanted)).flatMap { try? JSONDecoder().decode([PlaceSpec].self, from: $0) } ?? [] }
        set { defaults.set(try? JSONEncoder().encode(newValue), forKey: kWanted) }
    }

    private var queue: [PlaceEvent] {
        get { (defaults.data(forKey: kQueue)).flatMap { try? JSONDecoder().decode([PlaceEvent].self, from: $0) } ?? [] }
        set { defaults.set(try? JSONEncoder().encode(newValue), forKey: kQueue) }
    }

    private var device: String {
        get { defaults.string(forKey: kDevice) ?? "" }
        set { defaults.set(newValue, forKey: kDevice) }
    }

    /// AppDelegate, every launch (also when iOS relaunches the app for a region crossing):
    /// with Places on, the manager and its delegate are ready for the event. Never prompts.
    func launch() {
        guard enabled, StoreRules.locationAllowed(store: ShellSettings.storeBuild) else { return } // a store copy 1.0: no location
        onMain {
            _ = self.ensureManager()
            self.apply()
            self.flush()
        }
    }

    private func ensureManager() -> CLLocationManager {
        if let m = manager { return m }
        let m = CLLocationManager()
        m.delegate = self
        m.desiredAccuracy = kCLLocationAccuracyHundredMeters
        manager = m
        return m
    }

    private func onMain(_ f: @escaping () -> Void) {
        if Thread.isMainThread { f() } else { DispatchQueue.main.async(execute: f) }
    }

    var authWord: String {
        PlacesPure.authWord((manager ?? CLLocationManager()).authorizationStatus.rawValue)
    }

    func status() -> [String: Any] {
        let m = manager
        let ours = (m?.monitoredRegions ?? []).filter { PlacesPure.name(fromIdentifier: $0.identifier) != nil }
        return ["available": CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self),
                "enabled": enabled, "auth": authWord,
                "precise": (m ?? CLLocationManager()).accuracyAuthorization == .fullAccuracy,
                "watching": ours.map { PlacesPure.name(fromIdentifier: $0.identifier) ?? "" }.sorted(),
                "places": wanted.count, "queued": queue.count]
    }

    /// Settings > Places switched on: the only place a location prompt can come from.
    func enable() {
        guard StoreRules.locationAllowed(store: ShellSettings.storeBuild) else { return } // a store copy 1.0: never asks for location
        enabled = true
        let m = ensureManager()
        switch PlacesPure.nextAsk(authWord) {
        case .whenInUse:
            askAlwaysAfterGrant = true
            m.requestWhenInUseAuthorization()
        case .always: m.requestAlwaysAuthorization()
        case .none: break
        }
        apply()
        NativeEventLog.shared.send("places-on", ["auth": authWord])
    }

    func disable() {
        enabled = false
        if let m = manager {
            for r in m.monitoredRegions where PlacesPure.name(fromIdentifier: r.identifier) != nil {
                m.stopMonitoring(for: r)
            }
        }
        NativeEventLog.shared.send("places-off", [:])
        emitStatus()
    }

    /// The page's copy of the bridge's places (on load and when they change).
    func sync(_ raw: [[String: Any]], device dev: String) {
        wanted = PlacesPure.parse(raw)
        if !dev.isEmpty { device = dev }
        guard enabled else { return }
        apply()
        flush()
    }

    private func apply() {
        guard enabled, StoreRules.locationAllowed(store: ShellSettings.storeBuild), CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self) else { return }
        let m = ensureManager()
        let auth = authWord
        guard auth == "always" || auth == "whenInUse" else { emitStatus(); return }
        var monitored: [String: PlaceSpec] = [:]
        var regions: [String: CLRegion] = [:]
        for r in m.monitoredRegions {
            regions[r.identifier] = r
            if let c = r as? CLCircularRegion {
                monitored[r.identifier] = PlaceSpec(name: r.identifier, lat: c.center.latitude, lon: c.center.longitude, radius: c.radius)
            } else {
                monitored[r.identifier] = PlaceSpec(name: r.identifier, lat: 0, lon: 0, radius: 0)
            }
        }
        let plan = PlacesPure.plan(monitored: monitored, wanted: wanted, maxDistance: m.maximumRegionMonitoringDistance)
        for id in plan.stop { if let r = regions[id] { m.stopMonitoring(for: r) } }
        for p in plan.start {
            let r = CLCircularRegion(center: CLLocationCoordinate2D(latitude: p.lat, longitude: p.lon),
                                     radius: p.radius, identifier: PlacesPure.identifier(p.name))
            r.notifyOnEntry = true
            r.notifyOnExit = true
            m.startMonitoring(for: r)
        }
        if !plan.stop.isEmpty || !plan.start.isEmpty {
            NativeEventLog.shared.send("places-regions", ["start": plan.start.map { $0.name }, "stop": plan.stop.compactMap { PlacesPure.name(fromIdentifier: $0) }])
        }
        emitStatus()
    }

    private func emitStatus() {
        let s = status()
        onMain { self.emit?(s) }
    }

    /// One fix for "save this spot as ...". The app is in front; nothing is stored.
    func currentFix(timeout: Double = 20, done: @escaping (CLLocation?, String?) -> Void) {
        guard StoreRules.locationAllowed(store: ShellSettings.storeBuild) else { return done(nil, "no location in this copy") }
        onMain {
            let m = self.ensureManager()
            let auth = self.authWord
            guard auth == "always" || auth == "whenInUse" else { done(nil, "location is not allowed (\(auth))"); return }
            var answered = false
            let once: (CLLocation?, String?) -> Void = { loc, err in
                guard !answered else { return }
                answered = true
                done(loc, err)
            }
            self.fixWaiters.append(once)
            m.requestLocation()
            DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { once(nil, "no fix in \(Int(timeout)) s") }
        }
    }

    // MARK: events

    private func record(_ kind: String, _ region: CLRegion) {
        guard let name = PlacesPure.name(fromIdentifier: region.identifier) else { return }
        let last = manager?.location
        let acc = PlacesPure.accuracy(fixAgeSec: last.map { -$0.timestamp.timeIntervalSinceNow }, horizontal: last?.horizontalAccuracy)
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        queue = PlacesPure.enqueue(queue, PlaceEvent(place: name, kind: kind, at: now, accuracy: acc), nowMs: now)
        NativeEventLog.shared.send("places-\(kind)", ["place": name, "background": UIApplication.shared.applicationState != .active])
        if kind == "enter" { DrivingMotion.shared.arrived() } // arrival ends a drive motion turned on
        flush()
    }

    /// Post the queued events in order, one at a time; stop at the first that must wait.
    func flush() {
        onMain {
            guard !self.flushing, let first = self.queue.first else { return }
            NativeEventLog.shared.ensureBaseURL()
            guard let base = NativeEventLog.shared.baseURL, let url = URL(string: "api/places/event", relativeTo: base),
                  let data = try? JSONSerialization.data(withJSONObject: PlacesPure.body(first, device: self.device)) else { return }
            self.flushing = true
            var r = URLRequest(url: url, timeoutInterval: 10)
            r.httpMethod = "POST"
            r.httpBody = data
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
            r.setValue(NativeEventLog.shared.userAgent, forHTTPHeaderField: "User-Agent")
            // A short background task: iOS gives a region event about ten seconds.
            var bg = UIBackgroundTaskIdentifier.invalid
            bg = UIApplication.shared.beginBackgroundTask(withName: "places") {
                UIApplication.shared.endBackgroundTask(bg)
                bg = .invalid
            }
            URLSession.shared.dataTask(with: r) { body, resp, err in
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                let outcome = PlacesPure.outcome(status: code, networkError: err != nil)
                let said = (body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] })?["outcome"] as? String
                DispatchQueue.main.async {
                    self.flushing = false
                    var q = self.queue
                    if let i = q.firstIndex(of: first) {
                        if outcome == .retry { q[i].tries += 1 } else { q.remove(at: i) }
                    }
                    self.queue = q
                    NativeEventLog.shared.send("places-post", ["place": first.place, "kind": first.kind, "status": code,
                                                               "outcome": said ?? "\(outcome)", "queued": q.count])
                    if outcome != .retry { self.flush() }
                    if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid }
                }
            }.resume()
        }
    }

    // MARK: CLLocationManagerDelegate

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let auth = authWord
        // Allowed while in use right after he turned Places on (this run, from Settings): ask
        // for Always once. iOS may show that prompt now or later, its own choice. Called at
        // every launch too, where the flag is off: no prompt.
        if askAlwaysAfterGrant, enabled, auth == "whenInUse" {
            askAlwaysAfterGrant = false
            manager.requestAlwaysAuthorization()
        }
        apply()
        emitStatus()
    }

    func locationManager(_ manager: CLLocationManager, didEnterRegion region: CLRegion) { record("enter", region) }
    func locationManager(_ manager: CLLocationManager, didExitRegion region: CLRegion) { record("exit", region) }

    func locationManager(_ manager: CLLocationManager, monitoringDidFailFor region: CLRegion?, withError error: Error) {
        NativeEventLog.shared.send("places-fail", ["place": region.flatMap { PlacesPure.name(fromIdentifier: $0.identifier) } ?? "",
                                                   "error": (error as NSError).code])
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let loc = locations.last else { return }
        let w = fixWaiters
        fixWaiters = []
        w.forEach { $0(loc, nil) }
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        guard !fixWaiters.isEmpty else { return }
        let w = fixWaiters
        fixWaiters = []
        w.forEach { $0(nil, "location failed (\((error as NSError).code))") }
    }
}

/// Capacitor.Plugins.Places (voice/web/places.js).
public class PlacesPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PlacesPlugin"
    public let jsName = "Places"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "enable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "disable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sync", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "currentFix", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "flush", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openSettings", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        PlacesLink.shared.emit = { [weak self] s in self?.notifyListeners("status", data: s) }
    }

    @objc func status(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(PlacesLink.shared.status()) }
    }

    @objc func enable(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            PlacesLink.shared.enable()
            call.resolve(PlacesLink.shared.status())
        }
    }

    @objc func disable(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            PlacesLink.shared.disable()
            call.resolve(PlacesLink.shared.status())
        }
    }

    /// {places: [{name, lat, lon, radius_m}], device}
    @objc func sync(_ call: CAPPluginCall) {
        let raw = (call.getArray("places") as? [[String: Any]]) ?? []
        let dev = call.getString("device") ?? ""
        DispatchQueue.main.async {
            PlacesLink.shared.sync(raw, device: dev)
            call.resolve(PlacesLink.shared.status())
        }
    }

    /// {lat, lon, accuracy_m} or {error}: one fix, for saving this spot. Nothing is kept.
    @objc func currentFix(_ call: CAPPluginCall) {
        PlacesLink.shared.currentFix { loc, err in
            if let l = loc {
                call.resolve(["lat": l.coordinate.latitude, "lon": l.coordinate.longitude,
                              "accuracy_m": l.horizontalAccuracy.rounded()])
            } else {
                call.resolve(["error": err ?? "no fix"])
            }
        }
    }

    @objc func flush(_ call: CAPPluginCall) {
        PlacesLink.shared.flush()
        call.resolve()
    }

    /// iOS Settings for this app, to set Location to Always (a page, never a dialog over the app).
    @objc func openSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let u = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(u) }
            call.resolve()
        }
    }
}
