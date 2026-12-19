# Agent Operator link (no Tailscale)

Lets a paired phone reach the bridge on this Mac (127.0.0.1:8010) from anywhere, with no
Tailscale and no account. Built on iroh 1.4.1 (QUIC, public-key identities, hole punching,
relay fallback, end to end encrypted). Tailscale keeps working unchanged beside it.

```
phone app: WKWebView -> http://127.0.0.1:P (in-app proxy) == iroh QUIC, E2E ==> ao-link serve (Mac) -> 127.0.0.1:8010
                                       direct on LAN or hole-punched; else via a relay (sees ciphertext only)
```

## Commands

| | |
|---|---|
| `voice/link/run.sh` | build if needed, run the sidecar in the foreground (`ao-link serve`) |
| `ao-link pair` | open a pairing window (5 min, single use) and draw the QR code in the terminal |
| `ao-link devices` | list paired devices |
| `ao-link revoke <id-prefix or name>` | remove a device; its live connection drops within about 1 s |
| `ao-link id` | print this Mac's endpoint id (public) |
| `ao-link review create [--days N] [--label T] [--payload-file F]` | make a review code (App Review on a demo Mac): same payload, default 30 days (max 90), reusable by up to 10 devices; printed only here |
| `ao-link review list` / `review revoke <id>` | list codes (state, uses, devices); turn one off and remove every device it paired |
| `ao-link-client pair --payload-file F` / `proxy --listen 127.0.0.1:18444 [--relay-only]` | test client playing the phone |
| `tests/e2e.sh` | end-to-end proof on one Mac (stub bridge for writes, live bridge read-only) |

`com.agentoperator.link.plist` is the launchd job installed by hand on the bridge Mac
(its paths are that Mac's; an installer that writes it with `$HOME` paths comes later). It raises
the open-file limit to 4096 (launchd's default soft limit is 256).

The endpoint never runs iroh's portmapper (UPnP, PCP, NAT-PMP): its UPnP discovery is SSDP
multicast, which can raise the macOS Local Network dialog. Relay and hole punching still work.

## State (`$AO_LINK_HOME`, default `~/.agentoperator/link`, dir 0700, files 0600)

- `secret.key`: the Mac's 32-byte ed25519 secret. Never printed or logged.
- `config.json` (optional): `{"relay": "n0" | "https://my-relay.example", "bridge": "127.0.0.1:8010", "pair_ttl_secs": 300, "mac_name": "..."}`.
  `relay: "n0"` (default) uses n0's free public relays and n0's DNS address lookup. A URL uses
  only that relay (a self-hosted `iroh-relay`) and no n0 service at all.
- `devices.json`: paired devices `{id (public key hex), name, paired_at, review?, until?}`. Fail closed if unreadable.
- `pairing.json`: exists only while a window is open; holds sha256 of the one-time secret, expiry, failure count.
- `review.json`: review codes (`src/review.rs`): id, label, sha256 of the secret, created, expires, revoked, uses. A review device carries `review` (code id) and `until` in devices.json, stops at `until`, and its requests reach the bridge with `X-AO-Link-Scope: review` (`voice/bridge/app/reviewscope.py`).
- `review-uses.jsonl`: one line per create, pair, refusal and revoke (time, code id, device id, name, result). Never a secret.
- `status.json`: written by the running sidecar (id, home relay, pid) for `ao-link pair`. No secrets.

## Protocol

Two ALPNs on one iroh endpoint.

**`agentoperator/link/1` (traffic).** The endpoint's after-handshake hook checks the remote key
(proven by the QUIC TLS handshake) against `devices.json` and rejects unknown keys with close
code 401 before any stream is accepted, so no byte from an unpaired device reaches the bridge.
Each bidirectional QUIC stream carries exactly one TCP connection to the bridge:

```
opener -> 0x01 (stream version) 0x00 (target: bridge)   then raw TCP bytes both ways
```

EOF maps to QUIC `finish` and back to TCP shutdown; errors reset the stream. HTTP, keep-alive,
WebSocket upgrades, SSE and uploads all ride this unchanged, because the bridge just sees a TCP
client on 127.0.0.1. The phone side is a tiny local TCP listener that opens one stream per
accepted socket over a single long-lived connection. Target byte values other than 0 are
reserved (1 = ssh for the fleet later) and refused today.

**`agentoperator/pair/1` (pairing).** Accepted only while `pairing.json` exists and is unexpired.
The device opens one stream and sends one JSON line `{"v":1,"secret":"<26 char base32>","name":"Casey's iPhone"}`.
The Mac compares sha256(secret) in constant time; on a match it deletes the window first
(single use), then adds the device key; it answers `{"ok":true,"mac_name":"..."}`. Five wrong
codes close the window.

**QR payload** (a URL so the phone camera can hand it to the app later):

```
agentoperator://pair?v=1&id=<mac endpoint id hex>&relay=<home relay url>&s=<one-time secret>&exp=<unix>&n=<mac name>
```

## The HTTP guard (`src/guard.rs`)
The sidecar reaches the bridge from 127.0.0.1, and the bridge trusts 127.0.0.1 for
`/api/admin/*` (drain, reload, client and event logs). So the sidecar reads the head of every
request and answers 403 itself for those paths, in any spelling (percent-encoded, upper case,
doubled slashes, backslashes). To keep "the head that was checked" and "the request the bridge
runs" the same thing, a stream carries exactly one request: it is forwarded with
`Connection: close` and at most `Content-Length` body bytes, chunked request bodies get 411,
malformed heads get 400, and only a real WebSocket upgrade is piped raw. Every forwarded
request carries `X-AO-Link-Device: <device id>` (a value sent by the device is dropped), so
the bridge can tell link traffic apart later. `X-Forwarded-*`, `X-Real-IP` and `Forwarded` from
the device are dropped too: uvicorn trusts proxy headers from 127.0.0.1, so a device could
otherwise claim any client address. `ao-link serve --relay-only` is a test switch
(no IP transports, every device is forced onto the relay).

## Not done here

Bridge-side device identity (the bridge still sees every link client as 127.0.0.1), Keychain
storage, the 127.0.0.1 QR web page, the phone side. See the handoff
`~/.agentoperator/operator/handoff/link-mac-side-2026-11-11.md`.
