//! ao-link: the Mac side of the Agent Operator link.
//!
//!   ao-link serve                 run the sidecar (forwards paired devices to the bridge)
//!   ao-link pair [--ttl S]        open a pairing window and show the QR code in the terminal
//!   ao-link devices               list paired devices
//!   ao-link revoke <id|name>      remove a paired device (live connections drop within ~1 s)
//!   ao-link id                    print this Mac's endpoint id (public)
//!   ao-link review create [--days N] [--label TEXT] [--payload-file PATH]
//!                                 make a long-lived, reusable review code (review.rs)
//!   ao-link review list           list review codes, their state, uses and devices
//!   ao-link review revoke <id>    turn a review code off and remove the devices it paired
//!
//! State lives in $AO_LINK_HOME (default ~/.agentoperator/link, mode 0700).

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, UNIX_EPOCH},
};

use ao_link::*;
use iroh::{
    endpoint::{AfterHandshakeOutcome, Connection, EndpointHooks, VarInt},
    Endpoint, EndpointId,
};

const USAGE: &str = "usage: ao-link serve [--bridge HOST:PORT] [--relay n0|URL] [--relay-only]
       ao-link pair [--ttl SECONDS] [--payload-file PATH] [--no-qr] [--no-wait]
       ao-link devices
       ao-link revoke <id-prefix|name>
       ao-link id
       ao-link review create [--days N] [--label TEXT] [--payload-file PATH]
       ao-link review list
       ao-link review revoke <id|label>";

fn arg_value(args: &[String], flag: &str) -> Option<String> {
    args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1).cloned())
}

fn load_config(p: &MacPaths) -> Config {
    match read_json::<Config>(&p.config()) {
        Ok(c) => c.unwrap_or_default(),
        Err(e) => {
            log(format!("config.json unreadable ({e}); using defaults"));
            Config::default()
        }
    }
}

fn mac_name(cfg: &Config) -> String {
    if let Some(n) = &cfg.mac_name {
        return n.clone();
    }
    std::process::Command::new("/usr/sbin/scutil")
        .args(["--get", "ComputerName"])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Mac".into())
}

// ---------- shared state of the running sidecar ----------

type Stamp = Option<(std::time::SystemTime, u64)>;

struct Shared {
    paths: MacPaths,
    /// id -> (until, paired with a review code)
    devices: Mutex<(Stamp, HashMap<String, (Option<u64>, bool)>)>,
    live: Mutex<HashMap<usize, (EndpointId, Connection)>>,
    pair_lock: tokio::sync::Mutex<()>,
    bridge: String,
    mac_name: String,
}

impl Shared {
    fn stamp(&self) -> Stamp {
        std::fs::metadata(self.paths.devices()).ok().map(|m| (m.modified().unwrap_or(UNIX_EPOCH), m.len()))
    }

    /// Reload devices.json if it changed. Returns true when it did.
    fn refresh(&self) -> bool {
        let st = self.stamp();
        let mut g = self.devices.lock().unwrap();
        if g.0 == st && st.is_some() {
            return false;
        }
        let set = match Devices::load(&self.paths.devices()) {
            Ok(d) => d.devices.into_iter().map(|d| (d.id, (d.until, d.review.is_some()))).collect(),
            Err(e) => {
                // Fail closed: an unreadable list pairs nobody.
                log(format!("devices.json unreadable ({e}); refusing all devices"));
                HashMap::new()
            }
        };
        let changed = g.1 != set;
        *g = (st, set);
        changed
    }

    fn is_paired(&self, id: &EndpointId) -> bool {
        self.refresh();
        matches!(self.devices.lock().unwrap().1.get(&id.to_string()), Some((until, _)) if until.map_or(true, |u| u > now()))
    }

    fn is_review(&self, id: &EndpointId) -> bool {
        matches!(self.devices.lock().unwrap().1.get(&id.to_string()), Some((_, true)))
    }

    fn pairing_open(&self) -> bool {
        matches!(read_json::<PendingPairing>(&self.paths.pairing()), Ok(Some(p)) if p.expires > now())
    }
}

/// Gate in the after-handshake hook: the remote key is proven by TLS at this point, and
/// nothing has been read from the connection yet. Unpaired keys never reach the bridge.
#[derive(Clone)]
struct Gate(Arc<Shared>);

