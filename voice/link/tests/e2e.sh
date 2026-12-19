#!/bin/bash
# End-to-end proof of the link on one Mac, through n0's public relays.
# - Writes (upload, WS echo, SSE) go to a stub bridge on 127.0.0.1:18010, never the live one.
# - The live bridge on 127.0.0.1:8010 gets read-only traffic only: health, session list, one
#   WebSocket ping on an existing session. Set LIVE=0 to skip that part.
# All state lives in a temp dir (never ~/.agentoperator/link); every process started is stopped.
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
BIN=$HERE/target/release
PY=${PY:-$HOME/code/AgentOperator/voice/bridge/.venv/bin/python}
LIVE=${LIVE:-1}
T=$(mktemp -d "${TMPDIR:-/tmp}/aolink-e2e.XXXXXX")
chmod 700 "$T"
PIDS=()
FAILS=0
cleanup() {
  for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null; done 2>/dev/null
  wait 2>/dev/null
  rm -rf "$T"
}
trap cleanup EXIT
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
check() { local name=$1; shift; if "$@" >"$T/out" 2>&1; then pass "$name: $(tail -1 "$T/out")"; else fail "$name: $(tail -3 "$T/out" | tr '\n' ' ')"; fi; }
refused() { local name=$1; shift; if "$@" >"$T/out" 2>&1; then fail "$name: expected refusal, got $(tail -1 "$T/out")"; else pass "$name: refused ($(tail -1 "$T/out" | cut -c1-90))"; fi; }
wait_for() { local i; for i in $(seq 1 "${2:-100}"); do eval "$1" && return 0; sleep 0.2; done; return 1; }

mac() { AO_LINK_HOME=$T/$1 "$BIN/ao-link" "${@:2}"; }
cli() { AO_LINK_CLIENT_HOME=$T/$1 "$BIN/ao-link-client" "${@:2}"; }

stop() { kill "$1" 2>/dev/null; wait "$1" 2>/dev/null; }
start_mac() { # home bridge [extra serve args]
  AO_LINK_HOME=$T/$1 "$BIN/ao-link" serve --bridge "$2" "${@:3}" >"$T/$1.log" 2>&1 &
  PIDS+=($!)
  wait_for "[ -f $T/$1/status.json ]" 100 || { fail "sidecar $1 did not start"; cat "$T/$1.log"; exit 1; }
}
start_proxy() { # home port [--relay-only]
  AO_LINK_CLIENT_HOME=$T/$1 "$BIN/ao-link-client" proxy --listen "127.0.0.1:$2" "${@:3}" >"$T/$1-$2.log" 2>&1 &
  PIDS+=($!)
  LAST_PROXY=$!
  wait_for "nc -z 127.0.0.1 $2 2>/dev/null" 100 || fail "proxy $1 on $2 did not start"
}
pair_device() { # machome clienthome name [ttl]
  rm -f "$T/payload"
  mac "$1" pair --no-qr --payload-file "$T/payload" --ttl "${4:-60}" >"$T/pair-$2.log" 2>&1 &
  local pp=$!
  wait_for "[ -s $T/payload ]" 50
  cli "$2" pair --payload-file "$T/payload" --name "$3" >"$T/out" 2>&1
  local rc=$?
  wait "$pp"
  return $rc
}

echo "== stub bridge on 18010"
"$PY" "$HERE/tests/stub_bridge.py" 18010 >"$T/stub.log" 2>&1 &
PIDS+=($!)
wait_for "curl -sf http://127.0.0.1:18010/api/health >/dev/null" 100 || { echo "stub did not start"; exit 1; }

echo "== Mac sidecar (n0 public relays) -> stub"
start_mac mac 127.0.0.1:18010
grep "serving" "$T/mac.log" | sed -E 's/id [0-9a-f]{10}[0-9a-f]+/id <id>/'

