// LinkPure.swift: the link's decisions, with no radio, no UIKit and no iroh in them, so
// they run as plain unit tests on a Mac (ios/scripts/test-link.sh).
//
// The link reaches the Mac's bridge with no Tailscale: an encrypted iroh connection from this
// phone to the `ao-link` sidecar on the Mac (voice/link). The page is loaded from a local
// proxy inside the app (http://127.0.0.1:<port>/, LinkCore.swift); the proxy carries each
// connection to the Mac over Tailscale or over the link. Wire format, same as voice/link:
//  - ALPN agentoperator/link/1: each bidirectional stream is one request to the bridge; the
//    opener writes [1, 0] and then the raw HTTP bytes.
//  - ALPN agentoperator/pair/1: one JSON line {"v":1,"secret","name"}, answer {"ok",...}.

import Foundation

enum LinkWire {
    static let alpnLink = Data("agentoperator/link/1".utf8)
    static let alpnPair = Data("agentoperator/pair/1".utf8)
    /// First bytes of every stream: version 1, target 0 (the bridge).
    static let streamHeader = Data([1, 0])
    static let scheme = "agentoperator://pair"
    /// The page's origin is http://127.0.0.1:<this>. Fixed, so web storage (settings, drafts,
    /// the outbox, the device id) stays in one place across launches.
    static let proxyPort: UInt16 = 48010
    static let cookieName = "ao_link"
    static let tokenHeader = "x-ao-link-token"
}

// MARK: pairing code

/// What the QR code at the Mac carries (`ao-link pair`).
struct LinkPairPayload: Equatable {
    var id: String          // the Mac's public id, 64 hex characters
    var relay: String?      // the Mac's home relay
    var relayCustom: Bool   // the Mac runs on its own relay: use only that one
    var secret: String      // one-time code, never stored
    var name: String
    var expires: UInt64     // unix seconds

    enum Problem: Error, Equatable {
        case notACode, version, missing(String), badID, expired

        /// One plain sentence for the screen.
        var text: String {
            switch self {
            case .notACode: return "That is not an Agent Operator pairing code."
            case .version: return "This code is from a newer Mac app. Update this app."
            case .missing, .badID: return "The code is incomplete. Scan or copy it again."
            case .expired: return "This code has expired. Ask for a new one at the Mac."
            }
        }
    }

    static func parse(_ text: String, now: UInt64) -> Result<LinkPairPayload, Problem> {
        let s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard s.hasPrefix(LinkWire.scheme + "?") else { return .failure(.notACode) }
        var f: [String: String] = [:]
        for kv in s.dropFirst(LinkWire.scheme.count + 1).split(separator: "&") {
            let parts = kv.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            let key = String(parts[0])
            let raw = parts.count > 1 ? String(parts[1]) : ""
            f[key] = raw.replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? raw
        }
        guard f["v"] == "1" else { return .failure(.version) }
        guard let id = f["id"]?.lowercased(), id.count == 64, id.allSatisfy({ $0.isHexDigit }) else { return .failure(.badID) }
        guard let secret = f["s"], !secret.isEmpty else { return .failure(.missing("s")) }
        guard let exp = f["exp"].flatMap(UInt64.init) else { return .failure(.missing("exp")) }
        guard exp > now else { return .failure(.expired) }
        var relay = f["relay"]
        if let r = relay, URL(string: r)?.scheme != "https", URL(string: r)?.scheme != "http" { relay = nil }
        return .success(LinkPairPayload(id: id, relay: relay, relayCustom: f["rm"] == "custom" && relay != nil,
                                        secret: secret, name: f["n"].flatMap { $0.isEmpty ? nil : $0 } ?? "Mac", expires: exp))
    }

    /// The line sent to the Mac on the pairing stream.
    func request(deviceName: String) -> Data {
        let obj: [String: Any] = ["v": 1, "secret": secret, "name": deviceName]
        var d = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data()
        d.append(0x0A)
        return d
    }
}

/// The Mac's answer on the pairing stream.
enum LinkPairAnswer: Equatable {
    case paired(macName: String?)
    case refused(String)

    static func parse(_ data: Data) -> LinkPairAnswer {
        let line = data.split(separator: 0x0A, maxSplits: 1).first.map { Data($0) } ?? Data()
        guard let j = try? JSONSerialization.jsonObject(with: line) as? [String: Any], let ok = j["ok"] as? Bool else {
            return .refused("The Mac did not answer.")
        }
        if ok { return .paired(macName: j["mac_name"] as? String) }
        switch j["error"] as? String {
        case "wrong pairing code": return .refused("Wrong code. Ask for a new one at the Mac.")
        case "pairing code expired", "no pairing window": return .refused("This code has expired. Ask for a new one at the Mac.")
        default: return .refused("The Mac refused the code.")
        }
    }
}

/// A Mac this phone is paired with. Nothing in it is secret.
struct LinkMac: Codable, Equatable {
    var id: String
    var relay: String?
    var relayCustom: Bool
    var name: String
    var pairedAt: Double