impl std::fmt::Debug for Gate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Gate")
    }
}

impl EndpointHooks for Gate {
    fn after_handshake<'a>(
        &'a self,
        conn: &'a Connection,
    ) -> impl std::future::Future<Output = AfterHandshakeOutcome> + Send + 'a {
        async move {
            let id = conn.remote_id();
            let ok = match conn.alpn() {
                a if a == ALPN_LINK => self.0.is_paired(&id),
                a if a == ALPN_PAIR => self.0.pairing_open() || review::any_codes(&self.0.paths),
                _ => false,
            };
            if ok {
                AfterHandshakeOutcome::Accept
            } else {
                let what = if conn.alpn() == ALPN_PAIR { "pairing attempt (no window open)" } else { "unpaired device" };
                log(format!("refused {what} {}", short(&id)));
                AfterHandshakeOutcome::Reject {
                    error_code: VarInt::from_u32(CLOSE_NOT_PAIRED),
                    reason: b"not paired".to_vec(),
                }
            }
        }
    }
}

// ---------- serve ----------

async fn serve(args: &[String]) -> Result<()> {
    let paths = MacPaths::new();
    ensure_private_dir(&paths.dir)?;
    let cfg = load_config(&paths);
    let relay = RelayChoice::parse(arg_value(args, "--relay").or(cfg.relay.clone()).as_deref())?;
    let bridge = arg_value(args, "--bridge").or(cfg.bridge.clone()).unwrap_or_else(|| DEFAULT_BRIDGE.into());
    let key = load_or_create_key(&paths.key())?;
    let st = Arc::new(Shared {
        devices: Mutex::new((None, HashMap::new())),
        live: Mutex::new(HashMap::new()),
        pair_lock: tokio::sync::Mutex::new(()),
        bridge: bridge.clone(),
        mac_name: mac_name(&cfg),
        paths,
    });
    st.refresh();
    // Test switch: no IP transports on this side, so every device is forced onto the relay.
    let relay_only = args.iter().any(|a| a == "--relay-only");
    let ep = bind_endpoint(key, &relay, vec![ALPN_LINK.to_vec(), ALPN_PAIR.to_vec()], relay_only, Some(Gate(st.clone())))
        .await?;
    if tokio::time::timeout(Duration::from_secs(10), ep.online()).await.is_err() {
        log("warning: no home relay yet (offline?); LAN and later retries still work");
    }
    let n = st.devices.lock().unwrap().1.len();
    log(format!(
        "serving id {} relay {} -> bridge {} ({} paired device{})",
        ep.id(),
        // Right after a reboot or network change the home relay is often not chosen yet; the
        // watcher below logs it when it arrives, so "pending" here is not a failure.
        home_relay(&ep, &relay).unwrap_or_else(|| "pending".into()),
        bridge,
        n,
        if n == 1 { "" } else { "s" }
    ));
    write_status(&ep, &relay, &st)?;

    // Revocation watcher, and status refresh when the home relay moves.
    {
        let st = st.clone();
        let ep = ep.clone();
        let relay = relay.clone();
        tokio::spawn(async move {
            let mut last_relay = home_relay(&ep, &relay);
            let mut tick = 0u32;
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                // Check every live connection each second (refresh() may already have been
                // consumed by a handshake, so do not rely on its "changed" result).
                st.refresh();
                let live: Vec<_> = st.live.lock().unwrap().values().cloned().collect();
                for (id, conn) in live {
                    // Removed, or a review device whose code has expired.
                    if !st.is_paired(&id) && conn.close_reason().is_none() {
                        log(format!("device {} revoked: closing its connection", short(&id)));
                        conn.close(VarInt::from_u32(CLOSE_REVOKED), b"revoked");
                    }
                }
                tick += 1;
                if tick % 15 == 0 {
                    let r = home_relay(&ep, &relay);
                    if r != last_relay {
                        match &r {
                            Some(u) => log(format!("home relay {u}")),
                            None => log("home relay lost; retrying"),
                        }
                        last_relay = r;
                        let _ = write_status(&ep, &relay, &st);
                    }
                }
            }
        });
    }

    let shutdown = async {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = async { match term.as_mut() { Some(t) => { t.recv().await; } None => std::future::pending::<()>().await } } => {},
        }
    };
    tokio::pin!(shutdown);
    loop {
        let incoming = tokio::select! {
            i = ep.accept() => i,
            _ = &mut shutdown => break,
        };
        let Some(incoming) = incoming else { break };
        let st = st.clone();
        tokio::spawn(async move {
            let conn = match incoming.await {
                Ok(c) => c,
                Err(_) => return, // refused by the gate, or a failed handshake
            };
            if conn.alpn() == ALPN_PAIR {
                handle_pair(st, conn).await;
            } else {
                handle_link(st, conn).await;
            }
        });
    }
    log("shutting down");
    let _ = std::fs::remove_file(st.paths.status());
    ep.close().await;
    Ok(())
}

