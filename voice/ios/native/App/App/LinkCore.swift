// LinkCore.swift: the moving parts of the link, with no UIKit in them (so the same file runs
// in a command-line test on a Mac against the real sidecar: ios/scripts/test-link.sh).
//
//   LinkProxy    listens on 127.0.0.1:<port> inside the app. The web view loads the page
//                from it. Each accepted connection is checked (LinkGate) and then carried to
//                the Mac by the route LinkRouter picks.
//   LinkRouter   Tailscale (a TLS connection to the bridge URL) or the link, by mode:
//                Automatic uses Tailscale while it answers and the link otherwise.
//   LinkEngine   one long-lived iroh connection to the paired Mac; each request is one
//                bidirectional stream. Reconnects with backoff; reports direct or relayed.
//   LinkService  ties them together and publishes one LinkStatus.
//
// Nothing here prints or stores a key, the pairing code or the proxy token.

import Foundation
import Network
#if canImport(IrohLib)
import IrohLib
#endif

struct LinkError: Error, LocalizedError {
    let text: String
    init(_ text: String) { self.text = text }
    var errorDescription: String? { text }
}

/// True exactly once, from any thread.
final class LinkOnce: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    func take() -> Bool { lock.lock(); defer { lock.unlock() }; if done { return false }; done = true; return true }
}

/// Fires once with the first value from any thread; every waiter gets that value.
final class LinkLatch: @unchecked Sendable {
    private let lock = NSLock()
    private var value: String?
    private var waiters: [CheckedContinuation<String, Never>] = []
    func fire(_ v: String) {
        lock.lock()
        guard value == nil else { lock.unlock(); return }
        value = v
        let w = waiters
        waiters = []
        lock.unlock()
        for c in w { c.resume(returning: v) }
    }
    func wait() async -> String {
        await withCheckedContinuation { (c: CheckedContinuation<String, Never>) in
            lock.lock()
            if let v = value { lock.unlock(); c.resume(returning: v) } else { waiters.append(c); lock.unlock() }
        }
    }
}

/// Race an operation against a clock. The iroh calls cannot be cancelled from Swift, so a
/// late result is handed to `late` (to close it) instead of being waited for.
func linkTimeout<T: Sendable>(_ seconds: TimeInterval, _ what: String,
                              late: (@Sendable (T) -> Void)? = nil,
                              _ op: @escaping @Sendable () async throws -> T) async throws -> T {
    let once = LinkOnce()
    return try await withCheckedThrowingContinuation { (c: CheckedContinuation<T, Error>) in
        Task.detached {
            do {
                let v = try await op()
                if once.take() { c.resume(returning: v) } else { late?(v) }
            } catch {
                if once.take() { c.resume(throwing: error) }
            }
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + seconds) {
            if once.take() { c.resume(throwing: LinkError("\(what) timed out")) }
        }
    }
}

// MARK: byte pipes

/// One side of a carried connection.
protocol LinkPipe: AnyObject, Sendable {
    func write(_ d: Data) async throws
    /// The next bytes; empty when the other side has finished.
    func read() async throws -> Data
    /// The local client has gone away cleanly: deliver what was sent, expect no more.
    func ended() async
    /// Drop both directions now.
    func abort()
}

/// A TCP (or TLS) connection: the web view's side, and the Tailscale route.
final class LinkSocket: LinkPipe, @unchecked Sendable {
    let conn: NWConnection
    init(_ conn: NWConnection) { self.conn = conn }

    /// Start and wait until connected.
    func open(queue: DispatchQueue, timeout: TimeInterval) async throws {
        let c = conn
        do {
            _ = try await linkTimeout(timeout, "connect") {
                try await withCheckedThrowingContinuation { (k: CheckedContinuation<Bool, Error>) in
                    let once = LinkOnce()
                    c.stateUpdateHandler = { st in
                        switch st {
                        case .ready: if once.take() { k.resume(returning: true) }
                        case .failed(let e), .waiting(let e): if once.take() { k.resume(throwing: e) } // waiting: no route, or the name did not resolve
                        case .cancelled: if once.take() { k.resume(throwing: LinkError("cancelled")) }
                        default: break
                        }
                    }
                    c.start(queue: queue)
                }
            }
        } catch {
            c.stateUpdateHandler = nil
            c.forceCancel()
            throw error
        }
        conn.stateUpdateHandler = nil
    }

