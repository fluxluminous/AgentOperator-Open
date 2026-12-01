#!/bin/bash
# Simulator check of the lock screen talk button (PushToTalkLink.swift, web/locktalk.js) against
# the mock bridge (web/dev/mock_server.py), no live bridge needed. The simulator has no
# PushToTalk framework, so FV_PTT_SIM=1 makes the shell use a simulated channel; capture, the
# file on disk, the page hand-off and the app's own send are the real code.
#   ios/scripts/simtest-ptt.sh [--no-build]
# Prints FVSELFTEST and PushToTalk lines, then PASS or FAIL. The app's Bridge URL setting is
# pointed at the mock for the run and cleared afterwards; the simulator is shut down after.
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
WEB="$IOS/../web"
PORT="${MOCK_PORT:-8075}"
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
xcrun simctl boot "$SIM" 2>/dev/null || true
xcrun simctl bootstatus "$SIM" -b >/dev/null
sleep 10 # a cold-booted simulator printed nothing for the first launch (twice)
xcrun simctl install "$SIM" "$IOS/build/sim/Build/Products/Debug-iphonesimulator/App.app"
xcrun simctl privacy "$SIM" grant microphone "$BUNDLE_ID" || true
python3 "$WEB/dev/mock_server.py" --port "$PORT" >"$IOS/build/mock-ptt.log" 2>&1 &
MOCK=$!
trap 'kill $MOCK 2>/dev/null || true; xcrun simctl spawn "$SIM" defaults delete "$BUNDLE_ID" bridge_url 2>/dev/null || true; xcrun simctl shutdown "$SIM" 2>/dev/null || true' EXIT
sleep 1
xcrun simctl spawn "$SIM" defaults write "$BUNDLE_ID" bridge_url "http://127.0.0.1:$PORT/?mock=1"
LOG="$IOS/build/simtest-ptt.log"
: > "$LOG"
SIMCTL_CHILD_FV_PTT_SIM=1 SIMCTL_CHILD_FV_SELFTEST_JS="$(cat "$IOS/scripts/simtest-ptt.js")" \
    xcrun simctl launch --console-pty --terminate-running-process "$SIM" "$BUNDLE_ID" >"$LOG" 2>&1 &
PID=$!
for _ in $(seq 1 120); do
    grep -qE "FVSELFTEST (PASS|FAIL)" "$LOG" && break
    sleep 2
done
kill "$PID" 2>/dev/null || true
xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
grep -E "FVSELFTEST|PushToTalk:" "$LOG" | sed 's/^.*FVSELFTEST/FVSELFTEST/; s/^.*PushToTalk:/PushToTalk:/' | head -80
grep -qE "FVSELFTEST PASS" "$LOG"