fn home_relay(ep: &Endpoint, relay: &RelayChoice) -> Option<String> {
    match relay {
        RelayChoice::Custom(u) => Some(u.to_string()),
        RelayChoice::N0 => ep.addr().relay_urls().next().map(|u| u.to_string()),
    }
}

fn write_status(ep: &Endpoint, relay: &RelayChoice, st: &Shared) -> Result<()> {
    write_json(
        &st.paths.status(),
        &Status {
            id: ep.id().to_string(),
            relay: home_relay(ep, relay),
            relay_custom: matches!(relay, RelayChoice::Custom(_)),
            pid: std::process::id(),
            started: now(),
            bridge: st.bridge.clone(),
        },
    )
}

async fn handle_link(st: Arc<Shared>, conn: Connection) {
    let id = conn.remote_id();
    let key = conn.stable_id();
    st.live.lock().unwrap().insert(key, (id, conn.clone()));
    log(format!("device {} connected ({})", short(&id), path_kind(&conn)));
    let mut streams = 0u64;
    loop {
        let (send, mut recv) = match conn.accept_bi().await {
            Ok(s) => s,
            Err(_) => break,
        };
        if !st.is_paired(&id) {
            conn.close(VarInt::from_u32(CLOSE_REVOKED), b"revoked");
            break;
        }
        streams += 1;
        let bridge = st.bridge.clone();
        let device = id.to_string();
        let review = st.is_review(&id);
        tokio::spawn(async move {
            let mut send = send;
            let mut hdr = [0u8; 2];
            match tokio::time::timeout(Duration::from_secs(15), recv.read_exact(&mut hdr)).await {
                Ok(Ok(_)) if hdr == [STREAM_VERSION, TARGET_BRIDGE] => {}
                _ => {
                    let _ = recv.stop(1u8.into());
                    return;
                }
            }
            // One HTTP request per stream, checked before the bridge sees a byte (guard.rs).
            let (head, rest) = match read_head(&mut recv).await {
                Ok(x) => x,
                Err(status) => {
                    refuse(&mut send, &mut recv, status, "bad request").await;
                    return;
                }
            };
            let fwd = match guard::inspect_as(&head, &device, review) {
                guard::Verdict::Forward(f) => f,
                guard::Verdict::Refuse(status, why) => {
                    if status == 403 {
                        let line = head.split(|b| *b == b'\r').next().unwrap_or(&[]);
                        let line: String = String::from_utf8_lossy(line).chars().take(80).collect();
                        log(format!("refused local-only path for device {}: {line}", &device[..10]));
                    }
                    refuse(&mut send, &mut recv, status, why).await;
                    return;
                }
            };
            let tcp = match tokio::net::TcpStream::connect(&bridge).await {
                Ok(tcp) => tcp,
                Err(e) => {
                    log(format!("bridge {bridge} unreachable: {e}"));
                    refuse(&mut send, &mut recv, 502, "the bridge is not running").await;
                    return;
                }
            };
            let _ = tcp.set_nodelay(true);
            let (r, mut w) = tcp.into_split();
            use tokio::io::AsyncWriteExt;
            if w.write_all(&fwd.head).await.is_err() {
                let _ = send.reset(2u8.into());
                return;
            }
            match fwd.body {
                guard::Body::Raw => {
                    if !rest.is_empty() && w.write_all(&rest).await.is_err() {
                        return;
                    }
                    pipe(r, w, send, recv).await;
                }
                guard::Body::Length(n) => {
                    pipe_one_request(r, w, send, recv, rest, n).await;
                }
            }
        });
    }
    st.live.lock().unwrap().remove(&key);
    log(format!("device {} disconnected after {streams} stream(s)", short(&id)));
}

