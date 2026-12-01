#!/bin/bash
# Simulator check of a Bluetooth button's single tap over a reply on the always-on mic (nineteenth
# build, 2026-11-19; simtest-heldreply.js): tap pauses the reply where it is, the next tap goes on
# with the same reply from there (never another one), a hold that says nothing resumes it (twentieth
# build), a hold with words stops it. Scripted button
# radio (FV_BLE_FAKE=buttons), simulated Push to Talk channel (FV_PTT_SIM=1), mock bridge. Headless
# (simctl only); the Mac's output is muted for the run and put back as it was.
#   ios/scripts/simtest-heldreply.sh [--no-build]     (SIM=<udid> of a simulator of your own)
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
    for k in bridge_url button_devices button_map ptt_enabled ptt_user_left ble_allow ble_stopped outside_capture talk_muted; do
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
python3 "$WEB/dev/mock_server.py" --port "$PORT" >"$IOS/build/mock-heldreply.log" 2>&1 &
MOCK=$!
sleep 1
xcrun simctl spawn "$SIM" defaults write "$BUNDLE_ID" bridge_url "http://127.0.0.1:$PORT/?mock=1"
say -o "$IOS/build/sim-sentence.wav" --data-format=LEI16@16000 "Check the build log please"
SPEECH="$(python3 -c 'import sys,base64,wave; w=wave.open(sys.argv[1]); print(base64.b64encode(w.readframes(w.getnframes())).decode())' "$IOS/build/sim-sentence.wav")"
LOG="$IOS/build/simtest-heldreply.log"
: > "$LOG"
SIMCTL_CHILD_FV_BLE_FAKE=buttons SIMCTL_CHILD_FV_PTT_SIM=1 SIMCTL_CHILD_FV_BUTTON_AUTOALLOW=1 \
SIMCTL_CHILD_FV_SELFTEST_JS="window.FV_SPEECH_B64='$SPEECH';
$(cat "$IOS/scripts/simtest-heldreply.js")" \
    xcrun simctl launch --console-pty --terminate-running-process "$SIM" "$BUNDLE_ID" >"$LOG" 2>&1 &
PID=$!
for _ in $(seq 1 300); do
    grep -qE "FVSELFTEST (PASS|FAIL [0-9]+.?$)" "$LOG" && break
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
check(len([r for r in ev("ownmic-route", "T taps") if "path=frames" in r]) == 2 and not ev("ptt-begin", "T taps"),
      "console T: both taps on the always-on mic (" + str([r[:60] for r in ev("ownmic-route", "T taps")]) + ")")
check(all("outcome=send" not in r for r in ev("ownmic-end", "T taps")), "console T: neither tap kept anything")
check(any("outcome=send" in r for r in ev("ownmic-end", "E empty")), "console E: the empty hold ended as a send (not a tap)")
check(any("act=resume" in r for r in ev("ownmic-held", "E empty")), "console E: the shell resumed the held reply (" + str([r[:80] for r in ev("ownmic-held", "E empty")]) + ")")
check(any("outcome=send" in r for r in ev("ownmic-end", "H hold")), "console H: the hold ended with send")
check(any("act=stop" in r for r in ev("ownmic-held", "H hold")), "console H: stopped once the words were sent (" + str([r[:80] for r in ev("ownmic-held", "H hold")]) + ")")
print("PASS console" if not fails else f"FAIL console {len(fails)}")
sys.exit(1 if fails else 0)
PY
rc=$?
grep -qE "FVSELFTEST PASS" "$LOG" && [ $rc = 0 ] && echo PASS || { echo FAIL; exit 1; }
