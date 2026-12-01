#!/bin/bash
# Paired-simulator check of the Apple Watch link (M1): builds App.app with the watch app
# embedded, pairs an iPhone and an Apple Watch simulator, installs both, then runs the watch
# self-test (ping, probe, start, stop) twice: with the iPhone app on screen, then with it in
# the background. The page's watch handler is stubbed (simtest-watch.js), so this checks the
# native path watch -> PhoneWatchLink -> page -> reply, not web/app.js (unit tests do that).
#   ios/scripts/simtest-watch.sh
# Simulators are not evidence for the lock probe: WatchConnectivity, audio sessions and
# background rules differ on hardware. Probe records carry sim: true.
# Note: the iPhone app logs to the live bridge (as simtest.sh does); filter with sim=true.
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
BUNDLE_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["appId"])' "$IOS/capacitor.config.json")"
WATCH_ID="$BUNDLE_ID.watchkitapp"
AO_WATCH=1 "$IOS/scripts/build.sh" --sim
APP="$IOS/build/sim/Build/Products/Debug-iphonesimulator/App.app"
WAPP="$APP/Watch/AgentOperatorWatch.app"
[ -d "$WAPP" ] || { echo "simtest-watch: $WAPP missing (not embedded?)" >&2; exit 1; }
read -r PHONE WATCH < <(xcrun simctl list devices available -j | python3 -c '
import json,sys
d=json.load(sys.stdin)["devices"]
phone=watch=None
for rt,devs in sorted(d.items(), reverse=True):
    for x in devs:
        if "iOS" in rt and not phone and x["name"].startswith("iPhone"): phone=x["udid"]
        if "watchOS" in rt and not watch and x["name"].startswith("Apple Watch Series"): watch=x["udid"]
print(phone, watch)')
PAIR="$(xcrun simctl list pairs -j | python3 -c '
import json,sys
w,p=sys.argv[1],sys.argv[2]
for pid,x in json.load(sys.stdin)["pairs"].items():
    if x["watch"]["udid"]==w and x["phone"]["udid"]==p: print(pid)' "$WATCH" "$PHONE")"
[ -n "$PAIR" ] || PAIR="$(xcrun simctl pair "$WATCH" "$PHONE")"
echo "simtest-watch: phone $PHONE, watch $WATCH, pair $PAIR"
xcrun simctl boot "$PHONE" 2>/dev/null || true
xcrun simctl boot "$WATCH" 2>/dev/null || true
xcrun simctl bootstatus "$PHONE" -b >/dev/null
xcrun simctl bootstatus "$WATCH" -b >/dev/null
xcrun simctl pair_activate "$PAIR" 2>/dev/null || true
xcrun simctl install "$PHONE" "$APP"
xcrun simctl install "$WATCH" "$WAPP"
LOG="$IOS/build/simtest-watch-phone.log"
WLOG="$IOS/build/simtest-watch-watch.log"
: > "$LOG"; : > "$WLOG"
SIMCTL_CHILD_FV_SELFTEST_JS="$(cat "$IOS/scripts/simtest-watch.js")" \
    xcrun simctl launch --console-pty --terminate-running-process "$PHONE" "$BUNDLE_ID" >"$LOG" 2>&1 &
PPID_=$!
for _ in $(seq 1 "${FV_PAGE_WAIT:-45}"); do # the page loads from the bridge
    grep -q "watch stub loaded" "$LOG" && break
    sleep 2
done
grep -q "watch stub loaded" "$LOG" || echo "simtest-watch: the page did not load the stub (bridge unreachable?)"

run_watch() { # $1 = label
    echo "== $1" >>"$WLOG"
    SIMCTL_CHILD_FV_WATCH_SELFTEST=1 xcrun simctl launch --console-pty --terminate-running-process "$WATCH" "$WATCH_ID" >>"$WLOG" 2>&1 &
    local pid=$!
    sleep "${FV_WATCH_WAIT:-40}" # 4 steps 4 s apart, then replies (a background launch is slow)
    kill "$pid" 2>/dev/null || true
    xcrun simctl terminate "$WATCH" "$WATCH_ID" 2>/dev/null || true
}
run_watch "phone app on screen"
xcrun simctl launch "$PHONE" com.apple.Preferences >/dev/null # the iPhone app goes to the background
sleep 3
run_watch "phone app in background"
kill "$PPID_" 2>/dev/null || true
xcrun simctl terminate "$PHONE" "$BUNDLE_ID" 2>/dev/null || true
grep -E "^== |FVWATCH" "$WLOG" | grep -v "FVWATCH send" || true
grep -E "FVSELFTEST (watch|PASS|FAIL)|PhoneWatchLink|WCSession" "$LOG" | sed 's/^.*FVSELFTEST/FVSELFTEST/' | head -20 || true
