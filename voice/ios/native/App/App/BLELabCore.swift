// BLELabCore.swift: the Bluetooth lab's logic, in plain Foundation (no CoreBluetooth, no
// Capacitor), so it compiles on its own on a Mac and is unit tested against a scripted fake
// device (ios/scripts/test-blelab.sh). BLELab.swift adds the real radio (CoreBluetooth behind
// BLETransport), the Capacitor plugin and the on-phone confirm dialog.
//
// What it does: agents (through the bridge and the page) scan, connect, list services, read,
// subscribe and, only for devices the owner allowed on this phone, write. Every event and value goes
// to a ring buffer log (hex plus a best-effort decode).
//
// Safety, enforced here whatever the bridge says (the bridge checks the same rules first):
//  - read-only by default: a write needs the device on this phone's allow list, and only the
//    on-phone dialog ("Allow agents to write to 'X'?", no default) adds to it
//  - medical, lock, car, payment and security-key devices are listed by a scan (name and RSSI
//    only) but never connected: by advertised service UUID and by name, and again by the
//    services found after connecting (then it disconnects at once)
//  - no pairing started by an agent: an operation that needs pairing (encryption or
//    authentication) stops all work with that device and tells the owner on screen
//  - rate limits and a timeout on every operation; an agent session ends after 10 minutes idle
//  - Stop (the header's "Agent is using Bluetooth" button): disconnects everything and refuses
//    every command until the owner turns agents back on

import Foundation

// MARK: - values

enum BLERadio: String {
    case unknown, resetting, unsupported, unauthorized, poweredOff, poweredOn
}

struct BLEFail: Error, Equatable {
    let code: String
    let message: String
}

typealias BLEDone = (Result<[String: Any], BLEFail>) -> Void

/// One advertisement as seen by a scan (the latest one per device).
struct BLEAdvert {
    var id: String
    var name: String?            // the peripheral's name (GAP) if known
    var localName: String?       // advertised local name
    var rssi: Int
    var manufacturer: Data?
    var services: [String] = []  // normalized UUIDs
    var serviceData: [String: Data] = [:]
    var txPower: Int?
    var connectable: Bool?
    var solicited: [String] = []

    var displayName: String { localName ?? name ?? "" }
}

struct BLEChar {
    var uuid: String
    var props: [String]          // read, write, writeWithoutResponse, notify, indicate, ...
    var descriptors: [String] = []
    var notifying = false
}

struct BLEService {
    var uuid: String
    var primary = true
    var chars: [BLEChar] = []
}

/// What failed in a transport operation. needsPairing: the device asked for encryption or
/// authentication (CBATTError insufficientAuthentication / insufficientEncryption, or the
/// peer removed its pairing): we never go on with it.
enum BLEOpError: Error, Equatable {
    case needsPairing(String)
    case other(String)

    var text: String {
        switch self {
        case .needsPairing(let s), .other(let s): return s
        }
    }
}

// MARK: - transport (CoreBluetooth in the app, FakeTransport in tests and the simulator)

protocol BLETransportDelegate: AnyObject {
    func transportState(_ state: BLERadio)
    func transportDiscovered(_ adv: BLEAdvert)
    func transportConnected(_ id: String)
    func transportConnectFailed(_ id: String, _ error: BLEOpError)
    func transportDisconnected(_ id: String, _ error: BLEOpError?)
    func transportServices(_ id: String, _ services: [BLEService]?, _ error: BLEOpError?)
    /// A value: the answer to a read, or a notification/indication (notifying = true).
    func transportValue(_ id: String, service: String, char: String, _ value: Data?, notifying: Bool, _ error: BLEOpError?)
    func transportWrote(_ id: String, service: String, char: String, _ error: BLEOpError?)
    func transportNotifyState(_ id: String, service: String, char: String, on: Bool, _ error: BLEOpError?)
    /// iOS relaunched the app for Bluetooth and handed back these peripherals (state restoration).
    func transportRestored(_ ids: [(id: String, name: String?, connected: Bool)])
}

protocol BLETransport: AnyObject {
    var delegate: BLETransportDelegate? { get set }
    var state: BLERadio { get }
    /// "notDetermined", "restricted", "denied", "allowedAlways": read without prompting.
    var authorization: String { get }
    /// Creates the radio object. The first call shows iOS's Bluetooth permission prompt.
    func start()
    var started: Bool { get }
    func scan(services: [String]?, allowDuplicates: Bool)
    func stopScan()
    /// Peripherals already connected to the iPhone (by any app or iOS itself, HID ones too).
    func connectedToSystem(services: [String]) -> [(id: String, name: String?)]
    /// false: no such peripheral known to the radio.
    func connect(_ id: String) -> Bool
    func disconnect(_ id: String)
    /// Services, characteristics and descriptors; reports once, complete.
    func discover(_ id: String)
    func read(_ id: String, service: String, char: String)
    func write(_ id: String, service: String, char: String, data: Data, withResponse: Bool)
    func canSendWithoutResponse(_ id: String) -> Bool
    func setNotify(_ id: String, service: String, char: String, on: Bool)
}

// MARK: - prefs (UserDefaults in the app, memory in tests)

protocol BLEPrefs: AnyObject {
    func bool(_ key: String) -> Bool
    func setBool(_ v: Bool, _ key: String)
    func data(_ key: String) -> Data?
    func setData(_ v: Data?, _ key: String)
}

final class BLEMemoryPrefs: BLEPrefs {
    var b: [String: Bool] = [:]
    var d: [String: Data] = [:]
    func bool(_ key: String) -> Bool { b[key] ?? false }
    func setBool(_ v: Bool, _ key: String) { b[key] = v }
    func data(_ key: String) -> Data? { d[key] }
    func setData(_ v: Data?, _ key: String) { d[key] = v }
}

// MARK: - UUIDs and safety lists

enum BLEUUID {
    static let baseSuffix = "-0000-1000-8000-00805F9B34FB"

    /// "0x180d", "180D", "0000180d-0000-1000-8000-00805f9b34fb" all become "180D".
    static func norm(_ s: String) -> String {
        var u = s.trimmingCharacters(in: .whitespaces).uppercased()
        if u.hasPrefix("0X") { u.removeFirst(2) }
        if u.count == 36, u.hasSuffix(baseSuffix) {
            let head = String(u.prefix(8))
            u = head.hasPrefix("0000") ? String(head.suffix(4)) : head
        }
        if u.count == 8, u.hasPrefix("0000"), u.allSatisfy({ $0.isHexDigit }) { u = String(u.suffix(4)) }
        return u
    }

    static func valid(_ s: String) -> Bool {
        let u = norm(s)
        if [4, 8].contains(u.count) { return u.allSatisfy { $0.isHexDigit } }
        return u.count == 36 && UUID(uuidString: u) != nil
    }

    static let names: [String: String] = [
        "1800": "Generic Access", "1801": "Generic Attribute", "180A": "Device Information",
        "180F": "Battery", "1812": "Human Interface Device", "FE59": "Nordic DFU",
        "2A00": "Device Name", "2A01": "Appearance", "2A19": "Battery Level",
        "2A24": "Model Number", "2A25": "Serial Number", "2A26": "Firmware Revision",
        "2A27": "Hardware Revision", "2A28": "Software Revision", "2A29": "Manufacturer Name",
        "2A4D": "HID Report", "2902": "Client Characteristic Configuration",
        "2901": "Characteristic User Description",
    ]
}

