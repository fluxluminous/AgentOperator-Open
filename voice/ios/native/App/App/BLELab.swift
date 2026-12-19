// BLELab.swift: the Bluetooth lab's radio, plugin and confirm dialog. The logic and safety rules
// live in BLELabCore.swift (plain Foundation, unit tested on a Mac with ios/scripts/test-blelab.sh).
//
//  - BLECentral: the app's one owner of CoreBluetooth (one CBCentralManager, created on first
//    use, so the permission prompt comes then and never at app start). Later users of Bluetooth
//    (Push to Talk accessory buttons) go through it too; see voice/docs/IOS.md, "Bluetooth lab".
//  - BLELabPlugin: Capacitor.Plugins.BLELab for the page (voice/web/blelab.js), which relays
//    agents' commands from the bridge and shows the lab screen and the header indicator.
//  - The confirm dialog: "Allow agents to write to 'X'?" Allow / Deny, no default.
//
// Background (bluetooth-central in UIBackgroundModes, restore id below): a connection and its
// notifications go on while the app is in the background, and iOS relaunches the app for them
// after it ended the app itself (not after the owner force-quits it). A scan in the background only
// reports devices advertising a service it asked for, with no duplicates.
//
// FV_BLE_FAKE=1 (simulator selftest) swaps the radio for FakeTransport.bench(); FV_BLE_FAKE=buttons
// for FakeButtonRadio.bench() (talk buttons, ButtonLinkCore.swift).

import Capacitor
import CoreBluetooth
import Foundation
import UIKit

final class BLEDefaults: BLEPrefs {
    private let d = UserDefaults.standard
    func bool(_ key: String) -> Bool { d.bool(forKey: key) }
    func setBool(_ v: Bool, _ key: String) { d.set(v, forKey: key) }
    func data(_ key: String) -> Data? { d.data(forKey: key) }
    func setData(_ v: Data?, _ key: String) { d.set(v, forKey: key) }
}

final class BLELab {
    static let shared = BLELab()
    let engine: BLELabEngine
    let fake: Bool

    private init() {
        let env = ProcessInfo.processInfo.environment["FV_BLE_FAKE"]
        fake = env == "1" || env == "buttons" || env == "omi"
        // "buttons": the scripted talk buttons (a Pryme SMART and an unknown one, ButtonLinkCore.swift);
        // "omi": those and an Omi pendant (FakeButtonRadio.addOmi; its audio from the simulate op).
        let transport: BLETransport
        if env == "buttons" || env == "omi" {
            let r = FakeButtonRadio.bench()
            if env == "omi" { r.addOmi() }
            transport = r
        } else if fake { transport = FakeTransport.bench() } else { transport = BLECentral.shared }
        engine = BLELabEngine(transport: transport, prefs: BLEDefaults())
        engine.confirm = { title, message, reply in BLEConfirm.ask(title, message, reply) }
    }

    /// AppDelegate: iOS relaunched the app for Bluetooth (state restoration). Only then is the
    /// radio created at launch; otherwise it waits for the first use of the lab.
    static func launch(_ options: [UIApplication.LaunchOptionsKey: Any]?) {
        if options?[.bluetoothCentrals] != nil {
            shared.engine.transport.start()
        }
    }
}

// MARK: - the confirm dialog

enum BLEConfirm {
    /// Allow / Deny, both plain buttons (no preferred action, so no default). No answer in 60 s
    /// (or the app not in front) is a no.
    static func ask(_ title: String, _ message: String, _ reply: @escaping (Bool?) -> Void) {
        DispatchQueue.main.async {
            guard UIApplication.shared.applicationState == .active, let top = topController() else { return reply(nil) }
            var answered = false
            let a = UIAlertController(title: title, message: message, preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "Allow", style: .default) { _ in
                if !answered { answered = true; reply(true) }
            })
            a.addAction(UIAlertAction(title: "Deny", style: .default) { _ in
                if !answered { answered = true; reply(false) }
            })
            top.present(a, animated: true)
            DispatchQueue.main.asyncAfter(deadline: .now() + BLELabEngine.confirmTimeout) {
                if answered { return }
                answered = true
                a.dismiss(animated: true)
                reply(nil)
            }
        }
    }

    private static func topController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let win = scenes.flatMap { $0.windows }.first { $0.isKeyWindow } ?? scenes.first?.windows.first
        var c = win?.rootViewController
        while let p = c?.presentedViewController { c = p }
        return c
    }
}

// MARK: - CoreBluetooth

