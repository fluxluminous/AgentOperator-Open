#!/bin/bash
# Simulator check of a message's status sounds away from the page (ActionTalk.swift StatusCues,
# simtest-statuscues.js) against the mock bridge (web/dev/mock_server.py), with a simulated Push
# to Talk channel (FV_PTT_SIM=1). Headless (simctl only). The Mac's output is muted for the run
# and put back as it was: nothing is heard.
#   ios/scripts/simtest-statuscues.sh [--no-build]     (SIM=<udid> to choose the simulator)
# Prints FVSELFTEST and status-cue lines, then PASS or FAIL. The simulator is shut down after.
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
WEB="$IOS/../web"
PORT="${MOCK_PORT:-8079}"
BUNDLE_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["appId"])' "$IOS/capacitor.config.json")"
[ "${1:-}" = "--no-build" ] || "$IOS/scripts/build.sh" --sim
SIM="${SIM:-$(xcrun simctl list devices available -j | python3 -c '
import json,sys
d=json.load(sys.stdin)["devices"]
for rt,devs in sorted(d.items(), reverse=True):
    if "iOS" in rt:
        for x in devs:
            if x["name"].startswith("iPhone") and x["state"] == "Shutdown": print(x["udid"]); sys.exit()
')}"
WAS_MUTED="$(osascript -e 'output muted of (get volume settings)' 2>/dev/null || echo unknown)"
osascript -e 'set volume with output muted' 2>/dev/null || true
# Kept muted for the whole run, even if something else unmutes meanwhile.
( while sleep 1; do osascript -e 'set volume with output muted' 2>/dev/null || true; done ) &
KEEPMUTE=$!
MOCK=""
cleanup() {
    [ -n "$MOCK" ] && kill "$MOCK" 2>/dev/null || true
    kill "$KEEPMUTE" 2>/dev/null || true
    xcrun simctl spawn "$SIM" defaults delete "$BUNDLE_ID" bridge_url 2>/dev/null || true
    xcrun simctl shutdown "$SIM" 2>/dev/null || true
    if [ "$WAS_MUTED" = "false" ]; then osascript -e 'set volume without output muted' 2>/dev/null || true; fi
}
trap cleanup EXIT
xcrun simctl boot "$SIM" 2>/dev/null || true
xcrun simctl bootstatus "$SIM" -b >/dev/null
sleep 10
xcrun simctl install "$SIM" "$IOS/build/sim/Build/Products/Debug-iphonesimulator/App.app"
xcrun simctl privacy "$SIM" grant microphone "$BUNDLE_ID" || true
python3 "$WEB/dev/mock_server.py" --port "$PORT" >"$IOS/build/mock-statuscues.log" 2>&1 &
MOCK=$!
sleep 1
xcrun simctl spawn "$SIM" defaults write "$BUNDLE_ID" bridge_url "http://127.0.0.1:$PORT/?mock=1"
LOG="$IOS/build/simtest-statuscues.log"
: > "$LOG"
SIMCTL_CHILD_FV_PTT_SIM=1 SIMCTL_CHILD_FV_SELFTEST_JS="$(cat "$IOS/scripts/simtest-statuscues.js")" \
    xcrun simctl launch --console-pty --terminate-running-process "$SIM" "$BUNDLE_ID" >"$LOG" 2>&1 &
PID=$!
for _ in $(seq 1 150); do
    grep -qE "FVSELFTEST (PASS|FAIL)" "$LOG" && break
    sleep 2
done
kill "$PID" 2>/dev/null || true
xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
grep -E "FVSELFTEST|status-cue" "$LOG" | sed 's/^.*FVSELFTEST/FVSELFTEST/; s/^.*ActionTalk: /ActionTalk: /' | head -160
grep -qE "FVSELFTEST PASS" "$LOG"
