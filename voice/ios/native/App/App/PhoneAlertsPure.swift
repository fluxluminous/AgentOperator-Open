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
    var kind = "" // "prompt": the session is stopped at a terminal prompt (Allow and Deny, 2026-12-01)
}

/// A permission prompt as the phone's own notification (the bridge's /screen "notice"): two
/// buttons, each one real option of the prompt, answered with the prompt's fingerprint.
struct PromptNotice: Equatable {
    let sid: String
    let title: String
    let body: String
    let allow: Int
    let deny: Int
    let fingerprint: String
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
                              sid: d["sid"] as? String ?? "", from: d["from"] as? String ?? "",
                              kind: d["kind"] as? String ?? "")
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

    // MARK: Allow and Deny on a permission prompt's notification (2026-12-01)
    // The bridge's prompt alert carries no words (it also goes to ntfy and Discord). For one, the
    // shell reads the prompt (GET api/sessions/<sid>/screen, paired device) and, when the bridge
    // offers a "notice" (a plain permission prompt: one "Yes", one "No ..."), posts it with the
    // two buttons. A button posts api/sessions/<sid>/answer {fingerprint, choice}: the bridge
    // sends the keys only if the pane still shows that very prompt. Nothing here answers alone.

    static let promptCategory = "ao.prompt"
    static let allowAction = "ao.allow"
    static let denyAction = "ao.deny"
    static let bodyMax = 600

    /// A prompt alert the shell should read before posting: kind "prompt" with a session.
    static func wantsPrompt(_ a: PhoneAlert) -> Bool { a.kind == "prompt" && !a.sid.isEmpty }

    /// The session's path on the bridge (its id percent-encoded as one path segment).
    static func sessionPath(_ sid: String, _ tail: String) -> String {
        let seg = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#"))
        return "api/sessions/\(sid.addingPercentEncoding(withAllowedCharacters: seg) ?? sid)/\(tail)"
    }

    /// The screen's notice, or nil (no buttons: the plain alert, a tap opens the card).
    static func notice(screen: Any?, sid: String) -> PromptNotice? {
        guard let v = screen as? [String: Any], let n = v["notice"] as? [String: Any],
              let fp = n["fingerprint"] as? String, !fp.isEmpty, fp == (v["fingerprint"] as? String),
              let allow = (n["allow"] as? NSNumber)?.intValue, let deny = (n["deny"] as? NSNumber)?.intValue,
              allow > 0, deny > 0, allow != deny,
              let title = n["title"] as? String, !title.isEmpty else { return nil }
        let body = String((n["body"] as? String ?? "").prefix(bodyMax))
        return PromptNotice(sid: sid, title: title, body: body, allow: allow, deny: deny, fingerprint: fp)
    }

    /// The notification's own data, and back: what a button needs to answer.
    static func userInfo(_ n: PromptNotice, alert: String) -> [String: Any] {
        ["sid": n.sid, "alert": alert, "fp": n.fingerprint, "allow": n.allow, "deny": n.deny, "title": n.title]
    }

    struct Pressed: Equatable {
        let sid: String
        let fingerprint: String
        let choice: Int
        let allow: Bool
        let who: String
    }

    /// A button press on a prompt notification, or nil (any other action, or bad data).
    static func pressed(action: String, info: [AnyHashable: Any]) -> Pressed? {
        guard action == allowAction || action == denyAction,
              let sid = info["sid"] as? String, !sid.isEmpty,
              let fp = info["fp"] as? String, !fp.isEmpty else { return nil }
        let isAllow = action == allowAction
        guard let c = (info[isAllow ? "allow" : "deny"] as? NSNumber)?.intValue, c > 0 else { return nil }
        let title = info["title"] as? String ?? ""
        let who = title.hasSuffix(" needs your permission") ? String(title.dropLast(" needs your permission".count)) : ""
        return Pressed(sid: sid, fingerprint: fp, choice: c, allow: isAllow, who: who.isEmpty ? "The agent" : who)
    }

    /// The answer's body: the button's choice, with the fingerprint shown.
    static func answerBody(_ p: Pressed) -> [String: Any] {
        ["fingerprint": p.fingerprint, "choice": p.choice, "via": "notification"]
    }

    /// What the bridge said, in words for a short follow-up notification. `sent`: keys went out.
    static func outcome(_ p: Pressed, status: Int, json: Any?) -> (title: String, body: String, sent: Bool) {
        let j = json as? [String: Any] ?? [:]
        let verb = p.allow ? "Allowed" : "Denied"
        switch status {
        case 200:
            if j["taken"] as? Bool == true { return ("\(p.who): \(verb.lowercased())", "\(verb) from the notification.", true) }
            return ("\(p.who): not sure it took", "The key went out but the screen did not change. Open the app to check.", true)
        case 409:
            if (j["code"] as? String) == "typing" {
                return ("\(p.who): nothing sent", "A message was being typed into that terminal. Answer in the app.", false)
            }
            return ("\(p.who): nothing sent", "That prompt is no longer on the screen, so nothing was sent.", false)
        case 403: return ("\(p.who): nothing sent", "This one needs you at the Mac. Nothing was sent.", false)
        case 401: return ("\(p.who): nothing sent", "This phone is not paired with the Mac (open the app once). Nothing was sent.", false)
        case 429: return ("\(p.who): nothing sent", "Too many answers this minute. Nothing was sent; answer in the app.", false)
        case 0: return ("\(p.who): nothing sent", "Could not reach the Mac. Nothing was sent.", false)
        default: return ("\(p.who): not answered", "The Mac could not answer it (code \(status)). Open the app to check.", false)
        }
    }

    /// The page's hand-over: the cursor only moves forward.
    static func merge(cursor: Double, page: Double?) -> Double {
        guard let p = page, p.isFinite else { return cursor }
        return max(cursor, p)
    }
}