    var shortID: String { String(id.prefix(10)) }

    static func decodeList(_ data: Data?) -> [LinkMac] {
        guard let data, let l = try? JSONDecoder().decode([LinkMac].self, from: data) else { return [] }
        return l
    }

    static func encodeList(_ l: [LinkMac]) -> Data { (try? JSONEncoder().encode(l)) ?? Data("[]".utf8) }

    /// Pairing again with the same Mac replaces its entry; a new Mac goes first.
    static func adding(_ m: LinkMac, to l: [LinkMac]) -> [LinkMac] { [m] + l.filter { $0.id != m.id } }
}

// MARK: route choice

enum LinkMode: String, CaseIterable {
    case auto, tailscale, link

    var title: String {
        switch self {
        case .auto: return "Automatic"
        case .tailscale: return "Tailscale only"
        case .link: return "Link only"
        }
    }
}

enum LinkRoute: String { case tailscale, link }

enum LinkPolicy {
    /// Which routes to try for a new connection, in order.
    /// Automatic: Tailscale while it answers (or is not yet known), otherwise the link first.
    /// A phone with no pairing has only Tailscale, whatever the mode says.
    static func order(mode: LinkMode, paired: Bool, tailscaleSet: Bool, tailscaleUp: Bool?) -> [LinkRoute] {
        var r: [LinkRoute]
        switch mode {
        case .tailscale: r = [.tailscale]
        case .link: r = paired ? [.link] : [.tailscale]
        case .auto: r = tailscaleUp == false ? [.link, .tailscale] : [.tailscale, .link]
        }
        if !paired { r.removeAll { $0 == .link } }
        if !tailscaleSet { r.removeAll { $0 == .tailscale } }
        return r
    }

    /// How long a failed Tailscale attempt is remembered before it is tried first again.
    static let tailscaleRetry: TimeInterval = 20
    /// Longest wait for Tailscale to connect before the next route is tried.
    static let tailscaleConnectTimeout: TimeInterval = 2.5
    /// Longest wait for the link to have a connection before a request gives up on it.
    static let linkWait: TimeInterval = 8
}

/// Wait before the next reconnect: 0.5 s doubling to 15 s; 30 s when the Mac refused us.
struct LinkBackoff: Equatable {
    private(set) var failures = 0

    mutating func next(refused: Bool = false) -> TimeInterval {
        failures += 1
        if refused { return 30 }
        return min(15, 0.5 * pow(2, Double(min(failures - 1, 10))))
    }

    mutating func reset() { failures = 0 }
}

// MARK: state for the page

/// What the link is doing, as the page and the settings screen show it.
enum LinkState: Equatable {
    case off                    // no pairing, or the switch is off
    case connecting
    case direct(rttMs: UInt64)  // phone to Mac, no relay in between
    case relayed(rttMs: UInt64) // through a relay (encrypted end to end)
    case refused                // the Mac no longer knows this phone
    case down

    var name: String {
        switch self {
        case .off: return "off"
        case .connecting: return "connecting"
        case .direct: return "direct"
        case .relayed: return "relayed"
        case .refused: return "refused"
        case .down: return "down"
        }
    }

    var connected: Bool {
        switch self {
        case .direct, .relayed: return true
        default: return false
        }
    }

    /// One path of the iroh connection: (selected, relay, rtt).
    typealias Path = (selected: Bool, relay: Bool, rttMs: UInt64)

    static func from(paths: [Path]) -> LinkState {
        guard let p = paths.first(where: { $0.selected }) else { return .connecting }
        return p.relay ? .relayed(rttMs: p.rttMs) : .direct(rttMs: p.rttMs)
    }

    /// A close reason from the Mac that means "not paired" (codes 401 and 403 in voice/link).
    static func isRefusal(_ reason: String) -> Bool {
        let r = reason.lowercased()
        return r.contains("not paired") || r.contains("revoked") || r.contains("401") || r.contains("403")
    }
}

/// The whole picture: which route carried the last connection, and the link's own state.
struct LinkStatus: Equatable {
    var enabled = false
    var mode: LinkMode = .auto
    var mac: String?            // the paired Mac's name
    var link: LinkState = .off
    var route: LinkRoute?       // the route the last connection used
    var tailscaleUp: Bool?
    /// This build has a Mac address (site.json or iOS Settings). false: the link is the only
    /// way to the Mac, and every line is in plain words (LinkPlain).
    var address = true
    /// The IP the selected direct path reaches the Mac at (LinkLAN.pathIP), and this phone's own
    /// Wi-Fi address "ip/prefix" (LinkLAN.cidr). The bridge compares them with the Mac's own LAN
    /// address to learn that the phone is on the Mac's network (macplaces.py same_lan, Dec 10).
    var pathIP: String? = nil
    var wifi: String? = nil

