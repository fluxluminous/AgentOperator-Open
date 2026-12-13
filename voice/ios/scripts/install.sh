#!/bin/bash
# Install the built Agent Operator app (App.app) on the owner's iPhone with devicectl, retrying while the
# phone is unreachable. Run ios/scripts/build.sh first (ship.sh does both).
#   FLEETVOICE_DEVICE=<id or name>   pick a device (default: site.json ios.device, else the first paired iPhone)
#   FLEETVOICE_TRIES=<n>             attempts before giving up (default 40, 15 s apart = 10 min)
#   --launch                         open the app after installing
set -uo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
APP="${FLEETVOICE_APP:-$IOS/build/dd/Build/Products/Release-iphoneos/App.app}"
BUNDLE_ID="com.example.agentoperator"
TRIES="${FLEETVOICE_TRIES:-40}"
LAUNCH=0
[ "${1:-}" = "--launch" ] && LAUNCH=1

if [ ! -d "$APP" ]; then
    echo "install: $APP is missing; run ios/scripts/build.sh first" >&2
    exit 1
fi

find_device() {
    # xcrun devicectl list devices. Prefer FLEETVOICE_DEVICE, then site.json ios.device (the
    # owner's iPhone), then any paired iPhone.
    local tmp
    tmp="$(mktemp -t fvdevices)"
    xcrun devicectl list devices --json-output "$tmp" >/dev/null 2>&1 || true
    python3 - "$tmp" "${FLEETVOICE_DEVICE:-}" "$("$IOS/../scripts/site-get.py" ios.device)" <<'PY'
import json, sys
try:
    devs = json.load(open(sys.argv[1]))["result"]["devices"]
except Exception:
    devs = []
want = sys.argv[2]
mine = sys.argv[3]
def ident(d): return d.get("identifier", "")
def name(d): return d.get("deviceProperties", {}).get("name", "")
def iphone(d): return d.get("hardwareProperties", {}).get("deviceType") == "iPhone"
def paired(d): return d.get("connectionProperties", {}).get("pairingState") == "paired"
pick = None
if want:
    pick = next((d for d in devs if want in (ident(d), name(d))), None)
if mine:
    pick = pick or next((d for d in devs if name(d) == mine), None)
pick = pick or next((d for d in devs if iphone(d) and paired(d)), None)
if pick:
    print(ident(pick), name(pick), sep="\t")
PY
    rm -f "$tmp"
}

line="$(find_device)"
DEVICE="${line%%$'\t'*}"
NAME="${line#*$'\t'}"
if [ -z "$DEVICE" ]; then
    # Not listed: try the id given, else site.json ios.device_id (this Mac's own config).
    DEVICE="${FLEETVOICE_DEVICE:-$("$IOS/../scripts/site-get.py" ios.device_id)}"
    NAME="iPhone"
    if [ -z "$DEVICE" ]; then
        echo "install: no paired iPhone found; set ios.device_id in voice/config/site.json" >&2
        exit 1
    fi
fi
echo "install: $APP -> $NAME ($DEVICE)"

for i in $(seq 1 "$TRIES"); do
    if out="$(xcrun devicectl device install app --device "$DEVICE" "$APP" 2>&1)"; then
        echo "install: installed on $NAME"
        if [ "$LAUNCH" = 1 ]; then
            xcrun devicectl device process launch --device "$DEVICE" "$BUNDLE_ID" >/dev/null 2>&1 \
                && echo "install: launched Agent Operator" \
                || echo "install: installed; open Agent Operator on the phone (launch needs it unlocked)"
        fi
        exit 0
    fi
    reason="$(printf '%s\n' "$out" | grep -iE 'error|unable|not|timed out|locked' | head -n 2 | tr '\n' ' ')"
    echo "install: attempt $i/$TRIES failed: ${reason:-unknown error}"
    echo "install: the iPhone is not reachable over wifi. Unlock it and keep it on the same network,"
    echo "         or plug it into $(hostname -s) with a USB cable. Retrying in 15 s..."
    sleep 15
done
echo "install: gave up after $TRIES attempts. Plug the iPhone in with USB, unlock it, then run ios/scripts/install.sh" >&2
exit 1
