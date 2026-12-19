// LinkShell.swift: the link in the app. "Connect without Tailscale", off by default; a copy
// with no Mac address starts at "Connect to your Mac" and uses the link only.
//
// With the switch off nothing here runs and the app loads the bridge URL as before.
// With it on, the app starts a small proxy on 127.0.0.1 (LinkCore.swift) and loads the page
// from it. The proxy reaches the Mac over Tailscale or over the link (an encrypted iroh
// connection to the `ao-link` sidecar, voice/link), by the route chosen on the screen:
// Automatic, Tailscale only, Link only. One page address for both routes, so the page's
// settings, drafts, outbox and device id stay in one place; they are carried over once when
// the switch is flipped (LinkCarry).
//
//  - LinkStore: the switch, the route, the paired Macs (UserDefaults; nothing secret) and
//    the two secrets (Keychain, this device only): the phone's key and the proxy token.
//    Neither is ever printed or logged.
//  - LinkRuntime: starts the service at launch, gives the shell its page URL, sets the
//    token cookie, tells the page the state (fvnative {type: "link"}), pairs and removes.
//  - LinkPlugin: Capacitor.Plugins.Link for the page (status, open, pair, ...).
//  - LinkScreen: the SwiftUI screen (switch, route, paired Macs, scan or paste a code).
//
// Hooks elsewhere, one line each: AppDelegate (launch), FleetVoiceViewController
// (instanceDescriptor, capacitorDidLoad), NativeEventLog.ensureBaseURL, SceneDelegate (the
// agentoperator:// pairing link).

import AVFoundation
import Capacitor
import Security
import SwiftUI
import UIKit
import WebKit
import IrohLib

// MARK: storage

enum LinkStore {
    private static let d = UserDefaults.standard
    private static let service = "com.example.agentoperator.link"

    static var enabled: Bool {
        get { d.bool(forKey: "link_enabled") }
        set { d.set(newValue, forKey: "link_enabled") }
    }

    static var mode: LinkMode {
        get { LinkMode(rawValue: d.string(forKey: "link_mode") ?? "") ?? .auto }
        set { d.set(newValue.rawValue, forKey: "link_mode") }
    }

    static var macs: [LinkMac] {
        get { LinkMac.decodeList(d.data(forKey: "link_macs")) }
        set { d.set(LinkMac.encodeList(newValue), forKey: "link_macs") }
    }

    private static func read(_ account: String) -> Data? {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                kSecAttrAccount as String: account, kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
        var out: CFTypeRef?
        return SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess ? out as? Data : nil
    }

    private static func write(_ account: String, _ data: Data) -> Bool {
        let base: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
        SecItemDelete(base as CFDictionary)
        var add = base
        add[kSecValueData as String] = data
        // Readable after the first unlock (the app can be woken in the background), never
        // copied to another device or a backup.
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
    }

    /// The phone's own key (32 bytes). Made on first use; its public half is the identity
    /// the Mac pairs with.
    static func deviceKey(create: Bool) -> Data? {
        if let k = read("device-key"), k.count == 32 { return k }
        guard create else { return nil }
        let k = SecretKey.generate().toBytes()
        return write("device-key", k) ? k : nil
    }

    /// The secret the web view and the app's own requests show to the local proxy.
    static func proxyToken() -> String? {
        if let t = read("proxy-token").flatMap({ String(data: $0, encoding: .utf8) }), t.count >= 32 { return t }
        var b = [UInt8](repeating: 0, count: 24)
        guard SecRandomCopyBytes(kSecRandomDefault, b.count, &b) == errSecSuccess else { return nil }
        let t = b.map { String(format: "%02x", $0) }.joined()
        return write("proxy-token", Data(t.utf8)) ? t : nil
    }
}

// MARK: runtime

final class LinkRuntime: NSObject, WKScriptMessageHandler {
    static let shared = LinkRuntime()

    private(set) var service: LinkService?
    private var token: String?
    private weak var webView: WKWebView?
    private weak var host: UIViewController?
    private var lastAlive = Date()
    private var heartbeat: Timer?
    private var startProblem: String?
    private var observing = false
    private var connectScriptAdded = false
    /// No address and no Mac yet: "Connect to your Mac" shows once the page's view appears.
    private var needsConnect = false
    let model = LinkModel()

