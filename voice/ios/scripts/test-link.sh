#!/bin/bash
# Tests of the iPhone side of the link (no Tailscale), on a Mac, with no simulator and no Xcode.
#   ios/scripts/test-link.sh          unit tests of the decisions (LinkPure.swift)
#   ios/scripts/test-link.sh --e2e    plus: the app's own link code (LinkPure.swift, LinkCore.swift,
#                                     iroh's Swift binding) built as a command-line tool for macOS,
#                                     run against the real sidecar (voice/link) through n0's relays
# The e2e part writes only to a stub bridge on 127.0.0.1:18110 (voice/link/tests/stub_bridge.py),
# never to the live bridge. State lives in a temp dir; every process started is stopped.
# Plain swiftc only (never `swift build`: see LESSONS 2026-11-11 keychain).
set -uo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$IOS/native/App/App"
LINK="$IOS/../link"
PY=${PY:-$HOME/code/AgentOperator/voice/bridge/.venv/bin/python}
T=$(mktemp -d "${TMPDIR:-/tmp}/aolink-ios.XXXXXX")
chmod 700 "$T"
PIDS=()
FAILS=0
cleanup() {
  for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null; done 2>/dev/null
  wait 2>/dev/null
  rm -rf "$T"
}
trap cleanup EXIT

echo "== unit tests (LinkPure.swift)"
mkdir "$T/pure" && cp "$SRC/LinkPure.swift" "$T/pure/" && cp "$IOS/scripts/linktest/pure.swift" "$T/pure/main.swift"
(cd "$T/pure" && swiftc -O -o pure LinkPure.swift main.swift 2>&1 | grep -E "error" -A4)
"$T/pure/pure" | tail -1 | grep -q "^PASS" || { "$T/pure/pure" | grep -v "^ok"; echo "unit tests failed"; exit 1; }
"$T/pure/pure" | tail -1
[ "${1:-}" = "--e2e" ] || exit 0

pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
check() { local name=$1; shift; if "$@" >"$T/out" 2>&1; then pass "$name: $(tail -1 "$T/out" | cut -c1-110)"; else fail "$name: $(tail -3 "$T/out" | tr '\n' ' ' | cut -c1-200)"; fi; }
wait_for() { local i; for i in $(seq 1 "${2:-100}"); do eval "$1" && return 0; sleep 0.2; done; return 1; }
stop() { kill "$1" 2>/dev/null; wait "$1" 2>/dev/null; }

echo "== build: the phone's link code as a Mac command-line tool"
"$IOS/scripts/fetch-iroh.sh" || exit 1
X="$IOS/vendor/IrohLib/Iroh.xcframework/macos-arm64"
mkdir "$T/cli" && cp "$SRC/LinkPure.swift" "$SRC/LinkCore.swift" "$IOS/vendor/IrohLib/IrohLib.swift" "$T/cli/" && cp "$IOS/scripts/linktest/cli.swift" "$T/cli/main.swift"
(cd "$T/cli" && swiftc -O -swift-version 5 -o linktest LinkPure.swift LinkCore.swift IrohLib.swift main.swift \
    -I "$X/Headers" -L "$X" -liroh_ffi -framework SystemConfiguration -framework Network -framework CoreWLAN -framework Security \
    -Xlinker -dead_strip >"$T/build.log" 2>&1) || { grep -E "error" -A4 "$T/build.log" | head -40; echo "build failed"; exit 1; }
cp "$T/cli/linktest" "$T/linktest.stripped" && strip "$T/linktest.stripped" 2>/dev/null
echo "   linktest: $(($(stat -f %z "$T/linktest.stripped") / 1024)) KB stripped (all of iroh plus the link code, arm64 macOS: a guide to what the app gains)"
[ -x "$LINK/target/release/ao-link" ] || (cd "$LINK" && cargo build --release --locked 2>&1 | tail -2)
MAC="$LINK/target/release/ao-link"
SW="$T/cli/linktest"
export AO_LINK_TOKEN="tok-$(head -c 16 /dev/urandom | xxd -p)"
c() { curl -s -f -m 30 -H "x-ao-link-token: $AO_LINK_TOKEN" "$@"; }
code() { curl -s -m 30 -o "$T/body" -w '%{http_code}' "$@"; }
probe() { "$PY" "$LINK/tests/probe.py" "$@"; }

