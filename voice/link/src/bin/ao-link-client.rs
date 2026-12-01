//! ao-link-client: plays the iPhone's part, for testing the link on a Mac.
//!
//!   ao-link-client pair (--payload-file F | PAYLOAD) [--name NAME] [--relay-only]
//!   ao-link-client proxy [--listen 127.0.0.1:18444] [--relay-only]
//!   ao-link-client id
//!
//! `proxy` listens on a local TCP port and carries every accepted connection over one iroh
//! connection to the paired Mac, one QUIC stream per TCP connection: exactly what the phone
//! app will do for its WKWebView. State lives in $AO_LINK_CLIENT_HOME
//! (default ~/.agentoperator/link-client, 0700).

use std::{path::PathBuf, sync::Arc, time::Duration};

use ao_link::*;
use iroh::{
    endpoint::{Connection, EndpointHooks},
    Endpoint, EndpointAddr, EndpointId, RelayUrl,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
struct MacRecord {
    id: String,
    relay: Option<String>,
    #[serde(default)]
    relay_custom: bool,
    name: String,
}

fn dir() -> PathBuf {
    std::env::var("AO_LINK_CLIENT_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| home().join(".agentoperator/link-client"))
}

fn arg_value(args: &[String], flag: &str) -> Option<String> {
    args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1).cloned())
}

/// No hooks on the client side.
#[derive(Debug)]
struct NoHooks;
impl EndpointHooks for NoHooks {}

fn relay_for(relay: &Option<RelayUrl>, custom: bool) -> RelayChoice {
    // Follow the Mac: a self-hosted relay means that relay only; otherwise the n0 preset.
    match relay {
        Some(u) if custom => RelayChoice::Custom(u.clone()),
        _ => RelayChoice::N0,
    }
}

async fn endpoint(relay: &Option<RelayUrl>, custom: bool, relay_only: bool) -> Result<Endpoint> {
    let d = dir();
    ensure_private_dir(&d)?;
    let key = load_or_create_key(&d.join("secret.key"))?;
    bind_endpoint(key, &relay_for(relay, custom), vec![], relay_only, None::<NoHooks>).await
}

fn mac_addr(id: EndpointId, relay: &Option<RelayUrl>) -> EndpointAddr {
    let mut a = EndpointAddr::new(id);
    if let Some(r) = relay {
        a = a.with_relay_url(r.clone());
    }
    a
}

fn selected_path(conn: &Connection) -> String {
    for p in conn.paths().iter() {
        if p.is_selected() {
            let kind = if p.is_relay() { "relay" } else { "direct" };
            return format!("{kind} rtt {} ms", p.rtt().as_millis());
        }
    }
    "path pending".into()
}

async fn pair(args: &[String]) -> Result<()> {
    let payload = match arg_value(args, "--payload-file") {
        Some(f) => std::fs::read_to_string(f)?,
        None => args.iter().find(|a| a.starts_with(PAYLOAD_SCHEME)).cloned().ok_or("give a pairing payload")?,
    };
    let p = PairPayload::decode(&payload)?;
    drop(payload);
    if p.expires <= now() {
        return Err("this pairing code has expired; ask for a new one at the Mac".into());
    }
    let name = arg_value(args, "--name").unwrap_or_else(|| "test client".into());
    let ep = endpoint(&p.relay, p.relay_custom, args.iter().any(|a| a == "--relay-only")).await?;
    let _ = tokio::time::timeout(Duration::from_secs(10), ep.online()).await;
    let conn = tokio::time::timeout(Duration::from_secs(20), ep.connect(mac_addr(p.id, &p.relay), ALPN_PAIR))
        .await
        .map_err(|_| "timed out reaching the Mac")??;
    let (mut send, mut recv) = conn.open_bi().await?;
    let mut req = serde_json::to_vec(&PairRequest { v: 1, secret: p.secret.clone(), name: name.clone() })?;
    req.push(b'\n');
    send.write_all(&req).await?;
    send.finish()?;
    let body = tokio::time::timeout(Duration::from_secs(15), recv.read_to_end(4096))
        .await
        .map_err(|_| "no answer from the Mac")??;
    let resp: PairResponse = serde_json::from_slice(body.split(|b| *b == b'\n').next().unwrap_or(&[]))?;
    conn.close(0u32.into(), b"done");
    ep.close().await;
    if !resp.ok {
        return Err(format!("pairing refused: {}", resp.error.unwrap_or_default()).into());
    }
    let mac_name = resp.mac_name.unwrap_or(p.name);
    write_json(
        &dir().join("mac.json"),
        &MacRecord {
            id: p.id.to_string(),
            relay: p.relay.map(|r| r.to_string()),
            relay_custom: p.relay_custom,
            name: mac_name.clone(),
        },
    )?;
    println!("Paired with {mac_name} ({}) as {name:?}", short(&p.id));
    Ok(())
}