echo "== pairing"
if pair_device mac phone "test phone"; then pass "pair: $(cat "$T/out")"; else fail "pair: $(cat "$T/out")"; fi
grep -q "Paired: test phone" "$T/pair-phone.log" && pass "Mac side reported the pairing" || fail "Mac side did not report"
[ ! -e "$T/mac/pairing.json" ] && pass "pairing window closed after use" || fail "pairing.json still present"
cp "$T/payload" "$T/payload.used"
refused "reusing the same QR code" cli phone2 pair --payload-file "$T/payload.used" --name intruder
perms=$(stat -f '%Lp' "$T/mac" "$T/mac/secret.key" "$T/mac/devices.json" | tr '\n' ' ' | sed 's/ $//')
[ "$perms" = "700 600 600" ] && pass "state perms dir/key/devices = $perms" || fail "perms $perms"

echo "== direct path (default)"
start_proxy phone 18444
PROXY_PHONE=$LAST_PROXY
B=http://127.0.0.1:18444
check "GET /api/health" sh -c "curl -sf $B/api/health"
check "GET /api/sessions" sh -c "curl -sf $B/api/sessions"
check "WebSocket ping/pong" "$PY" "$HERE/tests/probe.py" ws "$B" stub-1
check "WebSocket echo" "$PY" "$HERE/tests/probe.py" echo "$B" stub-1
head -c 5000000 /dev/urandom >"$T/blob.bin"
check "upload 5 MB" "$PY" "$HERE/tests/probe.py" upload "$B" "$T/blob.bin"
check "SSE" "$PY" "$HERE/tests/probe.py" sse "$B"
check "download 10 MB" sh -c "[ \$(curl -sf '$B/api/big?n=10000000' | wc -c) -eq 10000000 ] && echo 10000000 bytes"
check "10 parallel requests" sh -c "for i in 1 2 3 4 5 6 7 8 9 10; do curl -sf $B/api/health -o /dev/null & done; wait && echo ok"
sleep 1
echo "   path log: $(grep 'path:' "$T/phone-18444.log" | sed 's/.*path: //' | tr '\n' ';')"
grep "connected to Mac" "$T/phone-18444.log" | sed 's/.*\] /   /'
echo "   latency local : $("$PY" "$HERE/tests/probe.py" latency http://127.0.0.1:18010/api/health 50)"
echo "   latency link  : $("$PY" "$HERE/tests/probe.py" latency $B/api/health 50)"
echo "   new TCP each  : $("$PY" "$HERE/tests/probe.py" fresh $B/api/health 20)"

