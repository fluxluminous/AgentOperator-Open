// linktest: plays the iPhone on a Mac with the app's own link code (LinkPure.swift and
// LinkCore.swift plus iroh's Swift binding), against the real sidecar. Built and run by
// ios/scripts/test-link.sh. Same commands as voice/link's ao-link-client:
//
//   linktest pair --payload-file F [--name NAME]
//   linktest proxy --listen PORT [--mode auto|tailscale|link] [--tailscale URL]
//   linktest id
//
// State in $AO_LINK_CLIENT_HOME (0700): secret.key (0600), mac.json. The proxy's token comes
// from $AO_LINK_TOKEN. Status changes are printed to stderr as "status: ...".
import Foundation

setvbuf(stderr, nil, _IOLBF, 0)
let args = Array(CommandLine.arguments.dropFirst())
func arg(_ flag: String) -> String? { args.firstIndex(of: flag).flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } }
func say(_ s: String) { FileHandle.standardError.write(Data((s + "\n").utf8)) }
func die(_ s: String) -> Never { say("linktest: \(s)"); exit(1) }

let home = URL(fileURLWithPath: ProcessInfo.processInfo.environment["AO_LINK_CLIENT_HOME"] ?? (NSHomeDirectory() + "/.agentoperator/link-swift-test"))
try? FileManager.default.createDirectory(at: home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
let keyFile = home.appendingPathComponent("secret.key")
let macFile = home.appendingPathComponent("mac.json")

func loadKey() -> Data {
    if let d = try? Data(contentsOf: keyFile), d.count == 32 { return d }
    let d = SecretKey.generate().toBytes()
    FileManager.default.createFile(atPath: keyFile.path, contents: d, attributes: [.posixPermissions: 0o600])
    return d
}

func block<T>(_ op: @escaping () async throws -> T) -> T {
    let sem = DispatchSemaphore(value: 0)
    var out: Result<T, Error>!
    Task.detached {
        do { out = .success(try await op()) } catch { out = .failure(error) }
        sem.signal()
    }
    sem.wait()
    switch out! {
    case .success(let v): return v
    case .failure(let e): die(e.localizedDescription)
    }
}

switch args.first {
case "id":
    print(try! SecretKey.fromBytes(bytes: loadKey()).public().description)
case "pair":
    guard let f = arg("--payload-file"), let text = try? String(contentsOfFile: f, encoding: .utf8) else { die("give --payload-file") }
    let p: LinkPairPayload
    switch LinkPairPayload.parse(text, now: UInt64(Date().timeIntervalSince1970)) {
    case .success(let x): p = x
    case .failure(let e): die(e.text)
    }
    let name = arg("--name") ?? "swift test phone"
    let key = loadKey()
    let mac = block { try await LinkEngine.pair(p, key: key, deviceName: name) }
    try! LinkMac.encodeList([mac]).write(to: macFile)
    print("Paired with \(mac.name) (\(mac.shortID)) as \"\(name)\"")
case "proxy":
    guard let port = arg("--listen").flatMap(UInt16.init) else { die("give --listen PORT") }
    guard let token = ProcessInfo.processInfo.environment["AO_LINK_TOKEN"], !token.isEmpty else { die("set AO_LINK_TOKEN") }
    let mode = LinkMode(rawValue: arg("--mode") ?? "link") ?? .link
    let mac = LinkMac.decodeList(try? Data(contentsOf: macFile)).first
    let svc = LinkService(.init(port: port, token: token, mode: mode, mac: mac, key: mac == nil ? nil : loadKey(),
                                tailscale: arg("--tailscale").flatMap(LinkTarget.parse)),
                          log: { say($0) },
                          onStatus: { say("status: \($0.line) [route=\($0.route?.rawValue ?? "none") state=\($0.link.name) tailscale=\($0.tailscaleUp.map(String.init) ?? "unknown")]") })
    guard svc.start() else { die("port \(port) is taken") }
    say("proxy http://127.0.0.1:\(port)/ mode \(mode.rawValue) mac \(mac?.shortID ?? "none")")
    // SIGUSR1 plays "the app was frozen and is back in front": new listener, new endpoint.
    signal(SIGUSR1, SIG_IGN)
    let usr1 = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
    usr1.setEventHandler { say("resume"); svc.foreground(suspended: true) }
    usr1.resume()
    signal(SIGTERM) { _ in exit(0) }
    signal(SIGINT) { _ in exit(0) }
    dispatchMain()
default:
    die("usage: linktest pair --payload-file F [--name N] | proxy --listen PORT [--mode M] [--tailscale URL] | id")
}
