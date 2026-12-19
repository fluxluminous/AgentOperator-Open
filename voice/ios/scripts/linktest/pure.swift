// Unit tests of the link's decisions (LinkPure.swift), compiled alone for macOS by
// ios/scripts/test-link.sh.
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }

// ---- pairing code
let id = String(repeating: "ab", count: 32)
let code = "agentoperator://pair?v=1&id=\(id)&relay=https%3A%2F%2Fusw1-1.relay.n0.iroh.link.%2F&s=ABCDEFGHIJKLMNOPQRSTUVWXYZ&exp=2000&n=Casey%27s%20Mac%20mini"
switch LinkPairPayload.parse(code, now: 1000) {
case .success(let p):
    check(p.id == id && p.secret == "ABCDEFGHIJKLMNOPQRSTUVWXYZ" && p.expires == 2000, "code: id, secret, expiry")
    check(p.relay == "https://usw1-1.relay.n0.iroh.link./" && !p.relayCustom, "code: relay decoded, n0 mode")
    check(p.name == "Casey's Mac mini", "code: name decoded")
    let req = try! JSONSerialization.jsonObject(with: p.request(deviceName: "iPhone").dropLast()) as! [String: Any]
    check(req["v"] as? Int == 1 && req["secret"] as? String == p.secret && req["name"] as? String == "iPhone", "pair request: v, secret, name")
    check(p.request(deviceName: "x").last == 0x0A, "pair request ends with a newline")
case .failure(let e): check(false, "code parses (\(e))")
}
check(LinkPairPayload.parse("  \(code)\n", now: 1000) != .failure(.notACode), "code: surrounding space ignored")
check(LinkPairPayload.parse(code, now: 2000) == .failure(.expired), "code: expired at its expiry second")
check(LinkPairPayload.parse(code + "&rm=custom", now: 1).map(\.relayCustom) == .success(true), "code: rm=custom with a relay")
check(LinkPairPayload.parse("agentoperator://pair?v=1&id=\(id)&s=A&exp=9&rm=custom", now: 1).map(\.relayCustom) == .success(false), "code: rm=custom without a relay is ignored")
check(LinkPairPayload.parse("https://example.com", now: 1) == .failure(.notACode), "code: other text refused")
check(LinkPairPayload.parse(code.replacingOccurrences(of: "v=1", with: "v=2"), now: 1) == .failure(.version), "code: other version refused")
check(LinkPairPayload.parse("agentoperator://pair?v=1&id=xyz&s=A&exp=9", now: 1) == .failure(.badID), "code: bad id refused")
check(LinkPairPayload.parse("agentoperator://pair?v=1&id=\(id)&exp=9", now: 1) == .failure(.missing("s")), "code: missing secret refused")
check(LinkPairPayload.parse("agentoperator://pair?v=1&id=\(id)&s=A", now: 1) == .failure(.missing("exp")), "code: missing expiry refused")
check(LinkPairPayload.Problem.expired.text.contains("expired"), "problems have plain sentences")

check(LinkPairAnswer.parse(Data("{\"ok\":true,\"mac_name\":\"redmac\"}\n".utf8)) == .paired(macName: "redmac"), "answer: paired")
check(LinkPairAnswer.parse(Data("{\"ok\":false,\"error\":\"wrong pairing code\"}\n".utf8)) == .refused("Wrong code. Ask for a new one at the Mac."), "answer: wrong code")
check(LinkPairAnswer.parse(Data("{\"ok\":false,\"error\":\"pairing code expired\"}".utf8)) == .refused("This code has expired. Ask for a new one at the Mac."), "answer: expired")
check(LinkPairAnswer.parse(Data()) == .refused("The Mac did not answer."), "answer: empty")