enum BLESafety {
    // BEGIN BLOCKLIST (voice/bridge/app/ble.py keeps the same lists; its tests compare them)
    static let blockedServices: [String: String] = [
        "1808": "glucose meter",
        "1809": "health thermometer",
        "180D": "heart rate monitor",
        "1810": "blood pressure monitor",
        "181D": "weight scale",
        "181F": "continuous glucose monitor",
        "1822": "pulse oximeter",
        "183A": "insulin pump",
        "1840": "health sensor",
        "FDF0": "hearing aid",
        "FEBC": "glucose monitor (Dexcom)",
        "FFF5": "car digital key",
        "00000211-B2D1-43F0-9B88-960CEBF8B91E": "car (Tesla)",
        "FFFD": "security key (FIDO)",
        "FFF9": "security key (FIDO)",
        "FE24": "door lock (August, Yale)",
        "A92EE100-5501-11E4-916C-0800200C9A66": "door lock (Nuki)",
        "A92EE200-5501-11E4-916C-0800200C9A66": "door lock (Nuki)",
    ]
    static let blockedNames: [(pattern: String, reason: String)] = [
        ("glucose|dexcom|freestyle|libre|omnipod|insulin|medtronic|minimed|tandem|t:slim|eversense|guardian|\\bcgm\\b", "medical device"),
        ("oximeter|\\bspo2\\b|blood ?pressure|omron|accu-?chek|contour ?next|one ?touch|pacemaker|inhaler|hearing aid|phonak|oticon", "medical device"),
        ("\\blocks?\\b|smart ?lock|deadbolt|nuki|august|\\byale\\b|schlage|kwikset|ultraloq|lockly|level lock|igloohome|master ?lock", "lock"),
        ("tesla|\\bcar\\b|vehicle|digital ?key|\\bbmw\\b|mercedes|porsche|\\baudi\\b|volkswagen|toyota|lexus|\\bford\\b|rivian|polestar|hyundai|\\bkia\\b|\\bobd", "car"),
        ("^S[0-9a-f]{16}[CDRP]$", "car (Tesla)"),
        ("\\bpay\\b|payment|card ?reader|square|sumup|zettle|verifone|ingenico|\\bpax\\b|clover|\\bpos\\b|ledger|trezor|wallet", "payment device"),
        ("fido|yubikey|security key|titan key", "security key"),
    ]
    // END BLOCKLIST

    private static let nameRegexes: [(NSRegularExpression, String)] = blockedNames.compactMap { p in
        (try? NSRegularExpression(pattern: p.pattern, options: [.caseInsensitive])).map { ($0, p.reason) }
    }

    /// Why this device must not be touched, or nil.
    static func blockedReason(name: String?, services: [String]) -> String? {
        for s in services {
            if let r = blockedServices[BLEUUID.norm(s)] { return r }
        }
        if let n = name, !n.isEmpty {
            let range = NSRange(n.startIndex..., in: n)
            for (re, reason) in nameRegexes where re.firstMatch(in: n, range: range) != nil { return reason }
        }
        return nil
    }

    static func blockedReason(_ adv: BLEAdvert) -> String? {
        let svcs = adv.services + Array(adv.serviceData.keys) + adv.solicited
        return blockedReason(name: adv.localName, services: svcs) ?? blockedReason(name: adv.name, services: [])
    }
}

// MARK: - allow list (devices agents may write to)

struct BLEAllowEntry: Codable, Equatable {
    var name: String
    var identifier: String?
    var namePattern: String?
    var added: String
    var note: String
    var agent: String

    func matches(id: String, name devName: String?) -> Bool {
        if let i = identifier, !i.isEmpty, i.caseInsensitiveCompare(id) == .orderedSame { return true }
        if let p = namePattern, !p.isEmpty, let n = devName, !n.isEmpty { return BLEAllowStore.glob(p, n) }
        return false
    }

    var dict: [String: Any] {
        var d: [String: Any] = ["name": name, "added": added, "note": note, "agent": agent]
        if let i = identifier { d["identifier"] = i }
        if let p = namePattern { d["namePattern"] = p }
        return d
    }
}

final class BLEAllowStore {
    static let key = "ble_allow"
    private let prefs: BLEPrefs
    private(set) var entries: [BLEAllowEntry] = []

    init(prefs: BLEPrefs) {
        self.prefs = prefs
        if let d = prefs.data(Self.key), let e = try? JSONDecoder().decode([BLEAllowEntry].self, from: d) { entries = e }
    }

    func isAllowed(id: String, name: String?) -> Bool { entries.contains { $0.matches(id: id, name: name) } }

    func add(_ e: BLEAllowEntry) {
        entries.removeAll { ($0.identifier != nil && $0.identifier == e.identifier) || ($0.namePattern != nil && $0.namePattern == e.namePattern) }
        entries.append(e)
        save()
    }

    /// key: an identifier or a name pattern.
    @discardableResult
    func remove(_ key: String) -> Bool {
        let n = entries.count
        entries.removeAll { $0.identifier?.caseInsensitiveCompare(key) == .orderedSame || $0.namePattern == key }
        save()
        return entries.count != n
    }

    private func save() { prefs.setData(try? JSONEncoder().encode(entries), Self.key) }

    /// A name pattern must name something: at least 3 characters that are not * or ?.
    static func patternOK(_ p: String) -> Bool { p.filter { $0 != "*" && $0 != "?" }.trimmingCharacters(in: .whitespaces).count >= 3 }

    /// Case-insensitive glob: * any run, ? one character.
    static func glob(_ pattern: String, _ s: String) -> Bool {
        let p = Array(pattern.lowercased()), t = Array(s.lowercased())
        var pi = 0, ti = 0, star = -1, mark = 0
        while ti < t.count {
            if pi < p.count, p[pi] == "?" || p[pi] == t[ti] { pi += 1; ti += 1 }
            else if pi < p.count, p[pi] == "*" { star = pi; mark = ti; pi += 1 }
            else if star >= 0 { pi = star + 1; mark += 1; ti = mark }
            else { return false }
        }
        while pi < p.count, p[pi] == "*" { pi += 1 }
        return pi == p.count
    }
}

// MARK: - decode, hex, ring log, rate limits

enum BLEDecode {
    static func hex(_ d: Data) -> String { d.map { String(format: "%02x", $0) }.joined() }

    /// "0a ff", "0x0aff", "0a:ff", "0AFF" -> bytes; nil when not whole hex bytes.
    static func parseHex(_ s: String) -> Data? {
        var t = s.lowercased().replacingOccurrences(of: "0x", with: "")
        t = t.filter { !" :-_,\n\t".contains($0) }
        guard t.count % 2 == 0, t.allSatisfy({ $0.isHexDigit }) else { return nil }
        var out = Data()
        var i = t.startIndex
        while i < t.endIndex {
            let j = t.index(i, offsetBy: 2)
            guard let b = UInt8(t[i..<j], radix: 16) else { return nil }
            out.append(b)
            i = j
        }
        return out
    }

    /// Best effort: utf8 if printable, small integers little endian, and known characteristics.
    static func decode(_ d: Data, char: String) -> [String: Any] {
        let b = [UInt8](d)
        var out: [String: Any] = [:]
        if !b.isEmpty, let s = String(bytes: b, encoding: .utf8),
           s.unicodeScalars.allSatisfy({ ($0.value >= 0x20 && $0.value != 0x7F) || $0 == "\n" || $0 == "\r" || $0 == "\t" }) {
            out["utf8"] = s
        }
        if b.count >= 1 { out["u8"] = Int(b[0]) }
        if b.count >= 2 {
            let v = Int(b[0]) | Int(b[1]) << 8
            out["u16le"] = v
            if b.count == 2 { out["i16le"] = v >= 0x8000 ? v - 0x10000 : v }
        }
        if b.count >= 4 { out["u32le"] = Int(b[0]) | Int(b[1]) << 8 | Int(b[2]) << 16 | Int(b[3]) << 24 }
        let c = BLEUUID.norm(char)
        switch c {
        case "2A19" where b.count >= 1: out["known"] = "battery \(b[0])%"
        case "2A00", "2A24", "2A25", "2A26", "2A27", "2A28", "2A29":
            if let s = out["utf8"] as? String { out["known"] = "\(BLEUUID.names[c] ?? c): \(s)" }
        case "2A01" where b.count >= 2: out["known"] = "appearance \(Int(b[0]) | Int(b[1]) << 8)"
        case "2A4D": out["known"] = "HID report \(hex(d))"
        default: break
        }
        return out
    }
}