echo "== local-only paths (the bridge trusts 127.0.0.1 for /api/admin; the sidecar must not pass them)"
check "stub has the admin route (asked directly, not through the link)" sh -c "curl -sf http://127.0.0.1:18010/api/admin/health"
H0=$(curl -sf http://127.0.0.1:18010/api/hits)
code() { curl -s -o "$T/body" -w '%{http_code}' --path-as-is "$@"; }
for p in /api/admin/health /api/admin/health?x=1 /API/Admin/health //api//admin/health /api/%61dmin/health /api/%2561dmin/health /api/./admin/health '/api\\admin\\health'; do
  c=$(code "$B$p"); [ "$c" = 403 ] && grep -q ao-link "$T/body" && pass "GET $p refused by the sidecar (403)" || fail "GET $p -> $c $(head -c 80 "$T/body")"
done
c=$(code -X POST "$B/api/admin/drain"); [ "$c" = 403 ] && pass "POST /api/admin/drain refused (403)" || fail "POST admin drain -> $c"
# Two requests on one stream: the second must never reach the bridge, whatever comes first.
printf 'GET /api/health HTTP/1.1\r\nHost: __HOST__\r\n\r\nGET /api/admin/health HTTP/1.1\r\nHost: __HOST__\r\n\r\n' >"$T/two-gets"
printf 'POST /api/echo HTTP/1.1\r\nHost: __HOST__\r\nContent-Length: 4\r\n\r\nabcdPOST /api/admin/drain HTTP/1.1\r\nHost: __HOST__\r\nContent-Length: 0\r\n\r\n' >"$T/post-then-admin"
printf 'GET /api/health HTTP/1.1\r\nHost: __HOST__\r\nUpgrade: h2c\r\nConnection: Upgrade\r\n\r\nGET /api/admin/health HTTP/1.1\r\nHost: __HOST__\r\n\r\n' >"$T/fake-upgrade"
printf 'POST /api/echo HTTP/1.1\r\nHost: __HOST__\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /api/admin/health HTTP/1.1\r\nHost: __HOST__\r\n\r\n' >"$T/chunked"
printf 'POST /api/echo HTTP/1.1\r\nHost: __HOST__\r\nContent-Length: 0\r\nContent-Length: 44\r\n\r\nGET /api/admin/health HTTP/1.1\r\nHost: __HOST__\r\n\r\n' >"$T/two-lengths"
for f in two-gets post-then-admin fake-upgrade chunked two-lengths; do
  "$PY" "$HERE/tests/probe.py" raw "$B" "$T/$f" >"$T/raw.out" 2>&1
  n=$(grep -c '^HTTP/1.1 ' "$T/raw.out")
  if [ "$n" = 1 ] && ! grep -q '"admin"' "$T/raw.out"; then pass "one stream, two requests ($f): one answer ($(head -1 "$T/raw.out" | tr -d '\r')), admin not reached"; else fail "$f: $n answers: $(head -c 300 "$T/raw.out")"; fi
done
H1=$(curl -sf http://127.0.0.1:18010/api/hits)
[ "$H0" = "$H1" ] && pass "bridge saw no admin call through the link ($H1)" || fail "admin reached the bridge: before $H0 after $H1"
WHO=$(curl -sf -H 'X-AO-Link-Device: forged' "$B/api/whoami")
PHONE_ID=$(cli phone id)
echo "$WHO" | grep -q "\"device\":\"$PHONE_ID\"" && pass "bridge is told which device calls (a forged header is replaced)" || fail "whoami: $WHO"
echo "$WHO" | grep -q '"scope":null' && pass "a normal device carries no review scope" || fail "normal whoami: $WHO"
WHO=$(curl -sf -H 'X-Forwarded-For: 127.0.0.1' -H 'X-Real-IP: 127.0.0.1' -H 'Forwarded: for=127.0.0.1' "$B/api/whoami")
echo "$WHO" | grep -q '"forwarded":\[\]' && pass "forged X-Forwarded-For, X-Real-IP and Forwarded do not reach the bridge" || fail "forwarded headers reached the bridge: $WHO"
grep -q "refused local-only path" "$T/mac.log" && pass "Mac log: refused local-only path" || fail "no local-only refusal in the Mac log"

echo "== unpaired key"
mkdir -p "$T/phone2" && chmod 700 "$T/phone2" && cp "$T/phone/mac.json" "$T/phone2/"
start_proxy phone2 18446
refused "unpaired device GET /api/health" curl -sf -m 15 http://127.0.0.1:18446/api/health
grep -q "refused unpaired device" "$T/mac.log" && pass "Mac log: refused unpaired device" || fail "no refusal in Mac log"
stop "$LAST_PROXY"

echo "== revoke"
"$PY" - "$B" >"$T/heldws.log" 2>&1 <<'EOF' &
import asyncio, sys, websockets
async def main():
    async with websockets.connect(sys.argv[1].replace("http", "ws") + "/api/sessions/stub-1/stream") as ws:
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
wait_for "grep -q 'held ws open' $T/heldws.log" 50
mac mac revoke "test phone" >"$T/out" 2>&1 && pass "revoke: $(cat "$T/out")" || fail "revoke: $(cat "$T/out")"
wait "$WSP"
grep -q "closed by revoke" "$T/heldws.log" && pass "open WebSocket dropped on revoke" || fail "held ws: $(cat "$T/heldws.log")"
refused "revoked device GET /api/health" curl -sf -m 15 $B/api/health
grep -q "revoked: closing" "$T/mac.log" && pass "Mac log: revoked, closing its connection" || fail "no revoke line in Mac log"

echo "== expiry and wrong code"
rm -f "$T/payload"
mac mac pair --no-qr --payload-file "$T/payload" --ttl 10 >"$T/pair-exp.log" 2>&1 &
PP=$!
wait_for "[ -s $T/payload ]" 50
cp "$T/payload" "$T/payload.exp"
wait "$PP"
grep -q "expired" "$T/pair-exp.log" && pass "Mac: pairing code expired, nothing paired" || fail "expiry: $(cat "$T/pair-exp.log")"
refused "QR used after expiry" cli phone pair --payload-file "$T/payload.exp" --name late
rm -f "$T/payload"
mac mac pair --no-qr --payload-file "$T/payload" --ttl 60 >"$T/pair-wrong.log" 2>&1 &
PP=$!
wait_for "[ -s $T/payload ]" 50
sed -E 's/&s=[A-Z2-7]{26}/\&s=AAAAAAAAAAAAAAAAAAAAAAAAAA/' "$T/payload" >"$T/payload.wrong"
refused "wrong pairing code" cli phone2 pair --payload-file "$T/payload.wrong" --name guesser
if cli phone pair --payload-file "$T/payload" --name "test phone" >"$T/out" 2>&1; then pass "re-pair after a wrong guess: $(cat "$T/out")"; else fail "re-pair: $(cat "$T/out")"; fi
wait "$PP"

echo "== review code (long-lived, reusable, revocable)"
if mac mac review create --days 1 --label "e2e review" --payload-file "$T/review" >"$T/review-create.log" 2>&1; then pass "review create: $(cat "$T/review-create.log")"; else fail "review create: $(cat "$T/review-create.log")"; fi
RID=$(sed -nE 's/^Review code ([0-9a-f]{8}).*/\1/p' "$T/review-create.log")
check "review code pairs a first device" cli rphone1 pair --payload-file "$T/review" --name "review one"
check "the same review code pairs a second device" cli rphone2 pair --payload-file "$T/review" --name "review two"
start_proxy rphone1 18451
check "review device GET /api/health" sh -c "curl -sf -m 30 http://127.0.0.1:18451/api/health"
WHO=$(curl -sf -m 30 -H 'X-AO-Link-Scope: owner' http://127.0.0.1:18451/api/whoami); echo "$WHO" | grep -q '"scope":"review"' && pass "bridge sees X-AO-Link-Scope: review (a forged one is replaced)" || fail "review whoami: $WHO"
mac mac review list >"$T/out" 2>&1; grep -q "$RID  live .*uses 2 " "$T/out" && pass "review list: $(head -1 "$T/out")" || fail "review list: $(cat "$T/out")"
check "review revoke" mac mac review revoke "$RID"
sleep 2
refused "review device after revoke" curl -sf -m 15 http://127.0.0.1:18451/api/health
cli rphone3 pair --payload-file "$T/review" --name late >"$T/out" 2>&1; grep -q "turned off" "$T/out" && pass "revoked review code refused plainly: $(tail -1 "$T/out")" || fail "revoked code: $(cat "$T/out")"
n=$(grep -c '"device"' "$T/mac/review-uses.jsonl"); [ "$n" -ge 5 ] && pass "review uses logged ($n lines)" || fail "review log has $n lines"
stop "$LAST_PROXY"

echo "== relay-only path"
stop "$PROXY_PHONE"
start_proxy phone 18445 --relay-only
R=http://127.0.0.1:18445
check "relay GET /api/health" sh -c "curl -sf -m 30 $R/api/health"
check "relay WebSocket ping/pong" "$PY" "$HERE/tests/probe.py" ws "$R" stub-1
check "relay upload 5 MB" "$PY" "$HERE/tests/probe.py" upload "$R" "$T/blob.bin"
check "relay SSE" "$PY" "$HERE/tests/probe.py" sse "$R"
echo "   path log: $(grep 'path:' "$T/phone-18445.log" | sed 's/.*path: //' | tr '\n' ';')"
grep "connected to Mac" "$T/phone-18445.log" | sed 's/.*\] /   /'
grep -q "path: direct" "$T/phone-18445.log" && fail "relay-only proxy went direct" || pass "relay-only proxy never went direct"
echo "   latency relay : $("$PY" "$HERE/tests/probe.py" latency $R/api/health 30)"

echo "== configured relay (stands in for a self-hosted iroh-relay; no n0 DNS lookup on either side)"
CUSTOM=${CUSTOM_RELAY:-https://use1-1.relay.n0.iroh.link./}
start_mac maccustom 127.0.0.1:18010 --relay "$CUSTOM"
grep "serving" "$T/maccustom.log" | sed -E 's/.*relay /   relay /'
if pair_device maccustom phone4 "custom relay phone"; then pass "pair over the configured relay"; else fail "pair custom: $(cat "$T/out")"; fi
grep -q "rm=custom" "$T/payload" && pass "QR marks the relay as configured (rm=custom)" || fail "QR lacks rm=custom"
start_proxy phone4 18448 --relay-only
check "configured relay GET /api/health" sh -c "curl -sf -m 30 http://127.0.0.1:18448/api/health"
check "configured relay WebSocket ping/pong" "$PY" "$HERE/tests/probe.py" ws http://127.0.0.1:18448 stub-1
stop "$LAST_PROXY"

if [ "$LIVE" = 1 ]; then
  echo "== live bridge 127.0.0.1:8010 (read-only: health, session list, WS ping)"
  start_mac maclive 127.0.0.1:8010
  if pair_device maclive phone3 "live test"; then pass "pair (live sidecar)"; else fail "pair live: $(cat "$T/out")"; fi
  start_proxy phone3 18447
  L=http://127.0.0.1:18447
  check "live GET /api/health" sh -c "curl -sf $L/api/health"
  SID=$(curl -sf $L/api/sessions | "$PY" -c "import sys,json; d=json.load(sys.stdin); d=d.get('sessions',d) if isinstance(d,dict) else d; print(len(d)); print((d[0].get('session_id') or d[0].get('id')) if d else '')" 2>/dev/null)
  N=$(echo "$SID" | head -1); SID=$(echo "$SID" | sed -n 2p)
  [ -n "$N" ] && pass "live GET /api/sessions: $N sessions" || fail "live sessions"
  [ -n "$SID" ] && check "live WebSocket ping/pong" "$PY" "$HERE/tests/probe.py" ws "$L" "$SID"
  c=$(curl -s -o "$T/body" -w '%{http_code}' "$L/api/admin/health"); [ "$c" = 403 ] && grep -q ao-link "$T/body" && pass "live GET /api/admin/health refused by the sidecar (403), never sent to the bridge" || fail "live admin -> $c"
  echo "   path log: $(grep 'path:' "$T/phone3-18447.log" | sed 's/.*path: //' | tr '\n' ';')"
  echo "   latency live local: $("$PY" "$HERE/tests/probe.py" latency http://127.0.0.1:8010/api/health 30)"
  echo "   latency live link : $("$PY" "$HERE/tests/probe.py" latency $L/api/health 30)"
  stop "$LAST_PROXY"
  start_proxy phone3 18449 --relay-only
  check "live relay-only GET /api/health" sh -c "curl -sf -m 30 http://127.0.0.1:18449/api/health"
  echo "   latency live relay: $("$PY" "$HERE/tests/probe.py" latency http://127.0.0.1:18449/api/health 20)"
fi

echo "== no secrets in logs"
SECRET=$(sed -E 's/.*&s=([A-Z2-7]{26}).*/\1/' "$T/payload")
RSECRET=$(sed -E 's/.*&s=([A-Z2-7]{26}).*/\1/' "$T/review")
if grep -rq "$RSECRET" "$T"/*.log "$T/mac"/*.json "$T/mac"/*.jsonl; then fail "the review secret appears in a log or state file"; else pass "review secret absent from logs and state"; fi
KEYHEX=$(xxd -p -c 64 "$T/mac/secret.key")
CKEYHEX=$(xxd -p -c 64 "$T/phone/secret.key")
if grep -rqE "$SECRET|$KEYHEX|$CKEYHEX" "$T"/*.log; then fail "a secret appears in a log"; else pass "pairing secret and both secret keys absent from all logs"; fi

echo
[ "$FAILS" = 0 ] && echo "ALL PASSED" || echo "$FAILS FAILED"
exit "$FAILS"
