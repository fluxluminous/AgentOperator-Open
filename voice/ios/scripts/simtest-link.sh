#!/bin/bash
# Simulator check of "Connect without Tailscale" end to end, against the REAL sidecar (voice/link)
# through n0's public relays, with the mock bridge behind it (web/dev/mock_server.py: nothing is
# sent to the live bridge or to a real session).
#   ios/scripts/simtest-link.sh [--no-build]
#   RELAY_ONLY=1   the sidecar runs with no IP transports: the phone is forced onto the relay
#   REVOKE=1       phase 2 ends with `ao-link revoke` at the Mac instead of the storage steps
# The simulator has no camera: pairing uses the pasted code (Capacitor.Plugins.Link.pair).
# "Tailscale off" is done for the simulated app only: its bridge_url points at a dead port.
# This Mac's Tailscale is never touched. SIM: simulator udid (default: the first shut-down iPhone).
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
WEB="$IOS/../web"
LINK="$IOS/../link"
PORT="${MOCK_PORT:-8047}"     # the mock bridge behind the Mac sidecar
# The app's "Tailscale" address: a second mock on its own port, running only in the phases
# with the switch off (1, 3) and dead in the others, so the address never changes (the storage
# carry is keyed to it, as it is on the phone, where the Tailscale URL stays put).
TS_PORT="${TS_MOCK_PORT:-8048}"
TS_MOCK=""
BUNDLE_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["appId"])' "$IOS/capacitor.config.json")"
[ "${1:-}" = "--no-build" ] || "$IOS/scripts/build.sh" --sim
[ -x "$LINK/target/release/ao-link" ] || (cd "$LINK" && cargo build --release --locked 2>&1 | tail -2)
SIM="${SIM:-$(xcrun simctl list devices available -j | python3 -c '
import json,sys
d=json.load(sys.stdin)["devices"]
for rt,devs in sorted(d.items(), reverse=True):
    if "iOS" in rt:
        for x in devs:
            if x["name"].startswith("iPhone") and x["state"] == "Shutdown": print(x["udid"]); sys.exit()
