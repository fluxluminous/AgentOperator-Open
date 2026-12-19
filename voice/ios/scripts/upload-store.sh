#!/bin/bash
# Build the App Store copy of Agent Operator and upload it to App Store Connect (TestFlight).
#   AO_STORE_BUILD=1 ios/scripts/upload-store.sh                  archive, export, upload, wait for VALID
#   AO_STORE_BUILD=1 ios/scripts/upload-store.sh --archive-only   dry run: stop after the archive and its checks
#   AO_STORE_BUILD=1 AO_STORE_UNSIGNED=1 ios/scripts/upload-store.sh --archive-only
#                                                                 compile check on a Mac with no signing set up
# The path proven on 2026-12-02 (.agent/handoff/store-upload-2026-12-02.md, build 261202.1243 VALID):
#   1. archive the store variant (patch-native.py with AO_STORE_BUILD=1: no Mac address, AOStoreBuild,
#      no export compliance keys, no Push to Talk), never with the watch app embedded (Apple refuses
#      in-app purchases in a submission that carries a watch app version);
#   2. export for app-store-connect, signed by the Apple ID signed in to Xcode (cloud-managed
#      distribution; the API key's role is refused that, 403);
#   3. upload with `xcrun altool` and the API key in ~/.appstoreconnect/agentoperator.env
#      (ASC_KEY_ID, ASC_ISSUER_ID; key file ~/.appstoreconnect/private_keys/AuthKey_<id>.p8);
#   4. poll App Store Connect until the build is VALID (fails on INVALID or after AO_POLL_MIN minutes).
# Build number: CFBundleVersion yymmdd.HHMM, like publish-ota.sh.
# Where: the Mac whose Xcode holds the team account and the stored key (redmac on 2026-12-19),
# from its GUI login session (a tmux started there), in a fresh worktree of the pushed commit.
# Never prompts: noprompt.sh (no Keychain, no askpass, ssh BatchMode), no `security` calls, the key
# values are never printed, no certificate or key is created by hand. Fails closed: any error stops it.
# The tracked files patch-native.py rewrites are put back (the tree was clean at the start).
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(git -C "$IOS" rev-parse --show-toplevel)"
WS="$IOS/native/App/App.xcworkspace"
OUT="$IOS/build/store"
ENV_FILE="${AO_ASC_ENV:-$HOME/.appstoreconnect/agentoperator.env}"
APP_ID="${AO_ASC_APP_ID:-6842095688}"     # App Store Connect record "Agent Operator"
POLL_MIN="${AO_POLL_MIN:-60}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8

say() { echo "upload-store: $*"; }
die() { echo "upload-store: FAILED $*" >&2; exit 1; }

archive_only=0
for a in "$@"; do
    case "$a" in
        --archive-only) archive_only=1 ;;
        *) echo "usage: AO_STORE_BUILD=1 upload-store.sh [--archive-only]" >&2; exit 2 ;;
    esac
done

# Preflight: refuse anything that could ship the wrong copy.
[ "${AO_STORE_BUILD:-}" = 1 ] || die "refusing: set AO_STORE_BUILD=1 (this script only makes the store copy)"
[ "${AO_WATCH:-}" != 1 ] || die "refusing: AO_WATCH=1 (no watch app in a store build with in-app purchases)"
if [ "${AO_STORE_UNSIGNED:-}" = 1 ] && [ "$archive_only" != 1 ]; then
    die "refusing: AO_STORE_UNSIGNED=1 is only for --archive-only"
fi
[ -z "$(git -C "$ROOT" status --porcelain)" ] || die "refusing: working tree not clean ($ROOT); build from a fresh worktree of a pushed commit"
COMMIT="$(git -C "$ROOT" rev-parse --short HEAD)"
command -v xcodebuild >/dev/null || die "no xcodebuild on this Mac"
if [ "$archive_only" != 1 ]; then
    [ -f "$ENV_FILE" ] || die "no App Store Connect key file $ENV_FILE on this Mac"
    ( set -a; . "$ENV_FILE"; set +a
      [ -n "${ASC_KEY_ID:-}" ] && [ -n "${ASC_ISSUER_ID:-}" ] && [ -f "$HOME/.appstoreconnect/private_keys/AuthKey_$ASC_KEY_ID.p8" ]
    ) || die "the key file lacks ASC_KEY_ID, ASC_ISSUER_ID or its AuthKey .p8 in ~/.appstoreconnect/private_keys"