    func write(_ d: Data) async throws {
        try await withCheckedThrowingContinuation { (k: CheckedContinuation<Void, Error>) in
            conn.send(content: d, completion: .contentProcessed { e in
                if let e { k.resume(throwing: e) } else { k.resume() }
            })
        }
    }

    func read() async throws -> Data {
        try await withCheckedThrowingContinuation { (k: CheckedContinuation<Data, Error>) in
            conn.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { data, _, complete, error in
                if let data, !data.isEmpty { k.resume(returning: data) }
                else if let error { k.resume(throwing: error) }
                else if complete { k.resume(returning: Data()) }
                else { k.resume(returning: Data()) }
            }
        }
    }

    /// Send our end-of-data and close once it is out.
    func finish() async {
        await withCheckedContinuation { (k: CheckedContinuation<Void, Never>) in
            conn.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in k.resume() })
        }
        conn.cancel()
    }

    // As an upstream (Tailscale): a server treats a half-closed client as gone, which is
    // what it is. cancel() still delivers what was already sent.
    func ended() async { conn.cancel() }
    func abort() { conn.forceCancel() }
}

/// One iroh stream to the Mac.
final class LinkStream: LinkPipe, @unchecked Sendable {
    private let send: SendStream
    private let recv: RecvStream
    init(_ bi: BiStream) { send = bi.send(); recv = bi.recv() }

    func write(_ d: Data) async throws { try await send.writeAll(buf: d) }
    func read() async throws -> Data { try await recv.read(sizeLimit: 64 * 1024) }
    func ended() async { try? await send.finish() }
    func abort() {
        let (s, r) = (send, recv)
        Task.detached { try? await s.reset(errorCode: 0); try? await r.stop(errorCode: 0) }
    }
}

// MARK: the iroh connection

private final class LinkPathWatcher: PathChangeCallback, @unchecked Sendable {
    let onPaths: @Sendable ([PathSnapshot]) -> Void
    init(_ f: @escaping @Sendable ([PathSnapshot]) -> Void) { onPaths = f }
    func onChange(paths: [PathSnapshot]) async throws { onPaths(paths) }
}