final class BLERingLog {
    let capacity: Int
    private(set) var entries: [[String: Any]] = []
    private(set) var seq = 0
    private let now: () -> Date

    init(capacity: Int = 2000, now: @escaping () -> Date) {
        self.capacity = capacity
        self.now = now
    }

    @discardableResult
    func add(_ kind: String, _ fields: [String: Any]) -> [String: Any] {
        seq += 1
        var e = fields
        e["seq"] = seq
        e["t"] = Int(now().timeIntervalSince1970 * 1000)
        e["kind"] = kind
        entries.append(e)
        if entries.count > capacity { entries.removeFirst(entries.count - capacity) }
        return e
    }

    func since(_ s: Int, limit: Int = 200, id: String? = nil) -> [[String: Any]] {
        let l = max(1, min(limit, capacity))
        let f = entries.filter { ($0["seq"] as? Int ?? 0) > s && (id == nil || ($0["id"] as? String) == id) }
        return Array(f.suffix(l))
    }
}

final class BLERateLimit {
    let max: Int
    let per: TimeInterval
    private var hits: [Date] = []

    init(_ max: Int, per: TimeInterval) {
        self.max = max
        self.per = per
    }

    func take(_ now: Date) -> Bool {
        hits.removeAll { now.timeIntervalSince($0) >= per }
        guard hits.count < max else { return false }
        hits.append(now)
        return true
    }
}

// MARK: - the engine

final class BLELabEngine: BLETransportDelegate {
    static let idleLimit: TimeInterval = 600            // an agent session ends after 10 min idle
    static let readyWait: TimeInterval = 30              // first use: time for the permission prompt
    static let connectTimeout: TimeInterval = 12
    static let discoverTimeout: TimeInterval = 15
    static let opTimeout: TimeInterval = 10
    static let confirmTimeout: TimeInterval = 60
    static let maxWrite = 512
    static let stoppedKey = "ble_stopped"
    /// Who acts from the lab screen itself, in the log and in refusals (never a person's name: the app ships to others).
    static let owner = "the owner"
    static let stopText = "Bluetooth for agents is stopped on the iPhone. The owner can turn it back on in Settings > Phones and Macs > Bluetooth for agents."

    let transport: BLETransport
    let allow: BLEAllowStore
    let log: BLERingLog
    private let prefs: BLEPrefs
    private let now: () -> Date
    /// The owner's answer to "Allow agents to write to 'X'?": (title, message, answer(true/false/nil=no answer)).
    var confirm: ((String, String, @escaping (Bool?) -> Void) -> Void)?
    /// To the page: ("ble", detail).
    var onEvent: ((String, [String: Any]) -> Void)?
    /// Runs body after seconds on the engine's queue (main in the app). Returns a cancel.
    var after: (TimeInterval, @escaping () -> Void) -> () -> Void = { s, body in
        var live = true
        DispatchQueue.main.asyncAfter(deadline: .now() + s) { if live { body() } }
        return { live = false }
    }
    /// The other user of this radio: the owner's talk buttons (ButtonLinkCore.swift). It hears every
    /// radio event after the lab. The devices it owns are its own: the lab logs them but never
    /// discovers, pairing-stops or disconnects them (Stop included), and agents are refused.
    weak var peer: BLETransportDelegate?
    var peerOwns: (String) -> Bool = { _ in false }

    private(set) var stopped: Bool
    private(set) var agent: String?
    private(set) var lastAgentAt: Date?
    private var idleCancel: (() -> Void)?

    private(set) var known: [String: BLEAdvert] = [:]
    private var systemNames: [String: String] = [:]
    private(set) var blocked: [String: String] = [:]     // id -> reason (seen or found after connecting)
    private(set) var pairingStopped: [String: String] = [:]  // id -> name
    private(set) var connected: [String: [BLEService]] = [:]
    private var connectedByAgent: Set<String> = []

    private struct Scan {
        var seen: [String: (adv: BLEAdvert, count: Int, minR: Int, maxR: Int)] = [:]
        var order: [String] = []
        var nameFilter: String?
        var done: BLEDone
        var cancel: (() -> Void)?
        var services: [String]
        var duplicates: Bool
        var system: Bool
        var seconds: Double
        var by: String
    }
    private var scanning: Scan?
    private var readyWaiters: [(BLERadio) -> Void] = []
    private var pending: [String: (done: (Result<Any?, BLEOpError>) -> Void, cancel: () -> Void)] = [:]

    private let limitAll = BLERateLimit(120, per: 60)
    private let limitWrite = BLERateLimit(30, per: 60)
    private let limitScan = BLERateLimit(12, per: 60)

    init(transport: BLETransport, prefs: BLEPrefs, now: @escaping () -> Date = Date.init) {
        self.transport = transport
        self.prefs = prefs
        self.now = now
        self.allow = BLEAllowStore(prefs: prefs)
        self.log = BLERingLog(now: now)
        self.stopped = prefs.bool(Self.stoppedKey)
        transport.delegate = self
    }

    // MARK: status

    var agentActive: Bool { agent != nil && !stopped }

    func status() -> [String: Any] {
        var s: [String: Any] = [
            "supported": true,
            "radio": transport.started ? transport.state.rawValue : "not started",
            "authorization": transport.authorization,
            "stopped": stopped,
            "agentActive": agentActive,
            "scanning": scanning != nil,
            "connected": connected.keys.sorted().map { id -> [String: Any] in
                let notifying = (connected[id] ?? []).flatMap { svc in svc.chars.filter { $0.notifying }.map { "\(svc.uuid)/\($0.uuid)" } }
                return ["id": id, "name": nameOf(id) ?? "", "notifying": notifying, "byAgent": connectedByAgent.contains(id)]
            },
            "allow": allow.entries.map { $0.dict },
            "blocked": blocked,
            "pairingStopped": pairingStopped,
            "logSeq": log.seq,
            "idleLimitS": Int(Self.idleLimit),
        ]
        if let a = agent { s["agent"] = a }
        if let t = lastAgentAt { s["lastAgentAgeS"] = Int(now().timeIntervalSince(t)) }
        return s
    }

    private func emitState() { onEvent?("ble", ["kind": "state", "status": status()]) }

    @discardableResult
    private func record(_ kind: String, _ fields: [String: Any]) -> [String: Any] {
        let e = log.add(kind, fields)
        onEvent?("ble", ["kind": "log", "entry": e])
        return e
    }

    func nameOf(_ id: String) -> String? {
        let n = known[id]?.displayName ?? systemNames[id]
        return (n?.isEmpty ?? true) ? nil : n
    }

    // MARK: the owner's controls

    /// The Stop button (on) and "Let agents use Bluetooth" (off).
    func setStopped(_ on: Bool) {
        stopped = on
        prefs.setBool(on, Self.stoppedKey)
        record(on ? "stopped" : "resumed", ["by": BLELabEngine.owner])
        if on {
            endSession(reason: "stopped by the owner", disconnectAll: true)
        }
        emitState()
    }

    func removeAllow(_ key: String) -> Bool {
        let ok = allow.remove(key)
        if ok { record("allow-removed", ["key": key, "by": BLELabEngine.owner]) }
        emitState()
        return ok
    }

    /// Ends the agent session: stops a scan, disconnects what agents connected (or everything).
    func endSession(reason: String, disconnectAll: Bool = false) {
        idleCancel?()
        idleCancel = nil
        if let sc = scanning {
            transport.stopScan()
            sc.cancel?()
            scanning = nil
            sc.done(.failure(BLEFail(code: stopped ? "stopped" : "ended", message: "Scan ended: \(reason).")))
        }
        let ids = disconnectAll ? Array(connected.keys) + pendingConnectIds() : Array(connectedByAgent)
        for id in Set(ids) { transport.disconnect(id) }
        for k in Array(pending.keys) {
            failPending(k, .other(stopped ? Self.stopText : "Agent session ended: \(reason)."))
        }
        if agent != nil { record("session-end", ["agent": agent ?? "", "reason": reason]) }
        agent = nil
        lastAgentAt = nil
        connectedByAgent.removeAll()
        emitState()
    }