// ---- paired Macs
let m1 = LinkMac(id: id, relay: nil, relayCustom: false, name: "one", pairedAt: 1)
let m2 = LinkMac(id: String(repeating: "cd", count: 32), relay: "https://r/", relayCustom: true, name: "two", pairedAt: 2)
var list = LinkMac.adding(m1, to: [])
list = LinkMac.adding(m2, to: list)
check(list.map(\.name) == ["two", "one"], "Macs: the newest first")
list = LinkMac.adding(LinkMac(id: id, relay: nil, relayCustom: false, name: "one again", pairedAt: 3), to: list)
check(list.map(\.name) == ["one again", "two"], "Macs: pairing again replaces the entry")
check(LinkMac.decodeList(LinkMac.encodeList(list)) == list, "Macs: stored and read back")
check(LinkMac.decodeList(Data("junk".utf8)).isEmpty && LinkMac.decodeList(nil).isEmpty, "Macs: junk reads as none")
check(m1.shortID == "ababababab", "Macs: short id")

// ---- route choice
typealias P = LinkPolicy
check(P.order(mode: .auto, paired: true, tailscaleSet: true, tailscaleUp: true) == [.tailscale, .link], "Automatic, Tailscale up: Tailscale first")
check(P.order(mode: .auto, paired: true, tailscaleSet: true, tailscaleUp: nil) == [.tailscale, .link], "Automatic, not yet known: Tailscale first")
check(P.order(mode: .auto, paired: true, tailscaleSet: true, tailscaleUp: false) == [.link, .tailscale], "Automatic, Tailscale down: the link first")
check(P.order(mode: .auto, paired: false, tailscaleSet: true, tailscaleUp: false) == [.tailscale], "Automatic, no pairing: Tailscale only (unchanged)")
check(P.order(mode: .tailscale, paired: true, tailscaleSet: true, tailscaleUp: false) == [.tailscale], "Tailscale only: never the link")
check(P.order(mode: .link, paired: true, tailscaleSet: true, tailscaleUp: true) == [.link], "Link only: never Tailscale")
check(P.order(mode: .link, paired: false, tailscaleSet: true, tailscaleUp: true) == [.tailscale], "Link only with no pairing: Tailscale, so the app still loads")
check(P.order(mode: .auto, paired: true, tailscaleSet: false, tailscaleUp: nil) == [.link], "no Tailscale address: the link")
check(P.order(mode: .tailscale, paired: false, tailscaleSet: false, tailscaleUp: nil).isEmpty, "nothing to try: empty")

// ---- backoff
var b = LinkBackoff()
check((0..<7).map { _ in b.next() } == [0.5, 1, 2, 4, 8, 15, 15], "backoff: 0.5 s doubling to 15 s")
b.reset()
check(b.next() == 0.5, "backoff: starts over after reset")
check(b.next(refused: true) == 30, "backoff: 30 s when the Mac refused us")

// ---- state
check(LinkState.from(paths: []) == .connecting, "no path yet: connecting")
check(LinkState.from(paths: [(selected: false, relay: true, rttMs: 90)]) == .connecting, "no selected path: connecting")
check(LinkState.from(paths: [(selected: true, relay: true, rttMs: 90), (selected: false, relay: false, rttMs: 3)]) == .relayed(rttMs: 90), "selected relay path: relayed")
check(LinkState.from(paths: [(selected: false, relay: true, rttMs: 90), (selected: true, relay: false, rttMs: 3)]) == .direct(rttMs: 3), "selected IP path: direct")
check(LinkState.isRefusal("closed by peer: 401 not paired") && LinkState.isRefusal("ApplicationClosed(403, revoked)"), "not paired and revoked are refusals")
check(!LinkState.isRefusal("timed out") && !LinkState.isRefusal("connection lost"), "a timeout is not a refusal")
check(LinkState.direct(rttMs: 1).connected && LinkState.relayed(rttMs: 1).connected && !LinkState.down.connected && !LinkState.connecting.connected, "connected means direct or relayed")

