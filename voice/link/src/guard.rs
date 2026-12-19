//! The HTTP guard in front of the bridge.
//!
//! The sidecar reaches the bridge from 127.0.0.1, and the bridge trusts 127.0.0.1 for its
//! `/api/admin/*` routes (drain, reload, client and event logs: `_local_only` in
//! voice/bridge/app/main.py). Without a guard every paired device could call them. So the
//! sidecar reads the head of each request and refuses those paths before a byte reaches the
//! bridge.
//!
//! To make and "the request the bridge runs" the same thing, a link
//! stream carries exactly ONE request:
//!  - the head must be strictly formed (CRLF only, no folded lines, one Content-Length);
//!  - a plain request is forwarded with `Connection: close` and at most Content-Length body
//!    bytes; anything after that is dropped, so a second request cannot ride along unseen;
//!  - chunked request bodies are refused (no client of ours sends them);
//!  - a WebSocket upgrade (GET, `Upgrade: websocket`) is checked the same way and then piped
//!    raw: the bridge speaks WebSocket on that connection from then on, never HTTP again.
//!
//! The sidecar also names the calling device to the bridge in `X-AO-Link-Device` (and drops
//! any such header the device sent), so the bridge can tell link traffic apart later. It drops
//! `X-Forwarded-*`, `X-Real-IP` and `Forwarded` too, so a device cannot claim an address.

/// Largest request head accepted (request line plus headers).
pub const MAX_HEAD: usize = 64 * 1024;
/// Header the sidecar sets on every forwarded request: the paired device's public id.
pub const DEVICE_HEADER: &str = "X-AO-Link-Device";

#[derive(Debug, PartialEq)]
pub enum Body {
    /// Forward exactly this many body bytes, then nothing more from the device.
    Length(u64),
    /// WebSocket upgrade: raw bytes both ways until either side closes.
    Raw,
}

#[derive(Debug, PartialEq)]
pub struct Forward {
    /// The head to send to the bridge (rewritten, ends with an empty line).
    pub head: Vec<u8>,
    pub body: Body,
}

#[derive(Debug, PartialEq)]
pub enum Verdict {
    Forward(Forward),
    /// Answer with this status and reason, and close the stream.
    Refuse(u16, &'static str),
}

/// Index just past the first empty line (CRLF CRLF), if the head is complete.
pub fn head_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4)
}

fn is_token(s: &[u8]) -> bool {
    !s.is_empty() && s.iter().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(b))
}

fn pct_decode(s: &[u8]) -> Vec<u8> {
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        if s[i] == b'%' && i + 2 < s.len() {
            if let (Some(a), Some(b)) = (hex(s[i + 1]), hex(s[i + 2])) {
                out.push(a * 16 + b);
                i += 3;
                continue;
            }
        }
        out.push(s[i]);
        i += 1;
    }
    out
}

/// True when the request target names a route the bridge keeps for the Mac itself.
/// Deliberately wider than the bridge's own matching: percent-encoding (decoded up to three
/// times), upper case, doubled slashes, backslashes and `.` segments are all folded first,
/// and the path is refused if `/api/admin` appears anywhere in it.
pub fn is_local_only_path(target: &[u8]) -> bool {
    let path = target.split(|b| *b == b'?' || *b == b'#').next().unwrap_or(target);
    let mut cur = path.to_vec();
    for _ in 0..4 {
        let folded: Vec<u8> = cur.iter().map(|b| if *b == b'\\' { b'/' } else { b.to_ascii_lowercase() }).collect();
        let segs: Vec<&[u8]> =
            folded.split(|b| *b == b'/').filter(|s| !s.is_empty() && *s != b".").collect();
        // Also check the path with `..` segments resolved: the bridge does not resolve them
        // today, but a proxy or server that does would turn /api/x/../admin into /api/admin.
        let mut resolved: Vec<&[u8]> = Vec::new();
        for s in &segs {
            if *s == b".." {
                resolved.pop();
            } else {
                resolved.push(s);
            }
        }
        let admin = |v: &[&[u8]]| v.windows(2).any(|w| w[0] == b"api" && w[1].starts_with(b"admin"));
        if admin(&segs) || admin(&resolved) {
            return true;
        }
        let next = pct_decode(&cur);
        if next == cur {
            break;
        }
        cur = next;
    }
    false
}

/// Check one request head (everything up to and including the empty line) and build what
/// is sent to the bridge. `device` is the caller's public id (hex).
pub fn inspect(head: &[u8], device: &str) -> Verdict {
    inspect_as(head, device, false)
}