    private func pendingConnectIds() -> [String] {
        pending.keys.filter { $0.hasPrefix("connect:") }.map { String($0.dropFirst("connect:".count)) }
    }

    private func noteAgent(_ name: String) {
        let first = agent == nil
        agent = name
        lastAgentAt = now()
        if first {
            record("session-start", ["agent": name])
            emitState()
        }
        armIdle()
    }

    private func armIdle() {
        idleCancel?()
        idleCancel = after(Self.idleLimit) { [weak self] in self?.idleCheck() }
    }

    func idleCheck() {
        guard let t = lastAgentAt else { return }
        if now().timeIntervalSince(t) >= Self.idleLimit - 0.5 {
            endSession(reason: "10 minutes without a command")
        } else {
            armIdle()
        }
    }

    // MARK: commands

    /// One command. source "agent" (from the bridge), or the lab screen's own token (its own scan, by the owner).
    func run(op: String, args: [String: Any], agent who: String, source: String = "agent", done: @escaping BLEDone) {
        let byOwner = source == "owner"
        if byOwner && op != "scan" && op != "status" && op != "log" {
            return done(.failure(BLEFail(code: "bad_args", message: "Only a scan can be started from the lab screen.")))
        }
        switch op {
        case "status": return done(.success(status()))
        case "log":
            let since = (args["since"] as? Int) ?? 0
            let limit = (args["limit"] as? Int) ?? 200
            return done(.success(["entries": log.since(since, limit: limit, id: args["id"] as? String), "seq": log.seq]))
        default: break
        }
        if stopped { return done(.failure(BLEFail(code: "stopped", message: Self.stopText))) }
        if let id = args["id"] as? String, peerOwns(id) {
            return refuse(op, who, "owned", "That is the owner's talk button; agents leave it alone (its notifications are in the log).", done, id: id)
        }
        let t = now()
        guard limitAll.take(t) else { return refuse(op, who, "rate_limited", "Too many Bluetooth commands; wait a minute.", done) }
        if op == "write", !limitWrite.take(t) { return refuse(op, who, "rate_limited", "Too many writes; wait a minute.", done) }
        if op == "scan", !limitScan.take(t) { return refuse(op, who, "rate_limited", "Too many scans; wait a minute.", done) }
        let name = byOwner ? BLELabEngine.owner : (who.isEmpty ? "agent" : String(who.prefix(40)))
        if !byOwner { noteAgent(name) }
        switch op {
        case "scan": scan(args, by: name, done)
        case "connect": connect(args, by: name, done)
        case "disconnect": disconnect(args, by: name, done)
        case "services": services(args, done)
        case "read": read(args, by: name, done)
        case "write": write(args, by: name, done)
        case "subscribe": subscribe(args, on: true, by: name, done)
        case "unsubscribe": subscribe(args, on: false, by: name, done)
        case "allow": allowDevice(args, by: name, done)
        case "end_session":
            endSession(reason: "ended by \(name)")
            done(.success(["ended": true]))
        default:
            done(.failure(BLEFail(code: "bad_args", message: "Unknown operation '\(op)'.")))
        }
    }

    private func refuse(_ op: String, _ who: String, _ code: String, _ msg: String, _ done: BLEDone, id: String? = nil) {
        var f: [String: Any] = ["op": op, "code": code, "reason": msg, "agent": who]
        if let id = id { f["id"] = id; f["name"] = nameOf(id) ?? "" }
        record("refused", f)
        done(.failure(BLEFail(code: code, message: msg)))
    }

    /// Runs body once the radio is on (first use: iOS asks for permission, so wait for it).
    private func whenReady(_ done: @escaping BLEDone, _ body: @escaping () -> Void) {
        if !transport.started { transport.start() }
        let st = transport.state
        if st == .poweredOn { return body() }
        if let f = radioFail(st) { return done(.failure(f)) }
        var settled = false
        let cancel = after(Self.readyWait) { [weak self] in
            if settled { return }
            settled = true
            self?.readyWaiters.removeAll()
            done(.failure(BLEFail(code: "radio", message: "Bluetooth did not come on (still \(self?.transport.state.rawValue ?? "?")). If iOS asked for Bluetooth permission, answer it and try again.")))
        }
        readyWaiters.append { [weak self] st in
            if settled { return }
            if st == .poweredOn { settled = true; cancel(); body() }
            else if let f = self?.radioFail(st) { settled = true; cancel(); done(.failure(f)) }
        }
    }

    private func radioFail(_ st: BLERadio) -> BLEFail? {
        switch st {
        case .unauthorized: return BLEFail(code: "radio", message: "Bluetooth permission is off for Agent Operator: iPhone Settings > Agent Operator > Bluetooth.")
        case .poweredOff: return BLEFail(code: "radio", message: "Bluetooth is off on the iPhone.")
        case .unsupported: return BLEFail(code: "radio", message: "No Bluetooth LE here (the simulator has none).")
        default: return nil
        }
    }

    // scan