/// Read up to the end of the request head. Returns (head, bytes already read past it), or
/// the status to refuse with.
async fn read_head(recv: &mut iroh::endpoint::RecvStream) -> std::result::Result<(Vec<u8>, Vec<u8>), u16> {
    let mut buf: Vec<u8> = Vec::with_capacity(2048);
    let read = tokio::time::timeout(Duration::from_secs(15), async {
        let mut chunk = [0u8; 4096];
        loop {
            if let Some(end) = guard::head_end(&buf) {
                return Ok(end);
            }
            if buf.len() > guard::MAX_HEAD {
                return Err(431);
            }
            match recv.read(&mut chunk).await {
                Ok(Some(n)) => buf.extend_from_slice(&chunk[..n]),
                _ => return Err(400),
            }
        }
    })
    .await;
    match read {
        Ok(Ok(end)) => {
            let rest = buf.split_off(end);
            Ok((buf, rest))
        }
        Ok(Err(status)) => Err(status),
        Err(_) => Err(408),
    }
}

async fn refuse(
    send: &mut iroh::endpoint::SendStream,
    recv: &mut iroh::endpoint::RecvStream,
    status: u16,
    why: &str,
) {
    let _ = send.write_all(&guard::refusal(status, why)).await;
    let _ = send.finish();
    let _ = recv.stop(1u8.into());
    let _ = tokio::time::timeout(Duration::from_secs(5), send.stopped()).await;
}

/// One plain HTTP request: at most `body_len` body bytes go to the bridge (first `rest`,
/// then the stream); whatever else the device sends is dropped. The answer is piped back
/// until the bridge closes (the head was sent with `Connection: close`). The bridge side is
/// never half-closed: uvicorn drops the answer if its read side ends first.
async fn pipe_one_request(
    mut tcp_r: tokio::net::tcp::OwnedReadHalf,
    mut tcp_w: tokio::net::tcp::OwnedWriteHalf,
    mut send: iroh::endpoint::SendStream,
    mut recv: iroh::endpoint::RecvStream,
    rest: Vec<u8>,
    body_len: u64,
) {
    use tokio::io::AsyncWriteExt;
    let up = async move {
        let mut left = body_len;
        let first = (rest.len() as u64).min(left) as usize;
        if first > 0 {
            if tcp_w.write_all(&rest[..first]).await.is_err() {
                // The bridge stopped reading (it may still be answering): let `down` finish.
                return std::future::pending::<()>().await;
            }
            left -= first as u64;
        }
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            match recv.read(&mut chunk).await {
                Ok(Some(n)) => {
                    let take = (n as u64).min(left) as usize;
                    if take > 0 {
                        if tcp_w.write_all(&chunk[..take]).await.is_err() {
                            return std::future::pending::<()>().await;
                        }
                        left -= take as u64;
                    }
                    // Bytes past the body are read and dropped.
                }
                Ok(None) => {
                    // The device finished sending; keep the bridge side open for the answer.
                    std::future::pending::<()>().await;
                }
                Err(_) => return, // the device reset the stream or went away: give up
            }
        }
    };
    let down = async {
        match tokio::io::copy(&mut tcp_r, &mut send).await {
            Ok(_) => {
                let _ = send.finish();
                let _ = tokio::time::timeout(Duration::from_secs(30), send.stopped()).await;
            }
            Err(_) => {
                let _ = send.reset(0u8.into());
            }
        }
    };
    tokio::select! {
        _ = up => {},
        _ = down => {},
    }
    // Dropping the halves here closes the bridge connection and the stream.
}

fn path_kind(conn: &Connection) -> String {
    let paths = conn.paths();
    for p in paths.iter() {
        if p.is_selected() {
            return if p.is_relay() { "relay".into() } else { "direct".into() };
        }
    }
    "path pending".into()
}