/// As `inspect`; `review` marks a device paired with a review code (review.rs): the bridge then
/// sees `X-AO-Link-Scope: review` and keeps access management away from it.
pub fn inspect_as(head: &[u8], device: &str, review: bool) -> Verdict {
    use Verdict::Refuse;
    if head.len() > MAX_HEAD {
        return Refuse(431, "request head too large");
    }
    if !head.ends_with(b"\r\n\r\n") {
        return Refuse(400, "bad request");
    }
    // Only CRLF line ends, no other control bytes: a lone CR or LF is where two parsers
    // can disagree about where a header ends.
    let body = &head[..head.len() - 4];
    for (i, b) in body.iter().enumerate() {
        match *b {
            b'\r' if body.get(i + 1) != Some(&b'\n') => return Refuse(400, "bad request"),
            b'\n' if i == 0 || body[i - 1] != b'\r' => return Refuse(400, "bad request"),
            b'\r' | b'\n' | b'\t' => {}
            0..=31 | 127 => return Refuse(400, "bad request"),
            _ => {}
        }
    }
    let mut lines = body.split(|b| *b == b'\n').map(|l| l.strip_suffix(b"\r").unwrap_or(l));
    let request_line = lines.next().unwrap_or(b"");
    let parts: Vec<&[u8]> = request_line.split(|b| *b == b' ').collect();
    if parts.len() != 3 || !is_token(parts[0]) || parts[2] != b"HTTP/1.1" {
        return Refuse(400, "bad request");
    }
    let (method, target) = (parts[0], parts[1]);
    if !target.starts_with(b"/") {
        return Refuse(400, "bad request");
    }
    if is_local_only_path(target) {
        return Refuse(403, "this path is only for the Mac itself");
    }

    let mut kept: Vec<&[u8]> = Vec::new();
    let mut content_length: Option<u64> = None;
    let (mut upgrade_ws, mut conn_upgrade) = (false, false);
    for line in lines {
        if line.is_empty() || line[0] == b' ' || line[0] == b'\t' {
            return Refuse(400, "bad request");
        }
        let Some(colon) = line.iter().position(|b| *b == b':') else {
            return Refuse(400, "bad request");
        };
        let (name, value) = (&line[..colon], &line[colon + 1..]);
        if !is_token(name) {
            return Refuse(400, "bad request");
        }
        let lname = name.to_ascii_lowercase();
        let value_trim: Vec<u8> = {
            let v = value.iter().copied().skip_while(|b| *b == b' ' || *b == b'\t').collect::<Vec<u8>>();
            let end = v.iter().rposition(|b| *b != b' ' && *b != b'\t').map(|i| i + 1).unwrap_or(0);
            v[..end].to_vec()
        };
        match lname.as_slice() {
            b"content-length" => {
                if content_length.is_some() || value_trim.is_empty() || !value_trim.iter().all(u8::is_ascii_digit) {
                    return Refuse(400, "bad request");
                }
                match std::str::from_utf8(&value_trim).ok().and_then(|s| s.parse::<u64>().ok()) {
                    Some(n) => content_length = Some(n),
                    None => return Refuse(400, "bad request"),
                }
                kept.push(line);
            }
            b"transfer-encoding" => return Refuse(411, "send a Content-Length"),
            b"connection" => {
                conn_upgrade |= value_trim
                    .split(|b| *b == b',')
                    .any(|t| t.trim_ascii().eq_ignore_ascii_case(b"upgrade"));
            }
            b"upgrade" => upgrade_ws |= value_trim.eq_ignore_ascii_case(b"websocket"),
            b"keep-alive" | b"proxy-connection" => {}
            n if n.starts_with(b"x-ao-link-") => {}
            // Client address claims: the bridge (uvicorn trusts proxy headers from 127.0.0.1,
            // which is where the sidecar connects from) must never take a device's word for
            // where it is. The whole X-Forwarded-* family goes, Proto and Host included.
            b"x-real-ip" | b"forwarded" => {}
            n if n.starts_with(b"x-forwarded-") => {}
            _ => kept.push(line),
        }
    }
    let websocket = method == b"GET" && upgrade_ws && conn_upgrade;
    if websocket && content_length.unwrap_or(0) != 0 {
        return Refuse(400, "bad request");
    }

    let mut out = Vec::with_capacity(head.len() + 96);
    out.extend_from_slice(request_line);
    out.extend_from_slice(b"\r\n");
    for l in kept {
        out.extend_from_slice(l);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(format!("{DEVICE_HEADER}: {device}\r\n").as_bytes());
    if review {
        out.extend_from_slice(format!("{}: review\r\n", crate::review::SCOPE_HEADER).as_bytes());
    }
    if websocket {
        out.extend_from_slice(b"Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
        Verdict::Forward(Forward { head: out, body: Body::Raw })
    } else {
        out.extend_from_slice(b"Connection: close\r\n\r\n");
        Verdict::Forward(Forward { head: out, body: Body::Length(content_length.unwrap_or(0)) })
    }
}

/// A complete, minimal answer for a refused request.
pub fn refusal(status: u16, reason: &str) -> Vec<u8> {
    let phrase = match status {
        400 => "Bad Request",
        403 => "Forbidden",
        408 => "Request Timeout",
        411 => "Length Required",
        431 => "Request Header Fields Too Large",
        502 => "Bad Gateway",
        _ => "Error",
    };
    let body = format!("{{\"error\":\"{reason}\",\"by\":\"ao-link\"}}\n");
    format!(
        "HTTP/1.1 {status} {phrase}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fwd(head: &str) -> Forward {
        match inspect(head.as_bytes(), "dev1") {
            Verdict::Forward(f) => f,
            Verdict::Refuse(c, why) => panic!("refused {c} {why}: {head:?}"),
        }
    }
    fn refused(head: &str) -> u16 {
        match inspect(head.as_bytes(), "dev1") {
            Verdict::Refuse(c, _) => c,
            Verdict::Forward(_) => panic!("forwarded: {head:?}"),
        }
    }

    #[test]
    fn plain_get_is_closed_and_tagged() {
        let f = fwd("GET /api/health HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\nKeep-Alive: 5\r\n\r\n");
        let s = String::from_utf8(f.head).unwrap();
        assert_eq!(s, "GET /api/health HTTP/1.1\r\nHost: x\r\nX-AO-Link-Device: dev1\r\nConnection: close\r\n\r\n");
        assert_eq!(f.body, Body::Length(0));
    }

    #[test]
    fn post_keeps_its_length() {
        let f = fwd("POST /api/upload?session_id=a HTTP/1.1\r\nHost: x\r\nContent-Length: 12\r\nContent-Type: a/b\r\n\r\n");
        assert_eq!(f.body, Body::Length(12));
        let s = String::from_utf8(f.head).unwrap();
        assert!(s.contains("Content-Length: 12\r\n") && s.ends_with("Connection: close\r\n\r\n"));
    }

    #[test]
    fn websocket_upgrade_is_raw() {
        let f = fwd("GET /api/sessions/a/stream HTTP/1.1\r\nHost: x\r\nUpgrade: WebSocket\r\nConnection: keep-alive, Upgrade\r\nSec-WebSocket-Key: k\r\n\r\n");
        assert_eq!(f.body, Body::Raw);
        let s = String::from_utf8(f.head).unwrap();
        assert!(s.contains("Sec-WebSocket-Key: k\r\n"));
        assert!(s.ends_with("Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n"));
    }

    #[test]
    fn other_upgrades_are_not_raw() {
        // uvicorn ignores an unknown Upgrade and keeps the connection alive as HTTP; here it
        // becomes a plain one-request stream with the Upgrade header gone.
        let f = fwd("GET /api/health HTTP/1.1\r\nUpgrade: h2c\r\nConnection: Upgrade\r\n\r\n");
        assert_eq!(f.body, Body::Length(0));
        assert!(!String::from_utf8(f.head).unwrap().to_lowercase().contains("upgrade"));
        let f = fwd("POST /api/x HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
        assert_eq!(f.body, Body::Length(0));
    }

    #[test]
    fn admin_paths_are_refused_in_every_spelling() {
        for t in [
            "/api/admin/drain",
            "/api/admin",
            "/api/admin/health?x=1",
            "/API/Admin/clients",
            "//api//admin/events",
            "/api/./admin/events",
            "/api/%61dmin/drain",
            "/api/%2561dmin/drain",
            "/%61pi/admin/drain",
            "/api%2Fadmin%2Fdrain",
            "/api\\admin\\drain",
            "/x/../api/admin/drain",
            "/api/x/../admin/drain",
            "/api/x/%2E%2E/admin/drain",
            "/api/administrator",
        ] {
            assert_eq!(refused(&format!("POST {t} HTTP/1.1\r\nHost: x\r\n\r\n")), 403, "{t}");
            assert_eq!(
                refused(&format!("GET {t} HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")),
                403,
                "{t} as websocket"
            );
        }
        for t in ["/api/health", "/api/sessions/admin/stream", "/admin", "/api/uploads/a.png?admin=1", "/"] {
            fwd(&format!("GET {t} HTTP/1.1\r\nHost: x\r\n\r\n"));
        }
    }

    #[test]
    fn ambiguous_heads_are_refused() {
        assert_eq!(refused("GET /a HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n"), 411);
        assert_eq!(refused("POST /a HTTP/1.1\r\nContent-Length: 1\r\nContent-Length: 1\r\n\r\n"), 400);
        assert_eq!(refused("POST /a HTTP/1.1\r\nContent-Length: +1\r\n\r\n"), 400);
        assert_eq!(refused("POST /a HTTP/1.1\r\nContent-Length: 1, 1\r\n\r\n"), 400);
        assert_eq!(refused("GET /a HTTP/1.1\r\nA: b\n\r\n\r\n"), 400, "bare LF");
        assert_eq!(refused("GET /a HTTP/1.1\r\nA: b\rC: d\r\n\r\n"), 400, "bare CR");
        assert_eq!(refused("GET /a HTTP/1.1\r\nA: b\r\n c\r\n\r\n"), 400, "folded line");
        assert_eq!(refused("GET /a HTTP/1.1\r\nA : b\r\n\r\n"), 400, "space before colon");
        assert_eq!(refused("GET /a HTTP/1.1\r\nno colon\r\n\r\n"), 400);
        assert_eq!(refused("GET /a  HTTP/1.1\r\n\r\n"), 400, "two spaces");
        assert_eq!(refused("GET /a HTTP/1.0\r\n\r\n"), 400);
        assert_eq!(refused("GET http://x/api/admin/drain HTTP/1.1\r\n\r\n"), 400, "absolute form");
        assert_eq!(refused("GET /a\0 HTTP/1.1\r\n\r\n"), 400);
        assert_eq!(refused("\r\nGET /a HTTP/1.1\r\n\r\n"), 400, "leading blank line");
        assert_eq!(refused("GET /a HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nContent-Length: 5\r\n\r\n"), 400);
    }

    #[test]
    fn a_device_cannot_name_itself() {
        let f = fwd("GET /a HTTP/1.1\r\nX-AO-Link-Device: someone-else\r\nx-ao-link-anything: 1\r\n\r\n");
        let s = String::from_utf8(f.head).unwrap();
        assert!(!s.contains("someone-else") && !s.contains("anything"));
        assert!(s.contains("X-AO-Link-Device: dev1\r\n"));
    }

    #[test]
    fn a_device_cannot_claim_an_address() {
        let f = fwd("GET /a HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 127.0.0.1\r\nx-real-ip: 127.0.0.1\r\n\
                     FORWARDED: for=127.0.0.1;proto=https\r\nX-Forwarded-Proto: https\r\nX-Forwarded-Host: evil\r\n\
                     Accept: */*\r\n\r\n");
        let s = String::from_utf8(f.head).unwrap();
        assert_eq!(s, "GET /a HTTP/1.1\r\nHost: x\r\nAccept: */*\r\nX-AO-Link-Device: dev1\r\nConnection: close\r\n\r\n");
        // The same on a WebSocket upgrade, and lookalike names are kept.
        let f = fwd("GET /api/sessions/a/stream HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
                     X-Forwarded-For: 10.0.0.1, 127.0.0.1\r\nX-Forwardedness: 1\r\nForwarded-By: x\r\n\r\n");
        let s = String::from_utf8(f.head).unwrap().to_ascii_lowercase();
        assert!(!s.contains("x-forwarded-for") && !s.contains("127.0.0.1"));
        assert!(s.contains("x-forwardedness: 1\r\n") && s.contains("forwarded-by: x\r\n"));
    }

    #[test]
    fn head_end_finds_the_empty_line() {
        assert_eq!(head_end(b"GET / HTTP/1.1\r\n\r\nBODY"), Some(18));
        assert_eq!(head_end(b"GET / HTTP/1.1\r\n"), None);
    }

    #[test]
    fn refusal_is_a_complete_response() {
        let r = String::from_utf8(refusal(403, "no")).unwrap();
        assert!(r.starts_with("HTTP/1.1 403 Forbidden\r\n") && r.contains("Connection: close") && r.ends_with("\n"));
    }

    #[test]
    fn review_devices_are_marked_and_cannot_mark_themselves() {
        let h = b"GET /a HTTP/1.1\r\nHost: x\r\nX-AO-Link-Scope: owner\r\n\r\n";
        let Verdict::Forward(f) = inspect_as(h, "dev1", true) else { panic!() };
        let s = String::from_utf8(f.head).unwrap();
        assert_eq!(s, "GET /a HTTP/1.1\r\nHost: x\r\nX-AO-Link-Device: dev1\r\nX-AO-Link-Scope: review\r\nConnection: close\r\n\r\n");
        let Verdict::Forward(f) = inspect_as(h, "dev1", false) else { panic!() };
        assert!(!String::from_utf8(f.head).unwrap().to_lowercase().contains("scope"));
    }
}