actor LinkEngine {
    let mac: LinkMac
    private let key: Data
    private let onState: @Sendable (LinkState) -> Void
    private let onPath: @Sendable (String?) -> Void   // the selected direct path's IP (LinkLAN.pathIP)
    private let log: @Sendable (String) -> Void
    private var endpoint: Endpoint?
    private var conn: Connection?
    private var watch: WatchHandle?
    private var keeper: Task<Void, Never>?
    private var nap: Task<Void, Never>?
    private var backoff = LinkBackoff()
    private var renew = false   // bind a new endpoint before the next connect
    private var misses = 0      // connects that failed in a row
    private var stopped = false
    private var latch: LinkLatch?           // fires when the current connection is over
    private var connSeq: UInt64 = 0         // which connection the watchdog is counting
    private var watchdog = LinkWatchdog()
    private(set) var state: LinkState = .connecting

    init(mac: LinkMac, key: Data, log: @escaping @Sendable (String) -> Void,
         onPath: @escaping @Sendable (String?) -> Void = { _ in },
         onState: @escaping @Sendable (LinkState) -> Void) {
        self.mac = mac
        self.key = key
        self.log = log
        self.onPath = onPath
        self.onState = onState
    }

    static func bind(key: Data, relay: String?, relayCustom: Bool) async throws -> Endpoint {
        // Follow the Mac: its own relay means that relay only and no n0 service; otherwise
        // n0's public relays and address lookup.
        if relayCustom, let relay {
            return try await Endpoint.bind(options: EndpointOptions(preset: presetMinimal(), secretKey: key, alpns: [],
                                                                    relayMode: try RelayMode.customFromUrls(urls: [relay])))
        }
        return try await Endpoint.bind(options: EndpointOptions(preset: presetN0(), secretKey: key, alpns: []))
    }

    static func address(id: String, relay: String?) throws -> EndpointAddr {
        EndpointAddr(id: try EndpointId.fromString(s: id), relayUrl: relay, addresses: [])
    }

    /// A bind that finishes after its timeout: close it, so no endpoint with this key lingers.
    static let lateEndpoint: @Sendable (Endpoint) -> Void = { ep in Task.detached { try? await ep.close() } }

    /// Close an endpoint and wait (bounded) for it, so a new one with the same key does not
    /// start while the old one still holds the key. On timeout, log and go on.
    static func close(_ ep: Endpoint, log: (@Sendable (String) -> Void)? = nil) async {
        do { _ = try await linkTimeout(LinkTimeouts.endpointClose, "endpoint close") { try await ep.close() } }
        catch { log?("link: the old endpoint did not close (\(String(error.localizedDescription.prefix(80)))); going on") }
    }

    /// Stop a path watcher, bounded.
    static func stopWatch(_ w: WatchHandle, log: @escaping @Sendable (String) -> Void) async {
        do { _ = try await linkTimeout(LinkTimeouts.watchStop, "watch stop") { await w.stop() } }
        catch { log("link: the path watcher did not stop in \(Int(LinkTimeouts.watchStop)) s; going on") }
    }

    /// Present the one-time code to the Mac. Returns the Mac to remember.
    static func pair(_ p: LinkPairPayload, key: Data, deviceName: String) async throws -> LinkMac {
        let ep: Endpoint
        do { ep = try await linkTimeout(LinkTimeouts.start, "start", late: lateEndpoint) { try await bind(key: key, relay: p.relay, relayCustom: p.relayCustom) } }
        catch { throw LinkError("Could not start the connection.") }
        // The caller binds the link with this same key right after: wait for this one to close.
        let result: Result<LinkMac, Error>
        do { result = .success(try await pair(on: ep, p, deviceName: deviceName)) } catch { result = .failure(error) }
        await close(ep)
        return try result.get()
    }

    private static func pair(on ep: Endpoint, _ p: LinkPairPayload, deviceName: String) async throws -> LinkMac {
        let conn: Connection
        do {
            let addr = try address(id: p.id, relay: p.relay)
            conn = try await linkTimeout(LinkTimeouts.connect, "connect", late: { (c: Connection) in try? c.close(errorCode: 0, reason: Data()) }) {
                try await ep.connect(addr: addr, alpn: LinkWire.alpnPair)
            }
        } catch {
            throw LinkError("Could not reach the Mac. Check that it is awake and online, and that the code is still on its screen.")
        }
        defer { try? conn.close(errorCode: 0, reason: Data("done".utf8)) }
        let answer: Data
        do {
            let request = p.request(deviceName: deviceName)
            answer = try await linkTimeout(LinkTimeouts.pair, "pair") {
                let bi = try await conn.openBi()
                try await bi.send().writeAll(buf: request)
                try await bi.send().finish()
                return try await bi.recv().readToEnd(sizeLimit: 4096)
            }
        } catch {
            throw LinkError("The Mac did not accept the code. Ask for a new one at the Mac.")
        }
        switch LinkPairAnswer.parse(answer) {
        case .paired(let name):
            return LinkMac(id: p.id, relay: p.relay, relayCustom: p.relayCustom, name: name ?? p.name, pairedAt: Date().timeIntervalSince1970)
        case .refused(let why):
            throw LinkError(why)
        }
    }

    func start() {
        guard keeper == nil, !stopped else { return }
        keeper = Task { [weak self] in await self?.keep() }
    }

    func stop() async {
        stopped = true
        keeper?.cancel()
        nap?.cancel()
        if let w = watch { watch = nil; await LinkEngine.stopWatch(w, log: log) }
        try? conn?.close(errorCode: 0, reason: Data("bye".utf8))
        conn = nil
        latch?.fire("stopped")
        // LinkService.set(mac:) awaits this before the next engine binds the same key.
        if let ep = endpoint { endpoint = nil; await LinkEngine.close(ep, log: log) }
    }

    /// Reconnect now instead of waiting out the backoff (the app came to the front).
    /// `fresh`: the app was suspended, so the old connection may be dead without knowing it.
    func kick(fresh: Bool) {
        if fresh {
            // iOS may have taken the sockets of a frozen app: start from a new endpoint.
            log("link: reconnecting after a pause")
            renew = true
            if let c = conn { drop(c, "resume") }
        }
        backoff.reset()
        nap?.cancel()
    }

    /// Close a connection from this side and renew the endpoint. If iroh never reports the
    /// close, the connection counts as over after the grace time anyway.
    private func drop(_ c: Connection, _ why: String) {
        renew = true
        try? c.close(errorCode: 0, reason: Data(why.utf8))
        guard conn === c, let l = latch else { return }
        DispatchQueue.global().asyncAfter(deadline: .now() + LinkTimeouts.closeGrace) { l.fire("closed by this iPhone (\(why))") }
    }

    private func set(_ s: LinkState) {
        guard s != state else { return }
        state = s
        onState(s)
    }

    private func paths(_ list: [PathSnapshot], of c: Connection) {
        guard conn === c, c.closeReason() == nil else { return }
        onPath(list.first(where: { $0.isSelected }).flatMap {
            LinkLAN.pathIP(selected: true, isIp: $0.isIp, isRelay: $0.isRelay, remoteAddr: $0.remoteAddr)
        })
        set(LinkState.from(paths: list.map { (selected: $0.isSelected, relay: $0.isRelay, rttMs: $0.rttMs) }))
    }

    private func keep() async {
        while !stopped && !Task.isCancelled {
            var refused = false
            do {
                if LinkTimeouts.renewEndpoint(asked: renew, misses: misses), let old = endpoint {
                    misses = 0
                    endpoint = nil
                    // Same key next: wait for the old endpoint to let go of it (bounded).
                    await LinkEngine.close(old, log: log)
                }
                renew = false
                if stopped { break }
                if endpoint == nil {
                    let (k, m) = (key, mac)
                    let ep = try await linkTimeout(LinkTimeouts.start, "start", late: LinkEngine.lateEndpoint) {
                        try await LinkEngine.bind(key: k, relay: m.relay, relayCustom: m.relayCustom)
                    }
                    if stopped { await LinkEngine.close(ep, log: log); break }
                    endpoint = ep
                }
                guard let ep = endpoint else { continue }
                if !state.connected { set(.connecting) }
                let addr = try LinkEngine.address(id: mac.id, relay: mac.relay)
                let t0 = Date()
                let c = try await linkTimeout(LinkTimeouts.connect, "connect", late: { (c: Connection) in try? c.close(errorCode: 0, reason: Data()) }) {
                    try await ep.connect(addr: addr, alpn: LinkWire.alpnLink)
                }
                if stopped { try? c.close(errorCode: 0, reason: Data("bye".utf8)); break }
                // The connection is over at the first of: iroh's closed(), a closeReason() seen by
                // the poll, or the grace time after this side closed it (drop). closed() alone
                // can wait forever.
                let over = LinkLatch()
                latch = over
                conn = c
                connSeq += 1
                watchdog.connected(connSeq)
                misses = 0
                log("link: connected to \(mac.shortID) in \(Int(Date().timeIntervalSince(t0) * 1000)) ms")
                paths(c.paths(), of: c)
                if !state.connected { set(.connecting) }
                watch = c.watchPaths(callback: LinkPathWatcher { [weak self] list in
                    Task { await self?.paths(list, of: c) }
                })
                Task.detached { over.fire(await c.closed()) }
                let poll = Task.detached {
                    while !Task.isCancelled {
                        try? await Task.sleep(nanoseconds: UInt64(LinkTimeouts.closedPoll * 1_000_000_000))
                        if let r = c.closeReason() { over.fire(r); return }
                    }
                }
                let t1 = Date()
                let reason = await over.wait()
                poll.cancel()
                if latch === over { latch = nil }
                if let w = watch { watch = nil; await LinkEngine.stopWatch(w, log: log) }
                if conn === c { conn = nil }
                refused = LinkState.isRefusal(reason)
                // A connection that held for a while was a good one: start the backoff over.
                if Date().timeIntervalSince(t1) > 10 { backoff.reset() }
                log("link: closed (\(refused ? "the Mac refused this device" : String(reason.prefix(80))))")
                set(refused ? .refused : .down)
            } catch {
                log("link: cannot connect (\(String(error.localizedDescription.prefix(80))))")
                misses += 1
                set(.down)
            }
            if stopped { break }
            let wait = backoff.next(refused: refused)
            let t = Task<Void, Never> { try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000)) }
            nap = t
            await t.value
            nap = nil
        }
    }

    /// A new stream to the bridge, waiting up to `wait` for the connection to come up.
    func stream(wait: TimeInterval) async throws -> LinkStream {
        let deadline = Date().addingTimeInterval(wait)
        while true {
            if let c = conn, c.closeReason() == nil {
                let id = connSeq
                do {
                    let bi = try await linkTimeout(LinkTimeouts.open, "open", late: { (b: BiStream) in LinkStream(b).abort() }) { try await c.openBi() }
                    let s = LinkStream(bi)
                    do { _ = try await linkTimeout(LinkTimeouts.header, "header") { try await s.write(LinkWire.streamHeader) } }
                    catch { s.abort(); throw error }
                    watchdog.opened(id)
                    return s
                } catch {
                    if watchdog.failed(id, connOpen: c.closeReason() == nil) {
                        log("link: watchdog: \(LinkWatchdog.limit) stream opens failed on a live connection; renewing the endpoint")
                        drop(c, "watchdog")
                    }
                    throw error
                }
            }
            if state == .refused { throw LinkError("the Mac no longer knows this iPhone") }
            if stopped || Date() >= deadline { throw LinkError("the link is not connected") }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
    }
}

