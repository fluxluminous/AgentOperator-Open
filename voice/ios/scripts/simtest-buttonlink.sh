#!/bin/bash
# Simulator check of the Bluetooth talk button (ButtonLink*.swift, web/buttonlab.js,
# web/buttonmap.js) against the mock bridge (web/dev/mock_server.py), with the scripted button
# radio (FV_BLE_FAKE=buttons), a simulated Push to Talk channel (FV_PTT_SIM=1) and the Allow
# dialog answered (FV_BUTTON_AUTOALLOW=1, simulator builds only). See simtest-buttonlink.js.
#   ios/scripts/simtest-buttonlink.sh [--no-build]     (SIM=<udid> to choose the simulator)
#   OUTSIDE_CAPTURE=ptt: presses use Push to Talk (the always-on mic is the default since build 17;
#   its own check is simtest-ownmic.sh)
# Prints FVSELFTEST lines, then PASS or FAIL. The simulator is shut down after.
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
WEB="$IOS/../web"
PORT="${MOCK_PORT:-8077}"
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
sleep 10
xcrun simctl install "$SIM" "$IOS/build/sim/Build/Products/Debug-iphonesimulator/App.app"
xcrun simctl privacy "$SIM" grant microphone "$BUNDLE_ID" || true # VoiceCore capturing for the watchdog check (4c)
python3 "$WEB/dev/mock_server.py" --port "$PORT" >"$IOS/build/mock-buttonlink.log" 2>&1 &
MOCK=$!
cleanup() {
    kill $MOCK 2>/dev/null || true
    for k in bridge_url button_devices button_map ptt_enabled ptt_user_left ptt_path_on ptt_cue_mode ble_allow ble_stopped; do
        xcrun simctl spawn "$SIM" defaults delete "$BUNDLE_ID" "$k" 2>/dev/null || true
    done
    xcrun simctl shutdown "$SIM" 2>/dev/null || true
}
trap cleanup EXIT
sleep 1
xcrun simctl spawn "$SIM" defaults write "$BUNDLE_ID" bridge_url "http://127.0.0.1:$PORT/?mock=1"
LOG="$IOS/build/simtest-buttonlink.log"
: > "$LOG"
# A voice for the silent simulator microphone: a button's recording with no voice in it is thrown
# away as an accidental press (ActionGuard). The macOS voice, 16 kHz Int16 mono, header cut off.
say -o "$IOS/build/sim-sentence.wav" --data-format=LEI16@16000 "Check the build log please"
SPEECH="$(python3 -c 'import sys,base64,wave; w=wave.open(sys.argv[1]); print(base64.b64encode(w.readframes(w.getnframes())).decode())' "$IOS/build/sim-sentence.wav")"
SIMCTL_CHILD_FV_BLE_FAKE=buttons SIMCTL_CHILD_FV_PTT_SIM=1 SIMCTL_CHILD_FV_BUTTON_AUTOALLOW=1 \
SIMCTL_CHILD_FV_SELFTEST_JS="window.FV_SPEECH_B64='$SPEECH'; window.FV_OUTSIDE='${OUTSIDE_CAPTURE:-}';
$(cat "$IOS/scripts/simtest-buttonlink.js")" \
    xcrun simctl launch --console-pty --terminate-running-process "$SIM" "$BUNDLE_ID" >"$LOG" 2>&1 &
PID=$!
for _ in $(seq 1 220); do
    grep -qE "FVSELFTEST (PASS|FAIL)" "$LOG" && break
    sleep 2
done
kill "$PID" 2>/dev/null || true
xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
grep -E "FVSELFTEST|button-|ptt-(begin|end|sent|fail|discard)" "$LOG" | sed 's/^.*\(FVSELFTEST\|PushToTalk: \)/\1/' | head -120
grep -qE "FVSELFTEST PASS" "$LOG"