var st = LinkStatus()
check(st.line == "Off" && st.json["enabled"] as? Bool == false, "status: off")
st = LinkStatus(enabled: true, mode: .auto, mac: "redmac", link: .direct(rttMs: 12), route: .link, tailscaleUp: false)
check(st.line == "Direct to redmac, 12 ms", "status line: direct")
check(st.json["state"] as? String == "direct" && st.json["route"] as? String == "link" && st.json["rtt_ms"] as? UInt64 == 12 && st.json["tailscale"] as? Bool == false, "status json: state, route, rtt, tailscale")
st.link = .relayed(rttMs: 96)
check(st.line == "Through a relay to redmac, 96 ms", "status line: relayed")
st.link = .down
check(st.line == "Cannot reach redmac", "status line: down")
st.link = .refused
check(st.line.contains("Pair again"), "status line: refused says pair again")
st.route = .tailscale
check(st.line == "Cannot reach redmac over Tailscale", "status line: Tailscale route, Tailscale down")
st.tailscaleUp = true
check(st.line == "Tailscale", "status line: Tailscale route")
st = LinkStatus(enabled: true, mode: .auto, mac: nil, link: .off, route: nil, tailscaleUp: nil)
check(st.line == "Not paired yet", "status line: not paired")
st = LinkStatus(enabled: true, mode: .auto, mac: "m", link: .relayed(rttMs: 5), route: nil, tailscaleUp: nil)
check(st.line == "Ready: through a relay to m", "status line: ready before the first request")
check(LinkMode.allCases.map(\.title) == ["Automatic", "Tailscale only", "Link only"], "mode titles")

// ---- the phone on the Mac's own network (bridge macplaces.py same_lan, Dec 10)
check(LinkLAN.pathIP(selected: true, isIp: true, isRelay: false, remoteAddr: "10.1.10.23:52011") == "10.1.10.23", "lan: direct IPv4 path host")
check(LinkLAN.pathIP(selected: true, isIp: true, isRelay: false, remoteAddr: "[fe80::1%en0]:52011") == "fe80::1%en0", "lan: direct IPv6 path host")
check(LinkLAN.pathIP(selected: true, isIp: false, isRelay: true, remoteAddr: "https://relay.example/") == nil, "lan: a relay path has no IP")
check(LinkLAN.pathIP(selected: false, isIp: true, isRelay: false, remoteAddr: "10.1.10.23:1") == nil, "lan: only the selected path")
check(LinkLAN.cidr(ip: "10.1.10.40", netmask: "255.255.255.0") == "10.1.10.40/24" && LinkLAN.cidr(ip: "fe80::1", netmask: "x") == nil, "lan: wifi cidr")
var lanSt = LinkStatus(enabled: true, mode: .auto, mac: "m", link: .direct(rttMs: 4), route: .tailscale, tailscaleUp: true)
lanSt.pathIP = "10.1.10.23"; lanSt.wifi = "10.1.10.40/24"
check(lanSt.json["path_ip"] as? String == "10.1.10.23" && lanSt.json["wifi"] as? String == "10.1.10.40/24", "lan: json carries path and wifi")
lanSt.link = .relayed(rttMs: 90)
check(lanSt.json["path_ip"] is NSNull, "lan: no path IP unless direct (null, so a merged page drops the old one)")