fi
say "preflight ok, commit $COMMIT, $(xcodebuild -version | head -1), $([ "$archive_only" = 1 ] && echo 'archive only' || echo 'full upload')"

# From here the tree gets patched for the store copy: put it back on any exit.
restore() {
    git -C "$ROOT" checkout -q -- voice/ios 2>/dev/null || true
    [ -z "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ] || echo "upload-store: note, tracked files still differ after restore" >&2
}
trap restore EXIT

. "$(dirname "$0")/noprompt.sh"
rm -rf "$OUT"; mkdir -p "$OUT"
LOG="$OUT/prepare.log"
(
    cd "$IOS"
    [ -d node_modules/@capacitor/ios ] || npm ci --no-audit --no-fund
    python3 scripts/patch-native.py --no-icon
    ao_pod_mirrors "$IOS"
    scripts/fetch-iroh.sh
    npx cap sync ios
    ao_no_swiftpm "$IOS"
    pod_gems="$(sed -n 's/^GEM_HOME="\([^"]*\)".*/\1/p' "$(command -v pod)" 2>/dev/null | head -1)"
    pod_ruby="$(head -1 "$pod_gems/bin/pod" 2>/dev/null | sed -n 's/^#!//p')"
    # Never --embed here: the watch target stays out of App.app.
    GEM_HOME="${pod_gems:-${GEM_HOME:-}}" "${pod_ruby:-ruby}" scripts/add-watch-target.rb
    GEM_HOME="${pod_gems:-${GEM_HOME:-}}" "${pod_ruby:-ruby}" scripts/add-live-target.rb
) >"$LOG" 2>&1 || die "prepare (patch, pods, sync), see $LOG"
say "prepared the store variant (no Mac address, no watch embed)"

STAMP="$(date +%y%m%d%H%M)"
BUILD_NUM="${STAMP:0:6}.${STAMP:6:4}"
TEAM="$(grep -m1 -o 'DEVELOPMENT_TEAM = [A-Z0-9]*' "$IOS/native/App/App.xcodeproj/project.pbxproj" | awk '{print $3}')"
VERSION="$(grep -m1 -o 'MARKETING_VERSION = [0-9.]*' "$IOS/native/App/App.xcodeproj/project.pbxproj" | awk '{print $3}')"
[ -n "$TEAM" ] && [ -n "$VERSION" ] || die "no team or version in the project"
sign=(-allowProvisioningUpdates)
[ "${AO_STORE_UNSIGNED:-}" = 1 ] && sign=(CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO)
LOG="$OUT/archive.log"
nice -n 19 xcodebuild "${NOPROMPT_XCODE[@]}" -workspace "$WS" -scheme App -configuration Release \
    -destination 'generic/platform=iOS' -archivePath "$OUT/App.xcarchive" -jobs "${AO_JOBS:-2}" \
    CURRENT_PROJECT_VERSION="$BUILD_NUM" "${sign[@]}" archive >"$LOG" 2>&1 \
    || die "archive $VERSION ($BUILD_NUM), see $LOG: $(grep -m3 -E 'error:' "$LOG" | tr '\n' ' ')"
say "archived $VERSION ($BUILD_NUM) for team $TEAM"

# The archive must be the store copy: flag set, our build number, no watch app, no compliance answer.
APP="$OUT/App.xcarchive/Products/Applications/App.app"
python3 - "$APP/Info.plist" "$BUILD_NUM" <<'PY' || die "archive is not a clean store copy"
import plistlib, sys
p = plistlib.load(open(sys.argv[1], "rb"))
bad = []
if p.get("AOStoreBuild") is not True: bad.append("AOStoreBuild not set")
if p.get("CFBundleVersion") != sys.argv[2]: bad.append("CFBundleVersion %r" % p.get("CFBundleVersion"))
for k in ("ITSAppUsesNonExemptEncryption", "ITSEncryptionExportComplianceCode"):
    if k in p: bad.append(k + " present (the owner answers compliance in App Store Connect)")
if bad: print("upload-store: " + "; ".join(bad), file=sys.stderr); sys.exit(1)
PY
[ ! -d "$APP/Watch" ] || die "archive embeds a watch app ($APP/Watch)"
say "checked the archive: store flag on, no watch app, no compliance keys"
if [ "$archive_only" = 1 ]; then
    say "DONE archive only, $OUT/App.xcarchive ($BUILD_NUM); nothing exported or uploaded"
    exit 0
fi

# Export, signed by the Apple ID in Xcode (no API key flags: its role may not use cloud signing).
cat >"$OUT/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>export</string>
  <key>teamID</key><string>$TEAM</string>
  <key>signingStyle</key><string>automatic</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
</dict></plist>
PLIST
LOG="$OUT/export.log"
nice -n 19 xcodebuild -exportArchive -archivePath "$OUT/App.xcarchive" -exportPath "$OUT/export" \
    -exportOptionsPlist "$OUT/ExportOptions.plist" -allowProvisioningUpdates >"$LOG" 2>&1 \
    || die "export, see $LOG: $(grep -m3 -E 'error:' "$LOG" | tr '\n' ' ')"
IPA="$OUT/export/App.ipa"
[ -f "$IPA" ] || die "export made no App.ipa, see $LOG"
say "exported $(du -h "$IPA" | awk '{print $1}') signed for the App Store"

# Upload with the stored API key. The values stay in this subshell and are never echoed;
# altool exits 0 even on "UPLOAD FAILED", so success is read from its output.
LOG="$OUT/upload.log"
( set -a; . "$ENV_FILE"; set +a
  nice -n 19 xcrun altool --upload-app --type ios --file "$IPA" --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID"
) >"$LOG" 2>&1 || true
grep -q "UPLOAD SUCCEEDED" "$LOG" || die "upload, see $LOG: $(grep -m3 -i -E 'error|failed' "$LOG" | tr '\n' ' ')"
say "uploaded $BUILD_NUM ($(grep -c -i 'warning' "$LOG" || true) warning lines in $LOG)"

# Poll until App Store Connect has processed it. JWT signed with openssl (no Python packages).
LOG="$OUT/poll.log"
( set -a; . "$ENV_FILE"; set +a
  python3 - "$APP_ID" "$BUILD_NUM" "$POLL_MIN" <<'PY'
import base64, json, os, subprocess, sys, time, urllib.request
app, build, minutes = sys.argv[1], sys.argv[2], int(sys.argv[3])
kid, iss = os.environ["ASC_KEY_ID"], os.environ["ASC_ISSUER_ID"]
key = os.path.expanduser(f"~/.appstoreconnect/private_keys/AuthKey_{kid}.p8")
b64 = lambda b: base64.urlsafe_b64encode(b).rstrip(b"=")
def token():
    now = int(time.time())
    head = b64(json.dumps({"alg": "ES256", "kid": kid, "typ": "JWT"}).encode())
    body = b64(json.dumps({"iss": iss, "iat": now, "exp": now + 1100, "aud": "appstoreconnect-v1"}).encode())
    der = subprocess.run(["openssl", "dgst", "-sha256", "-sign", key], input=head + b"." + body,
                         capture_output=True, check=True).stdout
    # DER ECDSA signature -> raw r||s (32 bytes each)
    i = 2 + (der[1] & 0x7F if der[1] & 0x80 else 0)
    def part(j):
        n = der[j + 1]; v = der[j + 2:j + 2 + n].lstrip(b"\0"); return v.rjust(32, b"\0"), j + 2 + n
    r, i = part(i); s, _ = part(i)
    return (head + b"." + body + b"." + b64(r + s)).decode()
url = (f"https://api.appstoreconnect.apple.com/v1/builds?filter[app]={app}"
       f"&filter[version]={build}&fields[builds]=processingState,version")
end = time.time() + minutes * 60
last = None
while time.time() < end:
    try:
        req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token()})
        data = json.load(urllib.request.urlopen(req, timeout=30)).get("data", [])
        state = data[0]["attributes"]["processingState"] if data else "NOT_LISTED"
    except Exception as e:
        state = "ERROR " + type(e).__name__
    if state != last:
        print(time.strftime("%H:%M"), build, state, flush=True); last = state
    if state == "VALID": sys.exit(0)
    if state in ("INVALID", "FAILED"): sys.exit(1)
    time.sleep(30)
print("timeout after", minutes, "minutes, last state", last); sys.exit(1)
PY
) >"$LOG" 2>&1 || die "processing of $BUILD_NUM, see $LOG: $(tail -1 "$LOG")"
say "DONE $VERSION ($BUILD_NUM) VALID in App Store Connect, commit $COMMIT; answer export compliance there before testers get it"