// MARK: route choice

actor LinkRouter {
    private var mode: LinkMode
    private let target: LinkTarget?
    private var engine: LinkEngine?
    private let queue = DispatchQueue(label: "ao.link.tailscale")
    private let log: @Sendable (String) -> Void
    private let onChange: @Sendable () -> Void
    private(set) var tailscaleUp: Bool?
    private(set) var lastRoute: LinkRoute?
    private var probe: Task<Void, Never>?
    private var firstProbe: Task<Void, Never>?

    init(mode: LinkMode, target: LinkTarget?, engine: LinkEngine?, log: @escaping @Sendable (String) -> Void, onChange: @escaping @Sendable () -> Void) {
        self.mode = mode
        self.target = target
        self.engine = engine
        self.log = log
        self.onChange = onChange
    }

    func set(mode: LinkMode) { self.mode = mode; lastRoute = nil; startProbing(); onChange() }
    func set(engine: LinkEngine?) { self.engine = engine; lastRoute = nil; onChange() }
    func currentEngine() -> LinkEngine? { engine }

    private func tailscale(timeout: TimeInterval) async throws -> LinkSocket {
        guard let t = target, let port = NWEndpoint.Port(rawValue: t.port) else { throw LinkError("no Tailscale address") }
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        let params: NWParameters
        if t.tls {
            let tls = NWProtocolTLS.Options()
            // HTTP/1.1 only: the bytes are carried as they are, one connection each.
            sec_protocol_options_add_tls_application_protocol(tls.securityProtocolOptions, "http/1.1")
            params = NWParameters(tls: tls, tcp: tcp)
        } else {
            params = NWParameters(tls: nil, tcp: tcp)
        }
        let s = LinkSocket(NWConnection(host: NWEndpoint.Host(t.host), port: port, using: params))
        try await s.open(queue: queue, timeout: timeout)
        return s
    }

    private func setTailscale(_ up: Bool) {
        guard tailscaleUp != up else { return }
        tailscaleUp = up
        log("link: Tailscale \(up ? "answers" : "does not answer")")
        onChange()
        startProbing()
    }

    /// Check Tailscale now (launch, a network change, the app coming to the front).
    func checkTailscale() {
        guard target != nil, mode != .link, firstProbe == nil else { return }
        firstProbe = Task {
            let ok = (try? await self.tailscale(timeout: LinkPolicy.tailscaleConnectTimeout)).map { $0.abort(); return true } ?? false
            self.setTailscale(ok)
            self.firstProbe = nil
        }
    }

    /// While Tailscale is down in Automatic, look for it again every 20 s in the background,
    /// so no request has to wait to find out.
    private func startProbing() {
        let need = mode == .auto && tailscaleUp == false && target != nil
        if !need { probe?.cancel(); probe = nil; return }
        guard probe == nil else { return }
        probe = Task {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(LinkPolicy.tailscaleRetry * 1_000_000_000))
                if Task.isCancelled { return }
                if let s = try? await self.tailscale(timeout: LinkPolicy.tailscaleConnectTimeout) {
                    s.abort()
                    self.probe = nil
                    self.setTailscale(true)
                    return
                }
            }
        }
    }

    private func used(_ r: LinkRoute) {
        guard lastRoute != r else { return }
        lastRoute = r
        onChange()
    }

    /// Open the upstream for one accepted connection: the first route that connects.
    func open() async -> (LinkPipe, LinkRoute)? {
        if mode == .auto, tailscaleUp == nil, let p = firstProbe { await p.value } // launch: know before choosing
        let order = LinkPolicy.order(mode: mode, paired: engine != nil, tailscaleSet: target != nil, tailscaleUp: tailscaleUp)
        for (i, route) in order.enumerated() {
            let last = i == order.count - 1
            switch route {
            case .tailscale:
                if let s = try? await tailscale(timeout: LinkPolicy.tailscaleConnectTimeout) {
                    setTailscale(true)
                    used(.tailscale)
                    return (s, .tailscale)
                }
                setTailscale(false)
            case .link:
                // With another route still to try, do not wait long for a link that is down.
                if let e = engine, let s = try? await e.stream(wait: last ? LinkPolicy.linkWait : 1.5) {
                    used(.link)
                    return (s, .link)
                }
            }
        }
        if let r = order.first { used(r) } // show the route that is failing, not a stale one
        return nil
    }
}

