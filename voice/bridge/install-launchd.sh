#!/bin/bash
# Install (or reinstall) the Agent Operator bridge as a launchd agent.
# The plist template holds __VOICE_DIR__ (this checkout's voice folder) and __HOME__; both are
# filled in here, and PATH is rewritten to include /opt/homebrew/bin and the dir of `which claude`.
# --render prints the filled plist and changes nothing.
set -euo pipefail
cd "$(dirname "$0")"
LABEL=com.agentoperator.bridge
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
CLAUDE_BIN="$(command -v claude || echo "$HOME/.local/bin/claude")"
CLAUDE_DIR="$(dirname "$CLAUDE_BIN")"
P="/opt/homebrew/bin:$CLAUDE_DIR:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
VOICE_DIR="$(cd .. && pwd)"
render() {
  sed -e "s#__VOICE_DIR__#$VOICE_DIR#g" -e "s#<key>PATH</key><string>[^<]*</string>#<key>PATH</key><string>$P</string>#" \
      -e "s#__HOME__#$HOME#g" "$LABEL.plist"
}
if [ "${1:-}" = "--render" ]; then render; exit 0; fi
mkdir -p logs "$HOME/Library/LaunchAgents"
render > "$DEST"
plutil -lint "$DEST"
# Remove the pre-rename job (FleetVoice era) so two copies never fight over the port.
OLD_LABEL=com.owner.fleetvoice-bridge
if launchctl print "gui/$(id -u)/$OLD_LABEL" >/dev/null 2>&1 || [ -f "$HOME/Library/LaunchAgents/$OLD_LABEL.plist" ]; then
  launchctl bootout "gui/$(id -u)/$OLD_LABEL" 2>/dev/null || true
  for _ in $(seq 1 20); do launchctl print "gui/$(id -u)/$OLD_LABEL" >/dev/null 2>&1 || break; sleep 0.5; done
  rm -f "$HOME/Library/LaunchAgents/$OLD_LABEL.plist"
  echo "removed old launchd job $OLD_LABEL"
fi
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
# bootout returns before the job is gone; bootstrap too early fails with error 5.
for _ in $(seq 1 20); do launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || break; sleep 0.5; done
for _ in 1 2 3 4 5; do launchctl bootstrap "gui/$(id -u)" "$DEST" && break; sleep 1; done
launchctl kickstart -k "gui/$(id -u)/$LABEL"
echo "installed $DEST (PATH=$P)"
up=0
for i in $(seq 1 20); do
  if curl -fsS http://127.0.0.1:8010/api/health; then echo; up=1; break; fi
  sleep 1
done
if [ "$up" = 0 ]; then
  echo "bridge did not answer on :8010; see logs/bridge.err.log" >&2
  exit 1
fi
# The phone link helper, so "Connect your iPhone" works without Tailscale, installed only when this
# Mac has no link job yet (one already running, however it was set up, is left as it is).
# AO_SKIP_LINK=1 skips it; a failure here leaves the bridge running and says how to retry.
LINK_TEMPLATE="$(ls ../link/*.plist 2>/dev/null | head -1)"
LINK_LABEL="$( [ -n "$LINK_TEMPLATE" ] && /usr/libexec/PlistBuddy -c 'Print :Label' "$LINK_TEMPLATE" 2>/dev/null || true)"
if [ "${AO_SKIP_LINK:-0}" = 1 ]; then
  :
elif [ -n "$LINK_LABEL" ] && launchctl print "gui/$(id -u)/$LINK_LABEL" >/dev/null 2>&1; then
  echo "phone link: already set up on this Mac, left as it is"
else
  ../link/install.sh || echo "phone link not installed yet; run voice/link/install.sh again later" >&2
fi