async fn handle_pair(st: Arc<Shared>, conn: Connection) {
    let id = conn.remote_id();
    let Ok(Ok((mut send, mut recv))) = tokio::time::timeout(Duration::from_secs(15), conn.accept_bi()).await else {
        return;
    };
    let mut buf = Vec::new();
    let read = tokio::time::timeout(Duration::from_secs(15), async {
        let mut chunk = [0u8; 512];
        while buf.len() < 2048 && !buf.contains(&b'\n') {
            match recv.read(&mut chunk).await {
                Ok(Some(n)) => buf.extend_from_slice(&chunk[..n]),
                _ => break,
            }
        }
    })
    .await;
    let resp = if read.is_err() {
        PairResponse { ok: false, mac_name: None, error: Some("timeout".into()) }
    } else {
        let line = buf.split(|b| *b == b'\n').next().unwrap_or(&[]);
        match serde_json::from_slice::<PairRequest>(line) {
            Ok(req) if req.v == 1 => try_pair(&st, &id, &req).await,
            _ => PairResponse { ok: false, mac_name: None, error: Some("bad request".into()) },
        }
    };
    let mut out = serde_json::to_vec(&resp).unwrap_or_default();
    out.push(b'\n');
    let _ = send.write_all(&out).await;
    let _ = send.finish();
    let _ = tokio::time::timeout(Duration::from_secs(5), send.stopped()).await;
    conn.close(VarInt::from_u32(0), b"done");
}

async fn try_pair(st: &Shared, id: &EndpointId, req: &PairRequest) -> PairResponse {
    let refused = |e: &str| PairResponse { ok: false, mac_name: None, error: Some(e.into()) };
    let _g = st.pair_lock.lock().await;
    let name: String = req
        .name
        .chars()
        .filter(|c| c.is_alphanumeric() || " .'()-_".contains(*c))
        .take(40)
        .collect();
    let name = if name.trim().is_empty() { "device".to_string() } else { name.trim().to_string() };
    // A review code (review.rs) is tried first; it never touches the normal window.
    match review::try_pair(&st.paths, &id.to_string(), &name, &req.secret, now()) {
        review::Outcome::Paired(_) => {
            st.refresh();
            return PairResponse { ok: true, mac_name: Some(st.mac_name.clone()), error: None };
        }
        review::Outcome::Refused(why) => return refused(why),
        review::Outcome::NoMatch => {}
    }
    let p = st.paths.pairing();
    let Ok(Some(mut pending)) = read_json::<PendingPairing>(&p) else {
        return refused("no pairing window");
    };
    if pending.expires <= now() {
        let _ = std::fs::remove_file(&p);
        return refused("pairing code expired");
    }
    if !ct_eq(sha256_hex(&req.secret).as_bytes(), pending.secret_sha256.as_bytes()) {
        pending.failures += 1;
        // Fail closed: if the failure count cannot be saved, close the window instead.
        if pending.failures >= 5 || write_json(&p, &pending).is_err() {
            let _ = std::fs::remove_file(&p);
            log(format!("pairing window closed after {} wrong code(s)", pending.failures));
        }
        log(format!("pairing refused for {}: wrong code", short(id)));
        return refused("wrong pairing code");
    }
    // Single use: close the window before anything else. If it cannot be closed, pair
    // nobody (otherwise the same code would keep working).
    if let Err(e) = std::fs::remove_file(&p) {
        log(format!("could not close the pairing window ({e}); refusing"));
        return refused("could not save");
    }
    let dp = st.paths.devices();
    let mut devs = Devices::load(&dp).unwrap_or_default();
    let hex = id.to_string();
    devs.devices.retain(|d| d.id != hex);
    devs.devices.push(Device { id: hex, name: name.clone(), paired_at: now(), ..Default::default() });
    if let Err(e) = devs.save(&dp) {
        log(format!("could not save devices.json: {e}"));
        return refused("could not save");
    }
    st.refresh();
    log(format!("paired {name} ({})", short(id)));
    PairResponse { ok: true, mac_name: Some(st.mac_name.clone()), error: None }
}

// ---------- pair (the deliberate act at the Mac) ----------

fn sidecar_running(paths: &MacPaths) -> Option<Status> {
    let s: Status = read_json(&paths.status()).ok().flatten()?;
    let alive = std::process::Command::new("/bin/kill")
        .args(["-0", &s.pid.to_string()])
        .stderr(std::process::Stdio::null())
        .status()
        .map(|st| st.success())
        .unwrap_or(false);
    alive.then_some(s)
}