    /// One short line: what carries the app right now.
    var line: String {
        guard address else { return LinkPlain.line(mac: mac, state: link, enabled: enabled) }
        guard enabled else { return "Off" }
        let m = mac ?? "the Mac"
        switch route {
        case .tailscale?: return tailscaleUp == false ? "Cannot reach \(m) over Tailscale" : "Tailscale"
        case .link?:
            switch link {
            case .direct(let ms): return "Direct to \(m), \(ms) ms"
            case .relayed(let ms): return "Through a relay to \(m), \(ms) ms"
            case .connecting: return "Connecting to \(m)"
            case .refused: return "\(m) no longer knows this iPhone. Pair again."
            case .down, .off: return "Cannot reach \(m)"
            }
        case nil:
            if mac == nil { return mode == .tailscale ? "Tailscale" : "Not paired yet" }
            switch link {
            case .direct: return "Ready: direct to \(m)"
            case .relayed: return "Ready: through a relay to \(m)"
            case .refused: return "\(m) no longer knows this iPhone. Pair again."
            case .connecting: return "Connecting to \(m)"
            case .down: return "Cannot reach \(m)"
            case .off: return "Starting"
            }
        }
    }

    /// For the page: fvnative {type: "link", ...} and Capacitor.Plugins.Link.status().
    var json: [String: Any] {
        var d: [String: Any] = ["enabled": enabled, "mode": mode.rawValue, "state": link.name, "line": line, "address": address]
        if let mac { d["mac"] = mac }
        if let route { d["route"] = route.rawValue }
        if let tailscaleUp { d["tailscale"] = tailscaleUp }
        switch link {
        case .direct(let ms), .relayed(let ms): d["rtt_ms"] = ms
        default: break
        }
        // Always present (null when not known), so a page that merges events drops an old value.
        if case .direct = link, let pathIP { d["path_ip"] = pathIP } else { d["path_ip"] = NSNull() }
        d["wifi"] = wifi ?? NSNull()
        return d
    }
}

// MARK: the phone on the Mac's own network

/// What the bridge needs to tell "the phone is on the Mac's own local network" (bridge
/// macplaces.py same_lan): the address the link's selected direct path reaches the Mac at, and
/// the phone's own Wi-Fi address. Addresses only; no permission (getifaddrs, iroh's own paths).
enum LinkLAN {
    /// The host of a selected, direct (not relay) IP path: "1.2.3.4:5" or "[fe80::1]:5". nil otherwise.
    static func pathIP(selected: Bool, isIp: Bool, isRelay: Bool, remoteAddr: String) -> String? {
        guard selected, isIp, !isRelay else { return nil }
        return host(remoteAddr)
    }

    static func host(_ addr: String) -> String? {
        let a = addr.trimmingCharacters(in: .whitespaces)
        if a.hasPrefix("[") {
            guard let end = a.firstIndex(of: "]") else { return nil }
            let h = String(a[a.index(after: a.startIndex)..<end])
            return h.isEmpty ? nil : h
        }
        guard let colon = a.lastIndex(of: ":") else { return a.isEmpty ? nil : a }
        let h = String(a[..<colon])
        return h.isEmpty || h.contains(":") ? nil : h
    }

    /// "ip/prefix" from a dotted IPv4 address and netmask; nil when either is not IPv4.
    static func cidr(ip: String, netmask: String) -> String? {
        func octets(_ s: String) -> [UInt8]? {
            let p = s.split(separator: ".", omittingEmptySubsequences: false).compactMap { UInt8($0) }
            return p.count == 4 ? p : nil
        }
        guard octets(ip) != nil, let m = octets(netmask) else { return nil }
        return "\(ip)/\(m.reduce(0) { $0 + $1.nonzeroBitCount })"
    }
}

// MARK: the gate on the local listener

/// Any app on the phone can open 127.0.0.1:<port>. Only this app's own web view and its own
/// native requests may pass: the first request on a connection must carry our token (a
/// cookie the shell sets, or a header) and be addressed to the proxy itself (a web page in
/// another browser cannot aim a hostname at it). Connections that fail get a 403 and nothing
/// reaches the Mac.
enum LinkGate {
    static let maxHead = 64 * 1024

    enum Verdict: Equatable {
        case allow
        case refuse(Int, String)
        /// A page load that arrived before the cookie did: answer with a page that retries.
        case retryPage
    }

    /// Offset just past the empty line that ends the head, if it is all there.
    static func headEnd(_ d: Data) -> Int? {
        let sep = Data([13, 10, 13, 10])
        return d.range(of: sep).map { $0.upperBound - d.startIndex }
    }