// ---- the gate
let tok = "tok-0123456789abcdef"
func head(_ lines: [String]) -> Data { Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8) }
let port: UInt16 = 48010
check(LinkGate.check(head: head(["GET / HTTP/1.1", "Host: 127.0.0.1:48010", "Cookie: a=b; ao_link=\(tok); c=d"]), port: port, token: tok) == .allow, "gate: our cookie passes")
check(LinkGate.check(head: head(["POST /api/x HTTP/1.1", "Host: localhost:48010", "X-AO-Link-Token: \(tok)"]), port: port, token: tok) == .allow, "gate: our header passes (native requests)")
check(LinkGate.check(head: head(["GET /api/health HTTP/1.1", "Host: 127.0.0.1:48010"]), port: port, token: tok) == .refuse(403, "not this app"), "gate: no token refused")
check(LinkGate.check(head: head(["GET / HTTP/1.1", "Host: 127.0.0.1:48010", "Cookie: ao_link=wrong-0123456789abcd"]), port: port, token: tok) == .refuse(403, "not this app"), "gate: wrong token refused")
check(LinkGate.check(head: head(["GET / HTTP/1.1", "Host: 127.0.0.1:48010", "Accept: text/html", "Cookie: ao_link=wrong"]), port: port, token: tok) == .refuse(403, "not this app"), "gate: wrong token refused even for a page")
check(LinkGate.check(head: head(["GET / HTTP/1.1", "Host: evil.example:48010", "Cookie: ao_link=\(tok)"]), port: port, token: tok) == .refuse(403, "wrong host"), "gate: another host name refused (a web page aiming a name at us)")
check(LinkGate.check(head: head(["GET / HTTP/1.1", "Host: 127.0.0.1:48011", "Cookie: ao_link=\(tok)"]), port: port, token: tok) == .refuse(403, "wrong host"), "gate: another port refused")
check(LinkGate.check(head: head(["GET / HTTP/1.1", "Host: 127.0.0.1:48010", "Host: 127.0.0.1:48010", "Cookie: ao_link=\(tok)"]), port: port, token: tok) == .refuse(403, "wrong host"), "gate: two Host lines refused")
check(LinkGate.check(head: head(["GET / HTTP/1.1", "Cookie: ao_link=\(tok)"]), port: port, token: tok) == .refuse(403, "wrong host"), "gate: no Host refused")
check(LinkGate.check(head: head(["GET / HTTP/1.1", "Host: 127.0.0.1:48010", "Accept: text/html,application/xhtml+xml"]), port: port, token: tok) == .retryPage, "gate: a page load with no cookie yet gets the retry page")
check(LinkGate.check(head: head(["POST / HTTP/1.1", "Host: 127.0.0.1:48010", "Accept: text/html"]), port: port, token: tok) == .refuse(403, "not this app"), "gate: a POST never gets the retry page")
check(LinkGate.check(head: head(["garbage"]), port: port, token: tok) == .refuse(400, "bad request"), "gate: not HTTP refused")
check(LinkGate.check(head: head(["GET / HTTP/1.1", "Host: 127.0.0.1:48010", "Cookie: ao_link="]), port: port, token: "") == .refuse(400, "bad request"), "gate: an empty token never passes")
check(LinkGate.sameBytes("abc", "abc") && !LinkGate.sameBytes("abc", "abd") && !LinkGate.sameBytes("abc", "ab"), "gate: comparison")
let two = Data("GET / HTTP/1.1\r\nHost: x\r\n\r\nBODY".utf8)
check(LinkGate.headEnd(two) == two.count - 4, "gate: finds the end of the head")
check(LinkGate.headEnd(Data("GET / HTTP/1.1\r\nHost: x\r\n".utf8)) == nil, "gate: incomplete head")
let sliced = Data("xxGET / HTTP/1.1\r\n\r\n".utf8).dropFirst(2)
check(LinkGate.headEnd(sliced) == sliced.count, "gate: offsets are right for a slice")
let ref = String(data: LinkGate.refusal(403, "not this app"), encoding: .utf8)!
check(ref.hasPrefix("HTTP/1.1 403 Forbidden\r\n") && ref.contains("Connection: close") && ref.contains("ao-link-proxy"), "gate: refusal is a whole response")
let rp = String(data: LinkGate.retryPage, encoding: .utf8)!
check(rp.hasPrefix("HTTP/1.1 200 OK\r\n") && rp.contains("location.reload()") && !rp.contains(tok), "gate: retry page reloads and holds no token")
let cl = Int(rp.components(separatedBy: "Content-Length: ")[1].components(separatedBy: "\r\n")[0])!
check(cl == rp.components(separatedBy: "\r\n\r\n").dropFirst().joined(separator: "\r\n\r\n").utf8.count, "gate: retry page length is right")

check(LinkGate.isPageLoad(head(["GET / HTTP/1.1", "Host: x", "Accept: text/html,*/*"])) && !LinkGate.isPageLoad(head(["GET /api/health HTTP/1.1", "Accept: */*"])) && !LinkGate.isPageLoad(head(["POST / HTTP/1.1", "Accept: text/html"])), "gate: knows a page load from a fetch")
let dp = String(data: LinkGate.downPage, encoding: .utf8)!
check(dp.hasPrefix("HTTP/1.1 503 ") && dp.contains("Cannot reach your Mac") && dp.contains("Plugins.Link"), "gate: the cannot-reach page offers the connection screen")