    /// The page address while the switch is on: the local proxy. nil: the shell's own URL.
    /// Same path and query as the bridge URL (a `?mock=1` test URL stays a mock page).
    var pageURL: String? { service.map { "http://127.0.0.1:\($0.port)" + Self.pathAndQuery(Self.tailscaleURL ?? "") } }

    static func pathAndQuery(_ url: String) -> String {
        guard let c = URLComponents(string: url) else { return "" }
        var out = c.percentEncodedPath == "/" ? "" : c.percentEncodedPath
        if let q = c.percentEncodedQuery, !q.isEmpty { out = (out.isEmpty ? "/" : out) + "?" + q }
        return out
    }

    /// The bridge URL the shell would load with the switch off: the Tailscale route. nil: this
    /// build has no address, so the link is the only route (LinkStart).
    static var tailscaleURL: String? { ShellSettings.configuredURL }
    static var hasAddress: Bool { tailscaleURL != nil }

    /// A store copy's own page (www/app, put in by build.sh with AO_STORE_BUILD=1; Capacitor copies
    /// www to public/): the proxy serves it and sends only data to the Mac (LinkBundle). nil in his
    /// copy. A store copy never falls back to the Mac's page, even if the folder were missing.
    static var bundledPage: URL? {
        guard ShellSettings.storeBuild else { return nil }
        return (Bundle.main.resourceURL ?? Bundle.main.bundleURL).appendingPathComponent("public/app")
    }

    private static var carryFile: URL {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("link-carry.json")
    }

    /// AppDelegate, before the web view exists. With an address: does nothing while the switch is
    /// off. No address: the link always runs once a Mac is connected; before that, the first screen.
    func launch() {
        UserDefaults.standard.register(defaults: ["link_enabled": false, "link_mode": LinkMode.auto.rawValue])
        model.reload()
        switch LinkStart.decide(hasAddress: Self.hasAddress, macs: LinkStore.macs.count) {
        case .asBuilt:
            guard LinkStore.enabled else { return }
        case .link:
            LinkStore.enabled = true
            LinkStore.mode = .link
            model.reload()
        case .connect:
            needsConnect = true
            return
        }
        if !startService(), !Self.hasAddress { needsConnect = true } // show why, on the first screen
    }