    static func check(head: Data, port: UInt16, token: String) -> Verdict {
        guard !token.isEmpty, let text = String(data: head, encoding: .isoLatin1) else { return .refuse(400, "bad request") }
        var lines = text.components(separatedBy: "\r\n")
        let request = lines.removeFirst().split(separator: " ", omittingEmptySubsequences: false)
        guard request.count == 3, request[2].hasPrefix("HTTP/1.") else { return .refuse(400, "bad request") }
        var host: String?
        var presented: [String] = []
        var wantsPage = false
        for l in lines where !l.isEmpty {
            guard let c = l.firstIndex(of: ":") else { continue }
            let name = l[..<c].lowercased()
            let value = l[l.index(after: c)...].trimmingCharacters(in: .whitespaces)
            switch name {
            case "host": host = host == nil ? value.lowercased() : "?" // two Host lines: refuse
            case "cookie":
                for part in value.split(separator: ";") {
                    let kv = part.trimmingCharacters(in: .whitespaces)
                    if kv.hasPrefix(LinkWire.cookieName + "=") { presented.append(String(kv.dropFirst(LinkWire.cookieName.count + 1))) }
                }
            case LinkWire.tokenHeader: presented.append(value)
            case "accept": if value.contains("text/html") { wantsPage = true }
            default: break
            }
        }
        guard host == "127.0.0.1:\(port)" || host == "localhost:\(port)" else { return .refuse(403, "wrong host") }
        if presented.contains(where: { sameBytes($0, token) }) { return .allow }
        if presented.isEmpty && wantsPage && request[0] == "GET" { return .retryPage }
        return .refuse(403, "not this app")
    }

    /// Compare without stopping at the first difference.
    static func sameBytes(_ a: String, _ b: String) -> Bool {
        let (x, y) = (Array(a.utf8), Array(b.utf8))
        guard x.count == y.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<x.count { diff |= x[i] ^ y[i] }
        return diff == 0
    }

    static func response(status: Int, phrase: String, type: String, body: String) -> Data {
        let b = Data(body.utf8)
        var d = Data("HTTP/1.1 \(status) \(phrase)\r\nContent-Type: \(type)\r\nContent-Length: \(b.count)\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n".utf8)
        d.append(b)
        return d
    }

    static func refusal(_ status: Int, _ why: String) -> Data {
        let phrase = status == 403 ? "Forbidden" : status == 502 ? "Bad Gateway" : "Bad Request"
        return response(status: status, phrase: phrase, type: "application/json", body: "{\"error\":\"\(why)\",\"by\":\"ao-link-proxy\"}\n")
    }

    /// True for the web view loading a page (not a fetch, a socket or a native request).
    static func isPageLoad(_ head: Data) -> Bool {
        guard let t = String(data: head, encoding: .isoLatin1), t.hasPrefix("GET ") else { return false }
        return t.lowercased().components(separatedBy: "\r\n").contains { $0.hasPrefix("accept:") && $0.contains("text/html") }
    }

    /// The page shown when no route reaches the Mac: says so, retries by itself, and offers
    /// the connection screen (Capacitor.Plugins.Link, LinkShell.swift).
    static let downPage: Data = response(status: 503, phrase: "Service Unavailable", type: "text/html; charset=utf-8", body: """
    <!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Agent Operator</title><style>
    body{background:#0f1115;color:#e2e8f0;font:16px -apple-system,system-ui;margin:0;padding:24px;display:flex;flex-direction:column;justify-content:center;min-height:100vh;box-sizing:border-box;-webkit-user-select:text;user-select:text}
    h1{font-size:22px;margin:0 0 12px} p{color:#94a3b8;line-height:1.45}
    button{margin-top:14px;font:600 17px -apple-system;padding:14px;border-radius:12px;border:0;background:#5b9dff;color:#fff}
    button.quiet{background:#1f2530;color:#e2e8f0}
    </style></head><body>
    <h1>Cannot reach your Mac</h1>
    <p id="why">Check that the Mac is awake and online.</p>
    <p id="s"></p>
    <button id="again">Try again</button>
    <button id="conn" class="quiet">Connection settings</button>
    <script>
    const L = () => window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Link;
    document.getElementById("again").onclick = () => location.reload();
    const conn = document.getElementById("conn");
    conn.onclick = () => { const l = L(); if (l) l.open({ scan: conn.dataset.scan === "1" }); };
    const show = (st) => {
      if (!st) return;
      if (st.address === false) { // no Mac address in this build: plain words, and a new code fixes a refusal
        document.querySelector("h1").textContent = "Agent Operator can't reach " + (st.mac || "your Mac");
        document.getElementById("why").textContent = st.state === "refused" ? st.line + "." : "Check that the Mac is awake and online.";
        conn.textContent = "Scan a new code";
        conn.dataset.scan = "1";
        return;
      }
      if (st.line) document.getElementById("why").textContent = st.line + ".";
    };
    try { L().status().then(show); } catch (e) {}
    window.addEventListener("fvnative", (e) => { if (e.detail && e.detail.type === "link") show(e.detail); });
    let n = 0;
    setInterval(async () => {
      n++;
      document.getElementById("s").textContent = "Trying again by itself (" + n + ")";
      try { const r = await fetch("/api/health", { cache: "no-store" }); if (r.ok) location.reload(); } catch (e) {}
    }, 5000);
    </script></body></html>
    """)