final class BLECentral: NSObject, BLETransport, CBCentralManagerDelegate, CBPeripheralDelegate {
    static let shared = BLECentral()
    static let restoreID = "agentoperator.blecentral"

    weak var delegate: BLETransportDelegate?
    private var central: CBCentralManager?
    private var peripherals: [String: CBPeripheral] = [:]
    private var outstanding: [String: Int] = [:]          // discovery callbacks still to come
    private var restored: [CBPeripheral] = []

    var started: Bool { central != nil }

    var state: BLERadio {
        switch central?.state {
        case .poweredOn?: return .poweredOn
        case .poweredOff?: return .poweredOff
        case .unauthorized?: return .unauthorized
        case .unsupported?: return .unsupported
        case .resetting?: return .resetting
        default: return .unknown
        }
    }

    var authorization: String {
        switch CBManager.authorization {
        case .allowedAlways: return "allowedAlways"
        case .denied: return "denied"
        case .restricted: return "restricted"
        default: return "notDetermined"
        }
    }

    func start() {
        guard central == nil else { return }
        central = CBCentralManager(delegate: self, queue: .main, options: [
            CBCentralManagerOptionRestoreIdentifierKey: Self.restoreID,
            CBCentralManagerOptionShowPowerAlertKey: false,
        ])
    }

    private func uuid(_ s: String) -> CBUUID { CBUUID(string: s) }
    private func key(_ u: CBUUID) -> String { BLEUUID.norm(u.uuidString) }

    func scan(services: [String]?, allowDuplicates: Bool) {
        central?.scanForPeripherals(withServices: services?.map(uuid),
                                    options: [CBCentralManagerScanOptionAllowDuplicatesKey: allowDuplicates])
    }

    func stopScan() { central?.stopScan() }

    func connectedToSystem(services: [String]) -> [(id: String, name: String?)] {
        guard let c = central, c.state == .poweredOn else { return [] }
        return c.retrieveConnectedPeripherals(withServices: services.map(uuid)).map { p in
            peripherals[p.identifier.uuidString] = p
            return (p.identifier.uuidString, p.name)
        }
    }

    func connect(_ id: String) -> Bool {
        guard let c = central else { return false }
        var p = peripherals[id]
        if p == nil, let u = UUID(uuidString: id) { p = c.retrievePeripherals(withIdentifiers: [u]).first }
        guard let per = p else { return false }
        peripherals[id] = per
        per.delegate = self
        c.connect(per, options: nil)
        return true
    }

    func disconnect(_ id: String) {
        if let p = peripherals[id] { central?.cancelPeripheralConnection(p) }
    }

    func discover(_ id: String) {
        guard let p = peripherals[id] else { return delegate?.transportServices(id, nil, .other("unknown device")) ?? () }
        p.delegate = self
        outstanding[id] = 1
        p.discoverServices(nil)
    }

    private func char(_ id: String, _ service: String, _ c: String) -> (CBPeripheral, CBCharacteristic)? {
        guard let p = peripherals[id] else { return nil }
        let s = p.services?.first { key($0.uuid) == service }
        guard let ch = s?.characteristics?.first(where: { key($0.uuid) == c }) else { return nil }
        return (p, ch)
    }

    func read(_ id: String, service: String, char c: String) {
        guard let (p, ch) = char(id, service, c) else {
            return delegate?.transportValue(id, service: service, char: c, nil, notifying: false, .other("characteristic not found")) ?? ()
        }
        p.readValue(for: ch)
    }

    func write(_ id: String, service: String, char c: String, data: Data, withResponse: Bool) {
        guard let (p, ch) = char(id, service, c) else {
            return delegate?.transportWrote(id, service: service, char: c, .other("characteristic not found")) ?? ()
        }
        p.writeValue(data, for: ch, type: withResponse ? .withResponse : .withoutResponse)
    }

    func canSendWithoutResponse(_ id: String) -> Bool { peripherals[id]?.canSendWriteWithoutResponse ?? false }

    func setNotify(_ id: String, service: String, char c: String, on: Bool) {
        guard let (p, ch) = char(id, service, c) else {
            return delegate?.transportNotifyState(id, service: service, char: c, on: on, .other("characteristic not found")) ?? ()
        }
        p.setNotifyValue(on, for: ch)
    }