// ---- Tailscale address
check(LinkTarget.parse("https://redmac.tail.ts.net:8444") == LinkTarget(host: "redmac.tail.ts.net", port: 8444, tls: true), "target: https with a port")
check(LinkTarget.parse("https://mac.example") == LinkTarget(host: "mac.example", port: 443, tls: true), "target: https default port")
check(LinkTarget.parse("http://10.0.0.5:8010/") == LinkTarget(host: "10.0.0.5", port: 8010, tls: false), "target: plain http")
check(LinkTarget.parse("http://127.0.0.1:48010") == nil && LinkTarget.parse("http://localhost:48010/") == nil, "target: never the proxy itself")
check(LinkTarget.parse("ftp://x") == nil && LinkTarget.parse("") == nil, "target: other schemes refused")

// ---- carrying web storage
check(LinkCarry.origin(of: "https://RedMac.ts.net:8444/x?y") == "https://redmac.ts.net:8444", "origin: scheme, host, port")
check(LinkCarry.origin(of: "http://127.0.0.1:48010/") == "http://127.0.0.1:48010", "origin: the proxy")
let script = LinkCarry.applyScript(items: "{\"ls\":[[\"a\",\"1\\\"</script>\"]],\"outbox\":[]}", to: "http://127.0.0.1:48010", stamp: "s1")
check(script.contains("location.origin !== \"http:\\/\\/127.0.0.1:48010\"") && script.contains("\"s1\""), "carry script: guarded by origin and stamp")
check(!script.contains("</script>\"]]\"") && script.contains("JSON.parse("), "carry script: items are a quoted string, parsed in the page")
check(LinkCarry.dumpScript.contains("indexedDB.open(\"fleetvoice-outbox\", 1)") && LinkCarry.dumpScript.contains("createObjectStore(\"items\", { keyPath: \"id\" })")
      && script.contains("createObjectStore(\"items\", { keyPath: \"id\" })"), "carry: the outbox database is opened the way outbox.js opens it")

// ---- time limits
check(LinkTimeouts.start == 15 && LinkTimeouts.connect == 20 && LinkTimeouts.open == 10 && LinkTimeouts.pair == 15, "timeouts: start, connect, open, pair as before")
check(LinkTimeouts.header == 5 && LinkTimeouts.watchStop == 3 && LinkTimeouts.endpointClose == 5, "timeouts: header 5 s, watch stop 3 s, endpoint close 5 s")
check(LinkTimeouts.closeGrace == 5 && LinkTimeouts.closedPoll == 5, "timeouts: close grace 5 s, closed poll 5 s")
check(LinkTimeouts.closeGrace + LinkTimeouts.closedPoll + LinkTimeouts.endpointClose + LinkTimeouts.start < 60, "timeouts: a dead connection is noticed and replaced within a minute")
check(!LinkTimeouts.renewEndpoint(asked: false, misses: 2) && LinkTimeouts.renewEndpoint(asked: false, misses: 3) && LinkTimeouts.renewEndpoint(asked: true, misses: 0), "renew: asked, or 3 failed connects in a row")

// ---- stall watchdog
var wd = LinkWatchdog()
wd.connected(1)
check(!wd.failed(1, connOpen: true), "watchdog: one failed open does not renew")
check(wd.failed(1, connOpen: true), "watchdog: the 2nd failed open in a row on a live connection renews")
check(wd.fails == 0 && !wd.failed(1, connOpen: true), "watchdog: the count starts over after a renew")
wd.opened(1)
check(!wd.failed(1, connOpen: true), "watchdog: a good open in between resets the count")
wd.connected(1)
check(!wd.failed(1, connOpen: false) && !wd.failed(1, connOpen: false), "watchdog: failures on a closed connection never count")
check(!wd.failed(1, connOpen: true), "watchdog: closed-connection failures left no count behind")
check(!wd.failed(9, connOpen: true) && !wd.failed(9, connOpen: true), "watchdog: an older connection's failures do not count")
wd.connected(2)
check(wd.fails == 0 && !wd.failed(2, connOpen: true), "watchdog: a new connection starts at zero")
wd.opened(1)
check(wd.failed(2, connOpen: true), "watchdog: an open on another connection does not reset this one")
var wd0 = LinkWatchdog()
check(!wd0.failed(1, connOpen: true) && !wd0.failed(1, connOpen: true), "watchdog: before any connection, nothing counts")