    /// Shown for a moment if the page loads before the cookie is in place; gives up after
    /// about 5 s with a plain sentence.
    static let retryPage: Data = response(status: 200, phrase: "OK", type: "text/html; charset=utf-8", body: """
    <!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <body style="background:#0f1115;color:#94a3b8;font:16px -apple-system;padding:24px"><p id="m">Starting</p><script>
    const n = Number(sessionStorage.getItem("aoLinkRetry") || 0);
    if (n < 12) { sessionStorage.setItem("aoLinkRetry", String(n + 1)); setTimeout(() => location.reload(), 400); }
    else { sessionStorage.removeItem("aoLinkRetry"); document.getElementById("m").textContent = "Could not start. Close the app and open it again."; }
    </script></body>
    """)
}

// MARK: the bundled page (store copy)

/// A store copy (AO_STORE_BUILD=1) carries the web page inside the app (www/app, written by
/// ios/scripts/bundle-web.mjs). The proxy then serves every file itself and sends only the data
/// paths (/api/..., which includes the event streams' websockets) to the Mac, so the page stays
/// same-origin and no script, stylesheet or HTML ever comes from the Mac (App Store 2.5.2). His own
/// copy has no bundle and none of this runs: the proxy carries everything, as before.
enum LinkBundle {
    enum Route: Equatable {
        case mac            // data: forwarded to the Mac
        case file(String)   // a file of the bundled page, relative to its folder
        case notFound       // anything else (for example /x/ extension pages): never from the Mac
    }

    /// Method and target of the request line ("GET", "/api/health?x=1").
    static func requestLine(_ head: Data) -> (method: String, target: String)? {
        guard let t = String(data: head, encoding: .isoLatin1), let line = t.components(separatedBy: "\r\n").first else { return nil }
        let p = line.split(separator: " ", omittingEmptySubsequences: false)
        guard p.count == 3 else { return nil }
        return (String(p[0]), String(p[1]))
    }

    /// The one place that decides where a path of the page goes. accept: the request's Accept
    /// header; a document load (text/html, a frame or a page) is never answered by the Mac, so no
    /// HTML from the Mac runs in a store copy, even under /api/.
    static func route(_ target: String, accept: String? = nil) -> Route {
        let path = String(target.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
        guard path.hasPrefix("/"), !path.hasPrefix("//") else { return .notFound }
        if path == "/api" || path.hasPrefix("/api/") { return (accept ?? "").lowercased().contains("text/html") ? .notFound : .mac }
        guard let decoded = path.removingPercentEncoding else { return .notFound }
        var rel = String(decoded.dropFirst())
        if rel.isEmpty || rel.hasSuffix("/") { rel += "index.html" }
        let parts = rel.split(separator: "/", omittingEmptySubsequences: false)
        if parts.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." || $0.hasPrefix(".") })
            || rel.contains("\\") || rel.contains("\0") { return .notFound }
        return .file(rel)
    }

    static func mime(_ name: String) -> String {
        switch (name as NSString).pathExtension.lowercased() {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json", "map": return "application/json"
        case "webmanifest": return "application/manifest+json"
        case "wasm": return "application/wasm"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "gif": return "image/gif"
        case "ico": return "image/x-icon"
        case "wav": return "audio/wav"
        case "mp3": return "audio/mpeg"
        case "m4a": return "audio/mp4"
        case "txt": return "text/plain; charset=utf-8"
        default: return "application/octet-stream"
        }
    }

    /// The value of a header in a request head, if present (first one).
    static func header(_ head: Data, _ name: String) -> String? {
        guard let t = String(data: head, encoding: .isoLatin1) else { return nil }
        let want = name.lowercased() + ":"
        for l in t.components(separatedBy: "\r\n").dropFirst() where l.lowercased().hasPrefix(want) {
            return l.dropFirst(want.count).trimmingCharacters(in: .whitespaces)
        }
        return nil
    }

    /// "bytes=a-b", "bytes=a-", "bytes=-n" against a size: the bytes asked for, or nil (whole file).
    static func range(_ value: String?, size: Int) -> ClosedRange<Int>? {
        guard let v = value?.lowercased(), v.hasPrefix("bytes="), size > 0 else { return nil }
        let spec = v.dropFirst(6)
        guard !spec.contains(","), let dash = spec.firstIndex(of: "-") else { return nil }
        let a = spec[..<dash].trimmingCharacters(in: .whitespaces), b = spec[spec.index(after: dash)...].trimmingCharacters(in: .whitespaces)
        if a.isEmpty {
            guard let n = Int(b), n > 0 else { return nil }
            return max(0, size - n)...(size - 1)
        }
        guard let lo = Int(a), lo < size else { return nil }
        let hi = b.isEmpty ? size - 1 : min(Int(b) ?? -1, size - 1)
        return hi >= lo ? lo...hi : nil
    }

    /// The answer for a bundled file. head: true for a HEAD request (no body).
    static func fileResponse(_ body: Data, name: String, rangeHeader: String?, head: Bool = false) -> Data {
        var status = "200 OK", extra = "", part = body
        if let r = range(rangeHeader, size: body.count) {
            status = "206 Partial Content"
            extra = "Content-Range: bytes \(r.lowerBound)-\(r.upperBound)/\(body.count)\r\n"
            part = body.subdata(in: (body.startIndex + r.lowerBound)..<(body.startIndex + r.upperBound + 1))
        }
        var d = Data(("HTTP/1.1 \(status)\r\nContent-Type: \(mime(name))\r\nContent-Length: \(part.count)\r\n" + extra +
                      "Accept-Ranges: bytes\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n").utf8)
        if !head { d.append(part) }
        return d
    }

    static let notFound: Data = LinkGate.response(status: 404, phrase: "Not Found", type: "text/plain; charset=utf-8", body: "not found\n")

    /// The head sent on to the Mac: asks it to close after its answer, so the web view cannot send
    /// a later request (perhaps for a file) down the same connection to the Mac. A websocket
    /// upgrade is left as it is. bytes: what was read so far; end: where the head ends.
    static func closing(_ bytes: Data, end: Int) -> Data {
        let headData = bytes.prefix(end)
        guard header(headData, "upgrade") == nil, let t = String(data: headData, encoding: .isoLatin1) else { return bytes }
        var lines = t.components(separatedBy: "\r\n").filter { !$0.isEmpty }
        lines.removeAll { let l = $0.lowercased(); return l.hasPrefix("connection:") || l.hasPrefix("keep-alive:") }
        lines.append("Connection: close")
        guard var out = (lines.joined(separator: "\r\n") + "\r\n\r\n").data(using: .isoLatin1) else { return bytes }
        out.append(bytes.dropFirst(end))
        return out
    }
}

// MARK: the Tailscale address

/// Where the Tailscale route connects: host, port and whether it is TLS, from the bridge URL.
struct LinkTarget: Equatable {
    var host: String
    var port: UInt16
    var tls: Bool

