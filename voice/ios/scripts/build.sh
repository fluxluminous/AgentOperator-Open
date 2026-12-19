#!/bin/bash
# Build the Agent Operator iPhone app (Capacitor shell) without opening Xcode.
#   ios/scripts/build.sh          Release, signed for the device -> ios/build/dd/Build/Products/Release-iphoneos/App.app
#   ios/scripts/build.sh --sim    Debug for the simulator      -> ios/build/sim/Build/Products/Debug-iphonesimulator/App.app
# Only needed when native code, plugins or capacitor.config.json change. Web changes
# (web/ in the repo) reach the phone on the next app load: the shell loads the bridge URL.
# A store copy (AO_STORE_BUILD=1) is the exception: its page is built in, so a web change reaches
# it only with a new build.
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
BUILD="$IOS/build"
WS="$IOS/native/App/App.xcworkspace"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
# Never touch the owner's keychain or raise any dialog: git pods come from SSH-fetched mirrors,
# git and SwiftPM cannot prompt. See scripts/noprompt.sh and LESSONS 2026-11-30.
. "$(dirname "$0")/noprompt.sh"
mode="${1:-device}"

cd "$IOS"
[ -d node_modules/@capacitor/ios ] || npm ci --no-audit --no-fund
# Idempotent: applies voice/config/site.json (team, bundle id, bridge URL) and repairs the project.
python3 scripts/patch-native.py --no-icon >/dev/null
ao_pod_mirrors "$IOS"
scripts/fetch-iroh.sh                # iroh's Swift binding for the link (pinned, checksummed; a no-op once fetched)
# A store copy carries the web page inside the app and the Mac sends data only (bundle-web.mjs,
# LinkBundle in LinkPure.swift); his own copy has no www/app and loads the page live from his Mac.
if [ "${AO_STORE_BUILD:-}" = 1 ]; then node scripts/bundle-web.mjs "$IOS/../web" "$IOS/www/app"; else node scripts/bundle-web.mjs --clean "$IOS/www/app"; fi
npx cap sync ios >/dev/null; ao_no_swiftpm "$IOS"  # www/, capacitor.config.json, pod install (plugins build from node_modules)
# The Apple Watch app (target AgentOperatorWatch, voice/ios/watch). Embedded in App.app only
# with AO_WATCH=1 or site.json "ios": {"watch": true}: device signing needs a registered watch.
watch_embed=""
if [ "${AO_WATCH:-}" = 1 ] || python3 -c 'import json,sys; sys.exit(0 if (json.load(open(sys.argv[1])).get("ios") or {}).get("watch") else 1)' "$IOS/../config/site.json" 2>/dev/null; then
    watch_embed="--embed"
fi
pod_gems="$(sed -n 's/^GEM_HOME="\([^"]*\)".*/\1/p' "$(command -v pod)" 2>/dev/null | head -1)"
pod_ruby="$(head -1 "$pod_gems/bin/pod" 2>/dev/null | sed -n 's/^#!//p')"
GEM_HOME="${pod_gems:-${GEM_HOME:-}}" "${pod_ruby:-ruby}" scripts/add-watch-target.rb $watch_embed
# The Live Activity extension the Action button needs (AgentOperatorLive, voice/ios/live).
GEM_HOME="${pod_gems:-${GEM_HOME:-}}" "${pod_ruby:-ruby}" scripts/add-live-target.rb
mkdir -p "$BUILD"

case "$mode" in
    --sim)
        dest="$(xcrun simctl list devices available -j | python3 -c '
import json,sys
d=json.load(sys.stdin)["devices"]
for rt,devs in sorted(d.items(), reverse=True):
    if "iOS" in rt:
        for x in devs:
            if x["name"].startswith("iPhone"): print(x["udid"]); sys.exit()
')"
        xcodebuild "${NOPROMPT_XCODE[@]}" -workspace "$WS" -scheme App -configuration Debug \
            -destination "platform=iOS Simulator,id=$dest" -derivedDataPath "$BUILD/sim" -quiet build
        echo "build: simulator app at $BUILD/sim/Build/Products/Debug-iphonesimulator/App.app"
        ;;
    device|--device)
        xcodebuild "${NOPROMPT_XCODE[@]}" -workspace "$WS" -scheme App -configuration Release \
            -destination 'generic/platform=iOS' -derivedDataPath "$BUILD/dd" \
            -allowProvisioningUpdates -quiet build
        echo "build: device app at $BUILD/dd/Build/Products/Release-iphoneos/App.app"
        ;;
    *)
        echo "usage: build.sh [--sim]" >&2
        exit 2
        ;;
esac
