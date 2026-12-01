#!/bin/bash
# Unit test of the Bluetooth lab's logic (BLELabCore.swift) against a scripted fake radio
# (FakeTransport.bench(): a button ring, a glucose meter, a lock, a tag that hides a heart rate
# service, a device that wants pairing, a ring connected to the iPhone as HID). The app has no
# XCTest target, so the core (plain Foundation) is compiled on its own with this test main for
# macOS. Covers: scan, connect, discover, read, notify stream, blocked devices, writes refused
# until the owner allows them, the confirm answers, pairing stop, Stop, rate limits, idle end.
#   ios/scripts/test-blelab.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/BLELabCore.swift" "$TMP/BLELabCore.swift"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
func check(_ ok: Bool, _ what: String) { print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
func spin(_ s: Double) { RunLoop.main.run(until: Date().addingTimeInterval(s)) }

var clock = Date()
var prefs = BLEMemoryPrefs()
var radio = FakeTransport.bench()
var events: [[String: Any]] = []
var engine = BLELabEngine(transport: radio, prefs: prefs, now: { clock })
var answer: Bool? = true
var asked: [String] = []
func wire() {
    engine.onEvent = { _, d in events.append(d) }
    engine.confirm = { title, _, reply in
        asked.append(title)
        if let a = answer { DispatchQueue.main.asyncAfter(deadline: .now() + 0.02) { reply(a) } }
    }
}
wire()

func run(_ op: String, _ args: [String: Any] = [:], agent: String = "operator", source: String = "agent", wait: Double = 20) -> Result<[String: Any], BLEFail> {
    var out: Result<[String: Any], BLEFail>?
    engine.run(op: op, args: args, agent: agent, source: source) { out = $0 }
    let end = Date().addingTimeInterval(wait)
    while out == nil && Date() < end { spin(0.01) }
    return out ?? .failure(BLEFail(code: "test-timeout", message: "no answer"))
}
func ok(_ r: Result<[String: Any], BLEFail>) -> [String: Any]? { if case .success(let d) = r { return d }; return nil }
func code(_ r: Result<[String: Any], BLEFail>) -> String { if case .failure(let f) = r { return f.code }; return "ok" }

let RING = "00000000-0000-0000-0000-00000000A001"
let METER = "00000000-0000-0000-0000-00000000B002"
let LOCK = "00000000-0000-0000-0000-00000000C003"
let SNEAKY = "00000000-0000-0000-0000-00000000D004"
let SECURE = "00000000-0000-0000-0000-00000000E005"
let HID = "00000000-0000-0000-0000-00000000F006"

// --- pure helpers ---
check(BLEUUID.norm("0x180d") == "180D" && BLEUUID.norm("0000180d-0000-1000-8000-00805f9b34fb") == "180D" && BLEUUID.norm("0000FFE1") == "FFE1", "UUIDs normalize to the short form")
check(BLEUUID.valid("FFE1") && BLEUUID.valid("a92ee200-5501-11e4-916c-0800200c9a66") && !BLEUUID.valid("xyz") && !BLEUUID.valid("12345"), "UUID validation")
check(BLEDecode.parseHex("0a ff") == Data([10, 255]) && BLEDecode.parseHex("0x0AFF") == Data([10, 255]) && BLEDecode.parseHex("0a:f") == nil && BLEDecode.parseHex("zz") == nil, "hex parsing")
let dec = BLEDecode.decode(Data([0x34, 0x12]), char: "FFE1")
check(dec["u16le"] as? Int == 0x1234 && dec["i16le"] as? Int == 0x1234 && dec["u8"] as? Int == 0x34, "decode: little endian ints")
check(BLEDecode.decode(Data([87]), char: "2a19")["known"] as? String == "battery 87%", "decode: battery level")
check(BLEDecode.decode(Data("Pryme".utf8), char: "2A29")["known"] as? String == "Manufacturer Name: Pryme", "decode: manufacturer name")
check(BLEDecode.decode(Data([0, 1]), char: "2A4D")["known"] as? String == "HID report 0001", "decode: HID report (when visible)")
check(BLEDecode.decode(Data([0xff, 0xfe]), char: "FFE1")["utf8"] == nil, "decode: no utf8 for binary")
check(BLEAllowStore.glob("OnCtrl*", "OnCtrl Ring II") && !BLEAllowStore.glob("OnCtrl*", "Other") && BLEAllowStore.glob("PTT-?", "ptt-z"), "glob")
check(!BLEAllowStore.patternOK("*") && !BLEAllowStore.patternOK("a*?") && BLEAllowStore.patternOK("Pry*"), "a name pattern must name something")
for n in ["OnCtrl Ring II", "Pryme PTT-Z", "BT-PTT-ZU", "HYSHIKRA", "Shelly BLU Button1", "Omi", "Flic 2", "AB Shutter3", "Test Ring", "Genki Wave", "Colmi R02"] {
    check(BLESafety.blockedReason(name: n, services: ["FFE0", "180F", "180A", "1812"]) == nil, "not blocked: \(n)")
}
for (n, why) in [("Omron BP7000", "medical"), ("Nuki Smart Lock", "lock"), ("Tesla Model 3", "car"), ("S1a2b3c4d5e6f7a8bC", "car"),
                 ("Square Reader", "payment"), ("YubiKey 5", "security"), ("Hearing Aid L", "medical"), ("Front Door Lock", "lock")] {
    check(BLESafety.blockedReason(name: n, services: [])?.contains(why) == true, "blocked by name: \(n)")
}
for s in ["1808", "183A", "180D", "181F", "1822", "1810", "FFF5", "FFFD", "fe24", "0000180d-0000-1000-8000-00805f9b34fb"] {
    check(BLESafety.blockedReason(name: "x", services: [s]) != nil, "blocked by service: \(s)")
}
let rl = BLERateLimit(2, per: 10)
check(rl.take(clock) && rl.take(clock) && !rl.take(clock) && rl.take(clock.addingTimeInterval(11)), "rate limit window")
let ring = BLERingLog(capacity: 3, now: { clock })
for i in 0..<5 { ring.add("x", ["i": i]) }
check(ring.entries.count == 3 && ring.seq == 5 && ring.since(4).count == 1, "ring buffer keeps the newest")

// --- permission prompt only on first use ---
let st0 = engine.status()
check(st0["radio"] as? String == "not started" && !radio.started, "status does not start the radio (no permission prompt at launch)")
check(st0["agentActive"] as? Bool == false, "no agent session yet")

// --- scan ---
let sc = run("scan", ["seconds": 0.5, "duplicates": true])
let devs = ok(sc)?["devices"] as? [[String: Any]] ?? []
check(radio.started, "first command starts the radio")
func dev(_ id: String) -> [String: Any]? { devs.first { $0["id"] as? String == id } }
check(dev(RING)?["manufacturer"] as? String == "4c000215" && (dev(RING)?["services"] as? [String]) == ["FFE0"], "scan: advertisement data (manufacturer hex, services)")
check((dev(RING)?["seen"] as? Int ?? 0) > 1 && dev(RING)?["rssiMin"] != nil, "scan: duplicates give RSSI updates")
check(dev(METER)?["blocked"] as? String == "glucose meter" && dev(METER)?["services"] == nil && dev(METER)?["manufacturer"] == nil, "scan lists a glucose meter with name and RSSI only")
check(dev(LOCK)?["blocked"] as? String == "lock", "scan lists a lock (by name) as blocked")
let sys = ok(sc)?["connectedToIPhone"] as? [[String: Any]] ?? []
check(sys.first?["name"] as? String == "Scroll Ring", "scan lists a ring connected to the iPhone (HID)")
check(engine.status()["agent"] as? String == "operator" && engine.status()["agentActive"] as? Bool == true, "agent session starts (header indicator)")
check(events.contains { $0["kind"] as? String == "state" }, "state events go to the page")
let filt = ok(run("scan", ["seconds": 0.3, "services": ["FFE0"], "duplicates": false])) ?? [:]
check((filt["devices"] as? [[String: Any]])?.map { $0["id"] as? String } == [RING], "scan: service filter")
check(code(run("scan", ["services": ["nope"]])) == "bad_args", "scan: bad service UUID refused")

// --- blocked devices ---
check(code(run("connect", ["id": METER])) == "blocked" && !radio.connectCalls.contains(METER), "connect to a glucose meter refused before touching the radio")
check(code(run("connect", ["id": LOCK])) == "blocked" && !radio.connectCalls.contains(LOCK), "connect to a lock refused")
let sn = run("connect", ["id": SNEAKY])
check(code(sn) == "blocked" && !radio.connectedIds.contains(SNEAKY), "a device that hides a heart rate service is disconnected after discovery")
check(code(run("connect", ["id": SNEAKY])) == "blocked", "and stays refused")
check(code(run("connect", ["id": "00000000-0000-0000-0000-000000000999"])) == "unknown_device", "connect to a device never scanned: refused")

// --- connect, services, read, notify ---
let c = ok(run("connect", ["id": RING])) ?? [:]
check(c["connected"] as? Bool == true && (c["services"] as? [String]) == ["180F", "180A", "FFE0"] && c["writable"] as? Bool == false, "connect: services, not writable")
let tree = ok(run("services", ["id": RING]))?["services"] as? [[String: Any]] ?? []
let ffe1 = (tree.last?["chars"] as? [[String: Any]])?.first
check(ffe1?["uuid"] as? String == "FFE1" && (ffe1?["props"] as? [String]) == ["read", "write", "writeWithoutResponse", "notify"] && (ffe1?["descriptors"] as? [String]) == ["2902"], "services: properties and descriptors")
let rd = ok(run("read", ["id": RING, "char": "2a19"])) ?? [:]
check(rd["hex"] as? String == "57" && (rd["decoded"] as? [String: Any])?["known"] as? String == "battery 87%", "read battery level")
check(code(run("read", ["id": RING, "char": "2A99"])) == "bad_args", "read: unknown characteristic")
let before = engine.log.seq
check(ok(run("subscribe", ["id": RING, "char": "FFE1"]))?["notifying"] as? Bool == true, "subscribe")
spin(0.4)
let notes = engine.log.since(before).filter { $0["kind"] as? String == "notify" }
check(notes.map { $0["hex"] as? String ?? "" } == ["01", "00", "01", "00"], "notify stream logged in order (press, release, press, release)")
check(((engine.status()["connected"] as? [[String: Any]])?.first?["notifying"] as? [String]) == ["FFE0/FFE1"], "status shows the subscription")
check(ok(run("unsubscribe", ["id": RING, "char": "FFE1"]))?["notifying"] as? Bool == false, "unsubscribe")
check(code(run("subscribe", ["id": RING, "char": "2A29"])) == "unsupported_property", "subscribe to a char that cannot notify: refused")

// --- writes: refused until the owner allows ---
check(code(run("write", ["id": RING, "char": "FFE1", "hex": "01"])) == "not_allowed" && radio.writes.isEmpty, "write refused: not on the allow list (nothing sent)")
check(engine.log.entries.last?["kind"] as? String == "refused", "refusal logged")
answer = false
check(code(run("allow", ["name": "Test Ring", "id": RING, "note": "button test"])) == "denied" && asked.last == "Allow agents to write to 'Test Ring'?", "allow: the owner says no")
check(code(run("write", ["id": RING, "char": "FFE1", "hex": "01"])) == "not_allowed", "still refused after a no")
answer = nil
let realAfter = engine.after
engine.after = { s, body in realAfter(s / 200, body) }   // the 60 s dialog timeout, fast
check(code(run("allow", ["name": "Test Ring", "id": RING])) == "no_answer", "allow: no answer is no")
engine.after = realAfter
check(code(run("allow", ["name": "Meter 7", "id": METER])) == "blocked", "allow: a glucose meter cannot be allowed")
check(code(run("allow", ["name": "Front Door Lock", "namePattern": "Front Door*"])) == "blocked", "allow: a lock's name cannot be allowed")
check(code(run("allow", ["name": "x", "namePattern": "*"])) == "bad_args", "allow: a pattern that matches anything is refused")
answer = true
let al = ok(run("allow", ["name": "Test Ring", "id": RING, "note": "button test"])) ?? [:]
check(al["allowed"] as? Bool == true && engine.allow.isAllowed(id: RING, name: nil), "allow: the owner says yes")
check(BLEAllowStore(prefs: prefs).isAllowed(id: RING, name: nil), "allow list persists")
check(ok(run("write", ["id": RING, "char": "FFE1", "hex": "0a ff"]))?["written"] as? Int == 2 && radio.writes.last?.data == Data([10, 255]), "write with response")
check(ok(run("write", ["id": RING, "char": "FFE1", "hex": "02", "withResponse": false]))?["withResponse"] as? Bool == false, "write without response")
check(code(run("write", ["id": RING, "char": "2A19", "hex": "01"])) == "unsupported_property", "write to a read-only char refused")
check(code(run("write", ["id": RING, "char": "FFE1", "hex": "zz"])) == "bad_args", "bad hex refused")
check(code(run("write", ["id": RING, "char": "FFE1", "hex": String(repeating: "00", count: 513)])) == "bad_args", "over 512 bytes refused")
check(code(run("write", ["id": METER, "char": "2A18", "hex": "01"])) == "blocked", "write to a blocked device refused")

// --- pairing: stop and tell the owner ---
_ = run("scan", ["seconds": 0.2, "duplicates": false])
check(ok(run("connect", ["id": SECURE]))?["connected"] as? Bool == true, "connect a device whose data needs pairing")
check(code(run("read", ["id": SECURE, "char": "FFF1"])) == "needs_pairing", "read that needs pairing: stopped")
spin(0.1)
check(events.contains { $0["kind"] as? String == "pairing" && ($0["message"] as? String ?? "").contains("asked to pair") }, "The owner is told on screen")
check(!radio.connectedIds.contains(SECURE) && code(run("connect", ["id": SECURE])) == "needs_pairing", "disconnected, and agents may not reconnect")

// --- The owner's lab screen: only a scan ---
check(code(run("connect", ["id": RING], source: "owner")) == "bad_args", "the lab screen can only scan")

// --- Stop ---
engine.setStopped(true)
spin(0.1)
check(radio.connectedIds.isEmpty && engine.status()["stopped"] as? Bool == true && engine.status()["agentActive"] as? Bool == false, "Stop disconnects everything, the indicator goes")
check(code(run("scan", ["seconds": 0.2])) == "stopped" && code(run("read", ["id": RING, "char": "2A19"])) == "stopped", "Stop refuses every command")
check(ok(run("status")) != nil && ok(run("log", ["since": 0, "limit": 5])) != nil, "status and log still answer")
let restarted = BLELabEngine(transport: FakeTransport.bench(), prefs: prefs, now: { clock })
check(restarted.stopped, "Stop survives a relaunch")
engine.setStopped(false)
check(ok(run("connect", ["id": RING]))?["connected"] as? Bool == true, "after the owner re-enables, commands work")

// --- rate limits ---
var limited = false
for _ in 0..<130 { if code(run("disconnect", ["id": "nope"])) == "rate_limited" { limited = true; break } }
check(limited, "more than 120 commands a minute: rate limited")
clock = clock.addingTimeInterval(61)

// --- idle end ---
_ = run("connect", ["id": RING])
check(radio.connectedIds.contains(RING), "connected again")
clock = clock.addingTimeInterval(BLELabEngine.idleLimit + 1)
engine.idleCheck()
spin(0.1)
check(engine.status()["agent"] == nil && !radio.connectedIds.contains(RING), "10 minutes idle: session ends and agent connections close")
check(engine.log.entries.contains { $0["kind"] as? String == "session-end" }, "session end logged")

// --- radio states ---
for (st, word) in [(BLERadio.unauthorized, "permission"), (.poweredOff, "off"), (.unsupported, "simulator")] {
    let t = FakeTransport.bench()
    t.startState = st
    engine = BLELabEngine(transport: t, prefs: BLEMemoryPrefs(), now: { clock })
    let r = run("scan", ["seconds": 0.2])
    if case .failure(let f) = r { check(f.code == "radio" && f.message.contains(word), "radio \(st.rawValue): \(f.message)") } else { check(false, "radio \(st.rawValue) should fail") }
}

print(fails == 0 ? "PASS" : "FAIL \(fails)")
exit(fails == 0 ? 0 : 1)
SWIFT
swiftc -swift-version 5 -O -o "$TMP/test" "$TMP/BLELabCore.swift" "$TMP/main.swift" 2>&1 | grep -v "^$" || true
"$TMP/test"