    static func parse(_ url: String) -> LinkTarget? {
        guard let u = URL(string: url), let host = u.host, !host.isEmpty, let scheme = u.scheme?.lowercased(),
              scheme == "https" || scheme == "http" else { return nil }
        // Never point the proxy at itself.
        if (host == "127.0.0.1" || host == "localhost") && (u.port ?? 80) == Int(LinkWire.proxyPort) { return nil }
        let port = u.port ?? (scheme == "https" ? 443 : 80)
        guard (1...65535).contains(port) else { return nil }
        return LinkTarget(host: host, port: UInt16(port), tls: scheme == "https")
    }
}

// MARK: one store for two origins

/// The page's settings, drafts, outbox and device id live in web storage, which belongs to
/// the page's address. Turning the switch on or off changes that address (the Tailscale URL
/// or the local proxy), so the storage is carried over once at each change: read at the old
/// address, written at the new one before the page's own scripts run.
enum LinkCarry {
    static func origin(of url: String) -> String? {
        guard let u = URL(string: url), let s = u.scheme, let h = u.host else { return nil }
        let p = u.port.map { ":\($0)" } ?? ""
        return "\(s)://\(h)\(p)".lowercased()
    }

    /// Run at the old address (an async function body, for callAsyncJavaScript): JSON text
    /// of {ls: [[key, value]], outbox: [records]}. The outbox is the page's IndexedDB store
    /// of messages not yet delivered (web/outbox.js); a recording in it is carried as base64.
    /// The database is opened exactly as outbox.js opens it, so reading it never leaves a
    /// database without its store behind.
    static let dumpScript = """
    const ls = Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)]);
    const outbox = [];
    try {
      const b64 = async (blob) => {
        const b = new Uint8Array(await blob.arrayBuffer());
        let s = "";
        for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
        return btoa(s);
      };
      const db = await new Promise((ok, bad) => {
        const r = indexedDB.open("fleetvoice-outbox", 1);
        r.onupgradeneeded = () => r.result.createObjectStore("items", { keyPath: "id" });
        r.onsuccess = () => ok(r.result);
        r.onerror = () => bad(r.error);
      });
      const rows = await new Promise((ok) => {
        const r = db.transaction("items").objectStore("items").getAll();
        r.onsuccess = () => ok(r.result || []);
        r.onerror = () => ok([]);
      });
      db.close();
      for (const row of rows) {
        const o = {};
        for (const [k, v] of Object.entries(row)) o[k] = v instanceof Blob ? { __blob: v.type || "", d: await b64(v) } : v;
        outbox.push(o);
      }
    } catch (e) {}
    return JSON.stringify({ ls, outbox });
    """

