#!/bin/bash
# Simulator check of native capture and playback (AgentAudio.swift, web/native-engine.js)
# against the mock bridge (web/dev/mock_server.py, this checkout's web/), no live bridge needed.
#   ios/scripts/simtest-native-audio.sh [--no-build] [--resume]
# --resume runs simtest-native-resume.js instead: hands-free on, then another app is opened
# and this one brought back (the 2026-11-09 15:14 freeze), and the return is checked.
# --background runs simtest-native-background.js: hands-free on, the app goes to the background
# for each of FV_AWAY_LIST seconds (default "5,30d,120"; "d": the page ignores live frames, as a
# frozen page would, so the words must come from the shell's backlog), and comes back; it also
# prints MICSTART (press to first frame, warm and cold).
# --voicecore runs simtest-voicecore.js: the one long-lived engine (zero rebuilds over capture
# and playback cycles, press times per idle policy, recovery from simulated interruption,
# configuration change, input stall and media reset, background, the old-behavior switch).
# --bgvoice runs simtest-bgvoice.js: a turn handed to the shell's background voice (BgVoice.swift):
# thinking loop and reply played natively while away 60 s, nothing said twice on return; muted
# and the switch off hand nothing over. Native [bgvoice] lines are printed too.
# --nowplaying runs simtest-nowplaying.js: system media controls (NowPlaying.swift): the card and
# the remote command handlers (run directly) with the page awake and with BgVoice holding the turn.
# --phonetts runs simtest-phone-tts.js: speech made on the phone (NativeSpeaker.swift): the real
# Kokoro model is downloaded into the simulator app (about 110 MB), a sentence per voice kind,
# the page path through the native player, and BgVoice with the page frozen.
# --speechowner runs simtest-speechowner.js: the one speech owner (SpeechOwner.swift) with the real
# page: the three phone reports of 2026-11-11 replayed against the native floor.
# --typing runs simtest-typing.js: the message field lets go of the mic (focus/blur cycles, no
# rebuilds, a reply across focus, presses while typing and after blur, the link hold, the switch).
# --micrecovery runs simtest-micrecovery.js: a silent (all-zero) mic and an interruption that never
# ends recover inside the same engine (restart before rebuild, no loop, starts answered at once).
# Env: SIM=<udid> picks the simulator, APP=<path to App.app> installs another build.
# Prints FVSELFTEST lines and PASS or FAIL. The app's Bridge URL setting is pointed at the
# mock for the run and cleared afterwards.
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
WEB="$IOS/../web"
PORT="${MOCK_PORT:-8031}"
BUNDLE_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["appId"])' "$IOS/capacitor.config.json")"
NOBUILD=0; JS="$IOS/scripts/simtest-native-audio.js"
for a in "$@"; do
    case "$a" in
        --no-build) NOBUILD=1;;
        --resume) JS="$IOS/scripts/simtest-native-resume.js";;
        --background) JS="$IOS/scripts/simtest-native-background.js"; FV_WAIT="${FV_WAIT:-400}";;
        --voicecore) JS="$IOS/scripts/simtest-voicecore.js"; FV_WAIT="${FV_WAIT:-600}";;
        --typing) JS="$IOS/scripts/simtest-typing.js"; FV_WAIT="${FV_WAIT:-150}";;
        --bgvoice) JS="$IOS/scripts/simtest-bgvoice.js"; FV_WAIT="${FV_WAIT:-150}";;
        --nowplaying) JS="$IOS/scripts/simtest-nowplaying.js"; FV_WAIT="${FV_WAIT:-150}";;
        --phonetts) JS="$IOS/scripts/simtest-phone-tts.js"; FV_WAIT="${FV_WAIT:-900}"; FV_LINES="${FV_LINES:-200}";;
        --speechowner) JS="$IOS/scripts/simtest-speechowner.js"; FV_WAIT="${FV_WAIT:-120}";;
        --micrecovery) JS="$IOS/scripts/simtest-micrecovery.js"; FV_WAIT="${FV_WAIT:-150}";;
    esac
done
[ "$NOBUILD" = 1 ] || "$IOS/scripts/build.sh" --sim
SIM="${SIM:-$(xcrun simctl list devices available -j | python3 -c '
import json,sys
d=json.load(sys.stdin)["devices"]
for rt,devs in sorted(d.items(), reverse=True):
    if "iOS" in rt:
        for x in devs:
            if x["name"].startswith("iPhone"): print(x["udid"]); sys.exit()
')}"
xcrun simctl boot "$SIM" 2>/dev/null || true
xcrun simctl bootstatus "$SIM" -b >/dev/null
xcrun simctl install "$SIM" "${APP:-$IOS/build/sim/Build/Products/Debug-iphonesimulator/App.app}"
xcrun simctl privacy "$SIM" grant microphone "$BUNDLE_ID" || true
python3 "$WEB/dev/mock_server.py" --port "$PORT" >"$IOS/build/mock.log" 2>&1 &
MOCK=$!
trap 'kill $MOCK 2>/dev/null || true; xcrun simctl spawn "$SIM" defaults delete "$BUNDLE_ID" bridge_url 2>/dev/null || true' EXIT
sleep 1
xcrun simctl spawn "$SIM" defaults write "$BUNDLE_ID" bridge_url "http://127.0.0.1:$PORT/?mock=1"
LOG="$IOS/build/simtest-native-audio.log"
: > "$LOG"
SIMCTL_CHILD_FV_SELFTEST_JS="window.FV_AWAY_LIST='${FV_AWAY_LIST:-5,30d,120}';
$(cat "$JS")" \
    xcrun simctl launch --console-pty --terminate-running-process "$SIM" "$BUNDLE_ID" >"$LOG" 2>&1 &
PID=$!
SWITCHED=0
for _ in $(seq 1 ${FV_WAIT:-60}); do
    grep -qE "FVSELFTEST (PASS|FAIL)" "$LOG" && break
    N="$(grep -c "FVSELFTEST BACKGROUND-NOW" "$LOG" || true)"
    if [ "$N" -gt "$SWITCHED" ]; then
        SWITCHED=$N
        AWAY="$(grep "FVSELFTEST BACKGROUND-NOW" "$LOG" | tail -1 | awk '{print $NF}' | tr -dc '0-9')"
        xcrun simctl launch "$SIM" com.apple.Preferences >/dev/null   # this app goes to the background
        sleep "${AWAY:-${FV_AWAY:-12}}"
        xcrun simctl launch "$SIM" "$BUNDLE_ID" >/dev/null            # and comes back (same process)
    fi
    sleep 2
done
xcrun simctl io "$SIM" screenshot "$IOS/build/simtest-native-audio.png" >/dev/null 2>&1 || true
kill "$PID" 2>/dev/null || true
xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
grep -E "FVSELFTEST|AgentAudio:|AgentOperator:|AgentTTS:|\[bgvoice\]" "$LOG" | sed 's/^.*FVSELFTEST/FVSELFTEST/' | head -${FV_LINES:-80}
grep -qE "FVSELFTEST PASS" "$LOG"