    /// Start the proxy and the link (once). False when it could not start.
    @discardableResult func startService() -> Bool {
        if service != nil { return true }
        guard let token = LinkStore.proxyToken() else { startProblem = "Could not read the Keychain."; return false }
        let mac = LinkStore.macs.first
        let svc = LinkService(.init(token: token, mode: LinkStore.mode, mac: mac,
                                    key: LinkStore.deviceKey(create: false),
                                    tailscale: Self.tailscaleURL.flatMap(LinkTarget.parse),
                                    bundle: Self.bundledPage),
                              log: { [weak self] line in
                                  CAPLog.print("AgentOperator: \(line)")
                                  DispatchQueue.main.async { self?.linkLog(line) }
                              },
                              onStatus: { [weak self] st in DispatchQueue.main.async { self?.publish(st) } })
        guard svc.start() else {
            // Port taken (another copy of the app?): stay on the plain URL rather than break.
            startProblem = Self.hasAddress ? "Could not start (port \(LinkWire.proxyPort) is in use). Using Tailscale." : LinkPlain.cannotStart
            CAPLog.print("AgentOperator: link proxy could not listen; loading the bridge URL directly")
            return false
        }
        self.token = token
        service = svc
        setCookie(token)
        publish(svc.status)
        guard !observing else { return true }
        observing = true
        let nc = NotificationCenter.default
        nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self else { return }
            // A gap in the heartbeat means iOS froze the app: the old connection may be dead.
            let frozen = Date().timeIntervalSince(self.lastAlive) > 20
            self.lastAlive = Date()
            self.service?.foreground(suspended: frozen)
            self.flushLinkLog()
        }
        heartbeat = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in self?.lastAlive = Date() }
        return true
    }

    /// FleetVoiceViewController.viewDidAppear: no address and no Mac yet, so show "Connect to your Mac".
    func viewDidAppear() {
        guard needsConnect else { return }
        openScreen(scan: true)
    }

    /// No address: the first Mac was just connected. Start the link and load the page from the
    /// proxy in place, with no app restart.
    private func connectInPlace() {
        LinkStore.enabled = true
        LinkStore.mode = .link
        if service == nil {
            guard startService() else { model.message = LinkPlain.cannotStart; model.reload(); return }
        } else {
            service?.set(mode: .link)
        }
        needsConnect = false
        let base = "http://127.0.0.1:\(LinkWire.proxyPort)/"
        if !connectScriptAdded, let ucc = webView?.configuration.userContentController {
            // Runs after the shell's own scripts, so these win on every later load.
            connectScriptAdded = true
            ucc.addUserScript(WKUserScript(source: """
            window.FV_BRIDGE_URL = "\(base)"; if (window.fvNative) window.fvNative.link = {enabled: true, port: \(LinkWire.proxyPort)};
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        NativeEventLog.shared.baseURL = URL(string: base)
        model.reload()
        guard let token, let page = pageURL.flatMap({ URL(string: $0) }) else { return }
        setCookie(token) { [weak self] in
            guard let self else { return }
            self.webView?.load(URLRequest(url: page))
            self.host?.presentedViewController?.dismiss(animated: true)
            self.model.reload()
        }
    }

    // MARK: link lines for the client log
    // The page's own buffered report (clog, then /api/clientlog, kept across failures and page
    // hides) carries them to logs/client.log. Not NativeEventLog: with the link on, its base URL
    // is this proxy, so it fails exactly when the link is down. Lines are scrubbed (LinkLogScrub)
    // and held here until the page takes them, so launch-time lines and lines from a frozen page
    // are not lost.

    private var logBuf = LinkLogBuffer()
    private var logSending = false
    private var logTimer: Timer?

    /// Main thread. One engine, router or proxy line.
    private func linkLog(_ line: String) {
        guard logBuf.add(line, at: Date().timeIntervalSince1970 * 1000) else { return }
        flushLinkLog()
    }

    /// Main thread. Hand the oldest lines to window.__aoLinkLog (app.js); keep them until it says true.
    private func flushLinkLog() {
        guard !logSending, let wv = webView, let b = logBuf.batch() else { return armLogTimer() }
        logSending = true
        wv.evaluateJavaScript("typeof window.__aoLinkLog === 'function' ? window.__aoLinkLog(\(b.json)) : false") { [weak self] r, _ in
            guard let self else { return }
            self.logSending = false
            if (r as? Bool) == true {
                self.logBuf.ack(b)
                if !self.logBuf.isEmpty { return self.flushLinkLog() }
            }
            self.armLogTimer()
        }
    }

    /// Retry every 5 s while lines are waiting; no timer otherwise.
    private func armLogTimer() {
        if logBuf.isEmpty { logTimer?.invalidate(); logTimer = nil; return }
        guard logTimer == nil else { return }
        logTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in self?.flushLinkLog() }
    }

    /// The token as a cookie for the web view (page, fetch, WebSocket) and for the app's own
    /// URLSession requests. HttpOnly: page scripts never see it.
    private func setCookie(_ token: String, done: (() -> Void)? = nil) {
        let props: [HTTPCookiePropertyKey: Any] = [
            .name: LinkWire.cookieName, .value: token, .domain: "127.0.0.1", .path: "/",
            .expires: Date().addingTimeInterval(10 * 365 * 86400),
            // Lax, not Strict: the bundled "cannot reach" page (another origin) sends the web
            // view back here, and that load must carry the cookie too. No other app or browser
            // has this cookie at all.
            HTTPCookiePropertyKey("HttpOnly"): "TRUE", .sameSitePolicy: "Lax",
        ]
        guard let c = HTTPCookie(properties: props) else { done?(); return }
        HTTPCookieStorage.shared.setCookie(c)
        WKWebsiteDataStore.default().httpCookieStore.setCookie(c) { done?() }
    }

    /// FleetVoiceViewController.capacitorDidLoad: the plugin, and the page's scripts.
    func attach(_ vc: CAPBridgeViewController) {
        host = vc
        webView = vc.webView
        vc.bridge?.registerPluginInstance(LinkPlugin())
        guard let ucc = vc.webView?.configuration.userContentController else { return }
        ucc.add(self, name: "fvlink")
        let on = service != nil
        let info: [String: Any] = ["enabled": on, "port": on ? Int(LinkWire.proxyPort) : 0]
        let infoJSON = (try? JSONSerialization.data(withJSONObject: info)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
        var js = "if (window.fvNative) { window.fvNative.link = \(infoJSON);"
        if on, !ShellSettings.storeBuild, let otaBase = LinkOTA.base(Self.tailscaleURL) {
            // App updates install from an https address the system itself fetches: always the
            // Tailscale URL, never the local proxy (voice/web/native-update.js). None: no updates.
            let ota = (try? JSONSerialization.data(withJSONObject: [otaBase])).flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"
            js += " window.fvNative.otaBase = \(ota)[0];"
        }
        js += " }"
        ucc.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        // The page's settings row and state line (voice/web/link.js); a 404 on an older bridge is ignored.
        ucc.addUserScript(WKUserScript(source: """
        if (document.getElementById("settingsSheet") || document.getElementById("transcript")) {
          import(new URL("link.js", document.baseURI).href).catch(() => {});
        }
        """, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        // Web storage carried over from the other address, once (LinkCarry).
        let current = LinkCarry.origin(of: vc.bridge?.config.serverURL.absoluteString ?? "")
        let last = UserDefaults.standard.string(forKey: "link_last_origin")
        if let current { UserDefaults.standard.set(current, forKey: "link_last_origin") }
        if let d = try? Data(contentsOf: Self.carryFile), let j = try? JSONSerialization.jsonObject(with: d) as? [String: String],
           let items = j["items"], let to = j["to"], let stamp = j["stamp"], to == current {
            ucc.addUserScript(WKUserScript(source: LinkCarry.applyScript(items: items, to: to, stamp: stamp), injectionTime: .atDocumentStart, forMainFrameOnly: true))
        } else if let last, let current, last != current, [last, current].contains("http://127.0.0.1:\(LinkWire.proxyPort)") {
            // The switch was flipped in the iOS Settings app, so nothing was read beforehand:
            // read the old address now, write it into the page and load the page once more.
            LinkStorageReader.read(origin: last) { [weak self] items in
                guard let self, let items else { return }
                let stamp = String(Int(Date().timeIntervalSince1970))
                Self.saveCarry(items: items, to: current, stamp: stamp)
                DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
                    self.webView?.evaluateJavaScript("""
                    (() => { const before = localStorage.getItem("ao.link.carried");
                    \(LinkCarry.applyScript(items: items, to: current, stamp: stamp))
                    if (localStorage.getItem("ao.link.carried") === \(stamp) + "" && before !== \(stamp) + "") location.reload(); })()
                    """)
                }
            }
        }
    }

    private static func saveCarry(items: String, to: String, stamp: String) {
        let j = ["items": items, "to": to, "stamp": stamp]
        try? JSONSerialization.data(withJSONObject: j).write(to: carryFile, options: .completeFileProtectionUntilFirstUserAuthentication)
    }

    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], body["op"] as? String == "carried" else { return }
        try? FileManager.default.removeItem(at: Self.carryFile)
    }

    var status: LinkStatus {
        if var s = service?.status { s.address = Self.hasAddress; return s }
        var s = LinkStatus()
        s.mode = LinkStore.mode
        s.mac = LinkStore.macs.first?.name
        s.address = Self.hasAddress
        return s
    }

    private func publish(_ st: LinkStatus) {
        var st = st
        st.address = Self.hasAddress
        model.status = st
        AudioSessionGuard.shared.emit?("link", st.json)
    }

    // MARK: actions (main thread)

    func set(mode: LinkMode) {
        guard Self.hasAddress else { return model.reload() } // the link is the only route: never cut it
        LinkStore.mode = mode
        service?.set(mode: mode)
        model.reload()
    }

    /// Pair with the Mac whose code this is. Calls back on the main thread with nil (paired)
    /// or one sentence saying what went wrong.
    func pair(code: String, done: @escaping (String?) -> Void) {
        let payload: LinkPairPayload
        switch LinkPairPayload.parse(code, now: UInt64(Date().timeIntervalSince1970)) {
        case .success(let p): payload = p
        case .failure(let e): return done(e.text)
        }
        guard let key = LinkStore.deviceKey(create: true) else { return done("Could not store this iPhone's key in the Keychain.") }
        let name = UIDevice.current.name
        Task {
            do {
                let mac = try await LinkEngine.pair(payload, key: key, deviceName: name)
                await MainActor.run {
                    LinkStore.macs = LinkMac.adding(mac, to: LinkStore.macs)
                    self.service?.set(mac: mac, key: key)
                    self.model.reload()
                    CAPLog.print("AgentOperator: link paired with \(mac.shortID)")
                    done(nil)
                    if !Self.hasAddress { self.connectInPlace() }
                }
            } catch {
                let text = (error as? LinkError)?.text ?? "Pairing did not work. Try a new code."
                await MainActor.run { done(text) }
            }
        }
    }

    /// Forget a Mac on this phone. (The Mac keeps this phone's key until `ao-link revoke`.)
    func remove(id: String) {
        let wasFirst = LinkStore.macs.first?.id == id
        LinkStore.macs = LinkStore.macs.filter { $0.id != id }
        if wasFirst { service?.set(mac: LinkStore.macs.first, key: LinkStore.deviceKey(create: false)) }
        model.reload()
    }

    /// Use this Mac (move it to the front).
    func use(id: String) {
        guard let m = LinkStore.macs.first(where: { $0.id == id }), LinkStore.macs.first?.id != id else { return }
        LinkStore.macs = LinkMac.adding(m, to: LinkStore.macs)
        service?.set(mac: m, key: LinkStore.deviceKey(create: false))
        model.reload()
    }

    /// Flip the switch. It takes effect the next time the app starts (the page address
    /// changes); before that, the page's web storage is read so it can be carried over.
    func setEnabled(_ on: Bool, done: @escaping () -> Void) {
        guard Self.hasAddress, on != LinkStore.enabled else { return done() } // no address: always on
        let from = LinkCarry.origin(of: pageURL ?? Self.tailscaleURL ?? "")
        let to = LinkCarry.origin(of: on ? "http://127.0.0.1:\(LinkWire.proxyPort)" : Self.tailscaleURL ?? "")
        if on, let t = LinkStore.proxyToken() { setCookie(t) } // in place well before the first load
        let finish: (String?) -> Void = { items in
            if let items, let to, from != to {
                Self.saveCarry(items: items, to: to, stamp: String(Int(Date().timeIntervalSince1970)))
            }
            LinkStore.enabled = on
            self.model.reload()
            done()
        }
        guard let from else { return finish(nil) }
        // The live page, if it is at the old address; otherwise an empty page at that address.
        if let wv = webView, LinkCarry.origin(of: wv.url?.absoluteString ?? "") == from {
            wv.callAsyncJavaScript(LinkCarry.dumpScript, arguments: [:], in: nil, in: .page) { r in finish((try? r.get()) as? String) }
        } else {
            LinkStorageReader.read(origin: from, done: finish)
        }
    }

    /// fresh: "Connect to your Mac" (full screen, no Cancel until a Mac is connected); else the
    /// Connection screen. No address and no Mac: always the first one.
    func openScreen(scan fresh: Bool = false) {
        guard let host, host.presentedViewController == nil else { return }
        model.reload()
        if !Self.hasAddress { model.message = startProblem; model.failed = false }
        let vc: UIViewController
        if fresh || (!Self.hasAddress && LinkStore.macs.isEmpty) {
            let w = UIHostingController(rootView: LinkWelcome(model: model, canCancel: Self.hasAddress || !LinkStore.macs.isEmpty))
            w.modalPresentationStyle = .fullScreen
            w.isModalInPresentation = true
            vc = w
        } else {
            vc = UIHostingController(rootView: LinkScreen(model: model))
        }
        host.present(vc, animated: true)
    }

    /// agentoperator://pair?... from the system camera or a link: open the screen and pair.
    func open(url: URL) {
        guard url.absoluteString.hasPrefix(LinkWire.scheme) else { return }
        openScreen(scan: !Self.hasAddress)
        model.pair(url.absoluteString)
    }
}

/// Reads the web storage of an address without loading anything from it: an empty page
/// whose base is that address, in the app's own web data store.
final class LinkStorageReader: NSObject, WKNavigationDelegate {
    private static var live: [LinkStorageReader] = []
    private let web = WKWebView(frame: .zero)
    private var done: ((String?) -> Void)?

    static func read(origin: String, done: @escaping (String?) -> Void) {
        guard let base = URL(string: origin + "/") else { return done(nil) }
        let r = LinkStorageReader()
        r.done = done
        live.append(r)
        r.web.navigationDelegate = r
        r.web.loadHTMLString("<!doctype html><title>storage</title>", baseURL: base)
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) { r.finish(nil) }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.callAsyncJavaScript(LinkCarry.dumpScript, arguments: [:], in: nil, in: .page) { [weak self] r in self?.finish((try? r.get()) as? String) }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { finish(nil) }

    private func finish(_ items: String?) {
        guard let d = done else { return }
        done = nil
        Self.live.removeAll { $0 === self }
        d(items)
    }
}

// MARK: the page's side

/// Capacitor.Plugins.Link: the page's settings row opens the screen; the self-test drives
/// the rest.
@objc(LinkPlugin)
public class LinkPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "LinkPlugin"
    public let jsName = "Link"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pair", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setEnabled", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setMode", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remove", returnType: CAPPluginReturnPromise),
    ]

    private func full() -> [String: Any] {
        var d = LinkRuntime.shared.status.json
        d["switch"] = LinkStore.enabled // the stored switch; "enabled" is what this launch runs
        d["macs"] = LinkStore.macs.map { ["id": $0.id, "name": $0.name] }
        return d
    }

    @objc func status(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(self.full()) }
    }

    @objc func open(_ call: CAPPluginCall) {
        let fresh = call.getBool("scan") ?? false // the down page's "Scan a new code"
        DispatchQueue.main.async { LinkRuntime.shared.openScreen(scan: fresh); call.resolve() }
    }

    /// Capacitor opens any address outside the app's own in Safari. The local proxy is this
    /// app's page (no address: loaded in place after the first connect), so it stays here.
    override public func shouldOverrideLoad(_ navigationAction: WKNavigationAction) -> NSNumber? {
        guard let u = navigationAction.request.url, u.scheme == "http", u.host == "127.0.0.1",
              u.port == Int(LinkWire.proxyPort) else { return nil }
        return NSNumber(value: false) // allow, inside the app
    }

    @objc func pair(_ call: CAPPluginCall) {
        guard let code = call.getString("code") else { return call.reject("code missing") }
        DispatchQueue.main.async {
            LinkRuntime.shared.pair(code: code) { problem in
                if let problem { call.reject(problem) } else { call.resolve(self.full()) }
            }
        }
    }

    @objc func setEnabled(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false
        DispatchQueue.main.async { LinkRuntime.shared.setEnabled(on) { call.resolve(self.full()) } }
    }

    @objc func setMode(_ call: CAPPluginCall) {
        guard let m = call.getString("mode").flatMap(LinkMode.init(rawValue:)) else { return call.reject("mode: auto, tailscale or link") }
        DispatchQueue.main.async { LinkRuntime.shared.set(mode: m); call.resolve(self.full()) }
    }

    @objc func remove(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else { return call.reject("id missing") }
        DispatchQueue.main.async { LinkRuntime.shared.remove(id: id); call.resolve(self.full()) }
    }
}

// MARK: the screen

final class LinkModel: ObservableObject {
    @Published var enabled = false
    @Published var mode: LinkMode = .auto
    @Published var macs: [LinkMac] = []
    @Published var status = LinkStatus()
    @Published var message: String?
    @Published var busy = false
    @Published var code = ""
    @Published var failed = false

    func reload() {
        enabled = LinkStore.enabled
        mode = LinkStore.mode
        macs = LinkStore.macs
        status = LinkRuntime.shared.status
    }

    func pair(_ text: String) {
        guard !busy else { return }
        busy = true
        failed = false
        message = LinkPlain.connecting
        LinkRuntime.shared.pair(code: text) { [weak self] problem in
            guard let self else { return }
            self.busy = false
            self.code = ""
            self.failed = problem != nil
            // No address: one plain sentence for every failure (the details are technical).
            if let problem { self.message = LinkRuntime.hasAddress ? problem : LinkPlain.badCode }
            else { self.message = LinkPlain.connected(LinkStore.macs.first?.name) + "." }
        }
    }
}

struct LinkScreen: View {
    @ObservedObject var model: LinkModel
    @Environment(\.dismiss) private var dismiss
    @State private var scanning = false
    @State private var confirm: Bool?

    /// What this launch is running differs from the stored switch until the app restarts.
    private var pending: Bool { model.enabled != LinkRuntime.shared.status.enabled }

    var body: some View {
        NavigationStack {
            Form {
                if !LinkRuntime.hasAddress {
                    // No address: the link is the only route, so no switch and no route choice.
                    Section { Text(model.status.line) }
                } else {
                Section {
                    Toggle("Connect without Tailscale", isOn: Binding(get: { model.enabled }, set: { confirm = $0 }))
                    if pending {
                        Text(model.enabled ? "On the next time the app starts." : "Off the next time the app starts.")
                    } else if model.enabled {
                        Text(model.status.line)
                    }
                } footer: {
                    Text("Reach your Mac from anywhere, with no Tailscale on this iPhone. Pair once at the Mac. Everything is encrypted between this iPhone and the Mac.")
                }
                if model.enabled {
                    Section {
                        Picker("Route", selection: Binding(get: { model.mode }, set: { LinkRuntime.shared.set(mode: $0) })) {
                            ForEach(LinkMode.allCases, id: \.self) { Text($0.title).tag($0) }
                        }
                        .pickerStyle(.inline)
                        .labelsHidden()
                    } header: {
                        Text("Route")
                    } footer: {
                        Text("Automatic uses Tailscale when it answers and the link when it does not.")
                    }
                }
                }
                Section {
                    ForEach(model.macs, id: \.id) { mac in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(mac.name)
                                Text(mac.id == model.macs.first?.id ? "\(mac.shortID) · in use" : mac.shortID)
                                    .font(.footnote).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if mac.id != model.macs.first?.id {
                                Button("Use") { LinkRuntime.shared.use(id: mac.id) }.buttonStyle(.borderless)
                            }
                            Button("Remove", role: .destructive) { LinkRuntime.shared.remove(id: mac.id) }.buttonStyle(.borderless)
                        }
                    }
                    Button(LinkPlain.scan) { scanning = true }.disabled(model.busy)
                    HStack {
                        TextField(LinkPlain.pasteField, text: $model.code)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                        Button(LinkPlain.connect) { model.pair(model.code) }
                            .disabled(model.busy || model.code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            .buttonStyle(.borderless)
                    }
                    if let m = model.message { Text(m) }
                } header: {
                    Text(model.macs.isEmpty ? "Add a Mac" : "Your Macs")
                } footer: {
                    Text("On your Mac, open Agent Operator and choose Connect your iPhone. The code works once, for 5 minutes.")
                }
            }
            .navigationTitle("Connection")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .textSelection(.enabled) // all text in the UI is selectable
        .sheet(isPresented: $scanning) {
            LinkScanSheet { text in
                scanning = false
                if let text { model.pair(text) }
            }
        }
        .alert(confirm == true ? "Turn on?" : "Turn off?", isPresented: Binding(get: { confirm != nil }, set: { if !$0 { confirm = nil } })) {
            Button("Close the app") {
                let on = confirm ?? false
                LinkRuntime.shared.setEnabled(on) {
                    // The page address changes, so the app has to start again.
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { exit(0) }
                }
            }
            Button("Cancel", role: .cancel) { confirm = nil }
        } message: {
            Text("The app closes now. Open it again to finish.")
        }
    }
}

/// "Connect to your Mac": the first screen of a copy with no Mac address, and the down page's
/// "Scan a new code". Full screen; Cancel only once a Mac is connected (else nothing to go back to).
struct LinkWelcome: View {
    @ObservedObject var model: LinkModel
    let canCancel: Bool
    @Environment(\.dismiss) private var dismiss
    @State private var scanning = false
    @State private var pasting = false

    private var codeEmpty: Bool { model.code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 20) {
                    Text(LinkPlain.title).font(.largeTitle.bold()).multilineTextAlignment(.center)
                    Text(LinkPlain.howTo).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    if model.busy {
                        ProgressView(LinkPlain.connecting).padding(.top, 12)
                    } else {
                        Button { scanning = true } label: { Text(LinkPlain.scan).frame(maxWidth: .infinity) }
                            .buttonStyle(.borderedProminent).controlSize(.large)
                        if pasting {
                            TextField(LinkPlain.pasteField, text: $model.code)
                                .textFieldStyle(.roundedBorder)
                                .textInputAutocapitalization(.never).autocorrectionDisabled()
                            Button { model.pair(model.code) } label: { Text(LinkPlain.connect).frame(maxWidth: .infinity) }
                                .buttonStyle(.bordered).controlSize(.large).disabled(codeEmpty)
                        } else {
                            Button { pasting = true } label: { Text(LinkPlain.paste).frame(maxWidth: .infinity) }
                                .buttonStyle(.bordered).controlSize(.large)
                        }
                    }
                    if let m = model.message, !model.busy {
                        Text(m).foregroundStyle(model.failed ? Color.red : Color.secondary).multilineTextAlignment(.center)
                    }
                }
                .padding(24)
                .padding(.top, 40)
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if canCancel { Button("Cancel") { dismiss() } }
                }
            }
        }
        .textSelection(.enabled) // all text in the UI is selectable
        .sheet(isPresented: $scanning) {
            LinkScanSheet { text in
                scanning = false
                if let text { model.pair(text) }
            }
        }
    }
}

/// The camera, asked for only here (after he taps Scan).
struct LinkScanSheet: View {
    let done: (String?) -> Void
    @State private var access: AVAuthorizationStatus = AVCaptureDevice.authorizationStatus(for: .video)

    var body: some View {
        NavigationStack {
            Group {
                if AVCaptureDevice.default(for: .video) == nil {
                    Text("No camera here. Paste the code instead.").padding()
                } else if access == .authorized {
                    LinkScanner(found: { done($0) }).ignoresSafeArea(edges: .bottom)
                } else if access == .notDetermined {
                    ProgressView().onAppear {
                        AVCaptureDevice.requestAccess(for: .video) { ok in DispatchQueue.main.async { access = ok ? .authorized : .denied } }
                    }
                } else {
                    Text("The camera is off for Agent Operator. Turn it on in Settings, or paste the code instead.").padding()
                }
            }
            .navigationTitle("Scan the code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { done(nil) } } }
        }
        .textSelection(.enabled)
    }
}

struct LinkScanner: UIViewControllerRepresentable {
    let found: (String) -> Void

    func makeUIViewController(context: Context) -> LinkScannerController {
        let c = LinkScannerController()
        c.found = found
        return c
    }

    func updateUIViewController(_ c: LinkScannerController, context: Context) {}
}

final class LinkScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var found: ((String) -> Void)?
    private let session = AVCaptureSession()
    private var preview: AVCaptureVideoPreviewLayer?
    private var reported = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        guard let cam = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: cam), session.canAddInput(input) else { return }
        session.addInput(input)
        let out = AVCaptureMetadataOutput()
        guard session.canAddOutput(out) else { return }
        session.addOutput(out)
        out.setMetadataObjectsDelegate(self, queue: .main)
        if out.availableMetadataObjectTypes.contains(.qr) { out.metadataObjectTypes = [.qr] }
        let p = AVCaptureVideoPreviewLayer(session: session)
        p.videoGravity = .resizeAspectFill
        view.layer.addSublayer(p)
        preview = p
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame = view.bounds
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        let s = session
        DispatchQueue.global(qos: .userInitiated).async { if !s.isRunning { s.startRunning() } }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        let s = session
        DispatchQueue.global(qos: .userInitiated).async { if s.isRunning { s.stopRunning() } }
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard !reported, let text = (objects.first as? AVMetadataMachineReadableCodeObject)?.stringValue,
              text.hasPrefix(LinkWire.scheme) else { return }
        reported = true
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        found?(text)
    }
}
