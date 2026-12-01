import Foundation

// Phone alerts, the decisions (2026-11-26): which of the bridge's alerts (GET api/alerts) become
// a silent notification while the app runs in the background. PhoneAlerts.swift does the rest.
// Unit tested alone: ios/scripts/test-phonealerts.sh.

struct PhoneAlert: Equatable {
    let id: String
    let ts: Double
    let priority: Int
    let text: String
    let sid: String
    let from: String
}

enum PhoneAlertsPure {
    static let minPriority = 2        // 2 attention, 3 break through
    static let maxAgeS = 30.0 * 60    // the bridge's limit, kept here too
    static let seenMax = 200
    static let pollEveryS = 15        // while the app runs in the background

    /// The bridge's answer {alerts: [{id, ts, priority, text, sid, from}]}; bad entries dropped.
    static func parse(_ json: [String: Any]) -> [PhoneAlert] {
        let raw = json["alerts"] as? [[String: Any]] ?? []
        return raw.compactMap { d in
            guard let id = d["id"] as? String, !id.isEmpty,
                  let ts = (d["ts"] as? NSNumber)?.doubleValue,
                  let text = d["text"] as? String, !text.isEmpty else { return nil }
            let p = (d["priority"] as? NSNumber)?.intValue ?? 1
            return PhoneAlert(id: id, ts: ts, priority: p, text: text,
                              sid: d["sid"] as? String ?? "", from: d["from"] as? String ?? "")
        }
    }

    struct Pick: Equatable {
        var post: [PhoneAlert] = []
        var cursor: Double = 0
        var seen: [String] = []
    }

    /// What to post now: on, priority 2 or 3, newer than the cursor, not seen, not too old;
    /// oldest first. The cursor and the seen ids move on past what is posted.
    static func pick(_ alerts: [PhoneAlert], cursor: Double, seen: [String], enabled: Bool, now: Double) -> Pick {
        var out = Pick(post: [], cursor: cursor, seen: seen)
        guard enabled else { return out }
        for a in alerts.sorted(by: { $0.ts < $1.ts }) {
            guard a.priority >= minPriority, a.ts > cursor, now - a.ts <= maxAgeS, !out.seen.contains(a.id) else { continue }
            out.post.append(a)
            out.seen.append(a.id)
            out.cursor = max(out.cursor, a.ts)
        }
        if out.seen.count > seenMax { out.seen.removeFirst(out.seen.count - seenMax) }
        return out
    }

    /// The notification's title: who it is from (the bridge's label), else a plain one.
    static func title(_ a: PhoneAlert) -> String {
        let f = a.from.trimmingCharacters(in: .whitespacesAndNewlines)
        return f.isEmpty ? "An agent" : f
    }

    /// The notification's id: the same alert never shows twice (iOS replaces one with the same id).
    static func identifier(_ a: PhoneAlert) -> String { "ao.alert." + a.id }

    /// api/alerts?since=<cursor> on the bridge.
    static func pollURL(base: URL, cursor: Double) -> URL? {
        URL(string: "api/alerts?since=\(String(format: "%.6f", cursor))", relativeTo: base)
    }

    /// The page's hand-over: the cursor only moves forward.
    static func merge(cursor: Double, page: Double?) -> Double {
        guard let p = page, p.isFinite else { return cursor }
        return max(cursor, p)
    }
}