start_stub() { # port
  "$PY" "$LINK/tests/stub_bridge.py" "$1" >"$T/stub-$1.log" 2>&1 &
  PIDS+=($!); LAST=$!
  wait_for "curl -sf http://127.0.0.1:$1/api/health >/dev/null" 100 || { echo "stub $1 did not start"; exit 1; }
}
start_mac() { # home bridge [extra]
  AO_LINK_HOME=$T/$1 "$MAC" serve --bridge "$2" "${@:3}" >>"$T/$1.log" 2>&1 &
  PIDS+=($!); LAST=$!
  wait_for "[ -f $T/$1/status.json ]" 150 || { fail "sidecar $1 did not start"; cat "$T/$1.log"; exit 1; }
}
start_phone() { # home port [args]
  AO_LINK_CLIENT_HOME=$T/$1 "$SW" proxy --listen "$2" "${@:3}" >"$T/$1-$2.log" 2>&1 &
  PIDS+=($!); LAST=$!
  wait_for "nc -z 127.0.0.1 $2 2>/dev/null" 100 || fail "phone proxy $1 on $2 did not start"
}
pair() { # machome phonehome name
  rm -f "$T/payload"
  AO_LINK_HOME=$T/$1 "$MAC" pair --no-qr --payload-file "$T/payload" --ttl 60 >"$T/pair-$2.log" 2>&1 &
  local pp=$!
  wait_for "[ -s $T/payload ]" 50
  AO_LINK_CLIENT_HOME=$T/$2 "$SW" pair --payload-file "$T/payload" --name "$3" >"$T/out" 2>&1
  local rc=$?
  wait "$pp"
  return $rc
}
status_of() { grep "^status:" "$1" | tail -1; }

start_stub 18110
start_mac mac 127.0.0.1:18110

echo "== pairing with the pasted code (the simulator and this test have no camera)"
if pair mac phone "swift phone"; then pass "pair: $(cat "$T/out")"; else fail "pair: $(cat "$T/out")"; fi
grep -q "Paired: swift phone" "$T/pair-phone.log" && pass "the Mac reported the pairing" || fail "the Mac did not report"
cp "$T/payload" "$T/payload.used"
AO_LINK_CLIENT_HOME=$T/phoneX "$SW" pair --payload-file "$T/payload.used" --name again >"$T/out" 2>&1 && fail "used code accepted" || pass "the same code a second time: refused ($(tail -1 "$T/out" | cut -c1-90))"
sed -E 's/exp=[0-9]+/exp=1000/' "$T/payload.used" >"$T/payload.old"
AO_LINK_CLIENT_HOME=$T/phoneX "$SW" pair --payload-file "$T/payload.old" >"$T/out" 2>&1 && fail "expired code accepted" || pass "an expired code: refused on the phone ($(tail -1 "$T/out" | cut -c1-90))"
[ "$(stat -f '%Lp' "$T/phone/secret.key")" = 600 ] && pass "test key file is 0600 (the app keeps it in the Keychain)" || fail "key perms"

echo "== Link only, direct"
start_phone phone 18450 --mode link
PHONE=$LAST
B=http://127.0.0.1:18450
c0=$(code $B/api/health); [ "$c0" = 403 ] && grep -q ao-link-proxy "$T/body" && pass "no token: refused by the phone proxy (403), nothing sent to the Mac" || fail "no token -> $c0"
c0=$(code -H "x-ao-link-token: wrong" $B/api/health); [ "$c0" = 403 ] && pass "wrong token: 403" || fail "wrong token -> $c0"
c0=$(code -H "x-ao-link-token: $AO_LINK_TOKEN" -H "Host: evil.example:18450" $B/api/health); [ "$c0" = 403 ] && pass "another Host name: 403" || fail "bad host -> $c0"
c0=$(code -H "Cookie: ao_link=$AO_LINK_TOKEN" $B/api/health); [ "$c0" = 200 ] && pass "the cookie the web view carries: 200" || fail "cookie -> $c0"
c0=$(code -H "Accept: text/html" $B/); [ "$c0" = 200 ] && grep -q "location.reload" "$T/body" && pass "a page load before the cookie exists: the retry page" || fail "retry page -> $c0"
check "GET /api/health" c $B/api/health
check "GET /api/sessions" c $B/api/sessions
check "WebSocket ping/pong" probe ws "$B" stub-1
check "WebSocket echo (a typed message, stub)" probe echo "$B" stub-1
head -c 5000000 /dev/urandom >"$T/blob.bin"
check "upload 5 MB (a voice note or attachment, stub)" probe upload "$B" "$T/blob.bin"
check "SSE" probe sse "$B"
check "download 10 MB" sh -c "[ \$(curl -sf -H 'x-ao-link-token: $AO_LINK_TOKEN' '$B/api/big?n=10000000' | wc -c) -eq 10000000 ] && echo 10000000 bytes"
check "POST with a body comes back whole" sh -c "[ \"\$(curl -sf -H 'x-ao-link-token: $AO_LINK_TOKEN' --data-binary @$T/payload.old $B/api/echo | shasum)\" = \"\$(shasum <$T/payload.old)\" ] && echo same bytes"
check "10 parallel requests" sh -c "for i in 1 2 3 4 5 6 7 8 9 10; do curl -sf -H 'x-ao-link-token: $AO_LINK_TOKEN' $B/api/health -o /dev/null & done; wait && echo ok"
c0=$(code -H "x-ao-link-token: $AO_LINK_TOKEN" $B/api/admin/health); [ "$c0" = 403 ] && grep -q '"by":"ao-link"' "$T/body" && pass "admin path through the phone: refused by the Mac sidecar (403)" || fail "admin -> $c0 $(cat "$T/body")"
sleep 2
status_of "$T/phone-18450.log" | grep -q "route=link state=direct" && pass "$(status_of "$T/phone-18450.log")" || fail "status: $(status_of "$T/phone-18450.log")"
grep "link: connected" "$T/phone-18450.log" | head -1 | sed 's/^/   /'
echo "   latency stub local    : $(AO_LINK_TOKEN= probe latency http://127.0.0.1:18110/api/health 50)"
echo "   latency link direct   : $(probe latency $B/api/health 50)"