fn render_qr(data: &str) -> Result<String> {
    use qrcode::{render::unicode, EcLevel, QrCode};
    let code = QrCode::with_error_correction_level(data.as_bytes(), EcLevel::M)?;
    Ok(code
        .render::<unicode::Dense1x2>()
        .dark_color(unicode::Dense1x2::Light)
        .light_color(unicode::Dense1x2::Dark)
        .quiet_zone(true)
        .build())
}

async fn pair(args: &[String]) -> Result<()> {
    let paths = MacPaths::new();
    ensure_private_dir(&paths.dir)?;
    let cfg = load_config(&paths);
    let ttl: u64 = arg_value(args, "--ttl").map(|s| s.parse()).transpose()?.or(cfg.pair_ttl_secs).unwrap_or(DEFAULT_PAIR_TTL);
    let ttl = ttl.clamp(10, 900);
    let key = load_or_create_key(&paths.key())?;
    let id = key.public();
    drop(key);
    let Some(status) = sidecar_running(&paths) else {
        return Err("the link sidecar is not running here; start it first (voice/link/run.sh)".into());
    };
    if status.id != id.to_string() {
        return Err("status.json belongs to a different key; restart the sidecar".into());
    }
    // Relay hint and mode come from the running sidecar (it may run with --relay).
    let relay: Option<iroh::RelayUrl> = status.relay.as_deref().and_then(|r| r.parse().ok());
    let relay_custom = status.relay_custom && relay.is_some();
    let before: HashSet<String> = Devices::load(&paths.devices())?.devices.into_iter().map(|d| d.id).collect();
    let secret = new_pairing_secret()?;
    let expires = now() + ttl;
    write_json(&paths.pairing(), &PendingPairing { secret_sha256: sha256_hex(&secret), expires, failures: 0 })?;
    let payload = PairPayload { id, relay, relay_custom, secret, name: mac_name(&cfg), expires }.encode();
    if let Some(f) = arg_value(args, "--payload-file") {
        write_private(&PathBuf::from(f), payload.as_bytes())?;
    }
    if !args.iter().any(|a| a == "--no-qr") {
        println!("{}", render_qr(&payload)?);
        println!("Scan with the Agent Operator app on your iPhone. Code works once, for {} min.", (ttl + 59) / 60);
    } else {
        println!("Pairing window open for {ttl} s.");
    }
    drop(payload);
    if args.iter().any(|a| a == "--no-wait") {
        return Ok(());
    }
    let cleanup = |p: &MacPaths| {
        // Remove the window only if it is still ours (not already used).
        let _ = std::fs::remove_file(p.pairing());
    };
    loop {
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(400)) => {},
            _ = tokio::signal::ctrl_c() => { cleanup(&paths); println!("Pairing cancelled."); return Ok(()); }
        }
        let now_devs = Devices::load(&paths.devices()).unwrap_or_default();
        if let Some(d) = now_devs.devices.iter().find(|d| !before.contains(&d.id)) {
            println!("Paired: {} ({})", d.name, &d.id[..10]);
            return Ok(());
        }
        if now() >= expires {
            cleanup(&paths);
            println!("Pairing code expired. Nothing was paired.");
            std::process::exit(1);
        }
        if !paths.pairing().exists() {
            println!("Pairing window closed (too many wrong codes). Nothing was paired.");
            std::process::exit(1);
        }
    }
}

// ---------- devices / revoke / id ----------

fn devices_cmd() -> Result<()> {
    let paths = MacPaths::new();
    let d = Devices::load(&paths.devices())?;
    if d.devices.is_empty() {
        println!("No paired devices.");
    }
    for x in d.devices {
        println!("{}  {}  paired {}", &x.id[..16], x.name, x.paired_at);
    }
    Ok(())
}

fn revoke_cmd(which: Option<&String>) -> Result<()> {
    let which = which.ok_or("usage: ao-link revoke <id-prefix|name>")?;
    let paths = MacPaths::new();
    let mut d = Devices::load(&paths.devices())?;
    let gone = d.revoke(which);
    if gone.is_empty() {
        return Err(format!("no paired device matches {which:?} (ids need 8+ characters)").into());
    }
    d.save(&paths.devices())?;
    for g in gone {
        println!("Revoked {} ({})", g.name, &g.id[..10]);
    }
    Ok(())
}