')}"
T=$(mktemp -d "${TMPDIR:-/tmp}/aolink-sim.XXXXXX"); chmod 700 "$T"
BOOTED=0
if xcrun simctl list devices | grep "$SIM" | grep -q Shutdown; then xcrun simctl boot "$SIM"; BOOTED=1; fi
xcrun simctl bootstatus "$SIM" -b >/dev/null
xcrun simctl uninstall "$SIM" "$BUNDLE_ID" 2>/dev/null || true   # a clean container: no old pairing, no old switch
# `defaults write` through simctl spawn outlives an uninstall: clear the switch and the route
# this script (phase 4) or an earlier run left, so phase 1 really starts with the switch off.
for k in link_enabled link_mode link_macs link_last_origin bridge_url; do xcrun simctl spawn "$SIM" defaults delete "$BUNDLE_ID" "$k" 2>/dev/null || true; done
xcrun simctl install "$SIM" "$IOS/build/sim/Build/Products/Debug-iphonesimulator/App.app"
python3 "$WEB/dev/mock_server.py" --port "$PORT" >"$IOS/build/mock-link.log" 2>&1 &
MOCK=$!
AO_LINK_HOME="$T/mac" "$LINK/target/release/ao-link" serve --bridge "127.0.0.1:$PORT" ${RELAY_ONLY:+--relay-only} >"$T/mac.log" 2>&1 &
MAC=$!
ts_up() { python3 "$WEB/dev/mock_server.py" --port "$TS_PORT" >>"$IOS/build/mock-link-ts.log" 2>&1 & TS_MOCK=$!; sleep 1; }
ts_down() { [ -n "$TS_MOCK" ] && kill "$TS_MOCK" 2>/dev/null; TS_MOCK=""; sleep 0.5; }
cleanup() {
    kill $MOCK $MAC $TS_MOCK 2>/dev/null || true
    xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
    for k in link_enabled link_mode link_macs link_last_origin bridge_url; do xcrun simctl spawn "$SIM" defaults delete "$BUNDLE_ID" "$k" 2>/dev/null || true; done
    xcrun simctl uninstall "$SIM" "$BUNDLE_ID" 2>/dev/null || true
    [ "$BOOTED" = 1 ] && xcrun simctl shutdown "$SIM" 2>/dev/null || true
    rm -rf "$T"
}
trap cleanup EXIT
for _ in $(seq 1 100); do [ -f "$T/mac/status.json" ] && break; sleep 0.2; done
[ -f "$T/mac/status.json" ] || { echo "sidecar did not start"; cat "$T/mac.log"; exit 1; }
AO_LINK_HOME="$T/mac" "$LINK/target/release/ao-link" pair --no-qr --payload-file "$T/payload" --ttl 300 >"$T/pair.log" 2>&1 &
for _ in $(seq 1 50); do [ -s "$T/payload" ] && break; sleep 0.2; done
LOG="$IOS/build/simtest-link.log"
: > "$LOG"
defaults_set() { xcrun simctl spawn "$SIM" defaults write "$BUNDLE_ID" "$@"; }
run_phase() { # n extra-js
    local n=$1 extra=${2:-}
    echo "--- phase $n" >>"$LOG"
    SIMCTL_CHILD_FV_SELFTEST_JS="window.FV_PHASE=$n; ${RELAY_ONLY:+window.FV_EXPECT_STATE='relayed';} $extra
$(cat "$IOS/scripts/simtest-link.js")" \
        xcrun simctl launch --console-pty --terminate-running-process "$SIM" "$BUNDLE_ID" >>"$LOG" 2>&1 &
    local pid=$!
    for _ in $(seq 1 "${FV_WAIT:-90}"); do
        if [ "$n" = 2 ] && [ -n "${REVOKE:-}" ] && grep -q "READY-FOR-REVOKE" "$LOG" && [ ! -f "$T/revoked" ]; then
            AO_LINK_HOME="$T/mac" "$LINK/target/release/ao-link" revoke "$(AO_LINK_HOME="$T/mac" "$LINK/target/release/ao-link" devices | awk '{print $1}' | head -1)" >"$T/revoked" 2>&1
        fi
        sed -n "/^--- phase $n\$/,\$p" "$LOG" | grep -qE "FVSELFTEST (PHASE$n PASS|FAIL)" && break
        sleep 2
    done
    kill "$pid" 2>/dev/null || true
    sed -n "/^--- phase $n\$/,\$p" "$LOG" | grep -E "FVSELFTEST|AgentOperator: link" | sed 's/^.*FVSELFTEST/FVSELFTEST/' | cut -c1-400
    sed -n "/^--- phase $n\$/,\$p" "$LOG" | grep -q "FVSELFTEST PHASE$n PASS"
}
echo "== phase 1: switch off, pair with the pasted code, turn the switch on"
defaults_set bridge_url "http://127.0.0.1:$TS_PORT/?mock=1"
ts_up
run_phase 1 "window.FV_PAIR_CODE=$(python3 -c 'import json,sys; print(json.dumps(open(sys.argv[1]).read().strip()))' "$T/payload");"
grep -q "Paired:" "$T/pair.log" && echo "Mac: $(grep Paired: "$T/pair.log" | sed -E 's/\([0-9a-f]+\)//')"
echo "== phase 2: Tailscale dead for this app, the page loads through the link"
ts_down
run_phase 2 "${REVOKE:+window.FV_REVOKE_WAIT=1;}"
if [ -z "${REVOKE:-}" ]; then
    echo "== phase 3: switch off again, storage carried back"
    ts_up
    run_phase 3
    ts_down
    echo "== phase 4: the switch flipped the way the Settings app does it"
    # The Settings app writes into the app's own preferences (its container), where the app
    # itself stored the switch off in phase 2; a plain `defaults write <bundle id>` would not
    # override that value. Write the container's file, through cfprefsd, with the app closed.
    xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
    PREFS="$(xcrun simctl get_app_container "$SIM" "$BUNDLE_ID" data)/Library/Preferences/$BUNDLE_ID"
    xcrun simctl spawn "$SIM" defaults write "$PREFS" link_enabled -bool true
    run_phase 4
fi
grep -E "connected|refused|revoked" "$T/mac.log" | sed -E 's/[0-9a-f]{10,}/<id>/g' | tail -6
SECRET=$(sed -E 's/.*&s=([A-Z2-7]{26}).*/\1/' "$T/payload")
if grep -q "$SECRET" "$T/mac.log" || grep "AgentOperator:" "$LOG" | grep -q "$SECRET"; then echo "FAIL: the pairing code appears in a log"; exit 1; fi
echo "simtest-link: ALL PHASES PASSED"
