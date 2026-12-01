#!/bin/bash
# Headless end-to-end check of the iOS shell in the simulator against the live bridge:
# build (Debug, simulator), install, launch with a test script that selects a scratch
# session, sends a typed message and waits for the reply and its TTS audio.
#   ios/scripts/simtest.sh ["scratch session name"] ["message"]
# The simulator runs without a window. Its audio is muted for the run.
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
BUNDLE_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["appId"])' "$IOS/capacitor.config.json")"  # build.sh syncs it from site.json
SESSION="${1:-blue check}"  # the one scratch session kept for smoke tests (bridge/smoke.py uses it too)
TEXT="${2:-Reply with exactly two short sentences. The first says blue. The second says check.}"
"$IOS/scripts/build.sh" --sim
SIM="$(xcrun simctl list devices available -j | python3 -c '
import json,sys
d=json.load(sys.stdin)["devices"]
for rt,devs in sorted(d.items(), reverse=True):
    if "iOS" in rt:
        for x in devs:
            if x["name"].startswith("iPhone"): print(x["udid"]); sys.exit()
')"
xcrun simctl boot "$SIM" 2>/dev/null || true
xcrun simctl bootstatus "$SIM" -b >/dev/null
xcrun simctl install "$SIM" "$IOS/build/sim/Build/Products/Debug-iphonesimulator/App.app"
JS="$(python3 - "$IOS/scripts/simtest.js" "$SESSION" "$TEXT" <<'PY'
import json, sys
src = open(sys.argv[1]).read()
src = src.replace("__SESSION__", sys.argv[2].replace('"', "")).replace("__TEXT__", sys.argv[3].replace('"', ""))
print(src)
PY
)"
LOG="$IOS/build/simtest.log"
: > "$LOG"
SIMCTL_CHILD_FV_SELFTEST_JS="$JS" xcrun simctl launch --console-pty --terminate-running-process "$SIM" "$BUNDLE_ID" >"$LOG" 2>&1 &
PID=$!
for _ in $(seq 1 ${FV_WAIT:-120}); do
    grep -qE "FVSELFTEST (PASS|FAIL)" "$LOG" && break
    sleep 2
done
xcrun simctl io "$SIM" screenshot "$IOS/build/simtest.png" >/dev/null 2>&1 || true
kill "$PID" 2>/dev/null || true
xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
grep -E "FVSELFTEST|AgentOperator:|Error" "$LOG" | sed 's/^.*FVSELFTEST/FVSELFTEST/' | head -40
grep -q "FVSELFTEST PASS" "$LOG"
