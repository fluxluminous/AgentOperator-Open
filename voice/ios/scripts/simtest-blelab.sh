#!/bin/bash
# Simulator check of the Bluetooth lab (BLELab.swift, BLELabCore.swift, web/blelab.js) against
# the mock bridge (web/dev/mock_server.py; the page's api/ble/* calls are answered inside the
# page by the test, standing in for voice/bridge/app/ble.py). Two launches:
#   1. FV_BLE_FAKE=1: the scripted fake radio (FakeTransport.bench()) behind the real engine,
#      plugin and page: scan, connect, discover, read, notify stream, blocked device, refused
#      write, Stop, the header indicator.
#   2. the real CoreBluetooth radio: the simulator has no Bluetooth LE, so a scan must come
#      back with the plain "No Bluetooth LE here" refusal (and the app must not crash).
#   ios/scripts/simtest-blelab.sh [--no-build]
# Prints FVSELFTEST and BLE lines, then PASS or FAIL. The simulator is shut down after.
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
WEB="$IOS/../web"
PORT="${MOCK_PORT:-8076}"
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
sleep 10 # a cold-booted simulator printed nothing for the first launch
xcrun simctl install "$SIM" "$IOS/build/sim/Build/Products/Debug-iphonesimulator/App.app"
python3 "$WEB/dev/mock_server.py" --port "$PORT" >"$IOS/build/mock-blelab.log" 2>&1 &
MOCK=$!
trap 'kill $MOCK 2>/dev/null || true; xcrun simctl spawn "$SIM" defaults delete "$BUNDLE_ID" bridge_url 2>/dev/null || true; xcrun simctl spawn "$SIM" defaults delete "$BUNDLE_ID" ble_allow 2>/dev/null || true; xcrun simctl spawn "$SIM" defaults delete "$BUNDLE_ID" ble_stopped 2>/dev/null || true; xcrun simctl shutdown "$SIM" 2>/dev/null || true' EXIT
sleep 1
xcrun simctl spawn "$SIM" defaults write "$BUNDLE_ID" bridge_url "http://127.0.0.1:$PORT/?mock=1"
ok=0
for mode in fake real; do
    LOG="$IOS/build/simtest-blelab-$mode.log"
    : > "$LOG"
    FAKE=""; [ "$mode" = fake ] && FAKE=1
    SIMCTL_CHILD_FV_BLE_FAKE="$FAKE" SIMCTL_CHILD_FV_SELFTEST_JS="window.__bleMode='$mode';$(cat "$IOS/scripts/simtest-blelab.js")" \
        xcrun simctl launch --console-pty --terminate-running-process "$SIM" "$BUNDLE_ID" >"$LOG" 2>&1 &
    PID=$!
    for _ in $(seq 1 90); do
        grep -qE "FVSELFTEST (PASS|FAIL)" "$LOG" && break
        sleep 2
    done
    kill "$PID" 2>/dev/null || true
    xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
    echo "== $mode radio"
    grep -E "FVSELFTEST" "$LOG" | sed 's/^.*FVSELFTEST/FVSELFTEST/' | head -60
    grep -qE "FVSELFTEST PASS" "$LOG" || ok=1
done
exit $ok