    /// Script for the new address (document start). `items` is the JSON text from dumpScript.
    /// Web storage is written at once, before the page's own scripts; outbox records follow
    /// (never over a record the new address already has).
    static func applyScript(items: String, to: String, stamp: String) -> String {
        let q = { (s: String) -> String in
            let d = (try? JSONSerialization.data(withJSONObject: [s])) ?? Data("[\"\"]".utf8)
            return String(String(data: d, encoding: .utf8)!.dropFirst().dropLast())
        }
        return """
        (() => {
          const told = () => { try { window.webkit.messageHandlers.fvlink.postMessage({ op: "carried", stamp: \(q(stamp)) }); } catch (e) {} };
          try {
            if (location.origin !== \(q(to)) || localStorage.getItem("ao.link.carried") === \(q(stamp))) return;
            const c = JSON.parse(\(q(items)));
            for (const [k, v] of c.ls || []) if (k !== "ao.link.carried" && v !== null) localStorage.setItem(k, v);
            localStorage.setItem("ao.link.carried", \(q(stamp)));
            const rows = (c.outbox || []).map((row) => {
              const o = {};
              for (const [k, v] of Object.entries(row)) {
                o[k] = v && typeof v === "object" && "__blob" in v
                  ? new Blob([Uint8Array.from(atob(v.d), (ch) => ch.charCodeAt(0))], { type: v.__blob })
                  : v;
              }
              return o;
            });
            if (!rows.length) return told();
            const r = indexedDB.open("fleetvoice-outbox", 1);
            r.onupgradeneeded = () => r.result.createObjectStore("items", { keyPath: "id" });
            r.onerror = told;
            r.onsuccess = () => {
              const t = r.result.transaction("items", "readwrite");
              const s = t.objectStore("items");
              for (const row of rows) s.add(row).onerror = (e) => e.preventDefault(); // already there: keep it
              t.oncomplete = t.onerror = t.onabort = () => { try { r.result.close(); } catch (e) {} told(); };
            };
          } catch (e) { told(); }
        })();
        """
    }
}

// MARK: time limits, the stall watchdog, and link lines for the client log

/// How long each iroh call may take. iroh-ffi calls cannot be cancelled from Swift, so every
/// await in LinkEngine is raced against one of these (linkTimeout); none may wait forever.
enum LinkTimeouts {
    static let start: TimeInterval = 15          // bind an endpoint
    static let connect: TimeInterval = 20        // dial the Mac
    static let pair: TimeInterval = 15           // send the code and read the answer
    static let open: TimeInterval = 10           // open one stream (openBi)
    static let header: TimeInterval = 5          // the 2-byte stream header; longer is a dead path
    static let watchStop: TimeInterval = 3       // stop the path watcher
    static let endpointClose: TimeInterval = 5   // wait for the old endpoint before binding the same key again
    static let closeGrace: TimeInterval = 5      // after this iPhone closes a connection, wait this long for closed()
    static let closedPoll: TimeInterval = 5      // while connected, check closeReason() this often
    static let missesBeforeRenew = 3             // failed connects in a row before a new endpoint

    /// Bind a new endpoint before the next connect?
    static func renewEndpoint(asked: Bool, misses: Int) -> Bool { asked || misses >= missesBeforeRenew }
}

/// Counts stream opens that failed while the connection still looked open. Two in a row on the
/// same connection mean the path is dead without iroh knowing: renew the endpoint.
struct LinkWatchdog: Equatable {
    static let limit = 2
    private(set) var conn: UInt64?
    private(set) var fails = 0

    mutating func connected(_ id: UInt64) { conn = id; fails = 0 }
    mutating func opened(_ id: UInt64) { if id == conn { fails = 0 } }
    /// True: renew now (and the count starts over). A closed or older connection does not count.
    mutating func failed(_ id: UInt64, connOpen: Bool) -> Bool {
        guard id == conn, connOpen else { return false }
        fails += 1
        if fails >= Self.limit { fails = 0; return true }
        return false
    }
}

/// Keeps only lines safe for the client log: `link:` lines, with no pairing code, query secret
/// or long key-like run left in them.
enum LinkLogScrub {
    static let maxLength = 300
    private static let query = try! NSRegularExpression(pattern: "([?&](?:s|t|token|key)=)[^&\\s)]+")
    private static let longRun = try! NSRegularExpression(pattern: "[A-Za-z0-9]{24,}")

    static func clean(_ raw: String) -> String? {
        let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard line.hasPrefix("link:"), !line.lowercased().contains("agentoperator://") else { return nil }
        var s = line
        s = query.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: "$1<redacted>")
        s = longRun.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: "<redacted>")
        return String(s.prefix(maxLength))
    }
}

/// Link lines waiting for the page's buffered client report. Kept across a missing or frozen
/// page; the oldest go first when full, and the next batch says how many were dropped.
struct LinkLogBuffer {
    struct Line: Equatable { let seq: UInt64; let line: String; let at: Double }
    struct Batch: Equatable { let last: UInt64; let dropped: Int; let json: String }
    static let cap = 200
    static let batchSize = 50
    private(set) var pending: [Line] = []
    private(set) var dropped = 0
    private var next: UInt64 = 1

