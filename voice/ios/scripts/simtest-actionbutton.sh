#!/bin/bash
# Simulator check of the Action button talk control (ActionTalk.swift, through Capacitor.Plugins.ActionButton.press, the
# same code the intent runs) against
# the mock bridge (web/dev/mock_server.py), no live bridge needed. The simulator has no
# PushToTalk framework, so FV_PTT_SIM=1 makes the shell use a simulated channel; capture, the
# file on disk, the page hand-off and the app's own send are the real code.
#   ios/scripts/simtest-actionbutton.sh [--no-build]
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
APP="$IOS/build/sim/Build/Products/Debug-iphonesimulator/App.app"
# The Lock Screen control (ActionTalkControl.swift): controls cannot be tapped from a script, so
# check it is registered in the built extension, and its intent in both the app and the extension.
APPEX="$APP/PlugIns/AgentOperatorLive.appex"
for k in control.talk control.cancel; do
    # Debug builds keep the code in AgentOperatorLive.debug.dylib, Release in the executable.
    grep -alrq "com.example.agentoperator.$k" "$APPEX" || { echo "FAIL control $k not in the extension"; exit 1; }
done
for m in "$APP" "$APPEX"; do
    grep -aq TalkControlIntent "$m/Metadata.appintents/extract.actionsdata" || { echo "FAIL TalkControlIntent not in $(basename "$m") metadata"; exit 1; }
done
echo "controls: talk and cancel registered, TalkControlIntent in app and extension metadata"
xcrun simctl install "$SIM" "$APP"
xcrun simctl privacy "$SIM" grant microphone "$BUNDLE_ID" || true
python3 "$WEB/dev/mock_server.py" --port "$PORT" >"$IOS/build/mock-action.log" 2>&1 &
MOCK=$!
trap 'kill $MOCK 2>/dev/null || true; xcrun simctl spawn "$SIM" defaults delete "$BUNDLE_ID" bridge_url 2>/dev/null || true; xcrun simctl shutdown "$SIM" 2>/dev/null || true' EXIT
sleep 1
xcrun simctl spawn "$SIM" defaults write "$BUNDLE_ID" bridge_url "http://127.0.0.1:$PORT/?mock=1"
LOG="$IOS/build/simtest-action.log"
: > "$LOG"
# Real speech for the stand-in microphone (the accidental press checks): the macOS voice, 16 kHz
# Int16 mono, the WAV header cut off.
say -o "$IOS/build/sim-sentence.wav" --data-format=LEI16@16000 "Check the build log please"
say -o "$IOS/build/sim-yes.wav" --data-format=LEI16@16000 "Yes."
b64() { python3 -c 'import sys,base64,wave; w=wave.open(sys.argv[1]); print(base64.b64encode(w.readframes(w.getnframes())).decode())' "$1"; }
SIMCTL_CHILD_FV_PTT_SIM=1 SIMCTL_CHILD_FV_SELFTEST_JS="window.FV_SPEECH_B64='$(b64 "$IOS/build/sim-sentence.wav")'; window.FV_YES_B64='$(b64 "$IOS/build/sim-yes.wav")';
$(cat "$IOS/scripts/simtest-actionbutton.js")" \
    xcrun simctl launch --console-pty --terminate-running-process "$SIM" "$BUNDLE_ID" >"$LOG" 2>&1 &
PID=$!
SWITCHED=0
for _ in $(seq 1 300); do
    grep -qE "FVSELFTEST (PASS|FAIL)" "$LOG" && break
    # Sections J and K: the app goes to the background (another app in front) for the seconds asked.
    N="$(grep -c "FVSELFTEST BACKGROUND-NOW" "$LOG" || true)"
    if [ "$N" -gt "$SWITCHED" ]; then
        SWITCHED=$N
        AWAY="$(grep "FVSELFTEST BACKGROUND-NOW" "$LOG" | tail -1 | awk '{print $NF}' | tr -dc '0-9')"
        xcrun simctl launch "$SIM" com.apple.Preferences >/dev/null
        sleep "${AWAY:-40}"
        xcrun simctl launch "$SIM" "$BUNDLE_ID" >/dev/null # back in front (same process)
    fi
    sleep 2
done
kill "$PID" 2>/dev/null || true
xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
grep -E "FVSELFTEST|ActionTalk:|PushToTalk:" "$LOG" | sed 's/^.*FVSELFTEST/FVSELFTEST/; s/^.*ActionTalk:/ActionTalk:/; s/^.*PushToTalk:/PushToTalk:/' | grep -v "waiting to be sent away" | head -400
grep -qE "FVSELFTEST PASS" "$LOG"
