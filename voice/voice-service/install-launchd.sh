#!/bin/bash
# Install (or reinstall) the voice-service launchd agent. Idempotent.
set -euo pipefail
cd "$(dirname "$0")"
LABEL="com.agentoperator.voice"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

VOICE_DIR="$(cd .. && pwd)"

mkdir -p logs "$HOME/Library/LaunchAgents"
# The checked-in plist is a template with /Users/you paths; point them at this checkout and $HOME.
sed -e "s#/Users/you/code/AgentOperator/voice#$VOICE_DIR#g" \
    -e "s#/Users/you#$HOME#g" "$LABEL.plist" > "$DEST"
plutil -lint "$DEST"

# Unload any previous copy so the new plist takes effect.
# Remove the pre-rename job (FleetVoice era) so two copies never fight over the port.
OLD_LABEL=com.owner.voice-service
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

echo "waiting for http://127.0.0.1:8000/v1/models ..."
for _ in $(seq 1 60); do
  if curl -sf http://127.0.0.1:8000/v1/models >/dev/null; then
    echo "voice-service up"; exit 0
  fi
  sleep 1
done
echo "voice-service did not come up; see logs/launchd.err.log" >&2
exit 1
