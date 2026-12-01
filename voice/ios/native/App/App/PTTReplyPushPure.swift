// PTTReplyPushPure.swift: the decisions behind Push to Talk replies on a locked phone
// (PTTReplyPush.swift), pure Foundation so ios/scripts/test-pttpush.sh compiles it alone
// (2026-11-12). Written with its test; NOT yet compiled into the app (see the handoff
// ptt-reply-push-2026-11-12.md).

import Foundation

/// A pushtotalk push from the bridge (voice/bridge/app/pttpush.py): who speaks and which
/// reply. No words travel through Apple; the app fetches them from the bridge.
struct PTTPushPayload: Equatable {
    let speaker: String
    let sid: String?
    let turn: String?
    let test: Bool

    static func parse(_ p: [String: Any], fallbackName: String) -> PTTPushPayload {
        func str(_ k: String) -> String? {
            guard let s = p[k] as? String else { return nil }
            let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? nil : t
        }
        let name = str("activeSpeaker").map { String($0.prefix(40)) } ?? fallbackName
        let test = (p["test"] as? Bool) == true || (p["test"] as? NSNumber)?.boolValue == true
        let ok: (String?) -> String? = { s in
            guard let s, s.count <= 128, s.range(of: "^[A-Za-z0-9_.:-]+$", options: .regularExpression) != nil else { return nil }
            return s
        }
        return PTTPushPayload(speaker: name, sid: ok(str("sid")), turn: ok(str("turn")), test: test)
    }
}

enum PTTPushToken {
    /// The ephemeral token as lowercase hex, as the bridge stores it.
    static func hex(_ d: Data) -> String { d.map { String(format: "%02x", $0) }.joined() }
}

enum PTTApsEnvironment {
    /// "development" or "production" from the bytes of the app's embedded.mobileprovision (the
    /// entitlements plist sits in clear text inside its signature envelope). No profile (App
    /// Store) or no key: production, which is what an ad hoc export carries.
    static func from(profile: Data?) -> String {
        guard let d = profile, let s = String(data: d, encoding: .isoLatin1) else { return "production" }
        guard let r = s.range(of: "<key>aps-environment</key>\\s*<string>([a-z]+)</string>", options: .regularExpression) else {
            return "production"
        }
        return s[r].contains("<string>development</string>") ? "development" : "production"
    }
}

enum PTTPushVerdict: Equatable {
    case play
    case skip(String)
}

enum PTTPushPolicy {
    /// An incoming push: speak it, or clear the speaker at once (iOS has already been told the
    /// agent speaks; a push must always be answered). Never a second voice: in front, the page
    /// speaks; BgVoice holding the session's reply speaks it. Talk-back muted on the page
    /// (talkBack false, 2026-11-17): nothing is said, the test push included.
    static func onPush(enabled: Bool, appActive: Bool, holder: String?, hasTurn: Bool, test: Bool, talkBack: Bool = true) -> PTTPushVerdict {
        if !enabled { return .skip("off") }
        if !talkBack { return .skip("muted") }
        if appActive { return .skip("foreground") }
        if let h = holder, h != "ptt" { return .skip("\(h)-speaks") }
        if !hasTurn && !test { return .skip("no-turn") }
        return .play
    }

    /// Send the token to the bridge now? A new one (or a new environment) always; the same
    /// one again once a day, so a bridge that lost it gets it back.
    static func shouldRegister(enabled: Bool, hasAuth: Bool, token: String?, registered: String?, registeredAt: Double?,
                               now: Double, dayMs: Double = 24 * 3600 * 1000) -> Bool {
        guard enabled, hasAuth, let token, !token.isEmpty else { return false }
        if token != registered { return true }
        return now - (registeredAt ?? 0) > dayMs
    }

    static func backoffMs(_ attempts: Int) -> Double {
        let steps: [Double] = [2000, 5000, 15000, 60000, 300000]
        return steps[min(max(attempts - 1, 0), steps.count - 1)]
    }

    /// The await answer: true only for {"push": true}.
    static func pushPromised(_ json: Any?) -> Bool { ((json as? [String: Any])?["push"] as? Bool) == true }
}

enum PTTSpeech {
    /// What is read aloud of a sentence: no code blocks, no markdown marks.
    static func clean(_ s: String) -> String {
        s.replacingOccurrences(of: "```[\\s\\S]*?```", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "[*_`#>]", with: "", options: .regularExpression)
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Plain text into sentences (only when the bridge sent no sentence list).
    static func split(_ text: String) -> [String] {
        let t = clean(text)
        guard !t.isEmpty else { return [] }
        var out: [String] = []
        var cur = ""
        let chars = Array(t)
        for (i, c) in chars.enumerated() {
            cur.append(c)
            let end = ".!?".contains(c) && (i + 1 == chars.count || chars[i + 1] == " ")
            if end {
                let s = cur.trimmingCharacters(in: .whitespaces)
                if !s.isEmpty { out.append(s) }
                cur = ""
            }
        }
        let s = cur.trimmingCharacters(in: .whitespaces)
        if !s.isEmpty { out.append(s) }
        return out
    }
}

/// The lines to speak, in order, once each, with the bridge's sentence indices so the heard
/// receipts match the page's (nothing said twice when the owner opens the app).
struct PTTReplyPlan {
    struct Line: Equatable {
        let index: Int // the bridge's sentence index; -1 for text split here (not reported)
        let text: String
    }

    private(set) var lines: [Line] = []
    private(set) var pos = 0
    private(set) var heard: [Int] = []
    private(set) var cut = 0 // lines left out by the caps (heard when the owner opens the app)

    init(lines: [Line]) { self.lines = lines }

    /// From GET api/ptt/reply: {sentences: [{index, text}], text}. Caps keep a long reply from
    /// running for minutes on the Lock Screen; the rest stays unheard for the page.
    init(reply: [String: Any], maxLines: Int = 40, maxChars: Int = 4000) {
        var all: [Line] = []
        for s in (reply["sentences"] as? [[String: Any]]) ?? [] {
            let idx = (s["index"] as? Int) ?? (s["index"] as? NSNumber)?.intValue
            let text = PTTSpeech.clean((s["text"] as? String) ?? "")
            if let idx, !text.isEmpty { all.append(Line(index: idx, text: text)) }
        }
        all.sort { $0.index < $1.index }
        if all.isEmpty {
            all = PTTSpeech.split((reply["text"] as? String) ?? "").map { Line(index: -1, text: $0) }
        }
        var chars = 0
        var kept: [Line] = []
        for l in all {
            if kept.count >= maxLines || (!kept.isEmpty && chars + l.text.count > maxChars) { break }
            kept.append(l)
            chars += l.text.count
        }
        lines = kept
        cut = all.count - kept.count
    }

    var isEmpty: Bool { lines.isEmpty }
    var done: Bool { pos >= lines.count }
    var current: Line? { pos < lines.count ? lines[pos] : nil }
    /// The line after the current one (fetched while the current one plays).
    var upcoming: Line? { pos + 1 < lines.count ? lines[pos + 1] : nil }

    /// The current line finished playing: it was heard; move on.
    mutating func played() {
        guard pos < lines.count else { return }
        let l = lines[pos]
        if l.index >= 0 && !heard.contains(l.index) { heard.append(l.index) }
        pos += 1
    }
}