// ---- link lines for the client log
check(LinkLogScrub.clean("link: connected to abcdef0123 in 120 ms") == "link: connected to abcdef0123 in 120 ms", "scrub: an ordinary link line passes unchanged")
check(LinkLogScrub.clean("  link: closed (x)\n") == "link: closed (x)", "scrub: surrounding space trimmed")
check(LinkLogScrub.clean("AgentOperator: link paired") == nil && LinkLogScrub.clean("proxy: x") == nil, "scrub: only lines starting link:")
check(LinkLogScrub.clean("link: got \(code)") == nil && LinkLogScrub.clean("link: AgentOperator://pair?v=1") == nil, "scrub: a line with a pairing code is dropped")
let q = LinkLogScrub.clean("link: GET /x?a=1&token=tok-deadbeef&s=ABCD&t=zz&key=k1 done")!
check(!q.contains("tok-deadbeef") && !q.contains("ABCD") && !q.contains("t=zz") && !q.contains("k1 ") && q.contains("a=1") && q.contains("token=<redacted>"), "scrub: token, s, t and key query values redacted")
let hexKey = String(repeating: "0f", count: 32)
let k = LinkLogScrub.clean("link: key \(hexKey) and secret ABCDEFGHIJKLMNOPQRSTUVWXYZ end")!
check(!k.contains(hexKey) && !k.contains("ABCDEFGHIJKLMNOPQRSTUVWXYZ") && k.hasSuffix("end"), "scrub: 24+ letter or digit runs redacted (keys, secrets)")
check(LinkLogScrub.clean("link: " + String(repeating: "ab ", count: 200))!.count == LinkLogScrub.maxLength, "scrub: capped at 300 characters")
check(LinkLogScrub.clean("link: id \(id.prefix(10)) ok") == "link: id \(id.prefix(10)) ok", "scrub: the 10-character short Mac id stays")

var lb = LinkLogBuffer()
check(lb.isEmpty && lb.batch() == nil, "log buffer: empty gives no batch")
check(!lb.add("not a link line", at: 1) && lb.isEmpty, "log buffer: other lines not kept")
lb.add("link: one", at: 1); lb.add("link: two", at: 2)
let b1 = lb.batch()!
let rows = try! JSONSerialization.jsonObject(with: Data(b1.json.utf8)) as! [[String: Any]]
check(rows.count == 2 && rows[0]["line"] as? String == "link: one" && rows[1]["at"] as? Double == 2, "log buffer: batch is a JSON array of {line, at}")
lb.add("link: three", at: 3)
lb.ack(b1)
check(lb.pending.map(\.line) == ["link: three"], "log buffer: ack removes only what the page took")
check(lb.batch()!.last > b1.last, "log buffer: sequence keeps rising")
var full = LinkLogBuffer()
for i in 0..<(LinkLogBuffer.cap + 7) { full.add("link: n\(i)", at: Double(i)) }
check(full.pending.count == LinkLogBuffer.cap && full.dropped == 7 && full.pending.first?.line == "link: n7", "log buffer: capped at 200, oldest dropped and counted")
let fb = full.batch()!
let frows = try! JSONSerialization.jsonObject(with: Data(fb.json.utf8)) as! [[String: Any]]
check(frows.count == LinkLogBuffer.batchSize + 1 && (frows[0]["line"] as? String ?? "").contains("7 older link lines were dropped"), "log buffer: a batch of 50 led by the dropped count")
full.add("link: late", at: 999)
full.ack(fb)
check(full.dropped == 1 && full.pending.count == LinkLogBuffer.cap - LinkLogBuffer.batchSize + 1,"log buffer: drops after the batch stay counted for the next one")
var sec = LinkLogBuffer()
sec.add("link: opened \(code)", at: 1); sec.add("link: x?s=ABCDEFG&token=tok-1234 \(hexKey)", at: 2)
let sj = sec.batch()!.json
check(!sj.contains("ABCDEFG") && !sj.contains("tok-1234") && !sj.contains(hexKey) && !sj.contains("agentoperator"), "log buffer: no code, token or key reaches the batch")

