#!/bin/bash
# Build, sign and publish the Agent Operator iPhone app for over-the-air install.
#   ios/scripts/publish-ota.sh ["notes"]
# Archives a Release build, exports an ad-hoc signed .ipa (Xcode's managed "Team Ad Hoc"
# profile lists the owner's iPhone; development-signed .ipas download but iOS silently refuses
# to install them over the air), and publishes it to voice/ios/ota/, which the bridge
# serves at <bridge URL>/native/ over the Tailscale HTTPS origin:
#   AgentOperator-<build>.ipa   the signed app (last 3 kept)
#   manifest.xml              itms-services manifest pointing at the newest .ipa
#   latest.json                 {build, version, commit, notes, manifest, ipa, published}
#   icon-57.png, icon-512.png   shown by iOS while installing
# The app (voice/web/native-update.js, loaded by the shell) offers "Install app update"
# when latest.json is newer than the running build; the direct link is printed below.
# The build number is the publish time: CFBundleVersion "YYMMDD.HHMM" (each part a small
# integer; one 10-digit number overflows 32 bits), and latest.json "build" YYMMDDHHMM.
#   AO_OTA_METHOD=debugging   export development-signed instead of ad hoc
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
BUILD="$IOS/build/ota"
OUT="$IOS/ota"
WS="$IOS/native/App/App.xcworkspace"
NOTES="${1:-}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
# Never touch the owner's keychain: if a build ever fetches a package over https, git stays
# anonymous (no osxkeychain credential helper, no prompt). See LESSONS 2026-11-11 keychain.
export GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/usr/bin/true
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0=

cd "$IOS"
[ -d node_modules/@capacitor/ios ] || npm ci --no-audit --no-fund
python3 scripts/patch-native.py --no-icon >/dev/null
scripts/fetch-iroh.sh                # iroh's Swift binding for the link (pinned, checksummed; a no-op once fetched)
npx cap sync ios >/dev/null

cfg() { python3 -c 'import json,sys; c=json.load(open(sys.argv[1])); print(eval(sys.argv[2]))' "$IOS/capacitor.config.json" "$1"; }
BUNDLE_ID="$(cfg 'c["appId"]')"
BASE_URL="$(cfg 'c["server"]["url"].rstrip("/")')"
TITLE="$(cfg 'c.get("appName", "App")')"
TEAM="$(grep -m1 -o 'DEVELOPMENT_TEAM = [A-Z0-9]*' native/App/App.xcodeproj/project.pbxproj | awk '{print $3}')"
VERSION="$(grep -m1 -o 'MARKETING_VERSION = [0-9.]*' native/App/App.xcodeproj/project.pbxproj | awk '{print $3}')"
STAMP="$(date +%y%m%d%H%M)"
BUILD_NUM="${STAMP:0:6}.${STAMP:6:4}"   # CFBundleVersion
METHOD="${AO_OTA_METHOD:-release-testing}"
COMMIT="$(git -C "$IOS" rev-parse --short HEAD 2>/dev/null || echo unknown)"
[ -n "$(git -C "$IOS/.." status --porcelain -- ios web 2>/dev/null)" ] && COMMIT="$COMMIT+dirty"

rm -rf "$BUILD"
mkdir -p "$BUILD" "$OUT"
echo "publish-ota: archiving $TITLE $VERSION ($BUILD_NUM) for team $TEAM"
xcodebuild -workspace "$WS" -scheme App -configuration Release -destination 'generic/platform=iOS' \
    -archivePath "$BUILD/App.xcarchive" -allowProvisioningUpdates -quiet \
    CURRENT_PROJECT_VERSION="$BUILD_NUM" archive

# Ad hoc ("release-testing", Xcode 15+'s name for ad-hoc): signed with the team's Apple
# Distribution certificate and a managed ad hoc profile that lists the registered devices.
# Xcode creates both on the fly with -allowProvisioningUpdates.
cat > "$BUILD/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>$METHOD</string>
  <key>teamID</key><string>$TEAM</string>
  <key>signingStyle</key><string>automatic</string>
  <key>compileBitcode</key><false/>
  <key>thinning</key><string>&lt;none&gt;</string>
  <key>stripSwiftSymbols</key><true/>