// ---------- review codes (review.rs) ----------

fn ts(t: u64) -> String {
    // Days from now, so the owner reads "29 d left" instead of a unix time.
    let n = now();
    if t > n { format!("{} d left", (t - n + 86_399) / 86_400) } else { format!("{} d ago", (n - t) / 86_400) }
}

fn review_cmd(args: &[String]) -> Result<()> {
    let paths = MacPaths::new();
    ensure_private_dir(&paths.dir)?;
    match args.first().map(String::as_str) {
        Some("create") => {
            let days: u64 = arg_value(args, "--days").map(|s| s.parse()).transpose()?.unwrap_or(review::DEFAULT_REVIEW_DAYS);
            let label = arg_value(args, "--label").unwrap_or_else(|| "review".into());
            let cfg = load_config(&paths);
            let key = load_or_create_key(&paths.key())?;
            let id = key.public();
            drop(key);
            let Some(status) = sidecar_running(&paths) else {
                return Err("the link sidecar is not running here; start it first".into());
            };
            if status.id != id.to_string() {
                return Err("status.json belongs to a different key; restart the sidecar".into());
            }
            let relay: Option<iroh::RelayUrl> = status.relay.as_deref().and_then(|r| r.parse().ok());
            let relay_custom = status.relay_custom && relay.is_some();
            let c = review::create(&paths, &label, days, now())?;
            let payload = PairPayload { id, relay, relay_custom, secret: c.secret, name: mac_name(&cfg), expires: c.code.expires }.encode();
            // Shown only here, to the owner who asked for it. Never logged.
            if let Some(f) = arg_value(args, "--payload-file") {
                write_private(&PathBuf::from(f), payload.as_bytes())?;
                println!("Review code {} ({}) written to the file, {}.", c.code.id, c.code.label, ts(c.code.expires));
            } else {
                println!("{payload}");
                println!("Review code {} ({}), {}, up to {} devices. Paste it into the app's link screen.", c.code.id, c.code.label, ts(c.code.expires), review::MAX_DEVICES_PER_CODE);
                println!("Turn it off: ao-link review revoke {}", c.code.id);
            }
            Ok(())
        }
        Some("list") => {
            let all = review::ReviewCodes::load(&paths)?;
            let devs = Devices::load(&paths.devices())?.devices;
            if all.codes.is_empty() {
                println!("No review codes.");
            }
            let n = now();
            for c in all.codes {
                let on: Vec<&str> = devs.iter().filter(|d| d.review.as_deref() == Some(&c.id)).map(|d| d.name.as_str()).collect();
                println!("{}  {:<8} {:<12} expires {:<10} uses {:<3} devices: {}", c.id, c.state(n), c.label, ts(c.expires), c.uses,
                    if on.is_empty() { "none".to_string() } else { on.join(", ") });
            }
            println!("Every use: {}", paths.review_log().display());
            Ok(())
        }
        Some("revoke") => {
            let which = args.get(1).ok_or("usage: ao-link review revoke <id|label>")?;
            let (c, gone) = review::revoke(&paths, which, now())?;
            println!("Review code {} ({}) is off; {} device(s) removed.", c.id, c.label, gone.len());
            Ok(())
        }
        _ => Err("usage: ao-link review create|list|revoke".into()),
    }
}

#[tokio::main]
async fn main() {
    init_tracing();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let res = match args.first().map(String::as_str) {
        Some("serve") => serve(&args[1..]).await,
        Some("pair") => pair(&args[1..]).await,
        Some("devices") => devices_cmd(),
        Some("revoke") => revoke_cmd(args.get(1)),
        Some("review") => review_cmd(&args[1..]),
        Some("id") => {
            let p = MacPaths::new();
            load_or_create_key(&p.key()).map(|k| println!("{}", k.public()))
        }
        _ => {
            eprintln!("{USAGE}");
            std::process::exit(2);
        }
    };
    if let Err(e) = res {
        eprintln!("ao-link: {e}");
        std::process::exit(1);
    }
}
