#!/bin/bash
# Runs on the target Mac: install "Agent Operator.app" from a zip, replacing any old copy
# atomically, and relaunch it if it was running (or always with --launch).
#   install-app.sh <AgentOperator.zip> [--launch]
# Goes to /Applications when writable, else ~/Applications.
# Also retires the pre-rename FleetVoice.app (quits it, removes it, and copies its settings
# folder to the new bundle id's folder the first time).
set -euo pipefail
zip="$1"; launch="${2:-}"
APP_NAME="Agent Operator"; BIN=AgentOperator; BUNDLE_ID=com.example.agentoperator.mac
OLD_NAME=FleetVoice; OLD_ID=com.example.fleetvoice.mac
dest=/Applications
[ -w "$dest" ] || { dest="$HOME/Applications"; mkdir -p "$dest"; }
tmp=$(mktemp -d "$dest/.AgentOperator.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
ditto -x -k "$zip" "$tmp"
[ -d "$tmp/$APP_NAME.app" ] || { echo "no $APP_NAME.app in $zip" >&2; exit 1; }
xattr -dr com.apple.quarantine "$tmp/$APP_NAME.app" 2>/dev/null || true

quit_app() {  # <process name> <bundle id>; prints 1 if it was running
  if pgrep -xq "$1"; then
    # A plain TERM, not AppleScript "quit": that can raise the Automation ("wants to control") prompt.
    pkill -TERM -x "$1" 2>/dev/null || true
    for _ in $(seq 1 25); do pgrep -xq "$1" || break; sleep 0.2; done
    pkill -x "$1" 2>/dev/null || true
    echo 1
  else
    echo 0
  fi
}
running=$(quit_app "$BIN" "$BUNDLE_ID")
[ "$(quit_app "$OLD_NAME" "$OLD_ID")" = 1 ] && running=1

support="$HOME/Library/Application Support"
if [ -d "$support/$OLD_ID" ] && [ ! -d "$support/$BUNDLE_ID" ]; then
  cp -R "$support/$OLD_ID" "$support/$BUNDLE_ID" && echo "Copied settings from $OLD_ID"
fi
for d in /Applications "$HOME/Applications"; do
  if [ -d "$d/$OLD_NAME.app" ]; then
    mv "$d/$OLD_NAME.app" "$tmp/old-fleetvoice.app" && echo "Removed $d/$OLD_NAME.app"
  fi
done

# Same-volume renames: the old app is in place until the new one is.
[ -d "$dest/$APP_NAME.app" ] && mv "$dest/$APP_NAME.app" "$tmp/old.app"
mv "$tmp/$APP_NAME.app" "$dest/$APP_NAME.app"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$dest/$APP_NAME.app" 2>/dev/null || true
echo "Installed $dest/$APP_NAME.app on $(hostname -s)"
if [ "$running" = 1 ] || [ "$launch" = "--launch" ]; then
  open "$dest/$APP_NAME.app" && echo "Launched"
fi