// MARK: the local listener

final class LinkProxy: @unchecked Sendable {
    let port: UInt16
    private let token: String
    private let router: LinkRouter
    /// A store copy's bundled page (LinkBundle): files from here, only /api/ to the Mac. nil: his copy, all to the Mac.
    private let bundle: URL?
    private let log: @Sendable (String) -> Void
    private var listener: NWListener?
    private let lock = NSLock()
    private let queue = DispatchQueue(label: "ao.link.proxy", attributes: .concurrent)

    init(port: UInt16, token: String, router: LinkRouter, bundle: URL? = nil, log: @escaping @Sendable (String) -> Void) {
        self.port = port
        self.token = token
        self.router = router
        self.bundle = bundle
        self.log = log
    }

    /// Start listening on 127.0.0.1 and wait (up to 2 s) until the port is open, so the web
    /// view's first request cannot arrive too early.
    func start() -> Bool {
        let ready = DispatchSemaphore(value: 0)
        let ok = LinkOnce()
        guard let l = listen(onReady: { if ok.take() { ready.signal() } }) else { return false }
        if ready.wait(timeout: .now() + 2) == .timedOut {
            _ = ok.take()
            l.cancel()
            return false
        }
        lock.lock(); listener = l; lock.unlock()
        return true
    }

    private func listen(onReady: @escaping @Sendable () -> Void) -> NWListener? {
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        let params = NWParameters(tls: nil, tcp: tcp)
        params.allowLocalEndpointReuse = true
        // Not acceptLocalOnly: in the iOS 26.3 simulator it made the listener reset every
        // loopback connection before the handler ran (the page showed "The network connection
        // was lost"). Binding to 127.0.0.1 already keeps the port on this device.
        guard let p = NWEndpoint.Port(rawValue: port) else { return nil }
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: p)
        guard let l = try? NWListener(using: params) else { return nil }
        l.stateUpdateHandler = { [weak self, weak l] st in
            switch st {
            case .ready: onReady()
            case .failed:
                // iOS can take a listening socket away from a frozen app: open it again.
                guard let self, let l else { return }
                self.lock.lock(); let current = self.listener === l; self.lock.unlock()
                if current { self.log("link: the local port closed; opening it again"); self.restart() }
            default: break
            }
        }
        l.newConnectionHandler = { [weak self] c in
            guard let self else { return c.cancel() }
            let s = LinkSocket(c)
            c.start(queue: self.queue)
            Task.detached { await self.serve(s) }
        }
        l.start(queue: queue)
        return l
    }

    /// Close the port and open it again (after the app was frozen, or the listener failed).
    /// Connections already accepted are not touched.
    func restart() {
        lock.lock()
        let old = listener
        listener = nil
        lock.unlock()
        guard old != nil else { return } // never started, or stopped
        old?.cancel()
        queue.asyncAfter(deadline: .now() + 0.05) { [weak self] in
            guard let self, let l = self.listen(onReady: {}) else { return }
            self.lock.lock(); self.listener = l; self.lock.unlock()
        }
    }

    func stop() {
        lock.lock()
        let old = listener
        listener = nil
        lock.unlock()
        old?.cancel()
    }

    private func serve(_ local: LinkSocket) async {
        // 1. The first request head, and the gate. Nothing is sent to the Mac before it passes.
        let first: (Data, Int)
        do {
            first = try await linkTimeout(15, "request") {
                var b = Data()
                while true {
                    if let e = LinkGate.headEnd(b) { return (b, e) }
                    if b.count > LinkGate.maxHead { return (b, -1) }
                    let d = try await local.read()
                    if d.isEmpty { return (b, -1) }
                    b.append(d)
                }
            }
        } catch { return local.abort() }
        guard first.1 > 0 else { return local.abort() }
        switch LinkGate.check(head: first.0.prefix(first.1), port: port, token: token) {
        case .allow: break
        case .retryPage:
            try? await local.write(LinkGate.retryPage)
            return await local.finish()
        case .refuse(let status, let why):
            log("link: refused a local connection (\(why))")
            try? await local.write(LinkGate.refusal(status, why))
            return await local.finish()
        }
        // 1b. A store copy: the page's files come from the app itself, never from the Mac.
        var sent = first.0
        if let bundle {
            let line = LinkBundle.requestLine(first.0.prefix(first.1))
            switch LinkBundle.route(line?.target ?? "", accept: LinkBundle.header(first.0.prefix(first.1), "accept")) {
            case .mac:
                sent = LinkBundle.closing(first.0, end: first.1)
            case .file(let rel):
                let method = line?.method ?? ""
                let body = method == "GET" || method == "HEAD"
                    ? (try? Data(contentsOf: bundle.appendingPathComponent(rel), options: .mappedIfSafe)) : nil
                let answer = body.map { LinkBundle.fileResponse($0, name: rel, rangeHeader: LinkBundle.header(first.0.prefix(first.1), "range"), head: method == "HEAD") }
                try? await local.write(answer ?? LinkBundle.notFound)
                return await local.finish()
            case .notFound:
                try? await local.write(LinkBundle.notFound)
                return await local.finish()
            }
        }
        // 2. The route.
        let down = LinkGate.isPageLoad(first.0.prefix(first.1)) ? LinkGate.downPage : LinkGate.refusal(502, "cannot reach the Mac")
        guard let (up, route) = await router.open() else {
            try? await local.write(down)
            return await local.finish()
        }
        // 3. Bytes both ways until one side is done.
        do { try await up.write(sent) } catch {
            up.abort()
            if route == .tailscale { await router.checkTailscale() }
            try? await local.write(down)
            return await local.finish()
        }
        let upload = Task.detached {
            do {
                while true {
                    let d = try await local.read()
                    if d.isEmpty { return await up.ended() } // the client closed: nothing more to carry
                    try await up.write(d)
                }
            } catch { up.abort() }
        }
        var answered = false
        do {
            while true {
                let d = try await up.read()
                if d.isEmpty { break }
                answered = true
                try await local.write(d)
            }
            await local.finish()
        } catch {
            // The Mac side broke, or the client stopped reading: drop both, so neither waits.
            up.abort()
            if answered { local.abort() } else {
                // Nothing came back at all (the Mac refused this phone, or the route died):
                // say so instead of cutting the connection.
                try? await local.write(down)
                await local.finish()
            }
        }
        upload.cancel()
    }
}