// ---- a build with no Mac address (stage 7) and updates without https (stage 8)
check(LinkStart.decide(hasAddress: true, macs: 0) == .asBuilt && LinkStart.decide(hasAddress: true, macs: 2) == .asBuilt, "start: an address keeps the build as it was")
check(LinkStart.decide(hasAddress: false, macs: 0) == .connect, "start: no address, no Mac: the first screen")
check(LinkStart.decide(hasAddress: false, macs: 1) == .link, "start: no address, a Mac: the link, Link only")
let ts = "https://redmac.tail-example.ts.net:8444"
check(LinkAddress.configured(override: nil, bundled: ts) == ts, "address: the built-in one, unchanged")
check(LinkAddress.configured(override: "https://other.example:9", bundled: ts) == "https://other.example:9", "address: iOS Settings wins")
check(LinkAddress.configured(override: nil, bundled: nil) == nil && LinkAddress.configured(override: "  ", bundled: "") == nil, "address: none")
check(LinkAddress.usable("capacitor://localhost") == nil && LinkAddress.usable("redmac") == nil && LinkAddress.usable("https://") == nil, "address: not a web address")
check(LinkOTA.base(ts) == ts, "updates: the https address is the update origin")
check(LinkOTA.base(nil) == nil && LinkOTA.base("http://127.0.0.1:48010") == nil && LinkOTA.base("") == nil, "updates: no https address, no update check")
let banned = ["tailscale", "link", "relay", "pair", "bridge", "(test)"]
let leaks = LinkPlain.all.filter { s in banned.contains { s.lowercased().contains($0) } }
check(leaks.isEmpty, "plain words: no technical words (\(leaks))")
check(!LinkPlain.all.contains { $0.contains("\u{2014}") }, "plain words: no em dash")
check(LinkPlain.cannotReach("Studio") + ". " + LinkPlain.check == "Agent Operator can't reach Studio. Check that the Mac is awake and online.", "plain words: the unreachable sentence")
var plain = LinkStatus()
plain.address = false; plain.enabled = true; plain.mode = .link; plain.mac = "Studio"; plain.route = .link
plain.link = .direct(rttMs: 5)
check(plain.line == "Connected to Studio" && plain.json["address"] as? Bool == false, "status, no address: plain line, address false in the page's status")
plain.link = .refused
check(plain.line.contains("Scan a new code") && !plain.line.lowercased().contains("pair"), "status, no address: a refusal asks for a new code")
plain.route = nil; plain.link = .down
check(plain.line == "Agent Operator can't reach Studio. Check that the Mac is awake and online", "status, no address: down")
var owner = LinkStatus()
owner.enabled = true; owner.mode = .auto; owner.mac = "redmac"; owner.route = .link; owner.link = .direct(rttMs: 5)
check(owner.line == "Direct to redmac, 5 ms" && owner.json["address"] as? Bool == true, "status, with an address: the line as before")
let down = String(data: LinkGate.downPage, encoding: .utf8) ?? ""
check(down.contains("st.address === false") && down.contains("Scan a new code") && down.contains("Check that the Mac is awake and online.") && down.contains("scan: conn.dataset.scan"), "down page: plain words and Scan a new code when there is no address")