    /// Encryption or authentication needed (the device wants pairing) vs anything else.
    static func opError(_ e: Error?) -> BLEOpError? {
        guard let e = e as NSError? else { return nil }
        if e.domain == CBATTErrorDomain, [CBATTError.insufficientAuthentication.rawValue, CBATTError.insufficientEncryption.rawValue,
                                          CBATTError.insufficientEncryptionKeySize.rawValue].contains(e.code) {
            return .needsPairing(e.localizedDescription)
        }
        if e.domain == CBErrorDomain, [CBError.peerRemovedPairingInformation.rawValue, CBError.encryptionTimedOut.rawValue].contains(e.code) {
            return .needsPairing(e.localizedDescription)
        }
        return .other(e.localizedDescription)
    }

    // MARK: central delegate

    func centralManagerDidUpdateState(_ c: CBCentralManager) {
        delegate?.transportState(state)
        if c.state == .poweredOn, !restored.isEmpty {
            let list = restored.map { (id: $0.identifier.uuidString, name: $0.name, connected: $0.state == .connected) }
            restored.removeAll()
            delegate?.transportRestored(list)
        }
    }

    func centralManager(_ c: CBCentralManager, willRestoreState dict: [String: Any]) {
        let ps = dict[CBCentralManagerRestoredStatePeripheralsKey] as? [CBPeripheral] ?? []
        for p in ps {
            p.delegate = self
            peripherals[p.identifier.uuidString] = p
        }
        restored = ps
    }

    func centralManager(_ c: CBCentralManager, didDiscover p: CBPeripheral, advertisementData ad: [String: Any], rssi: NSNumber) {
        let id = p.identifier.uuidString
        peripherals[id] = p
        var svcs = (ad[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID] ?? []).map(key)
        svcs += (ad[CBAdvertisementDataOverflowServiceUUIDsKey] as? [CBUUID] ?? []).map(key)
        var sdata: [String: Data] = [:]
        for (u, d) in ad[CBAdvertisementDataServiceDataKey] as? [CBUUID: Data] ?? [:] { sdata[key(u)] = d }
        let adv = BLEAdvert(
            id: id, name: p.name,
            localName: ad[CBAdvertisementDataLocalNameKey] as? String,
            rssi: rssi.intValue,
            manufacturer: ad[CBAdvertisementDataManufacturerDataKey] as? Data,
            services: svcs, serviceData: sdata,
            txPower: (ad[CBAdvertisementDataTxPowerLevelKey] as? NSNumber)?.intValue,
            connectable: (ad[CBAdvertisementDataIsConnectable] as? NSNumber)?.boolValue,
            solicited: (ad[CBAdvertisementDataSolicitedServiceUUIDsKey] as? [CBUUID] ?? []).map(key))
        delegate?.transportDiscovered(adv)
    }

    func centralManager(_ c: CBCentralManager, didConnect p: CBPeripheral) {
        delegate?.transportConnected(p.identifier.uuidString)
    }

    func centralManager(_ c: CBCentralManager, didFailToConnect p: CBPeripheral, error: Error?) {
        delegate?.transportConnectFailed(p.identifier.uuidString, Self.opError(error) ?? .other("failed to connect"))
    }

    func centralManager(_ c: CBCentralManager, didDisconnectPeripheral p: CBPeripheral, error: Error?) {
        outstanding[p.identifier.uuidString] = nil
        delegate?.transportDisconnected(p.identifier.uuidString, Self.opError(error))
    }

    // MARK: peripheral delegate (discovery: services, then characteristics, then descriptors)

    private func step(_ p: CBPeripheral, _ delta: Int) {
        let id = p.identifier.uuidString
        guard let n = outstanding[id] else { return }
        let left = n + delta
        outstanding[id] = left
        if left <= 0 {
            outstanding[id] = nil
            delegate?.transportServices(id, tree(p), nil)
        }
    }

    private func tree(_ p: CBPeripheral) -> [BLEService] {
        (p.services ?? []).map { s in
            BLEService(uuid: key(s.uuid), primary: s.isPrimary, chars: (s.characteristics ?? []).map { ch in
                BLEChar(uuid: key(ch.uuid), props: Self.props(ch.properties),
                        descriptors: (ch.descriptors ?? []).map { key($0.uuid) }, notifying: ch.isNotifying)
            })
        }
    }

    static func props(_ p: CBCharacteristicProperties) -> [String] {
        var out: [String] = []
        if p.contains(.broadcast) { out.append("broadcast") }
        if p.contains(.read) { out.append("read") }
        if p.contains(.write) { out.append("write") }
        if p.contains(.writeWithoutResponse) { out.append("writeWithoutResponse") }
        if p.contains(.notify) { out.append("notify") }
        if p.contains(.indicate) { out.append("indicate") }
        if p.contains(.authenticatedSignedWrites) { out.append("signedWrite") }
        if p.contains(.notifyEncryptionRequired) { out.append("notifyEncrypted") }
        if p.contains(.indicateEncryptionRequired) { out.append("indicateEncrypted") }
        return out
    }