struct Link {
    ep: Endpoint,
    addr: EndpointAddr,
    conn: tokio::sync::Mutex<Option<Connection>>,
}

impl Link {
    async fn get(self: &Arc<Self>) -> Result<Connection> {
        let mut g = self.conn.lock().await;
        if let Some(c) = g.as_ref() {
            if c.close_reason().is_none() {
                return Ok(c.clone());
            }
            log(format!("link closed: {}", c.close_reason().map(|r| r.to_string()).unwrap_or_default()));
        }
        let t0 = std::time::Instant::now();
        let c = tokio::time::timeout(Duration::from_secs(20), self.ep.connect(self.addr.clone(), ALPN_LINK))
            .await
            .map_err(|_| "timed out reaching the Mac")??;
        log(format!("connected to Mac in {} ms ({})", t0.elapsed().as_millis(), selected_path(&c)));
        // Log path changes (direct <-> relay) for the test evidence.
        let watch = c.clone();
        tokio::spawn(async move {
            let mut last = String::new();
            while watch.close_reason().is_none() {
                let now = selected_path(&watch);
                let kind = now.split(' ').next().unwrap_or("").to_string();
                if kind != last {
                    log(format!("path: {now}"));
                    last = kind;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        });
        *g = Some(c.clone());
        Ok(c)
    }
}

async fn proxy(args: &[String]) -> Result<()> {
    let rec: MacRecord = read_json(&dir().join("mac.json"))?.ok_or("not paired yet: run `ao-link-client pair` first")?;
    let id: EndpointId = rec.id.parse()?;
    let relay: Option<RelayUrl> = rec.relay.as_deref().map(str::parse).transpose()?;
    let relay_only = args.iter().any(|a| a == "--relay-only");
    let listen = arg_value(args, "--listen").unwrap_or_else(|| "127.0.0.1:18444".into());
    let ep = endpoint(&relay, rec.relay_custom, relay_only).await?;
    let _ = tokio::time::timeout(Duration::from_secs(10), ep.online()).await;
    let link = Arc::new(Link { ep: ep.clone(), addr: mac_addr(id, &relay), conn: tokio::sync::Mutex::new(None) });
    let tcp = tokio::net::TcpListener::bind(&listen).await?;
    log(format!(
        "proxy http://{listen}/ -> {} ({}){}",
        rec.name,
        short(&id),
        if relay_only { " [relay only]" } else { "" }
    ));
    loop {
        let (sock, _) = tokio::select! {
            r = tcp.accept() => r?,
            _ = tokio::signal::ctrl_c() => break,
        };
        let link = link.clone();
        tokio::spawn(async move {
            let _ = sock.set_nodelay(true);
            let conn = match link.get().await {
                Ok(c) => c,
                Err(e) => {
                    log(format!("cannot reach the Mac: {e}"));
                    return;
                }
            };
            let (mut send, recv) = match conn.open_bi().await {
                Ok(s) => s,
                Err(e) => {
                    log(format!("stream refused: {e}"));
                    return;
                }
            };
            if send.write_all(&[STREAM_VERSION, TARGET_BRIDGE]).await.is_err() {
                log(format!("stream refused: {}", conn.close_reason().map(|r| r.to_string()).unwrap_or_default()));
                return;
            }
            let (r, w) = sock.into_split();
            pipe(r, w, send, recv).await;
        });
    }
    ep.close().await;
    Ok(())
}

#[tokio::main]
async fn main() {
    init_tracing();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let res = match args.first().map(String::as_str) {
        Some("pair") => pair(&args[1..]).await,
        Some("proxy") => proxy(&args[1..]).await,
        Some("id") => {
            let d = dir();
            ensure_private_dir(&d).and_then(|_| load_or_create_key(&d.join("secret.key"))).map(|k| println!("{}", k.public()))
        }
        _ => {
            eprintln!("usage: ao-link-client pair (--payload-file F | PAYLOAD) [--name N] [--relay-only]\n       ao-link-client proxy [--listen ADDR] [--relay-only]\n       ao-link-client id");
            std::process::exit(2);
        }
    };
    if let Err(e) = res {
        eprintln!("ao-link-client: {e}");
        std::process::exit(1);
    }
}