    var isEmpty: Bool { pending.isEmpty && dropped == 0 }

    /// False: the line was not a safe `link:` line and was not kept.
    @discardableResult
    mutating func add(_ raw: String, at: Double) -> Bool {
        guard let line = LinkLogScrub.clean(raw) else { return false }
        pending.append(Line(seq: next, line: line, at: at))
        next += 1
        if pending.count > Self.cap {
            let n = pending.count - Self.cap
            pending.removeFirst(n)
            dropped += n
        }
        return true
    }

    /// The oldest lines as a JSON array of {line, at}, for window.__aoLinkLog.
    func batch(max: Int = batchSize) -> Batch? {
        guard !isEmpty else { return nil }
        let take = pending.prefix(max)
        var rows: [[String: Any]] = []
        if dropped > 0 { rows.append(["line": "link: \(dropped) older link lines were dropped", "at": take.first?.at ?? 0]) }
        rows += take.map { ["line": $0.line, "at": $0.at] }
        let data = (try? JSONSerialization.data(withJSONObject: rows)) ?? Data("[]".utf8)
        return Batch(last: take.last?.seq ?? 0, dropped: dropped, json: String(data: data, encoding: .utf8) ?? "[]")
    }

    /// The page took this batch.
    mutating func ack(_ b: Batch) {
        pending.removeAll { $0.seq <= b.last }
        dropped -= min(dropped, b.dropped)
    }
}

// MARK: a build with no Mac address

/// A build made for someone else carries no Mac address (no Tailscale URL from site.json, none
/// typed in iOS Settings). The link is then the only way to the Mac: the app starts on "Connect
/// to your Mac", one scanned or pasted code connects it, and the link stays on, Link only. A
/// build with an address (the owner's) behaves exactly as before.
enum LinkStart: Equatable {
    case asBuilt   // an address is set: the page loads from it, the switch decides (as before)
    case link      // no address, a Mac connected: the link on, Link only
    case connect   // no address, no Mac yet: the first screen

    static func decide(hasAddress: Bool, macs: Int) -> LinkStart {
        if hasAddress { return .asBuilt }
        return macs > 0 ? .link : .connect
    }
}

/// The Mac address the shell may use: a non-empty http or https URL with a host, as given.
enum LinkAddress {
    static func usable(_ s: String?) -> String? {
        guard let s = s?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty, let u = URL(string: s),
              let scheme = u.scheme?.lowercased(), scheme == "https" || scheme == "http", let h = u.host, !h.isEmpty else { return nil }
        return s
    }

    /// The iOS Settings address wins, then the one built in; nil: no address.
    static func configured(override: String?, bundled: String?) -> String? { usable(override) ?? usable(bundled) }
}

/// App updates over the air install from an https address iOS itself fetches. No https
/// address (a TestFlight build, which TestFlight updates): no update check and no banner.
enum LinkOTA {
    static func base(_ address: String?) -> String? {
        guard let a = LinkAddress.usable(address), a.lowercased().hasPrefix("https://") else { return nil }
        return a
    }
}

/// The words on the no-address path: short and plain, for people who never see a terminal.
/// Never "Tailscale", "link", "relay", "pair" or "bridge" here.
enum LinkPlain {
    static let title = "Connect to your Mac"
    static let howTo = "On your Mac, open Agent Operator and choose Connect your iPhone. Then scan the code."
    static let scan = "Scan the code"
    static let paste = "Paste a code instead"
    static let pasteField = "Paste the code here"
    static let connect = "Connect"
    static let connecting = "Connecting"
    static let badCode = "That code did not work. Make a new code on your Mac and try again."
    static let scanNew = "Scan a new code"
    static let check = "Check that the Mac is awake and online."
    static let cannotStart = "Agent Operator could not start. Close it and open it again."

    static func cannotReach(_ mac: String?) -> String { "Agent Operator can't reach \(mac ?? "your Mac")" }
    static func connected(_ mac: String?) -> String { "Connected to \(mac ?? "your Mac")" }

    /// LinkStatus.line when the build has no address. No period at the end (the page adds one).
    static func line(mac: String?, state: LinkState, enabled: Bool) -> String {
        guard enabled, let m = mac else { return "Not connected yet" }
        switch state {
        case .direct, .relayed: return connected(m)
        case .connecting, .off: return "Connecting to \(m)"
        case .refused: return "\(m) does not know this iPhone anymore. Scan a new code"
        case .down: return "\(cannotReach(m)). Check that the Mac is awake and online"
        }
    }

    /// Every sentence above, for the test that keeps technical words out.
    static var all: [String] {
        [title, howTo, scan, paste, pasteField, connect, connecting, badCode, scanNew, check, cannotStart, cannotReach("M"), connected("M")]
            + [LinkState.direct(rttMs: 1), .relayed(rttMs: 1), .connecting, .off, .refused, .down].map { line(mac: "M", state: $0, enabled: true) }
            + [line(mac: nil, state: .off, enabled: false)]
    }
}