    func peripheral(_ p: CBPeripheral, didDiscoverServices error: Error?) {
        let id = p.identifier.uuidString
        if let e = Self.opError(error) {
            outstanding[id] = nil
            return delegate?.transportServices(id, nil, e) ?? ()
        }
        for s in p.services ?? [] {
            step(p, 1)
            p.discoverCharacteristics(nil, for: s)
        }
        step(p, -1)
    }

    func peripheral(_ p: CBPeripheral, didDiscoverCharacteristicsFor s: CBService, error: Error?) {
        if error == nil {
            for ch in s.characteristics ?? [] {
                step(p, 1)
                p.discoverDescriptors(for: ch)
            }
        }
        step(p, -1)
    }

    func peripheral(_ p: CBPeripheral, didDiscoverDescriptorsFor ch: CBCharacteristic, error: Error?) {
        step(p, -1)
    }

    func peripheral(_ p: CBPeripheral, didUpdateValueFor ch: CBCharacteristic, error: Error?) {
        delegate?.transportValue(p.identifier.uuidString, service: ch.service.map { key($0.uuid) } ?? "", char: key(ch.uuid),
                                 ch.value, notifying: ch.isNotifying, Self.opError(error))
    }

    func peripheral(_ p: CBPeripheral, didWriteValueFor ch: CBCharacteristic, error: Error?) {
        delegate?.transportWrote(p.identifier.uuidString, service: ch.service.map { key($0.uuid) } ?? "", char: key(ch.uuid), Self.opError(error))
    }

    func peripheral(_ p: CBPeripheral, didUpdateNotificationStateFor ch: CBCharacteristic, error: Error?) {
        delegate?.transportNotifyState(p.identifier.uuidString, service: ch.service.map { key($0.uuid) } ?? "", char: key(ch.uuid),
                                       on: ch.isNotifying, Self.opError(error))
    }
}

// MARK: - plugin (Capacitor.Plugins.BLELab)

@objc(BLELabPlugin)
public class BLELabPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "BLELabPlugin"
    public let jsName = "BLELab"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "run", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "log", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setStopped", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeAllow", returnType: CAPPluginReturnPromise),
    ]
    private var engine: BLELabEngine { BLELab.shared.engine }

    override public func load() {
        engine.onEvent = { [weak self] name, data in self?.notifyListeners(name, data: data) }
    }

    /// JS values as plain Foundation values (numbers, strings, arrays, dictionaries).
    private func plain(_ o: JSObject?) -> [String: Any] {
        guard let o = o else { return [:] }
        if let d = try? JSONSerialization.data(withJSONObject: o), let v = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { return v }
        return o
    }

    @objc func status(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            var s = self.engine.status()
            s["fake"] = BLELab.shared.fake
            call.resolve(s)
        }
    }

    /// {op, args, agent, source}: one command. Resolves {ok: true, data} or {ok: false, code, message}.
    @objc func run(_ call: CAPPluginCall) {
        let op = call.getString("op") ?? ""
        let args = plain(call.getObject("args"))
        let agent = call.getString("agent") ?? ""
        let source = call.getString("source") ?? "agent"
        // A store copy: agents cannot drive the lab (StoreRulesPure.swift); the lab screen's own scan still works.
        guard StoreRules.bleLabAllows(op: op, source: source, store: ShellSettings.storeBuild) else {
            return call.resolve(["ok": false, "code": "store", "message": StoreRules.bleLabRefusal])
        }
        DispatchQueue.main.async {
            self.engine.run(op: op, args: args, agent: agent, source: source) { r in
                switch r {
                case .success(let d): call.resolve(["ok": true, "data": d])
                case .failure(let f): call.resolve(["ok": false, "code": f.code, "message": f.message])
                }
            }
        }
    }

    @objc func log(_ call: CAPPluginCall) {
        let since = call.getInt("since") ?? 0
        let limit = call.getInt("limit") ?? 500
        DispatchQueue.main.async {
            call.resolve(["entries": self.engine.log.since(since, limit: limit), "seq": self.engine.log.seq])
        }
    }

    @objc func setStopped(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? true
        DispatchQueue.main.async {
            self.engine.setStopped(on)
            call.resolve(self.engine.status())
        }
    }

    @objc func removeAllow(_ call: CAPPluginCall) {
        let key = call.getString("key") ?? ""
        DispatchQueue.main.async { call.resolve(["removed": self.engine.removeAllow(key)]) }
    }
}