    private func scan(_ a: [String: Any], by: String, _ done: @escaping BLEDone) {
        if scanning != nil { return done(.failure(BLEFail(code: "busy", message: "A scan is already running."))) }
        let raw = (a["services"] as? [String]) ?? []
        if let bad = raw.first(where: { !BLEUUID.valid($0) }) {
            return done(.failure(BLEFail(code: "bad_args", message: "Not a Bluetooth UUID: \(bad)")))
        }
        let services = raw.map(BLEUUID.norm)
        let seconds = min(30, max(1, (a["seconds"] as? Double) ?? Double((a["seconds"] as? Int) ?? 5)))
        let dup = (a["duplicates"] as? Bool) ?? true
        let filter = (a["name"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let system = (a["system"] as? Bool) ?? true
        whenReady(done) { [weak self] in
            guard let self = self else { return }
            if self.stopped { return done(.failure(BLEFail(code: "stopped", message: Self.stopText))) }
            self.scanning = Scan(nameFilter: filter, done: done, services: services, duplicates: dup, system: system, seconds: seconds, by: by)
            self.record("scan-start", ["by": by, "seconds": seconds, "services": services, "duplicates": dup])
            self.transport.scan(services: services.isEmpty ? nil : services, allowDuplicates: dup)
            self.scanning?.cancel = self.after(seconds) { [weak self] in self?.finishScan() }
            self.emitState()
        }
    }

    private func finishScan() {
        guard let sc = scanning else { return }
        scanning = nil
        transport.stopScan()
        var devices: [[String: Any]] = []
        for id in sc.order {
            guard let s = sc.seen[id] else { continue }
            let adv = s.adv
            if let f = sc.nameFilter, !adv.displayName.lowercased().contains(f.lowercased()) { continue }
            if let reason = blocked[id] {
                devices.append(["id": id, "name": adv.displayName, "rssi": adv.rssi, "blocked": reason])
                continue
            }
            var d: [String: Any] = ["id": id, "name": adv.displayName, "rssi": adv.rssi, "seen": s.count]
            if s.count > 1 { d["rssiMin"] = s.minR; d["rssiMax"] = s.maxR }
            if let l = adv.localName { d["localName"] = l }
            if let m = adv.manufacturer { d["manufacturer"] = BLEDecode.hex(m) }
            if !adv.services.isEmpty { d["services"] = adv.services }
            if !adv.serviceData.isEmpty { d["serviceData"] = adv.serviceData.mapValues { BLEDecode.hex($0) } }
            if let tx = adv.txPower { d["txPower"] = tx }
            if let c = adv.connectable { d["connectable"] = c }
            if allow.isAllowed(id: id, name: adv.displayName) { d["writable"] = true }
            devices.append(d)
        }
        devices.sort { ($0["rssi"] as? Int ?? -999) > ($1["rssi"] as? Int ?? -999) }
        var out: [String: Any] = ["devices": Array(devices.prefix(100)), "count": devices.count, "seconds": sc.seconds]
        if sc.system {
            let svcs = Array(Set(["180A", "180F", "1812"] + sc.services))
            let sys = transport.connectedToSystem(services: svcs).compactMap { p -> [String: Any]? in
                systemNames[p.id] = p.name ?? systemNames[p.id]
                if let f = sc.nameFilter, !(p.name ?? "").lowercased().contains(f.lowercased()) { return nil }
                if let r = BLESafety.blockedReason(name: p.name, services: []) {
                    blocked[p.id] = r
                    return ["id": p.id, "name": p.name ?? "", "blocked": r]
                }
                return ["id": p.id, "name": p.name ?? "", "connectedToIPhone": true]
            }
            if !sys.isEmpty { out["connectedToIPhone"] = sys }
        }
        record("scan-end", ["by": sc.by, "found": devices.count])
        emitState()
        sc.done(.success(out))
    }

    // connect

    private func connect(_ a: [String: Any], by: String, _ done: @escaping BLEDone) {
        guard let id = a["id"] as? String, !id.isEmpty else { return done(.failure(BLEFail(code: "bad_args", message: "Give the device id from a scan."))) }
        if let n = pairingStopped[id] { return refuse("connect", by, "needs_pairing", "'\(n)' asked to pair; agents stopped using it. The owner decides about pairing.", done, id: id) }
        if let r = blocked[id] { return refuse("connect", by, "blocked", "Refused: looks like a \(r).", done, id: id) }
        if let adv = known[id], let r = BLESafety.blockedReason(adv) {
            blocked[id] = r
            return refuse("connect", by, "blocked", "Refused: looks like a \(r).", done, id: id)
        }
        if known[id] == nil && systemNames[id] == nil {
            return done(.failure(BLEFail(code: "unknown_device", message: "Scan first, so its advertisement can be checked.")))
        }
        if let svcs = connected[id] { return done(.success(connectedSummary(id, svcs))) }
        whenReady(done) { [weak self] in
            guard let self = self else { return }
            guard self.transport.connect(id) else {
                return done(.failure(BLEFail(code: "unknown_device", message: "The radio does not know this device any more; scan again.")))
            }
            self.record("connecting", ["id": id, "name": self.nameOf(id) ?? "", "agent": by])
            self.expect("connect:\(id)", Self.connectTimeout, onTimeout: { self.transport.disconnect(id) }) { [weak self] r in
                guard let self = self else { return }
                switch r {
                case .failure(let e): done(.failure(self.opFail(e, id: id)))
                case .success:
                    if by != BLELabEngine.owner { self.connectedByAgent.insert(id) }
                    self.discoverThen(id, done)
                }
            }
        }
    }

    private func discoverThen(_ id: String, _ done: @escaping BLEDone) {
        transport.discover(id)
        expect("discover:\(id)", Self.discoverTimeout) { [weak self] r in
            guard let self = self else { return }
            switch r {
            case .failure(let e): done(.failure(self.opFail(e, id: id)))
            case .success(let v):
                let svcs = (v as? [BLEService]) ?? []
                if let reason = BLESafety.blockedReason(name: nil, services: svcs.map { $0.uuid }) {
                    self.blocked[id] = reason
                    self.transport.disconnect(id)
                    self.connected[id] = nil
                    self.record("refused", ["id": id, "name": self.nameOf(id) ?? "", "code": "blocked", "reason": "has a \(reason) service; disconnected"])
                    self.emitState()
                    return done(.failure(BLEFail(code: "blocked", message: "Disconnected: it has a \(reason) service.")))
                }
                self.connected[id] = svcs
                self.record("services", ["id": id, "name": self.nameOf(id) ?? "", "services": svcs.map { $0.uuid }])
                self.emitState()
                done(.success(self.connectedSummary(id, svcs)))
            }
        }
    }

    private func connectedSummary(_ id: String, _ svcs: [BLEService]) -> [String: Any] {
        var d: [String: Any] = ["id": id, "name": nameOf(id) ?? "", "connected": true, "services": svcs.map { $0.uuid }]
        d["writable"] = allow.isAllowed(id: id, name: nameOf(id))
        d["note"] = "Some services are hidden by iOS (HID 1812, GAP 1800, GATT 1801)."
        return d
    }

    private func disconnect(_ a: [String: Any], by: String, _ done: @escaping BLEDone) {
        if (a["all"] as? Bool) == true {
            let ids = Array(connected.keys) + pendingConnectIds()
            for id in ids { transport.disconnect(id) }
            for k in pending.keys where k.hasPrefix("connect:") { failPending(k, .other("Disconnected by \(by).")) }
            connectedByAgent.removeAll()
            return done(.success(["disconnected": ids]))
        }
        guard let id = a["id"] as? String, !id.isEmpty else { return done(.failure(BLEFail(code: "bad_args", message: "Give id, or all: true."))) }
        transport.disconnect(id)
        failPending("connect:\(id)", .other("Disconnected by \(by)."))
        connectedByAgent.remove(id)
        done(.success(["disconnected": [id]]))
    }

    private func services(_ a: [String: Any], _ done: @escaping BLEDone) {
        guard let id = a["id"] as? String, let svcs = connected[id] else {
            return done(.failure(BLEFail(code: "not_connected", message: "Not connected; connect first.")))
        }
        if (a["refresh"] as? Bool) == true { return discoverThen(id) { r in
            if case .failure = r { return done(r) }
            done(.success(["id": id, "services": self.tree(self.connected[id] ?? [])]))
        } }
        done(.success(["id": id, "name": nameOf(id) ?? "", "services": tree(svcs),
                       "hidden": "iOS hides HID (1812), Generic Access (1800) and Generic Attribute (1801) from apps."]))
    }

    private func tree(_ svcs: [BLEService]) -> [[String: Any]] {
        svcs.map { s in
            var sd: [String: Any] = ["uuid": s.uuid, "chars": s.chars.map { c -> [String: Any] in
                var cd: [String: Any] = ["uuid": c.uuid, "props": c.props]
                if !c.descriptors.isEmpty { cd["descriptors"] = c.descriptors }
                if c.notifying { cd["notifying"] = true }
                if let n = BLEUUID.names[c.uuid] { cd["known"] = n }
                return cd
            }]
            if let n = BLEUUID.names[s.uuid] { sd["known"] = n }
            if !s.primary { sd["primary"] = false }
            return sd
        }
    }

    /// (service, char) for a command, from the discovered tree.
    private func locate(_ a: [String: Any], _ done: BLEDone) -> (id: String, svc: String, ch: BLEChar)? {
        guard let id = a["id"] as? String, let svcs = connected[id] else {
            done(.failure(BLEFail(code: "not_connected", message: "Not connected; connect first.")))
            return nil
        }
        if let n = pairingStopped[id] {
            done(.failure(BLEFail(code: "needs_pairing", message: "'\(n)' asked to pair; agents stopped using it.")))
            return nil
        }
        guard let cRaw = a["char"] as? String, BLEUUID.valid(cRaw) else {
            done(.failure(BLEFail(code: "bad_args", message: "Give char (a characteristic UUID).")))
            return nil
        }
        let c = BLEUUID.norm(cRaw)
        let want = (a["service"] as? String).flatMap { $0.isEmpty ? nil : BLEUUID.norm($0) }
        let hits = svcs.flatMap { s in s.chars.filter { $0.uuid == c }.map { (s.uuid, $0) } }.filter { want == nil || $0.0 == want }
        if hits.isEmpty {
            done(.failure(BLEFail(code: "bad_args", message: "No characteristic \(c)\(want.map { " in service \($0)" } ?? "") on this device.")))
            return nil
        }
        if hits.count > 1 {
            done(.failure(BLEFail(code: "bad_args", message: "\(c) is in several services (\(hits.map { $0.0 }.joined(separator: ", "))); give service.")))
            return nil
        }
        return (id, hits[0].0, hits[0].1)
    }

    private func read(_ a: [String: Any], by: String, _ done: @escaping BLEDone) {
        guard let (id, svc, ch) = locate(a, done) else { return }
        guard ch.props.contains("read") else {
            return done(.failure(BLEFail(code: "unsupported_property", message: "\(ch.uuid) cannot be read (props: \(ch.props.joined(separator: ", ")))." )))
        }
        transport.read(id, service: svc, char: ch.uuid)
        expect("read:\(id):\(svc):\(ch.uuid)", Self.opTimeout) { [weak self] r in
            guard let self = self else { return }
            switch r {
            case .failure(let e): done(.failure(self.opFail(e, id: id)))
            case .success(let v):
                let d = (v as? Data) ?? Data()
                done(.success(["id": id, "service": svc, "char": ch.uuid, "hex": BLEDecode.hex(d), "decoded": BLEDecode.decode(d, char: ch.uuid)]))
            }
        }
    }

    private func write(_ a: [String: Any], by: String, _ done: @escaping BLEDone) {
        guard let id = a["id"] as? String, !id.isEmpty else { return done(.failure(BLEFail(code: "bad_args", message: "Give the device id."))) }
        if let r = blocked[id] { return refuse("write", by, "blocked", "Refused: looks like a \(r).", done, id: id) }
        guard allow.isAllowed(id: id, name: nameOf(id)) else {
            return refuse("write", by, "not_allowed", "Writes are off for this device. Ask the owner with ble_allow; they confirm on the iPhone.", done, id: id)
        }
        guard let (id, svc, ch) = locate(a, done) else { return }
        guard let data = (a["hex"] as? String).flatMap(BLEDecode.parseHex), !data.isEmpty else {
            return done(.failure(BLEFail(code: "bad_args", message: "Give hex: the bytes to write, like \"01\" or \"0a ff\".")))
        }
        guard data.count <= Self.maxWrite else { return done(.failure(BLEFail(code: "bad_args", message: "At most \(Self.maxWrite) bytes."))) }
        let withResponse = (a["withResponse"] as? Bool) ?? true
        let prop = withResponse ? "write" : "writeWithoutResponse"
        guard ch.props.contains(prop) else {
            return done(.failure(BLEFail(code: "unsupported_property", message: "\(ch.uuid) does not take \(prop) (props: \(ch.props.joined(separator: ", ")))." )))
        }
        let fields: [String: Any] = ["id": id, "name": nameOf(id) ?? "", "service": svc, "char": ch.uuid, "hex": BLEDecode.hex(data),
                                     "withResponse": withResponse, "agent": by]
        if !withResponse {
            guard transport.canSendWithoutResponse(id) else { return done(.failure(BLEFail(code: "busy", message: "The link is full; try again in a moment."))) }
            transport.write(id, service: svc, char: ch.uuid, data: data, withResponse: false)
            record("write", fields)
            return done(.success(["id": id, "char": ch.uuid, "written": data.count, "withResponse": false]))
        }
        transport.write(id, service: svc, char: ch.uuid, data: data, withResponse: true)
        expect("write:\(id):\(svc):\(ch.uuid)", Self.opTimeout) { [weak self] r in
            guard let self = self else { return }
            switch r {
            case .failure(let e): done(.failure(self.opFail(e, id: id)))
            case .success:
                self.record("write", fields)
                done(.success(["id": id, "char": ch.uuid, "written": data.count, "withResponse": true]))
            }
        }
    }

    private func subscribe(_ a: [String: Any], on: Bool, by: String, _ done: @escaping BLEDone) {
        guard let (id, svc, ch) = locate(a, done) else { return }
        guard ch.props.contains("notify") || ch.props.contains("indicate") else {
            return done(.failure(BLEFail(code: "unsupported_property", message: "\(ch.uuid) does not notify (props: \(ch.props.joined(separator: ", ")))." )))
        }
        transport.setNotify(id, service: svc, char: ch.uuid, on: on)
        expect("notify:\(id):\(svc):\(ch.uuid)", Self.opTimeout) { [weak self] r in
            guard let self = self else { return }
            switch r {
            case .failure(let e): done(.failure(self.opFail(e, id: id)))
            case .success:
                self.setNotifying(id, svc, ch.uuid, on)
                done(.success(["id": id, "service": svc, "char": ch.uuid, "notifying": on]))
            }
        }
    }

    private func setNotifying(_ id: String, _ svc: String, _ c: String, _ on: Bool) {
        guard var svcs = connected[id] else { return }
        for i in svcs.indices where svcs[i].uuid == svc {
            for j in svcs[i].chars.indices where svcs[i].chars[j].uuid == c { svcs[i].chars[j].notifying = on }
        }
        connected[id] = svcs
        emitState()
    }

    private func allowDevice(_ a: [String: Any], by: String, _ done: @escaping BLEDone) {
        let name = String(((a["name"] as? String) ?? "").trimmingCharacters(in: .whitespaces).prefix(40))
        let id = (a["id"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let pattern = (a["namePattern"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let note = String(((a["note"] as? String) ?? "").prefix(200))
        guard !name.isEmpty, id != nil || pattern != nil else {
            return done(.failure(BLEFail(code: "bad_args", message: "Give name, and id (from a scan) or namePattern.")))
        }
        if let p = pattern, !BLEAllowStore.patternOK(p) {
            return done(.failure(BLEFail(code: "bad_args", message: "namePattern must name the device (3 or more letters besides * and ?).")))
        }
        if let i = id, let r = blocked[i] ?? known[i].flatMap({ BLESafety.blockedReason($0) }) {
            return refuse("allow", by, "blocked", "Refused: looks like a \(r).", done, id: i)
        }
        if let r = BLESafety.blockedReason(name: name, services: []) ?? pattern.flatMap({ BLESafety.blockedReason(name: $0.replacingOccurrences(of: "*", with: ""), services: []) }) {
            return refuse("allow", by, "blocked", "Refused: the name looks like a \(r).", done)
        }
        guard let confirm = confirm else { return done(.failure(BLEFail(code: "failed", message: "No way to ask the owner on this iPhone."))) }
        let title = "Allow agents to write to '\(name)'?"
        let msg = "\(by) asks to send data to this device. Writes can change how it behaves. Allow only test hardware you own."
            + (note.isEmpty ? "" : "\n\nWhy: \(note)")
        record("allow-asked", ["name": name, "id": id ?? "", "namePattern": pattern ?? "", "agent": by])
        var settled = false
        let cancel = after(Self.confirmTimeout + 1) { [weak self] in
            if settled { return }
            settled = true
            self?.record("allow-no-answer", ["name": name])
            done(.failure(BLEFail(code: "no_answer", message: "The owner did not answer on the iPhone; nothing was allowed.")))
        }
        confirm(title, msg) { [weak self] answer in
            guard let self = self, !settled else { return }
            settled = true
            cancel()
            if answer == true {
                let iso = ISO8601DateFormatter().string(from: self.now())
                let e = BLEAllowEntry(name: name, identifier: id, namePattern: pattern, added: iso, note: note, agent: by)
                self.allow.add(e)
                self.record("allow-added", ["name": name, "id": id ?? "", "namePattern": pattern ?? "", "agent": by, "by": BLELabEngine.owner])
                self.emitState()
                done(.success(["allowed": true, "entry": e.dict]))
            } else {
                self.record(answer == false ? "allow-denied" : "allow-no-answer", ["name": name, "by": BLELabEngine.owner])
                done(.failure(answer == false ? BLEFail(code: "denied", message: "The owner said no.")
                                              : BLEFail(code: "no_answer", message: "The owner did not answer on the iPhone (the app must be open in front); nothing was allowed.")))
            }
        }
    }

    // MARK: pending operations

    private func expect(_ key: String, _ timeout: TimeInterval, onTimeout: (() -> Void)? = nil, _ body: @escaping (Result<Any?, BLEOpError>) -> Void) {
        failPending(key, .other("Replaced by a newer request."))
        let cancel = after(timeout) { [weak self] in
            guard let self = self, self.pending[key] != nil else { return }
            onTimeout?()
            self.failPending(key, .other("timeout"))
        }
        pending[key] = (body, cancel)
    }

    private func settle(_ key: String, _ r: Result<Any?, BLEOpError>) -> Bool {
        guard let p = pending.removeValue(forKey: key) else { return false }
        p.cancel()
        p.done(r)
        return true
    }

    private func failPending(_ key: String, _ e: BLEOpError) { _ = settle(key, .failure(e)) }

    private func failAll(for id: String, _ e: BLEOpError) {
        for k in Array(pending.keys) where k.split(separator: ":").dropFirst().first.map(String.init) == id {
            failPending(k, e)
        }
    }

    private func opFail(_ e: BLEOpError, id: String) -> BLEFail {
        switch e {
        case .needsPairing:
            return BLEFail(code: "needs_pairing", message: "'\(nameOf(id) ?? id)' asked to pair. Agents stopped using it; the owner decides about pairing.")
        case .other(let s):
            if s == "timeout" { return BLEFail(code: "timeout", message: "No answer from the device in time.") }
            return BLEFail(code: "failed", message: s)
        }
    }

    /// A device asked for pairing (encryption or authentication): stop, disconnect, tell the owner.
    private func pairingStop(_ id: String, _ why: String) {
        let name = nameOf(id) ?? id
        if pairingStopped[id] == nil {
            pairingStopped[id] = name
            record("pairing", ["id": id, "name": name, "reason": why])
            onEvent?("ble", ["kind": "pairing", "id": id, "name": name,
                             "message": "\(name) asked to pair. Agents stopped using it. If iOS shows a pairing request, tap Cancel unless you meant to pair it."])
        }
        failAll(for: id, .needsPairing(why))
        transport.disconnect(id)
        connectedByAgent.remove(id)
        emitState()
    }

    // MARK: transport delegate

    func transportState(_ state: BLERadio) {
        record("radio", ["state": state.rawValue])
        let waiters = readyWaiters
        readyWaiters.removeAll()
        for w in waiters { w(state) }
        if state != .poweredOn {
            connected.removeAll()
            connectedByAgent.removeAll()
            if let sc = scanning {
                sc.cancel?()
                scanning = nil
                sc.done(.failure(BLEFail(code: "radio", message: "Bluetooth went \(state.rawValue).")))
            }
            for k in Array(pending.keys) { failPending(k, .other("Bluetooth went \(state.rawValue).")) }
        }
        emitState()
        peer?.transportState(state)
    }

    func transportDiscovered(_ adv: BLEAdvert) {
        var a = adv
        if a.name == nil { a.name = known[adv.id]?.name }
        known[adv.id] = a
        if let r = BLESafety.blockedReason(a) { blocked[a.id] = r }
        peer?.transportDiscovered(a)
        guard scanning != nil else { return }
        if var s = scanning!.seen[a.id] {
            s.adv = a
            s.count += 1
            s.minR = min(s.minR, a.rssi)
            s.maxR = max(s.maxR, a.rssi)
            scanning!.seen[a.id] = s
        } else {
            scanning!.seen[a.id] = (a, 1, a.rssi, a.rssi)
            scanning!.order.append(a.id)
            var f: [String: Any] = ["id": a.id, "name": a.displayName, "rssi": a.rssi]
            if let r = blocked[a.id] { f["blocked"] = r }
            else {
                if let m = a.manufacturer { f["manufacturer"] = BLEDecode.hex(m) }
                if !a.services.isEmpty { f["services"] = a.services }
            }
            record("seen", f)
        }
    }

    func transportConnected(_ id: String) {
        record("connected", ["id": id, "name": nameOf(id) ?? ""])
        if peerOwns(id) { return peer?.transportConnected(id) ?? () }
        if !settle("connect:\(id)", .success(nil)) {
            // Not ours (restored, or reconnected by iOS): keep a record so it can be used.
            if connected[id] == nil { transport.discover(id) }
        }
    }

    func transportConnectFailed(_ id: String, _ error: BLEOpError) {
        record("connect-failed", ["id": id, "name": nameOf(id) ?? "", "error": error.text])
        if peerOwns(id) { return peer?.transportConnectFailed(id, error) ?? () }
        if case .needsPairing(let why) = error { return pairingStop(id, why) }
        failPending("connect:\(id)", error)
    }

    func transportDisconnected(_ id: String, _ error: BLEOpError?) {
        connected[id] = nil
        connectedByAgent.remove(id)
        record("disconnected", ["id": id, "name": nameOf(id) ?? "", "error": error?.text ?? ""])
        if peerOwns(id) { peer?.transportDisconnected(id, error) }
        else if case .needsPairing(let why)? = error { pairingStop(id, why) }
        failAll(for: id, .other("The device disconnected."))
        emitState()
    }

    func transportServices(_ id: String, _ services: [BLEService]?, _ error: BLEOpError?) {
        if peerOwns(id) {
            record("services", ["id": id, "name": nameOf(id) ?? "", "services": services?.map { $0.uuid } ?? [], "owner": "button"])
            return peer?.transportServices(id, services, error) ?? ()
        }
        if case .needsPairing(let why)? = error { return pairingStop(id, why) }
        if settle("discover:\(id)", error.map { .failure($0) } ?? .success(services ?? [])) { return }
        // Discovery we did not ask for (restored or reconnected): check and keep it.
        guard let svcs = services else { return }
        if let reason = BLESafety.blockedReason(name: nil, services: svcs.map { $0.uuid }) {
            blocked[id] = reason
            transport.disconnect(id)
            return
        }
        connected[id] = svcs
        emitState()
    }

    func transportValue(_ id: String, service: String, char: String, _ value: Data?, notifying: Bool, _ error: BLEOpError?) {
        let owned = peerOwns(id)
        if owned { peer?.transportValue(id, service: service, char: char, value, notifying: notifying, error) }
        if case .needsPairing(let why)? = error, !owned { return pairingStop(id, why) }
        let key = "read:\(id):\(service):\(char)"
        var f: [String: Any] = ["id": id, "name": nameOf(id) ?? "", "service": service, "char": char]
        if let e = error {
            f["error"] = e.text
            record("read-failed", f)
            failPending(key, e)
            return
        }
        let d = value ?? Data()
        f["hex"] = BLEDecode.hex(d)
        f["decoded"] = BLEDecode.decode(d, char: char)
        let isRead = pending[key] != nil
        record(isRead ? "read" : (notifying ? "notify" : "value"), f)
        _ = settle(key, .success(d))
    }

    func transportWrote(_ id: String, service: String, char: String, _ error: BLEOpError?) {
        if peerOwns(id) { return peer?.transportWrote(id, service: service, char: char, error) ?? () }
        if case .needsPairing(let why)? = error { return pairingStop(id, why) }
        if let e = error { record("write-failed", ["id": id, "char": char, "error": e.text]) }
        _ = settle("write:\(id):\(service):\(char)", error.map { .failure($0) } ?? .success(nil))
    }

    func transportNotifyState(_ id: String, service: String, char: String, on: Bool, _ error: BLEOpError?) {
        let owned = peerOwns(id)
        if owned { peer?.transportNotifyState(id, service: service, char: char, on: on, error) }
        if case .needsPairing(let why)? = error, !owned { return pairingStop(id, why) }
        record(error == nil ? (on ? "subscribed" : "unsubscribed") : "subscribe-failed",
               ["id": id, "name": nameOf(id) ?? "", "service": service, "char": char, "error": error?.text ?? ""])
        _ = settle("notify:\(id):\(service):\(char)", error.map { .failure($0) } ?? .success(nil))
    }

    func transportRestored(_ ids: [(id: String, name: String?, connected: Bool)]) {
        for p in ids {
            if let n = p.name { systemNames[p.id] = n }
            if p.connected && !peerOwns(p.id) { transport.discover(p.id) }
        }
        record("restored", ["devices": ids.map { ["id": $0.id, "name": $0.name ?? "", "connected": $0.connected] }])
        emitState()
        peer?.transportRestored(ids)
    }
}

// MARK: - fake radio (tests, and the simulator with FV_BLE_FAKE=1)

/// A scripted set of devices. Callbacks arrive on the main queue after a short delay, like the radio.
final class FakeTransport: BLETransport {
    struct Device {
        var adv: BLEAdvert
        var services: [BLEService] = []
        var values: [String: Data] = [:]           // char UUID -> value
        var notifies: [String: [Data]] = [:]       // char UUID -> values sent after subscribe
        var pairingFor: Set<String> = []           // chars whose access needs pairing
        var systemConnected = false
        var connectable = true
    }

    weak var delegate: BLETransportDelegate?
    var state: BLERadio = .poweredOn
    var authorization = "allowedAlways"
    private(set) var started = false
    var startState: BLERadio = .poweredOn
    var devices: [String: Device] = [:]
    var delay: TimeInterval = 0.02
    private(set) var connectedIds: Set<String> = []
    private(set) var writes: [(id: String, char: String, data: Data, withResponse: Bool)] = []
    private(set) var scanningNow = false
    private(set) var connectCalls: [String] = []
    private var scanTimer: DispatchSourceTimer?

    init() {}

    private func later(_ body: @escaping () -> Void) { DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: body) }

    func start() {
        guard !started else { return }
        started = true
        state = .unknown
        later { self.state = self.startState; self.delegate?.transportState(self.startState) }
    }

    func scan(services: [String]?, allowDuplicates: Bool) {
        scanningNow = true
        let emit = { [weak self] in
            guard let self = self, self.scanningNow else { return }
            for d in self.devices.values.sorted(by: { $0.adv.id < $1.adv.id }) where !d.systemConnected {
                if let s = services, !s.isEmpty, Set(s).isDisjoint(with: d.adv.services) { continue }
                var a = d.adv
                a.rssi += Int.random(in: -3...3)
                self.delegate?.transportDiscovered(a)
            }
        }
        later(emit)
        if allowDuplicates {
            let t = DispatchSource.makeTimerSource(queue: .main)
            t.schedule(deadline: .now() + 0.1, repeating: 0.1)
            t.setEventHandler(handler: emit)
            t.resume()
            scanTimer = t
        }
    }

    func stopScan() {
        scanningNow = false
        scanTimer?.cancel()
        scanTimer = nil
    }

    func connectedToSystem(services: [String]) -> [(id: String, name: String?)] {
        devices.values.filter { $0.systemConnected }.map { ($0.adv.id, $0.adv.name) }
    }

    func connect(_ id: String) -> Bool {
        guard let d = devices[id] else { return false }
        connectCalls.append(id)
        if d.connectable { later { self.connectedIds.insert(id); self.delegate?.transportConnected(id) } }
        return true
    }

    func disconnect(_ id: String) {
        guard connectedIds.contains(id) else { return }
        connectedIds.remove(id)
        later { self.delegate?.transportDisconnected(id, nil) }
    }

    func discover(_ id: String) {
        let s = devices[id]?.services
        later { self.delegate?.transportServices(id, s, nil) }
    }

    private func svcOf(_ id: String, _ char: String) -> String {
        devices[id]?.services.first { $0.chars.contains { $0.uuid == char } }?.uuid ?? ""
    }

    func read(_ id: String, service: String, char: String) {
        guard let d = devices[id] else { return }
        if d.pairingFor.contains(char) {
            return later { self.delegate?.transportValue(id, service: service, char: char, nil, notifying: false, .needsPairing("Authentication is insufficient.")) }
        }
        let v = d.values[char] ?? Data()
        later { self.delegate?.transportValue(id, service: service, char: char, v, notifying: false, nil) }
    }

    func write(_ id: String, service: String, char: String, data: Data, withResponse: Bool) {
        writes.append((id, char, data, withResponse))
        devices[id]?.values[char] = data
        if withResponse { later { self.delegate?.transportWrote(id, service: service, char: char, nil) } }
    }

    func canSendWithoutResponse(_ id: String) -> Bool { connectedIds.contains(id) }

    func setNotify(_ id: String, service: String, char: String, on: Bool) {
        guard let d = devices[id] else { return }
        if d.pairingFor.contains(char) {
            return later { self.delegate?.transportNotifyState(id, service: service, char: char, on: on, .needsPairing("Encryption is insufficient.")) }
        }
        later {
            self.delegate?.transportNotifyState(id, service: service, char: char, on: on, nil)
            guard on else { return }
            for (i, v) in (d.notifies[char] ?? []).enumerated() {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05 * Double(i + 1)) {
                    if self.connectedIds.contains(id) { self.delegate?.transportValue(id, service: service, char: char, v, notifying: true, nil) }
                }
            }
        }
    }

    /// The scripted bench: a button ring like the owner's, a battery tag, a glucose meter, a lock
    /// (by name), a device that wants pairing, and one connected to the iPhone as HID.
    static func bench() -> FakeTransport {
        let t = FakeTransport()
        func dev(_ id: String, _ name: String, _ rssi: Int, services: [String] = [], mfr: String? = nil) -> BLEAdvert {
            BLEAdvert(id: id, name: name, localName: name, rssi: rssi, manufacturer: mfr.flatMap(BLEDecode.parseHex),
                      services: services, txPower: nil, connectable: true)
        }
        var ring = Device(adv: dev("00000000-0000-0000-0000-00000000A001", "Test Ring", -52, services: ["FFE0"], mfr: "4c000215"))
        ring.services = [
            BLEService(uuid: "180F", chars: [BLEChar(uuid: "2A19", props: ["read", "notify"], descriptors: ["2902"])]),
            BLEService(uuid: "180A", chars: [BLEChar(uuid: "2A29", props: ["read"])]),
            BLEService(uuid: "FFE0", chars: [BLEChar(uuid: "FFE1", props: ["read", "write", "writeWithoutResponse", "notify"], descriptors: ["2902"])]),
        ]
        ring.values = ["2A19": Data([87]), "2A29": Data("TestCo".utf8), "FFE1": Data([0])]
        ring.notifies = ["FFE1": [Data([1]), Data([0]), Data([1]), Data([0])]]
        t.devices[ring.adv.id] = ring
        var glucose = Device(adv: dev("00000000-0000-0000-0000-00000000B002", "Meter 7", -60, services: ["1808"]))
        glucose.services = [BLEService(uuid: "1808", chars: [BLEChar(uuid: "2A18", props: ["notify"])])]
        t.devices[glucose.adv.id] = glucose
        t.devices["00000000-0000-0000-0000-00000000C003"] = Device(adv: dev("00000000-0000-0000-0000-00000000C003", "Front Door Lock", -70))
        var sneaky = Device(adv: dev("00000000-0000-0000-0000-00000000D004", "Plain Tag", -65))
        sneaky.services = [BLEService(uuid: "180D", chars: [BLEChar(uuid: "2A37", props: ["notify"])])]
        t.devices[sneaky.adv.id] = sneaky
        var secure = Device(adv: dev("00000000-0000-0000-0000-00000000E005", "Secure Button", -58))
        secure.services = [BLEService(uuid: "FFF0", chars: [BLEChar(uuid: "FFF1", props: ["read", "notify"])])]
        secure.pairingFor = ["FFF1"]
        t.devices[secure.adv.id] = secure
        var hid = Device(adv: dev("00000000-0000-0000-0000-00000000F006", "Scroll Ring", -40))
        hid.systemConnected = true
        hid.services = [BLEService(uuid: "180F", chars: [BLEChar(uuid: "2A19", props: ["read", "notify"])])]
        hid.values = ["2A19": Data([64])]
        t.devices[hid.adv.id] = hid
        return t
    }
}
