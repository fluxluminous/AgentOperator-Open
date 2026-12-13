#!/bin/bash
# Build "Agent Operator.app" (release) and sign it.
#   desktop/scripts/build.sh            -> desktop/build/Agent Operator.app and AgentOperator.zip
# Signing: the first "Apple Development" identity in the keychain (stable identity, so macOS
# keeps the microphone permission across updates), else ad hoc. FLEETVOICE_SIGN_ID overrides
# ("-" forces ad hoc; the FLEETVOICE_ prefix is a legacy name).
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$HOME/.local/bin:/opt/homebrew/bin:$PATH"
APP_NAME="Agent Operator"

[ -d node_modules/@tauri-apps/cli ] || npm install --silent
# The bridge the app loads when its settings file names none (DEFAULT_URL in lib.rs): this Mac's own
# service, unless AO_BRIDGE_URL is set, or voice/config/site.json names one (mac.bridge_url, else
# the phone's bridge_url). A release build for other people runs with no site.json.
if [ -z "${AO_BRIDGE_URL:-}" ] && [ -f ../config/site.json ]; then
  AO_BRIDGE_URL="$(python3 -c 'import json,sys
d = json.load(open(sys.argv[1]))
m = d.get("mac") if isinstance(d.get("mac"), dict) else {}
u = str(m.get("bridge_url") or d.get("bridge_url") or "").strip()
print(u.rstrip("/") + "/" if u else "")' ../config/site.json 2>/dev/null || true)"
  [ -n "$AO_BRIDGE_URL" ] && export AO_BRIDGE_URL && echo "Default bridge: $AO_BRIDGE_URL (voice/config/site.json)"
fi
npx tauri build --bundles app

app="src-tauri/target/release/bundle/macos/$APP_NAME.app"

# Dictation helper (dictation/AODictation.swift) and its sounds: the page's own cues for the same
# meanings (mic on, mic off, cancelled), rendered from web/palette.js at the page's default level
# (ios/www/cues, make-action-sounds.mjs). 2026-11-18: one sound per meaning everywhere; the old
# web/sounds files were the pre-palette chimes (web/tests/soundmeaning.test.mjs holds this).
mkdir -p build-helper
swiftc -O -target arm64-apple-macos13.0 -o build-helper/AODictation dictation/AODictation.swift \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker dictation/Info.plist
cp build-helper/AODictation "$app/Contents/MacOS/AODictation"
mkdir -p "$app/Contents/Resources/dictation"
cp ../ios/www/cues/listen_start.wav "$app/Contents/Resources/dictation/start.wav"
cp ../ios/www/cues/listen_stop.wav "$app/Contents/Resources/dictation/stop.wav"
cp ../ios/www/cues/cancel.wav "$app/Contents/Resources/dictation/cancel.wav"

id="${FLEETVOICE_SIGN_ID:-}"
if [ -z "$id" ]; then
  id=$(security find-identity -v -p codesigning 2>/dev/null | awk -F'"' '/Apple Development/{print $2; exit}')
  [ -n "$id" ] || id="-"
fi
echo "Signing with: $id"
codesign --force --options runtime --timestamp=none \
  --entitlements src-tauri/Entitlements.plist --sign "$id" "$app/Contents/MacOS/AODictation"
codesign --force --deep --options runtime --timestamp=none \
  --entitlements src-tauri/Entitlements.plist --sign "$id" "$app"
codesign --verify --strict --verbose=1 "$app"

rm -rf build && mkdir -p build
ditto "$app" "build/$APP_NAME.app"
ditto -c -k --keepParent "build/$APP_NAME.app" build/AgentOperator.zip
ver=$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "build/$APP_NAME.app/Contents/Info.plist")
echo "Built desktop/build/$APP_NAME.app ($ver) and build/AgentOperator.zip"
