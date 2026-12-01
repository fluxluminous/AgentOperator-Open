#!/bin/bash
# Simulator check of the Omi pendant as talk button and microphone (2026-11-21; simtest-omi.js):
# Use as my button, its audio as the talk mic, a hold in the app and away (the pre-roll), the
# buzz, the Headset or phone choice, stock firmware, and the stream stopping. Scripted radio with
# a fake Omi (FV_BLE_FAKE=omi), simulated Push to Talk channel (FV_PTT_SIM=1), mock bridge. The
# pendant's audio is a sentence from `say`, Opus-encoded with libopus at the firmware's settings
# (scripts/omi/make-omi-frames.c). Headless; the Mac's output is muted for the run, then set back
# to volume 50, unmuted.
#   ios/scripts/simtest-omi.sh [--no-build]     (SIM=<udid> of a simulator of your own)
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
WEB="$IOS/../web"
PORT="${MOCK_PORT:-8081}"
BUNDLE_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["appId"])' "$IOS/capacitor.config.json")"
[ "${1:-}" = "--no-build" ] || "$IOS/scripts/build.sh" --sim
SIM="${SIM:?SIM=<udid> of a simulator of your own}"
osascript -e 'set volume with output muted' 2>/dev/null || true
( while sleep 1; do osascript -e 'set volume with output muted' 2>/dev/null || true; done ) &
KEEPMUTE=$!
MOCK=""
cleanup() {
    [ -n "$MOCK" ] && kill "$MOCK" 2>/dev/null || true
    kill "$KEEPMUTE" 2>/dev/null || true
    xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
    for k in bridge_url button_devices button_map ptt_enabled ptt_user_left ble_allow ble_stopped outside_capture talk_muted talk_mic; do
        xcrun simctl spawn "$SIM" defaults delete "$BUNDLE_ID" "$k" 2>/dev/null || true
    done
    xcrun simctl shutdown "$SIM" 2>/dev/null || true
    osascript -e 'set volume output volume 50 without output muted' 2>/dev/null || true
}
trap cleanup EXIT
xcrun simctl shutdown "$SIM" 2>/dev/null || true
xcrun simctl erase "$SIM" # a fresh phone: no button saved from an earlier run
xcrun simctl boot "$SIM" 2>/dev/null || true
xcrun simctl bootstatus "$SIM" -b >/dev/null
sleep 10
xcrun simctl install "$SIM" "$IOS/build/sim/Build/Products/Debug-iphonesimulator/App.app"
xcrun simctl privacy "$SIM" grant microphone "$BUNDLE_ID" || true
python3 "$WEB/dev/mock_server.py" --port "$PORT" >"$IOS/build/mock-omi.log" 2>&1 &
MOCK=$!
sleep 1
xcrun simctl spawn "$SIM" defaults write "$BUNDLE_ID" bridge_url "http://127.0.0.1:$PORT/?mock=1"
# The pendant's voice: a sentence, 16 kHz Int16, header cut off, then Opus frames as the firmware makes them.
say -o "$IOS/build/omi-sentence.wav" --data-format=LEI16@16000 "Check the build log please, then tell me what failed"
python3 -c 'import sys,wave; w=wave.open(sys.argv[1]); open(sys.argv[2],"wb").write(w.readframes(w.getnframes()))' "$IOS/build/omi-sentence.wav" "$IOS/build/omi-sentence.pcm"
cc -O2 "$IOS/scripts/omi/make-omi-frames.c" -I/opt/homebrew/include -L/opt/homebrew/lib -lopus -lm -o "$IOS/build/make-omi-frames"
"$IOS/build/make-omi-frames" "$IOS/build/omi-sentence.pcm" > "$IOS/build/omi-sentence.opus"
OMI_B64="$(base64 < "$IOS/build/omi-sentence.opus" | tr -d '\n')"
LOG="$IOS/build/simtest-omi.log"
: > "$LOG"
SIMCTL_CHILD_FV_BLE_FAKE=omi SIMCTL_CHILD_FV_PTT_SIM=1 SIMCTL_CHILD_FV_BUTTON_AUTOALLOW=1 \
SIMCTL_CHILD_FV_SELFTEST_JS="window.FV_OMI_B64='$OMI_B64';
$(cat "$IOS/scripts/simtest-omi.js")" \
    xcrun simctl launch --console-pty --terminate-running-process "$SIM" "$BUNDLE_ID" >"$LOG" 2>&1 &
PID=$!
for _ in $(seq 1 300); do
    grep -qE "FVSELFTEST (PASS|FAIL [0-9]+$)" "$LOG" && break
    sleep 1
done
kill "$PID" 2>/dev/null || true
xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
grep -aE "FVSELFTEST" "$LOG" | sed 's/^.*FVSELFTEST/FVSELFTEST/' | grep -v " mark "

set +e
python3 - "$LOG" <<'PY'
import re, sys
seg, S = "start", {"start": []}
for l in open(sys.argv[1], errors="replace").read().splitlines():
    m = re.search(r"FVSELFTEST mark (.+)$", l)
    if m: seg = m.group(1).strip(); S[seg] = []; continue
    m = re.search(r"PushToTalk: (\S+) ?(.*)$", l)
    if m: S[seg].append((m.group(1), m.group(2)))
fails = []
def check(ok, msg):
    print(("ok   " if ok else "fail ") + msg)
    if not ok: fails.append(msg)
def ev(name, *segs): return [r for s in segs for e, r in S.get(s, []) if e == name]
r = ev("ownmic-route", "D away")
check(any("path=frames" in x and "pendant=true" in x for x in r) and not ev("ptt-begin", "D away"),
      "console D: the press away went to the frames path with the pendant, no Push to Talk (" + str([x[:120] for x in r]) + ")")
check(any("why=" in x for x in ev("omi-buzz", "C in app")), "console C: omi-buzz logged")
print("PASS console" if not fails else f"FAIL console {len(fails)}")
sys.exit(1 if fails else 0)
PY
rc=$?
grep -qE "FVSELFTEST PASS" "$LOG" && [ $rc = 0 ] && echo PASS || { echo FAIL; exit 1; }