</dict></plist>
PLIST
xcodebuild -exportArchive -archivePath "$BUILD/App.xcarchive" -exportPath "$BUILD/export" \
    -exportOptionsPlist "$BUILD/ExportOptions.plist" -allowProvisioningUpdates -quiet
IPA="$(ls "$BUILD"/export/*.ipa | head -1)"

# Which devices can install it: the UDIDs in the embedded profile.
mkdir -p "$BUILD/check" && (cd "$BUILD/check" && unzip -qo "$IPA" 'Payload/*/embedded.mobileprovision')
DEVICES="$(security cms -D -i "$BUILD"/check/Payload/*/embedded.mobileprovision 2>/dev/null | python3 -c '
import plistlib, sys
p = plistlib.loads(sys.stdin.buffer.read())
print(" ".join(p.get("ProvisionedDevices", [])) or "none", "|", p.get("Name", "?"), "expires", p["ExpirationDate"].date(),
      "get-task-allow", p["Entitlements"].get("get-task-allow"))')"
echo "publish-ota: profile ${DEVICES#*| } covers ${DEVICES%%|*}"

NAME="AgentOperator-$STAMP.ipa"
cp "$IPA" "$OUT/$NAME.tmp" && mv "$OUT/$NAME.tmp" "$OUT/$NAME"
ICON="native/App/App/Assets.xcassets/AppIcon.appiconset/icon-1024.png"
[ -f "$ICON" ] && sips -z 57 57 "$ICON" --out "$OUT/icon-57.png" >/dev/null && sips -z 512 512 "$ICON" --out "$OUT/icon-512.png" >/dev/null

python3 - "$OUT" "$NAME" "$BASE_URL" "$BUNDLE_ID" "$BUILD_NUM" "$VERSION" "$TITLE" "$COMMIT" "$NOTES" "$STAMP" <<'PY'
import json, os, plistlib, sys, time
out, name, base, bid, build, version, title, commit, notes, stamp = sys.argv[1:]
url = f"{base}/native"
manifest = {"items": [{
    "assets": [
        {"kind": "software-package", "url": f"{url}/{name}"},
        {"kind": "display-image", "url": f"{url}/icon-57.png"},
        {"kind": "full-size-image", "url": f"{url}/icon-512.png"},
    ],
    "metadata": {"bundle-identifier": bid, "bundle-version": build, "kind": "software", "title": title},
}]}
def write(path, data):
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)
write(os.path.join(out, "manifest.xml"), plistlib.dumps(manifest))
latest = {"build": int(stamp), "bundle_version": build, "version": version, "commit": commit, "notes": notes,
          "manifest": f"{url}/manifest.xml", "ipa": f"{url}/{name}",
          "published": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
write(os.path.join(out, "latest.json"), json.dumps(latest, indent=2).encode())
# Keep the newest three builds.
ipas = sorted(f for f in os.listdir(out) if f.startswith("AgentOperator-") and f.endswith(".ipa"))
for old in ipas[:-3]:
    os.remove(os.path.join(out, old))
PY

MANIFEST="$BASE_URL/native/manifest.xml"
ENC="$(python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$MANIFEST")"
echo "publish-ota: published build $BUILD_NUM ($METHOD, $COMMIT) to $OUT"
if curl -fsS -m 10 -o /dev/null "$BASE_URL/native/latest.json"; then
    echo "publish-ota: live at $BASE_URL/native/latest.json"
else
    echo "publish-ota: WARNING $BASE_URL/native/ is not answering (bridge not restarted with the /native mount?)" >&2
fi
echo "publish-ota: install link (open on the iPhone): itms-services://?action=download-manifest&url=$ENC"
echo "$BUILD/App.xcarchive/Products/Applications/App.app" > "$BUILD/app-path"
