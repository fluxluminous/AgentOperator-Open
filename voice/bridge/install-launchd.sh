#!/bin/bash
# Install (or reinstall) the Agent Operator bridge as a launchd agent.
# Rewrites PATH in the plist to include /opt/homebrew/bin and the dir of `which claude`.
set -euo pipefail
cd "$(dirname "$0")"
LABEL=com.agentoperator.bridge
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
CLAUDE_BIN="$(command -v claude || echo "$HOME/.local/bin/claude")"
CLAUDE_DIR="$(dirname "$CLAUDE_BIN")"
P="/opt/homebrew/bin:$CLAUDE_DIR:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
VOICE_DIR="$(cd .. && pwd)"
mkdir -p logs "$HOME/Library/LaunchAgents"
sed -e "s#/Users/alex/code/AgentOperator/voice#$VOICE_DIR#g" -e "s#<key>PATH</key><string>[^<]*</string>#<key>PATH</key><string>$P</string>#" \
    -e "s#/Users/alex#$HOME#g" "$LABEL.plist" > "$DEST"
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
# The phone link helper, so "Connect your iPhone" works without Tailscale. AO_SKIP_LINK=1 skips
# it; a failure here leaves the bridge running and says how to retry.
if [ "${AO_SKIP_LINK:-0}" != 1 ]; then
  ../link/install.sh || echo "phone link not installed yet; run voice/link/install.sh again later" >&2
fi
