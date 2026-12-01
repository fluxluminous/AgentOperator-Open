#!/bin/bash
# Ship a new Agent Operator iPhone shell. No Xcode window, no cable needed.
#   ios/scripts/ship.sh ["notes"]   publish over the air (publish-ota.sh), then install
#                                   directly with devicectl if the phone happens to be reachable
#   ios/scripts/ship.sh --local     the old way: build + devicectl install (retries until reachable)
# Over the air: the app shows "Install app update" (banner and Settings) within a minute of
# being opened; tapping it installs the new build.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
if [ "${1:-}" = "--local" ]; then
    shift
    "$DIR/build.sh"
    exec "$DIR/install.sh" "$@"
fi
"$DIR/publish-ota.sh" "${1:-}"
APP="$(cat "$DIR/../build/ota/app-path")"
if FLEETVOICE_APP="$APP" FLEETVOICE_TRIES=1 "$DIR/install.sh" --launch >/tmp/ao-ship-install.$$ 2>&1; then
    grep "install:" /tmp/ao-ship-install.$$
else
    echo "ship: iPhone not reachable for a direct install; it will offer the update over the air."
fi
rm -f /tmp/ao-ship-install.$$
