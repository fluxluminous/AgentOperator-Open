#!/bin/bash
# Headless Chrome checks against the mock server (dev only).
#   voice/web/dev/cdp/run.sh gesture_cdp replay_cdp ...   (no args: all)
# Each check gets its own mock server (a free port, proven to be this run's by a per-run token)
# and its own muted headless Chrome (a free debug port, proven by that Chrome's own stderr
# naming it; a temp profile per check). Nothing here can read another run's page or touch another run's
# browser; only this run's processes and temp folders are stopped and removed.
# CDP_URL=http://... uses an existing server instead of a fresh mock. CDP_GREP / CDP_CUT filter
# the printed lines. CDP_TIMEOUT (seconds, default 300) bounds one check.
# Prints "== name" then the check's FAIL / ALL PASS / SOME FAILED lines, and a last line per
# check "RESULT name PASS|FAIL". Exit status: 0 when every check passed.
here="$(cd "$(dirname "$0")" && pwd)"
py="$here/../../../bridge/.venv/bin/python"
[ -x "$py" ] || py="$HOME/code/AgentOperator/voice/bridge/.venv/bin/python"
CH="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/cdp-run.XXXXXX")"
mpid=""; cpid=""
freeport() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
stop() {
  [ -n "$cpid" ] && kill -9 "$cpid" 2>/dev/null; cpid=""
  [ -n "$mpid" ] && kill "$mpid" 2>/dev/null; mpid=""
  wait 2>/dev/null
}
trap 'stop; rm -rf "$tmp"' EXIT
trap 'exit 130' INT TERM
loadgate() {  # the Mac is shared: wait while the 1-minute load average is above 20
  while :; do
    l=$(sysctl -n vm.loadavg | awk '{print int($2)}')
    [ "$l" -le 20 ] && return
    echo "   (load $l, waiting)"; sleep 15
  done
}
mock() {  # start a mock, wait until it answers with this run's token
  local port token
  port=$(freeport); token=$(openssl rand -hex 8)
  python3 "$here/../mock_server.py" --port "$port" --token "$token" >/dev/null 2>&1 &
  mpid=$!
  for _ in $(seq 1 100); do
    got=$(curl -s -m 2 "http://127.0.0.1:$port/mock/token" 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin).get("token",""))' 2>/dev/null)
    [ "$got" = "$token" ] && { url="http://127.0.0.1:$port/?mock=1"; return 0; }
    kill -0 "$mpid" 2>/dev/null || break
    sleep 0.2
  done
  echo "mock on $port is not this run's"; return 1
}
chrome() {  # $1 profile name; sets dbg and cpid
  dbg=$(freeport)
  "$CH" --headless=new --mute-audio --remote-debugging-port="$dbg" --user-data-dir="$tmp/$1" --no-first-run \
    --use-fake-ui-for-media-stream --use-fake-device-for-media-stream --autoplay-policy=no-user-gesture-required about:blank >/dev/null 2>"$tmp/$1.err" &
  cpid=$!
  for _ in $(seq 1 150); do
    grep -q "DevTools listening on ws://127.0.0.1:$dbg/" "$tmp/$1.err" 2>/dev/null && return 0
    kill -0 "$cpid" 2>/dev/null || break
    sleep 0.2
  done
  echo "Chrome on $dbg is not this run's"; return 1
}
tests=("$@"); [ ${#tests[@]} -eq 0 ] && tests=($(cd "$here" && ls *_cdp.py | sed 's/\.py$//'))
bad=0
for t in "${tests[@]}"; do
  t="${t%.py}"
  loadgate
  echo "== $t"
  ok=1
  if [ -n "$CDP_URL" ]; then url="$CDP_URL"; else mock || ok=0; fi
  [ $ok = 1 ] && { chrome "$t" || ok=0; }
  if [ $ok = 1 ]; then
    out=$(CDP_PORT="$dbg" perl -e 'alarm shift; exec @ARGV' "${CDP_TIMEOUT:-300}" "$py" -u "$here/$t.py" "$url" 2>&1)
    echo "$out" | grep -E "${CDP_GREP:-FAIL|ALL PASS|SOME FAILED|Error}" | cut -c1-${CDP_CUT:-220}
    echo "$out" | grep -q "ALL PASS" && ! echo "$out" | grep -q "SOME FAILED" || ok=0
  fi
  stop; rm -rf "${tmp:?}/$t" "${tmp:?}/$t.err"
  if [ $ok = 1 ]; then echo "RESULT $t PASS"; else echo "RESULT $t FAIL"; bad=1; fi
done
exit $bad