// ---- the bundled page (store copy): files from the app, only data to the Mac
check(LinkBundle.route("/api/health") == .mac && LinkBundle.route("/api/sessions/a%20b/stream?x=1") == .mac && LinkBundle.route("/api") == .mac, "bundle: /api/ goes to the Mac")
check(LinkBundle.route("/api/reports/tokens", accept: "text/html,application/xhtml+xml") == .notFound && LinkBundle.route("/api/x", accept: "*/*") == .mac, "bundle: no page or frame from the Mac, even under /api/")
check(LinkBundle.route("/") == .file("index.html") && LinkBundle.route("/?mock=1") == .file("index.html"), "bundle: / is the bundled index.html")
check(LinkBundle.route("/app.js") == .file("app.js") && LinkBundle.route("/vendor/ort/a.wasm") == .file("vendor/ort/a.wasm"), "bundle: files from the app")
check(LinkBundle.route("/sounds/") == .file("sounds/index.html") && LinkBundle.route("/a%20b.js") == .file("a b.js"), "bundle: folders and escapes")
check(LinkBundle.route("/x/ext/page.js") == .file("x/ext/page.js") && LinkBundle.route("/apix.js") == .file("apix.js"), "bundle: extension pages and look-alikes are never sent to the Mac")
for bad in ["/../etc/passwd", "/a/%2e%2e/b", "/.git/config", "//evil/x", "http://127.0.0.1/app.js", "", "*", "/a//b", "/a\\b"] {
    check(LinkBundle.route(bad) == .notFound, "bundle: refused \(bad)")
}
check(LinkBundle.requestLine(Data("GET /app.js HTTP/1.1\r\nHost: x\r\n\r\n".utf8))! == ("GET", "/app.js"), "bundle: request line")
check(LinkBundle.mime("app.js").hasPrefix("text/javascript") && LinkBundle.mime("a.wasm") == "application/wasm" && LinkBundle.mime("index.html").hasPrefix("text/html") && LinkBundle.mime("s.css").hasPrefix("text/css") && LinkBundle.mime("c.wav") == "audio/wav", "bundle: types (modules need text/javascript)")
check(LinkBundle.range("bytes=0-1", size: 10) == 0...1 && LinkBundle.range("bytes=5-", size: 10) == 5...9 && LinkBundle.range("bytes=-3", size: 10) == 7...9, "bundle: ranges")
check(LinkBundle.range("bytes=20-", size: 10) == nil && LinkBundle.range("bytes=0-1,4-5", size: 10) == nil && LinkBundle.range(nil, size: 10) == nil && LinkBundle.range("bytes=3-99", size: 10) == 3...9, "bundle: odd ranges give the whole file")
let whole = String(data: LinkBundle.fileResponse(Data("hello".utf8), name: "a.js", rangeHeader: nil), encoding: .utf8)!
check(whole.hasPrefix("HTTP/1.1 200 OK\r\n") && whole.contains("Content-Length: 5\r\n") && whole.contains("Connection: close") && whole.hasSuffix("\r\n\r\nhello"), "bundle: whole file, then the connection closes")
let part = String(data: LinkBundle.fileResponse(Data("hello".utf8), name: "a.wav", rangeHeader: "bytes=1-2"), encoding: .utf8)!
check(part.hasPrefix("HTTP/1.1 206") && part.contains("Content-Range: bytes 1-2/5") && part.hasSuffix("\r\n\r\nel"), "bundle: a range")
check(String(data: LinkBundle.fileResponse(Data("hello".utf8), name: "a.js", rangeHeader: nil, head: true), encoding: .utf8)!.hasSuffix("\r\n\r\n"), "bundle: HEAD has no body")
let req = Data("POST /api/x HTTP/1.1\r\nHost: 127.0.0.1:1\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\n\r\nBODY".utf8)
let closed = String(data: LinkBundle.closing(req, end: LinkGate.headEnd(req)!), encoding: .utf8)!
check(closed == "POST /api/x HTTP/1.1\r\nHost: 127.0.0.1:1\r\nConnection: close\r\n\r\nBODY", "bundle: data requests ask the Mac to close, body kept")
let ws = Data("GET /api/sessions/a/stream HTTP/1.1\r\nHost: h\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n".utf8)
check(LinkBundle.closing(ws, end: LinkGate.headEnd(ws)!) == ws, "bundle: a websocket upgrade is left as it is")

print(fails == 0 ? "PASS \(n) checks" : "FAIL \(fails) of \(n)")
exit(fails == 0 ? 0 : 1)
