import Foundation

// Places (2026-11-22): the decisions behind the phone's region monitoring, Foundation only so
// voice/ios/scripts/test-places.sh compiles them alone for macOS. The shell (Places.swift)
// owns CLLocationManager; this file owns which regions to start and stop, the queue of
// enter / exit events waiting for the bridge, and what a post's answer means.
//
// What the phone keeps: the places' centers and radii (to monitor them; iOS keeps them too),
// and the events not yet sent (a place name, enter or exit, a time, how rough the last fix
// was). No location trail: no fix is ever stored, and no coordinate is ever sent with an event.

struct PlaceSpec: Codable, Equatable {
    let name: String
    let lat: Double
    let lon: Double
    let radius: Double
}

struct PlaceEvent: Codable, Equatable {
    let place: String
    let kind: String      // "enter" | "exit"
    let at: Int64         // ms since 1970, when iOS told the app
    let accuracy: Double? // meters, the last fix's when it was fresh; nil when unknown
    var tries: Int = 0
}

enum PlacesPure {
    static let prefix = "ao.place."     // our regions; any other region the app has is never touched
    static let maxRegions = 20          // iOS: at most 20 per app
    static let minRadius = 100.0        // iOS region alerts are only about 100 to 200 m sharp
    static let maxQueue = 50
    static let maxEventAgeMs: Int64 = 3 * 24 * 3600 * 1000
    static let freshFixSec = 300.0

    static func identifier(_ name: String) -> String { prefix + name }

    static func name(fromIdentifier id: String) -> String? {
        id.hasPrefix(prefix) && id.count > prefix.count ? String(id.dropFirst(prefix.count)) : nil
    }

    /// The bridge's list (GET /api/places, handed over by the page) as specs: bad entries
    /// dropped, one per name, at most `limit`, by name so the same ones win every time.
    static func parse(_ raw: [[String: Any]], limit: Int = maxRegions) -> [PlaceSpec] {
        var seen = Set<String>()
        var out: [PlaceSpec] = []
        for p in raw {
            guard let name = p["name"] as? String, !name.isEmpty, name.count <= 40,
                  let lat = num(p["lat"]), let lon = num(p["lon"]),
                  (-90...90).contains(lat), (-180...180).contains(lon), !seen.contains(name) else { continue }
            let r = num(p["radius_m"]) ?? 150
            seen.insert(name)
            out.append(PlaceSpec(name: name, lat: lat, lon: lon, radius: r.isFinite && r > 0 ? r : 150))
        }
        return Array(out.sorted { $0.name < $1.name }.prefix(max(0, limit)))
    }

    static func num(_ v: Any?) -> Double? {
        if let d = v as? Double, d.isFinite { return d }
        if let i = v as? Int { return Double(i) }
        if let n = v as? NSNumber, !(v is Bool) { return n.doubleValue.isFinite ? n.doubleValue : nil }
        return nil
    }

    /// The radius iOS gets: at least 100 m, at most what this phone can monitor.
    static func radius(_ r: Double, maxDistance: Double) -> Double {
        let top = maxDistance > 0 ? maxDistance : 2000
        return min(max(r, minRadius), top)
    }

    struct Plan: Equatable {
        var stop: [String] = []      // region identifiers
        var start: [PlaceSpec] = []
    }

    /// From what iOS monitors now to what is wanted. monitored: every region the app has, by
    /// identifier (ours carry the prefix). A place whose center moved more than a meter or
    /// whose radius changed is stopped and started again. Other regions are left alone and
    /// count against the 20.
    static func plan(monitored: [String: PlaceSpec], wanted: [PlaceSpec], maxDistance: Double = 2000) -> Plan {
        var plan = Plan()
        let foreign = monitored.keys.filter { name(fromIdentifier: $0) == nil }.count
        let room = max(0, maxRegions - foreign)
        let want = Array(wanted.prefix(room))
        var byId: [String: PlaceSpec] = [:]
        for w in want {
            byId[identifier(w.name)] = PlaceSpec(name: w.name, lat: w.lat, lon: w.lon, radius: radius(w.radius, maxDistance: maxDistance))
        }
        for (id, cur) in monitored where name(fromIdentifier: id) != nil {
            guard let w = byId[id] else { plan.stop.append(id); continue }
            if !same(cur, w) { plan.stop.append(id) }
        }
        for (id, w) in byId {
            if let cur = monitored[id], same(cur, w) { continue }
            plan.start.append(w)
        }
        plan.stop.sort()
        plan.start.sort { $0.name < $1.name }
        return plan
    }