// MARK: the whole thing

/// Proxy, router and engine as one unit, with one status. The shell (LinkShell.swift) adds
/// the Keychain, the settings and the screens.
final class LinkService: @unchecked Sendable {
    struct Config {
        var port: UInt16 = LinkWire.proxyPort
        var token: String
        var mode: LinkMode
        var mac: LinkMac?
        var key: Data?
        var tailscale: LinkTarget?
        /// A store copy's bundled page (LinkBundle); nil in his copy.
        var bundle: URL? = nil
    }

    private let lock = NSLock()
    private var current = LinkStatus()
    private let log: @Sendable (String) -> Void
    private let onStatus: @Sendable (LinkStatus) -> Void
    private var router: LinkRouter!
    private var proxy: LinkProxy!
    private var key: Data?
    private let monitor = NWPathMonitor()

    var status: LinkStatus { lock.lock(); defer { lock.unlock() }; return current }
    var port: UInt16 { proxy.port }

    init(_ c: Config, log: @escaping @Sendable (String) -> Void, onStatus: @escaping @Sendable (LinkStatus) -> Void) {
        self.log = log
        self.onStatus = onStatus
        self.key = c.key
        current = LinkStatus(enabled: true, mode: c.mode, mac: c.mac?.name, link: c.mac == nil ? .off : .connecting, route: nil, tailscaleUp: nil)
        let engine = makeEngine(c.mac)
        router = LinkRouter(mode: c.mode, target: c.tailscale, engine: engine, log: log) { [weak self] in self?.refresh() }
        proxy = LinkProxy(port: c.port, token: c.token, router: router, bundle: c.bundle, log: log)
        if let engine { Task { await engine.start() } }
    }

