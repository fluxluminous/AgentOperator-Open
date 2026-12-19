//! Agent Operator link: shared pieces of the Mac sidecar (`ao-link`) and the test client
//! (`ao-link-client`, which plays the phone's part).
//!
//! Protocol (see voice/link/README.md for the full write-up):
//! - Transport: iroh 1.4 QUIC. Each side is identified by its ed25519 public key (endpoint id).
//! - ALPN `agentoperator/link/1`: only paired device keys are accepted (checked in the
//!   after-handshake hook, before any stream is read). Every bidirectional stream carries one
//!   TCP connection to the bridge: the opener writes a 2 byte header [version=1, target=0],
//!   then raw bytes both ways. Half close is passed through (QUIC finish <-> TCP shutdown).
//! - ALPN `agentoperator/pair/1`: accepted only while a pairing window is open. The device
//!   sends one JSON line {"v":1,"secret":..,"name":..}; on a match its key is added to the
//!   paired list and the window closes (single use).

pub mod guard;
pub mod review;

use std::{
    fs,
    io::{self, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use iroh::{
    endpoint::{presets, PortmapperConfig},
    Endpoint, EndpointId, RelayMode, RelayUrl, SecretKey,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};

pub const ALPN_LINK: &[u8] = b"agentoperator/link/1";
pub const ALPN_PAIR: &[u8] = b"agentoperator/pair/1";
pub const STREAM_VERSION: u8 = 1;
pub const TARGET_BRIDGE: u8 = 0;
pub const PAYLOAD_SCHEME: &str = "agentoperator://pair";
pub const DEFAULT_BRIDGE: &str = "127.0.0.1:8010";
pub const DEFAULT_PAIR_TTL: u64 = 300;
/// Close codes sent to a refused or dropped device.
pub const CLOSE_NOT_PAIRED: u32 = 401;
pub const CLOSE_REVOKED: u32 = 403;

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub fn log(msg: impl AsRef<str>) {
    let t = now();
    eprintln!("[ao-link {:02}:{:02}:{:02}Z] {}", (t / 3600) % 24, (t / 60) % 60, t % 60, msg.as_ref());
}

/// Opt in iroh's own tracing with AO_LINK_LOG (for example AO_LINK_LOG=iroh=debug).
pub fn init_tracing() {
    if let Ok(filter) = std::env::var("AO_LINK_LOG") {
        let _ = tracing_subscriber::fmt()
            .with_writer(io::stderr)
            .with_env_filter(tracing_subscriber::EnvFilter::new(filter))
            .try_init();
    }
}

// ---------- files ----------

/// Create a directory (and parents) and make it 0700.
pub fn ensure_private_dir(dir: &Path) -> Result<()> {
    fs::create_dir_all(dir)?;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

/// Write a file atomically with mode 0600 (temp file in the same dir, then rename).
pub fn write_private(path: &Path, data: &[u8]) -> Result<()> {
    let dir = path.parent().ok_or("no parent dir")?;
    ensure_private_dir(dir)?;
    let tmp = dir.join(format!(
        ".{}.tmp{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("f"),
        std::process::id()
    ));
    let _ = fs::remove_file(&tmp);
    {
        let mut f = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

pub fn write_json<T: Serialize>(path: &Path, v: &T) -> Result<()> {
    let mut s = serde_json::to_vec_pretty(v)?;
    s.push(b'\n');
    write_private(path, &s)
}

pub fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<Option<T>> {
    match fs::read(path) {
        Ok(b) => Ok(Some(serde_json::from_slice(&b)?)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Load the node's secret key from `path` (0600), creating it on first use.
/// The key is never printed or logged; only its public half (the endpoint id) is shown.
pub fn load_or_create_key(path: &Path) -> Result<SecretKey> {
    match fs::read(path) {
        Ok(b) => {
            let meta = fs::metadata(path)?;
            if meta.permissions().mode() & 0o077 != 0 {
                fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
            }
            let arr: [u8; 32] = b.as_slice().try_into().map_err(|_| "secret key file is not 32 bytes")?;
            Ok(SecretKey::from_bytes(&arr))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let key = SecretKey::generate();
            write_private(path, &key.to_bytes())?;
            Ok(key)
        }
        Err(e) => Err(e.into()),
    }
}

// ---------- config ----------

/// `config.json` in the link home. Every field is optional.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Config {
    /// "n0" (default): n0's free public relays plus n0's DNS address lookup.
    /// A URL such as "https://relay.example.com": only that relay, no n0 services at all.
    #[serde(default)]
    pub relay: Option<String>,
    /// Where streams are forwarded. Default 127.0.0.1:8010.
    #[serde(default)]
    pub bridge: Option<String>,
    /// Pairing window in seconds. Default 300.
    #[serde(default)]
    pub pair_ttl_secs: Option<u64>,
    /// Name shown to the phone. Default: the Mac's computer name.
    #[serde(default)]
    pub mac_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum RelayChoice {
    N0,
    Custom(RelayUrl),
}

impl RelayChoice {
    pub fn parse(s: Option<&str>) -> Result<Self> {
        match s.map(str::trim) {
            None | Some("") | Some("n0") => Ok(RelayChoice::N0),
            Some(url) => Ok(RelayChoice::Custom(url.parse().map_err(|e| format!("bad relay url: {e}"))?)),
        }
    }
}

/// Build an endpoint. `relay_only` drops the IP transports (test switch: forces the relay path).
///
/// The portmapper (UPnP, PCP, NAT-PMP) is always off: its UPnP discovery is SSDP multicast,
/// which can raise the macOS Local Network dialog, and a stranger's Mac must not show one
/// just because the link started. Relay and public hole punching still work without it.
pub async fn bind_endpoint(
    key: SecretKey,
    relay: &RelayChoice,
    alpns: Vec<Vec<u8>>,
    relay_only: bool,
    hooks: Option<impl iroh::endpoint::EndpointHooks + 'static>,
) -> Result<Endpoint> {
    let mut b = match relay {
        RelayChoice::N0 => Endpoint::builder(presets::N0),
        RelayChoice::Custom(url) => {
            Endpoint::builder(presets::Minimal).relay_mode(RelayMode::custom([url.clone()]))
        }
    };
    b = b.secret_key(key).alpns(alpns).portmapper_config(PortmapperConfig::Disabled);
    if relay_only {
        b = b.clear_ip_transports();
    }
    if let Some(h) = hooks {
        b = b.hooks(h);
    }
    Ok(b.bind().await?)
}

// ---------- paired devices ----------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Device {
    /// Endpoint id (public key, hex).
    pub id: String,
    pub name: String,
    pub paired_at: u64,
    /// Set when the device paired with a review code (review.rs): that code's id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<String>,
    /// A review device stops working at this time (the code's expiry). None: no end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<u64>,
}

impl Device {
    /// May this device use the link at `t`? A review device only until its code expires.
    pub fn active(&self, t: u64) -> bool {
        self.until.map_or(true, |u| u > t)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Devices {
    #[serde(default)]
    pub devices: Vec<Device>,
}

impl Devices {
    pub fn load(path: &Path) -> Result<Self> {
        Ok(read_json(path)?.unwrap_or_default())
    }
    pub fn save(&self, path: &Path) -> Result<()> {
        write_json(path, self)
    }
    pub fn contains(&self, id: &EndpointId) -> bool {
        let hex = id.to_string();
        self.devices.iter().any(|d| d.id == hex)
    }
    /// Remove by full id, id prefix (8+ chars) or exact name. Returns the removed devices.
    pub fn revoke(&mut self, which: &str) -> Vec<Device> {
        let w = which.trim();
        let (gone, keep): (Vec<_>, Vec<_>) = self.devices.drain(..).partition(|d| {
            d.id == w || (w.len() >= 8 && d.id.starts_with(w)) || d.name == w
        });
        self.devices = keep;
        gone
    }
}

// ---------- pairing ----------

/// `pairing.json` (0600) exists only while a pairing window is open. It holds a hash of the
/// one-time secret, never the secret itself.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingPairing {
    pub secret_sha256: String,
    pub expires: u64,
    #[serde(default)]
    pub failures: u32,
}

pub fn sha256_hex(s: &str) -> String {
    data_encoding::HEXLOWER.encode(&Sha256::digest(s.as_bytes()))
}

pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// 128 random bits, base32 (26 chars, no padding).
pub fn new_pairing_secret() -> Result<String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|e| format!("random: {e}"))?;
    Ok(data_encoding::BASE32_NOPAD.encode(&b))
}

/// What the QR code carries.
#[derive(Debug, Clone, PartialEq)]
pub struct PairPayload {
    pub id: EndpointId,
    /// Relay hint: the Mac's home relay. None means "use n0 address lookup".
    pub relay: Option<RelayUrl>,
    /// True when the Mac runs on a configured relay (self-hosted): the phone then uses only
    /// that relay and no n0 service. False: n0 preset (public relays + n0 DNS lookup).
    pub relay_custom: bool,
    pub secret: String,
    pub name: String,
    pub expires: u64,
}

fn pct(s: &str) -> String {
    let mut o = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            o.push(b as char);
        } else {
            o.push_str(&format!("%{b:02X}"));
        }
    }
    o
}

fn unpct(s: &str) -> Result<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let h = std::str::from_utf8(&b[i + 1..i + 3])?;
            out.push(u8::from_str_radix(h, 16)?);
            i += 3;
        } else if b[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    Ok(String::from_utf8(out)?)
}

impl PairPayload {
    pub fn encode(&self) -> String {
        let mut s = format!("{PAYLOAD_SCHEME}?v=1&id={}", self.id);
        if let Some(r) = &self.relay {
            s.push_str(&format!("&relay={}", pct(r.as_str())));
        }
        if self.relay_custom {
            s.push_str("&rm=custom");
        }
        s.push_str(&format!("&s={}&exp={}&n={}", self.secret, self.expires, pct(&self.name)));
        s
    }

    pub fn decode(s: &str) -> Result<Self> {
        let q = s
            .trim()
            .strip_prefix(PAYLOAD_SCHEME)
            .and_then(|r| r.strip_prefix('?'))
            .ok_or("not an Agent Operator pairing code")?;
        let (mut id, mut relay, mut secret, mut name, mut exp, mut v) = (None, None, None, None, None, None);
        let mut relay_custom = false;
        for kv in q.split('&') {
            let (k, val) = kv.split_once('=').unwrap_or((kv, ""));
            let val = unpct(val)?;
            match k {
                "v" => v = Some(val),
                "id" => id = Some(val.parse::<EndpointId>().map_err(|e| format!("bad id: {e}"))?),
                "relay" => relay = Some(val.parse::<RelayUrl>().map_err(|e| format!("bad relay: {e}"))?),
                "s" => secret = Some(val),
                "n" => name = Some(val),
                "exp" => exp = Some(val.parse::<u64>()?),
                "rm" => relay_custom = val == "custom",
                _ => {}
            }
        }
        if v.as_deref() != Some("1") {
            return Err("unsupported pairing code version".into());
        }
        Ok(PairPayload {
            id: id.ok_or("missing id")?,
            relay_custom: relay_custom && relay.is_some(),
            relay,
            secret: secret.ok_or("missing secret")?,
            name: name.unwrap_or_else(|| "Mac".into()),
            expires: exp.ok_or("missing exp")?,
        })
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PairRequest {
    pub v: u32,
    pub secret: String,
    pub name: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PairResponse {
    pub ok: bool,
    #[serde(default)]
    pub mac_name: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

/// Status the running sidecar publishes for `ao-link pair` (no secrets in it).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Status {
    pub id: String,
    pub relay: Option<String>,
    /// True when serving on a configured (self-hosted) relay rather than n0's.
    #[serde(default)]
    pub relay_custom: bool,
    pub pid: u32,
    pub started: u64,
    pub bridge: String,
}

// ---------- paths ----------

pub fn home() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
}

pub struct MacPaths {
    pub dir: PathBuf,
}

impl MacPaths {
    /// $AO_LINK_HOME, else ~/.agentoperator/link
    pub fn new() -> Self {
        let dir = std::env::var("AO_LINK_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| home().join(".agentoperator/link"));
        MacPaths { dir }
    }
    pub fn key(&self) -> PathBuf { self.dir.join("secret.key") }
    pub fn config(&self) -> PathBuf { self.dir.join("config.json") }
    pub fn devices(&self) -> PathBuf { self.dir.join("devices.json") }
    pub fn pairing(&self) -> PathBuf { self.dir.join("pairing.json") }
    pub fn status(&self) -> PathBuf { self.dir.join("status.json") }
    /// Review codes (hashes only): review.rs.
    pub fn review(&self) -> PathBuf { self.dir.join("review.json") }
    /// One line per use of a review code (time, code id, device, result). Never a secret.
    pub fn review_log(&self) -> PathBuf { self.dir.join("review-uses.jsonl") }
}

impl Default for MacPaths {
    fn default() -> Self { Self::new() }
}

// ---------- piping ----------

/// Pipe a TCP-like (reader, writer) pair and a QUIC stream pair until both directions end.
/// EOF on one side becomes finish/shutdown on the other. An error on either direction
/// resets the QUIC stream and drops the TCP side.
///
/// When the device side fails (stream reset or connection lost), the other direction is
/// aborted at once, so the TCP socket to the bridge is closed even if the bridge is silent.
/// Otherwise the socket could linger until the bridge next wrote or closed (one descriptor per
/// dead stream; Nov 28 the sidecar hit "Too many open files" under launchd's limit of 256).
pub async fn pipe<R, W>(
    tcp_r: R,
    tcp_w: W,
    q_send: iroh::endpoint::SendStream,
    q_recv: iroh::endpoint::RecvStream,
) -> (u64, u64)
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let up = tokio::spawn(async move {
        let mut tcp_r = tcp_r;
        let mut q_send = q_send;
        match tokio::io::copy(&mut tcp_r, &mut q_send).await {
            Ok(n) => {
                let _ = q_send.finish();
                let _ = q_send.stopped().await;
                n
            }
            Err(_) => {
                let _ = q_send.reset(0u8.into());
                0
            }
        }
    });
    let down = tokio::spawn(async move {
        let mut q_recv = q_recv;
        let mut tcp_w = tcp_w;
        match tokio::io::copy(&mut q_recv, &mut tcp_w).await {
            Ok(n) => {
                let _ = tcp_w.shutdown().await;
                Some(n)
            }
            Err(_) => {
                let _ = q_recv.stop(0u8.into());
                let _ = tcp_w.shutdown().await;
                None
            }
        }
    });
    let b = match down.await {
        Ok(Some(n)) => n,
        _ => {
            up.abort();
            0
        }
    };
    let a = up.await.unwrap_or(0);
    (a, b)
}

/// Short form of an endpoint id for logs (public, not secret).
pub fn short(id: &EndpointId) -> String {
    id.to_string()[..10].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_round_trip() {
        let id = SecretKey::generate().public();
        let p = PairPayload {
            id,
            relay: Some("https://use1-1.relay.n0.iroh.link./".parse().unwrap()),
            relay_custom: false,
            secret: new_pairing_secret().unwrap(),
            name: "Casey's Mac mini & co".into(),
            expires: 1_800_000_000,
        };
        let s = p.encode();
        assert!(s.starts_with(PAYLOAD_SCHEME));
        assert_eq!(PairPayload::decode(&s).unwrap(), p);
        let p3 = PairPayload { relay_custom: true, ..p.clone() };
        assert_eq!(PairPayload::decode(&p3.encode()).unwrap(), p3);
        let p2 = PairPayload { relay: None, ..p };
        assert_eq!(PairPayload::decode(&p2.encode()).unwrap(), p2);
    }

    #[test]
    fn payload_rejects_garbage() {
        assert!(PairPayload::decode("https://example.com").is_err());
        assert!(PairPayload::decode("agentoperator://pair?v=2&id=x").is_err());
        assert!(PairPayload::decode("agentoperator://pair?v=1&s=abc&exp=1").is_err());
    }

    #[test]
    fn secret_is_128_bits_and_unique() {
        let a = new_pairing_secret().unwrap();
        let b = new_pairing_secret().unwrap();
        assert_eq!(a.len(), 26);
        assert_ne!(a, b);
    }

    #[test]
    fn ct_eq_works() {
        assert!(ct_eq(b"abc", b"abc"));
        assert!(!ct_eq(b"abc", b"abd"));
        assert!(!ct_eq(b"abc", b"ab"));
    }

    #[test]
    fn revoke_by_prefix_name_or_id() {
        let mk = |n: &str| Device { id: SecretKey::generate().public().to_string(), name: n.into(), paired_at: 0, ..Default::default() };
        let (a, b, c) = (mk("phone"), mk("ipad"), mk("desk"));
        let mut d = Devices { devices: vec![a.clone(), b.clone(), c.clone()] };
        assert_eq!(d.revoke("phone").len(), 1);
        assert_eq!(d.revoke(&b.id[..12]).len(), 1);
        assert_eq!(d.revoke(&c.id[..4]).len(), 0, "short prefixes are refused");
        assert_eq!(d.revoke(&c.id).len(), 1);
        assert!(d.devices.is_empty());
    }

    #[test]
    fn private_files_are_0600() {
        let dir = std::env::temp_dir().join(format!("aolink-test-{}", std::process::id()));
        let f = dir.join("k");
        let k1 = load_or_create_key(&f).unwrap();
        assert_eq!(fs::metadata(&f).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        let k2 = load_or_create_key(&f).unwrap();
        assert_eq!(k1.public(), k2.public());
        fs::remove_dir_all(&dir).unwrap();
    }
}
