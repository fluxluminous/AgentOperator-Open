#!/bin/bash
# Simulator check of the one audio owner (build 18; simtest-oneaudio.js): the session configuration
# and engine rebuilds counted across 10 presses in front, the background (Settings opened over the
# app) with 10 presses and 3 quick taps, mute, unmute, a reply and a replay, AirPods presses and an
# audio lock change. Scripted button radio (FV_BLE_FAKE=buttons), simulated Push to Talk channel
# (FV_PTT_SIM=1), mock bridge. Headless (simctl only); the Mac's output is muted for the run and put
# back as it was.
#   ios/scripts/simtest-oneaudio.sh [--no-build]     (SIM=<udid> of a simulator of your own)
# Prints FVSELFTEST lines and the console checks, then PASS or FAIL.
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
WEB="$IOS/../web"
PORT="${MOCK_PORT:-8079}"
BUNDLE_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["appId"])' "$IOS/capacitor.config.json")"
[ "${1:-}" = "--no-build" ] || "$IOS/scripts/build.sh" --sim
SIM="${SIM:?SIM=<udid> of a simulator of your own}"
WAS_MUTED="$(osascript -e 'output muted of (get volume settings)' 2>/dev/null || echo unknown)"
osascript -e 'set volume with output muted' 2>/dev/null || true
( while sleep 1; do osascript -e 'set volume with output muted' 2>/dev/null || true; done ) &
KEEPMUTE=$!
MOCK=""
cleanup() {
    [ -n "$MOCK" ] && kill "$MOCK" 2>/dev/null || true
    kill "$KEEPMUTE" 2>/dev/null || true
    xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
    for k in bridge_url button_devices button_map ptt_enabled ptt_user_left ble_allow ble_stopped outside_capture talk_muted audio_lock; do
        xcrun simctl spawn "$SIM" defaults delete "$BUNDLE_ID" "$k" 2>/dev/null || true
    done
    xcrun simctl shutdown "$SIM" 2>/dev/null || true
    if [ "$WAS_MUTED" = "false" ]; then osascript -e 'set volume without output muted' 2>/dev/null || true; fi
}
trap cleanup EXIT
xcrun simctl boot "$SIM" 2>/dev/null || true
xcrun simctl bootstatus "$SIM" -b >/dev/null
sleep 10
xcrun simctl install "$SIM" "$IOS/build/sim/Build/Products/Debug-iphonesimulator/App.app"
xcrun simctl privacy "$SIM" grant microphone "$BUNDLE_ID" || true
python3 "$WEB/dev/mock_server.py" --port "$PORT" >"$IOS/build/mock-oneaudio.log" 2>&1 &
MOCK=$!
sleep 1
for k in outside_capture talk_muted audio_lock; do xcrun simctl spawn "$SIM" defaults delete "$BUNDLE_ID" "$k" 2>/dev/null || true; done # a fresh start (another suite may have left ptt)
xcrun simctl spawn "$SIM" defaults write "$BUNDLE_ID" bridge_url "http://127.0.0.1:$PORT/?mock=1"
say -o "$IOS/build/sim-sentence.wav" --data-format=LEI16@16000 "Check the build log please"
SPEECH="$(python3 -c 'import sys,base64,wave; w=wave.open(sys.argv[1]); print(base64.b64encode(w.readframes(w.getnframes())).decode())' "$IOS/build/sim-sentence.wav")"
LOG="$IOS/build/simtest-oneaudio.log"
: > "$LOG"
SIMCTL_CHILD_FV_BLE_FAKE=buttons SIMCTL_CHILD_FV_PTT_SIM=1 SIMCTL_CHILD_FV_BUTTON_AUTOALLOW=1 \
SIMCTL_CHILD_FV_SELFTEST_JS="window.FV_SPEECH_B64='$SPEECH';
$(cat "$IOS/scripts/simtest-oneaudio.js")" \
    xcrun simctl launch --console-pty --terminate-running-process "$SIM" "$BUNDLE_ID" >"$LOG" 2>&1 &
PID=$!
SWITCHED=0
for _ in $(seq 1 400); do
    grep -aqE "FVSELFTEST (PASS|FAIL [0-9]+)" "$LOG" && break
    N="$(grep -c "FVSELFTEST BACKGROUND-NOW" "$LOG" || true)"
    if [ "$N" -gt "$SWITCHED" ]; then
        SWITCHED=$N
        AWAY="$(grep "FVSELFTEST BACKGROUND-NOW" "$LOG" | tail -1 | awk '{print $NF}' | tr -dc '0-9')"
        xcrun simctl launch "$SIM" com.apple.Preferences >/dev/null   # this app goes to the background
        sleep "${AWAY:-45}"
        xcrun simctl launch "$SIM" "$BUNDLE_ID" >/dev/null            # and comes back (same process)
    fi
    sleep 1
done
kill "$PID" 2>/dev/null || true
xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
grep -aE "FVSELFTEST" "$LOG" | sed 's/^.*FVSELFTEST/FVSELFTEST/' | grep -v " mark "
grep -aE "PushToTalk: (stem-press|ptt-tap-gated|ptt-begin|audio-rearm|press-route-change)" "$LOG" | sed 's/^.*PushToTalk:/PushToTalk:/' | head -20
grep -qE "FVSELFTEST PASS" "$LOG" && echo PASS || { echo FAIL; exit 1; }