    private func makeEngine(_ mac: LinkMac?) -> LinkEngine? {
        lock.lock()
        let key = self.key
        lock.unlock()
        guard let mac, let key else { return nil }
        return LinkEngine(mac: mac, key: key, log: log,
                          onPath: { [weak self] ip in self?.update { $0.pathIP = ip } },
                          onState: { [weak self] st in self?.update { $0.link = st } })
    }

    /// This phone's own Wi-Fi address "ip/prefix" (en0, IPv4), or nil. getifaddrs: no permission.
    static func wifiAddress() -> String? {
        var head: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&head) == 0, let first = head else { return nil }
        defer { freeifaddrs(head) }
        func text(_ sa: UnsafeMutablePointer<sockaddr>) -> String? {
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            guard getnameinfo(sa, socklen_t(sa.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 else { return nil }
            return String(cString: host)
        }
        for p in sequence(first: first, next: { $0.pointee.ifa_next }) {
            let i = p.pointee
            guard String(cString: i.ifa_name) == "en0", let a = i.ifa_addr, a.pointee.sa_family == UInt8(AF_INET),
                  let m = i.ifa_netmask, let ip = text(a), let mask = text(m) else { continue }
            return LinkLAN.cidr(ip: ip, netmask: mask)
        }
        return nil
    }

    private func refreshWifi() {
        let w = Self.wifiAddress()
        update { $0.wifi = w }
    }

    private func update(_ f: (inout LinkStatus) -> Void) {
        lock.lock()
        var s = current
        f(&s)
        let changed = s != current
        current = s
        lock.unlock()
        if changed { onStatus(s) }
    }

    private func refresh() {
        Task {
            let (route, up) = (await router.lastRoute, await router.tailscaleUp)
            update { $0.route = route; $0.tailscaleUp = up }
        }
    }

    /// Open the local port. False when it is taken (then the shell stays on its plain URL).
    func start() -> Bool {
        guard proxy.start() else { return false }
        refreshWifi()
        Task { await router.checkTailscale() }
        var first = true
        monitor.pathUpdateHandler = { [weak self] _ in
            if first { first = false; return }
            self?.networkChanged()
        }
        monitor.start(queue: DispatchQueue.global(qos: .utility))
        return true
    }

    func stop() {
        monitor.cancel()
        proxy.stop()
        Task { await router.currentEngine()?.stop() }
    }

    private func networkChanged() {
        refreshWifi()
        Task {
            await router.checkTailscale()
            await router.currentEngine()?.kick(fresh: false)
        }
    }

    /// The app came to the front. `suspended`: it was frozen in between.
    func foreground(suspended: Bool) {
        if suspended { proxy.restart() }
        refreshWifi()
        Task {
            await router.checkTailscale()
            await router.currentEngine()?.kick(fresh: suspended)
        }
    }

    func set(mode: LinkMode) {
        update { $0.mode = mode; $0.route = nil }
        Task { await router.set(mode: mode); await router.checkTailscale() }
    }

    /// After pairing or removing: connect to this Mac (or to none). `key`: the phone's key
    /// (it may not have existed when the service started).
    func set(mac: LinkMac?, key: Data?) {
        lock.lock()
        if let key { self.key = key }
        lock.unlock()
        update { $0.mac = mac?.name; $0.link = mac == nil ? .off : .connecting; $0.route = nil }
        Task {
            await router.currentEngine()?.stop()
            let e = makeEngine(mac)
            await router.set(engine: e)
            await e?.start()
        }
    }
}
