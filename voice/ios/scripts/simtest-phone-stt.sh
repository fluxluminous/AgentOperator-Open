#!/bin/bash
# Simulator check of on-phone transcription (NativeTranscriber.swift, web/phonestt.js) against
# the mock bridge (web/dev/mock_server.py, this checkout's web/), no live bridge needed.
#   ios/scripts/simtest-phone-stt.sh <clip.wav> [--no-build]
# clip.wav: 16 kHz mono 16-bit speech saying "Hey AtlasBot, read me the overdue list" (any
# recording with "AtlasBot" and "overdue" in it). FV_ENGINES (default "apple,parakeet") picks the engines; Parakeet
# downloads its model (about 460 MB) into the simulator app's container on the first run.
# SIM: simulator udid (default: the first shut-down iPhone, so a booted one in use is left
# alone); it is shut down afterwards if this script booted it. Never uses the microphone.
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
WEB="$IOS/../web"
PORT="${MOCK_PORT:-8041}"
CLIP="${1:?usage: simtest-phone-stt.sh <clip.wav> [--no-build]}"
BUNDLE_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["appId"])' "$IOS/capacitor.config.json")"
[ "${2:-}" = "--no-build" ] || "$IOS/scripts/build.sh" --sim
SIM="${SIM:-$(xcrun simctl list devices available -j | python3 -c '
import json,sys
d=json.load(sys.stdin)["devices"]
for rt,devs in sorted(d.items(), reverse=True):
    if "iOS" in rt:
        for x in devs:
            if x["name"].startswith("iPhone") and x["state"] == "Shutdown": print(x["udid"]); sys.exit()
')}"
BOOTED=0
if xcrun simctl list devices | grep "$SIM" | grep -q Shutdown; then xcrun simctl boot "$SIM"; BOOTED=1; fi
xcrun simctl bootstatus "$SIM" -b >/dev/null
xcrun simctl install "$SIM" "$IOS/build/sim/Build/Products/Debug-iphonesimulator/App.app"
python3 "$WEB/dev/mock_server.py" --port "$PORT" >"$IOS/build/mock-phonestt.log" 2>&1 &
MOCK=$!
cleanup() {
    kill $MOCK 2>/dev/null || true
    xcrun simctl spawn "$SIM" defaults delete "$BUNDLE_ID" bridge_url 2>/dev/null || true
    xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
    [ "$BOOTED" = 1 ] && xcrun simctl shutdown "$SIM" 2>/dev/null || true
}
trap cleanup EXIT
sleep 1
xcrun simctl spawn "$SIM" defaults write "$BUNDLE_ID" bridge_url "http://127.0.0.1:$PORT/?mock=1"
B64="$(python3 -c 'import sys,wave,base64; w=wave.open(sys.argv[1]); assert w.getframerate()==16000 and w.getnchannels()==1 and w.getsampwidth()==2; print(base64.b64encode(w.readframes(w.getnframes())).decode())' "$CLIP")"
LOG="$IOS/build/simtest-phone-stt.log"
: > "$LOG"
SIMCTL_CHILD_FV_SELFTEST_JS="window.FV_CLIP='$B64'; window.FV_ENGINES='${FV_ENGINES:-apple,parakeet}';
$(cat "$IOS/scripts/simtest-phone-stt.js")" \
    xcrun simctl launch --console-pty --terminate-running-process "$SIM" "$BUNDLE_ID" >"$LOG" 2>&1 &
PID=$!
for _ in $(seq 1 "${FV_WAIT:-900}"); do
    grep -qE "FVSELFTEST (PASS|FAIL)" "$LOG" && break
    sleep 2
done
kill "$PID" 2>/dev/null || true
grep -E "FVSELFTEST|AgentSTT:" "$LOG" | sed 's/^.*FVSELFTEST/FVSELFTEST/' | head -80
grep -qE "FVSELFTEST PASS" "$LOG"