    static func same(_ a: PlaceSpec, _ b: PlaceSpec) -> Bool {
        abs(a.radius - b.radius) < 1 && meters(a.lat, a.lon, b.lat, b.lon) < 1
    }

    static func meters(_ lat1: Double, _ lon1: Double, _ lat2: Double, _ lon2: Double) -> Double {
        let r = 6_371_000.0, p1 = lat1 * .pi / 180, p2 = lat2 * .pi / 180
        let dp = (lat2 - lat1) * .pi / 180, dl = (lon2 - lon1) * .pi / 180
        let h = sin(dp / 2) * sin(dp / 2) + cos(p1) * cos(p2) * sin(dl / 2) * sin(dl / 2)
        return 2 * r * asin(min(1, sqrt(h)))
    }

    /// The last fix's accuracy, only when it is fresh: an old fix says nothing about this crossing.
    static func accuracy(fixAgeSec: Double?, horizontal: Double?) -> Double? {
        guard let age = fixAgeSec, let h = horizontal, age >= 0, age <= freshFixSec, h >= 0, h.isFinite else { return nil }
        return h.rounded()
    }

    /// Add one event: an exact repeat is not added twice, events older than three days go,
    /// and the queue keeps the newest 50.
    static func enqueue(_ q: [PlaceEvent], _ e: PlaceEvent, nowMs: Int64) -> [PlaceEvent] {
        var out = q.filter { nowMs - $0.at <= maxEventAgeMs }
        if !out.contains(where: { $0.place == e.place && $0.kind == e.kind && $0.at == e.at }) {
            out.append(e)
        }
        out.sort { $0.at < $1.at }
        return Array(out.suffix(maxQueue))
    }

    enum Outcome: Equatable { case sent, retry, drop }

    /// What a post's answer means for the queued event. No answer (off the tailnet), a timeout,
    /// throttling or a bridge error: keep it and try again later. Taken (2xx), or refused for
    /// good (another 4xx: a place removed meanwhile, a bad event): done with it.
    static func outcome(status: Int, networkError: Bool) -> Outcome {
        if networkError || status == 0 { return .retry }
        if (200..<300).contains(status) { return .sent }
        if status == 408 || status == 429 || status >= 500 { return .retry }
        return .drop
    }

    /// The event as the bridge takes it (POST /api/places/event). No coordinates.
    static func body(_ e: PlaceEvent, device: String) -> [String: Any] {
        var b: [String: Any] = ["device": device, "place": e.place, "kind": e.kind, "at": e.at]
        if let a = e.accuracy { b["accuracy_m"] = a }
        return b
    }

    /// CLAuthorizationStatus raw values in words (the page shows them).
    static func authWord(_ raw: Int32) -> String {
        switch raw {
        case 0: return "notDetermined"
        case 1: return "restricted"
        case 2: return "denied"
        case 3: return "always"
        case 4: return "whenInUse"
        default: return "unknown"
        }
    }

    /// After turning Places on, what to ask next: nothing yet asked, the first prompt (while
    /// using the app); allowed while in use, the upgrade to Always (region alerts in the
    /// background need it); anything else, nothing (only iOS Settings can change it).
    enum Ask: Equatable { case whenInUse, always, none }
    static func nextAsk(_ auth: String) -> Ask {
        switch auth {
        case "notDetermined": return .whenInUse
        case "whenInUse": return .always
        default: return .none
        }
    }
}