echo "== the Mac goes away and comes back"
MACPID=$(cat "$T/mac/status.json" | "$PY" -c "import sys,json; print(json.load(sys.stdin)['pid'])")
stop "$MACPID"; rm -f "$T/mac/status.json"
c0=$(code -H "x-ao-link-token: $AO_LINK_TOKEN" $B/api/health); [ "$c0" = 502 ] && pass "sidecar stopped: the phone proxy answers 502" || fail "sidecar stopped -> $c0"
start_mac mac 127.0.0.1:18110
wait_for "c $B/api/health >/dev/null" 150 && pass "sidecar back: reconnected by itself ($(grep -c 'link: connected' "$T/phone-18450.log") connects)" || fail "did not reconnect: $(tail -3 "$T/phone-18450.log")"

echo "== the app was frozen and comes back (iOS may have taken its sockets)"
kill -USR1 "$PHONE"
sleep 0.3
wait_for "c $B/api/health >/dev/null" 100 && pass "after a pause: new listener, new endpoint, answers again ($(grep -c 'link: connected' "$T/phone-18450.log") connects)" || fail "after a pause: $(tail -3 "$T/phone-18450.log")"
check "WebSocket after the pause" probe ws "$B" stub-1

echo "== unpaired phone (knows the Mac's id and relay, has its own key)"
mkdir -p "$T/stranger" && chmod 700 "$T/stranger" && cp "$T/phone/mac.json" "$T/stranger/"
start_phone stranger 18451 --mode link
c0=$(code -H "x-ao-link-token: $AO_LINK_TOKEN" http://127.0.0.1:18451/api/health); [ "$c0" = 502 ] && pass "unpaired: 502 from its own proxy, nothing reaches the bridge" || fail "unpaired -> $c0"
grep -q "refused unpaired device" "$T/mac.log" && pass "Mac log: refused unpaired device" || fail "no refusal in the Mac log"
wait_for "status_of $T/stranger-18451.log | grep -q 'state=refused'" 50 && pass "$(status_of "$T/stranger-18451.log")" || fail "stranger status: $(status_of "$T/stranger-18451.log")"
stop "$LAST"

echo "== Automatic: Tailscale when it answers, the link otherwise (a second stub plays the Tailscale URL)"
stop "$PHONE"
start_stub 18111
TS=$LAST
start_phone phone 18452 --mode auto --tailscale http://127.0.0.1:18111
PHONE=$LAST
A=http://127.0.0.1:18452
check "Automatic GET" c $A/api/health
status_of "$T/phone-18452.log" | grep -q "route=tailscale" && pass "Tailscale up: $(status_of "$T/phone-18452.log")" || fail "auto: $(status_of "$T/phone-18452.log")"
check "Automatic WebSocket over the Tailscale route" probe ws "$A" stub-1
check "Automatic upload over the Tailscale route" probe upload "$A" "$T/blob.bin"
check "keep-alive on the Tailscale route (one connection, many requests)" probe latency $A/api/health 20
stop "$TS"
check "Tailscale gone: the same address still answers" c $A/api/health
status_of "$T/phone-18452.log" | grep -q "route=link" && pass "fell back to the link: $(status_of "$T/phone-18452.log")" || fail "fallback: $(status_of "$T/phone-18452.log")"
check "WebSocket after the fallback" probe ws "$A" stub-1
start_stub 18111
echo "   waiting for the 20 s Tailscale re-check"
wait_for "status_of $T/phone-18452.log | grep -q 'tailscale=true'" 150 && c $A/api/health >/dev/null && status_of "$T/phone-18452.log" | grep -q "route=tailscale" && pass "Tailscale back: $(status_of "$T/phone-18452.log")" || fail "no return to Tailscale: $(status_of "$T/phone-18452.log")"
stop "$PHONE"
start_phone phone 18453 --mode tailscale --tailscale http://127.0.0.1:9
c0=$(code -H "x-ao-link-token: $AO_LINK_TOKEN" http://127.0.0.1:18453/api/health); [ "$c0" = 502 ] && pass "Tailscale only, Tailscale down: 502, the link is not used" || fail "tailscale only -> $c0"
stop "$LAST"

echo "== revoke at the Mac"
start_phone phone 18454 --mode link
PHONE=$LAST
V=http://127.0.0.1:18454
"$PY" - "$V" >"$T/heldws.log" 2>&1 <<'EOF' &
import asyncio, os, sys, websockets
async def main():
    async with websockets.connect(sys.argv[1].replace("http", "ws") + "/api/sessions/stub-1/stream",
                                  additional_headers={"x-ao-link-token": os.environ["AO_LINK_TOKEN"]}) as ws:
        await ws.send("ping"); await ws.recv(); print("held ws open", flush=True)
        try:
            await asyncio.wait_for(ws.recv(), 20); print("unexpected message")
        except websockets.ConnectionClosed:
            print("held ws closed by revoke")
        except asyncio.TimeoutError:
            print("held ws still open after 20 s")
asyncio.run(main())
EOF
WSP=$!
PIDS+=($WSP)
wait_for "grep -q 'held ws open' $T/heldws.log" 75
AO_LINK_HOME=$T/mac "$MAC" revoke "swift phone" >"$T/out" 2>&1 && pass "revoke: $(cat "$T/out")" || fail "revoke: $(cat "$T/out")"
wait "$WSP"
grep -q "closed by revoke" "$T/heldws.log" && pass "open WebSocket dropped on revoke" || fail "held ws: $(cat "$T/heldws.log")"
c0=$(code -H "x-ao-link-token: $AO_LINK_TOKEN" $V/api/health); [ "$c0" = 502 ] && pass "revoked phone: 502" || fail "revoked -> $c0"
wait_for "status_of $T/phone-18454.log | grep -q 'state=refused'" 50 && pass "$(status_of "$T/phone-18454.log")" || fail "revoked status: $(status_of "$T/phone-18454.log")"
stop "$PHONE"

echo "== forced relay (the sidecar runs with no IP transports, so the phone cannot go direct)"
start_mac macrelay 127.0.0.1:18110 --relay-only
if pair macrelay phoneR "relay phone"; then pass "pair over the relay: $(cat "$T/out")"; else fail "pair relay: $(cat "$T/out")"; fi
start_phone phoneR 18455 --mode link
R=http://127.0.0.1:18455
check "relay GET /api/health" c $R/api/health
check "relay WebSocket ping/pong" probe ws "$R" stub-1
check "relay upload 5 MB" probe upload "$R" "$T/blob.bin"
check "relay SSE" probe sse "$R"
sleep 2
status_of "$T/phoneR-18455.log" | grep -q "state=relayed" && pass "$(status_of "$T/phoneR-18455.log")" || fail "relay status: $(status_of "$T/phoneR-18455.log")"
grep -q "state=direct" "$T/phoneR-18455.log" && fail "went direct on a relay-only Mac" || pass "never went direct"
echo "   latency link relayed  : $(probe latency $R/api/health 30)"

echo "== nothing secret in the logs"
SECRET=$(sed -E 's/.*&s=([A-Z2-7]{26}).*/\1/' "$T/payload")
if grep -rqE "$SECRET|$AO_LINK_TOKEN|$(xxd -p -c 64 "$T/phone/secret.key")|$(xxd -p -c 64 "$T/mac/secret.key")" "$T"/*.log; then fail "a secret appears in a log"; else pass "pairing code, proxy token and both keys absent from all logs"; fi

echo
[ "$FAILS" = 0 ] && echo "ALL PASSED" || { echo "$FAILS FAILED"; echo "--- phone logs"; tail -n 15 "$T"/phone*.log; }
exit "$FAILS"
