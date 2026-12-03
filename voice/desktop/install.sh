#!/bin/bash
# Install the Agent Operator Mac app (Apple silicon) from the release pinned in RELEASE: download
# it, check its sha256, put it in ~/Applications. Safe to run again; asks for no password; needs
# no Rust, Node or Xcode. The app talks to the Agent Operator service on this same Mac.
#   voice/desktop/install.sh          install or update, then say how to open it
#   voice/desktop/install.sh --open   install or update, then open the app
# Env: AO_APP_DIR=<folder>  install there instead of ~/Applications (tests)
#      AO_APP_ZIP=<file>    use this zip instead of downloading (still checked against the sha256)
# Exit codes: 0 installed or already current, 1 failed (the message says why; an installed copy
# is left as it was), 2 unknown option, 3 this Mac is not supported (Intel, or older than
# macOS 13), 4 download failed, 5 the download does not match the pinned sha256.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
APP_NAME="Agent Operator"
EXE=AgentOperator

OPEN=0
for a in "$@"; do
  case "$a" in
    --open) OPEN=1 ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "app: unknown option $a (see --help)" >&2; exit 2 ;;
  esac
done

say() { echo "app: $*"; }
fail() { local code="$1"; shift; echo "app: error: $*" >&2; exit "$code"; }
sha_of() { shasum -a 256 "$1" | cut -d' ' -f1; }
val() { sed -n "s/^$1=//p" "$HERE/RELEASE" | head -1; }

# ---- 1. this Mac ----
[ "$(uname -s)" = Darwin ] || fail 3 "the Agent Operator app runs on macOS only."
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" != 1 ]; then
  fail 3 "this Mac has an Intel processor, and the Agent Operator app is built for Apple silicon Macs (M1 or later) only for now."
fi
major=$(sw_vers -productVersion | cut -d. -f1)
[ "$major" -ge 13 ] 2>/dev/null || fail 3 "the Agent Operator app needs macOS 13 or later, and this Mac has macOS $(sw_vers -productVersion)."
say "this Mac is supported (Apple silicon, macOS $(sw_vers -productVersion))."

# ---- 2. the pinned release ----
[ -f "$HERE/RELEASE" ] || fail 1 "voice/desktop/RELEASE is missing; pull the repo again."
REPO=$(val repo); VERSION=$(val version); SHA=$(val sha256)
[[ "$SHA" =~ ^[0-9a-f]{64}$ ]] && [ -n "$VERSION" ] || fail 1 "voice/desktop/RELEASE names no release yet; pull the repo again later."

DEST="${AO_APP_DIR:-$HOME/Applications}"
APP="$DEST/$APP_NAME.app"
MARK="$DEST/.agent-operator-release"
mkdir -p "$DEST" || fail 1 "could not create the folder $DEST."

if [ -d "$APP" ] && [ "$(cat "$MARK" 2>/dev/null)" = "$VERSION $SHA" ] \
   && codesign --verify --deep --strict "$APP" >/dev/null 2>&1; then
  say "version $VERSION is already installed at $APP."
else
  # ---- 3. download and check ----
  tmp=$(mktemp -d "$DEST/.AgentOperator-install.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  zip="$tmp/AgentOperator.zip"
  if [ -n "${AO_APP_ZIP:-}" ]; then
    say "using the local file $AO_APP_ZIP instead of downloading."
    cp "$AO_APP_ZIP" "$zip" || fail 1 "could not read $AO_APP_ZIP."
  else
    url="https://github.com/$REPO/releases/download/ao-mac-v$VERSION/AgentOperator.zip"
    say "downloading version $VERSION."
    curl -fsSL --retry 3 --connect-timeout 20 -o "$zip" "$url" \
      || fail 4 "could not download $url; check the internet connection, then run this again."
  fi
  got=$(sha_of "$zip")
  [ "$got" = "$SHA" ] || fail 5 "the download does not match the pinned sha256 (expected $SHA, got $got); nothing was installed."
  say "the download matches the pinned sha256."

  # ---- 4. unpack and check the app ----
  xattr -c "$zip" 2>/dev/null || true
  ditto -x -k "$zip" "$tmp/x" || fail 1 "could not unpack the download."
  new="$tmp/x/$APP_NAME.app"
  [ -d "$new" ] || fail 1 "the download holds no $APP_NAME.app."
  xattr -dr com.apple.quarantine "$new" 2>/dev/null || true
  codesign --verify --deep --strict "$new" >/dev/null 2>&1 || fail 1 "the app's signature does not verify; nothing was installed."
  say "unpacked the app and checked its signature."

  # ---- 5. close a running copy of this install (only this one) ----
  running_pids() {
    ps -axo pid=,comm= | awk -v p="$APP/Contents/MacOS/$EXE" '{ pid = $1; $1 = ""; sub(/^ +/, ""); if ($0 == p) print pid }'
  }
  pids=$(running_pids)
  was_running=0
  if [ -n "$pids" ]; then
    was_running=1
    say "closing the running copy so it can be replaced."
    kill -TERM $pids 2>/dev/null || true
    for _ in $(seq 1 25); do [ -z "$(running_pids)" ] && break; sleep 0.2; done
    pids=$(running_pids); [ -z "$pids" ] || kill -KILL $pids 2>/dev/null || true
  fi

  # ---- 6. swap it in (same folder, so each step is a rename) ----
  if [ -d "$APP" ]; then
    mv "$APP" "$tmp/old.app" || fail 1 "could not move the old copy aside."
    if ! mv "$new" "$APP"; then
      mv "$tmp/old.app" "$APP" 2>/dev/null || true
      fail 1 "could not put the new copy in place; the old copy is back."
    fi
    say "replaced the older copy at $APP."
  else
    mv "$new" "$APP" || fail 1 "could not put the app in $DEST."
    say "installed version $VERSION at $APP."
  fi
  printf '%s %s\n' "$VERSION" "$SHA" > "$MARK"
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP" >/dev/null 2>&1 || true
  [ "$was_running" = 0 ] || say "it was running and was closed for the update."
fi

if [ "$DEST" = "$HOME/Applications" ] && [ -d "/Applications/$APP_NAME.app" ]; then
  say "note: another copy is in /Applications; the one this script keeps current is $APP."
fi

# ---- 7. open, or say how ----
if [ "$OPEN" = 1 ]; then
  open "$APP" || fail 1 "the app is installed but would not open; open $APP from Finder."
  say "opened Agent Operator; the first time, macOS asks to use the microphone, and the answer is Allow."
else
  say "done. To open it: open \"$APP\" (or run this again with --open)."
fi
exit 0
