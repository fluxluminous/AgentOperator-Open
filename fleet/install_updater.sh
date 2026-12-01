#!/bin/bash
# Arm the auto-updater on this Mac (fleet/updater.py every 2 minutes, user LaunchAgent).
#   fleet/install_updater.sh [--voice] [--mcp-python PATH] [--no-load]
# --voice        studiomac only: voice changes go out through voice/scripts/deploy.sh
# --mcp-python   the python that runs the fleet MCP shim (health check); default: the one
#                registered for `fleet` in ~/.claude.json, if it has mcp 1.x
# --no-load      write the files, do not start the agent
# --dry-run      change nothing; print what it would write and load (the app's Add a Mac)
# Undo: launchctl bootout gui/$(id -u)/com.agentoperator.fleet-updater
#       (and rm ~/Library/LaunchAgents/com.agentoperator.fleet-updater.plist)
# Idempotent. Backs up updater.json and the plist before replacing them.
set -euo pipefail

FLEET_DIR="${AO_FLEET_DIR:-$(cd "$(dirname "$0")" && pwd)}"
REPO="$(dirname "$FLEET_DIR")"
STATE="$HOME/.agentoperator/fleet"
LABEL="com.agentoperator.fleet-updater"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
STAMP="$(date +%Y%m%d-%H%M%S)"
MODE=fleet; MCP_PY=""; LOAD=1; DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --voice) MODE=voice ;;
    --mcp-python) MCP_PY="$2"; shift ;;
    --no-load) LOAD=0 ;;
    --dry-run) DRY=1 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

if [ -z "$MCP_PY" ]; then
  MCP_PY="$(/usr/bin/python3 - <<'EOF' 2>/dev/null || true
import json, os
d = json.load(open(os.path.expanduser("~/.claude.json")))
print(((d.get("mcpServers") or {}).get("fleet") or {}).get("command", ""))
EOF
)"
fi
if [ -n "$MCP_PY" ] && ! "$MCP_PY" -c 'import mcp.server.fastmcp' 2>/dev/null; then
  echo "note: $MCP_PY cannot import mcp 1.x; the health check will skip the tool call" >&2
  MCP_PY=""
fi

PY="$(command -v python3 || echo /usr/bin/python3)"
if [ "$DRY" = 1 ]; then
  echo "updater: would write $STATE/updater.json (repo $REPO, $MODE mode)"
  echo "updater: would write $PLIST and load it (every 2 min, python $PY)"
  echo "dry run done. Nothing was changed."
  exit 0
fi
mkdir -p "$STATE" "$HOME/Library/LaunchAgents"
[ -f "$STATE/updater.json" ] && cp -p "$STATE/updater.json" "$STATE/updater.json.bak-$STAMP"
"$PY" - "$STATE/updater.json" "$REPO" "$MODE" "$MCP_PY" <<'EOF'
import json, sys
path, repo, mode, py = sys.argv[1:5]
json.dump({"repo": repo, "mode": mode, "mcp_python": py,
           "services": ["com.superorchestrator.fleet-dashboard"],
           "dashboard_url": "http://127.0.0.1:8878/"}, open(path, "w"), indent=1)
EOF

[ -f "$PLIST" ] && cp -p "$PLIST" "$PLIST.bak-$STAMP"
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$PY</string><string>$FLEET_DIR/updater.py</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>120</integer>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>StandardOutPath</key><string>$STATE/updater.log</string>
  <key>StandardErrorPath</key><string>$STATE/updater.log</string>
</dict></plist>
PLIST
plutil -lint -s "$PLIST"

if [ "$LOAD" = 1 ]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  echo "updater: loaded ($MODE mode, every 2 min, python $PY, health tool call via ${MCP_PY:-none})"
else
  echo "updater: files written, not loaded"
fi
echo "undo: launchctl bootout gui/\$(id -u)/$LABEL"
