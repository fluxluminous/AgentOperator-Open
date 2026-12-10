#!/bin/bash
# Install the fleet extension on this machine. Idempotent.
# 1. Wires fleet.py `log` into the global Claude Code hooks (~/.claude/settings.json).
# 2. Registers the fleet MCP server (user scope, all projects).
# 3. LaunchAgents: dashboard at login, persona revive every 5 minutes.
# 4. The "Agent Operator Start" item on the Desktop (fleet/quickstart.py; AO_NO_DESKTOP=1 skips).
# First it checks the prerequisites (macOS, python3 3.9+, git, ssh, perl, launchctl, tmux, the
# claude CLI) and stops before changing anything when one is missing, with the command that
# fixes it. tmux is installed with Homebrew when brew is here. No dialogs, no sudo.
#
#   fleet/install.sh [--dry-run]
# --dry-run  change nothing: print each step it would take ("would ..."), after the same
#            checks. Used by the app's "Add a Mac" (bridge app/addmac.py), also piped over
#            ssh before the checkout exists there; AO_FLEET_DIR then names where it will be.
set -euo pipefail

DRY=0
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    *) echo "unknown option $a" >&2; exit 2 ;;
  esac
done
FLEET_DIR="${AO_FLEET_DIR:-$(cd "$(dirname "$0")" && pwd)}"
[ "$DRY" = 1 ] && echo "dry run: nothing is changed on $(scutil --get ComputerName 2>/dev/null || hostname -s)"

# ---- prerequisites (before anything is changed) ----
# A non-login ssh shell has no Homebrew or ~/.local/bin on PATH. Appended, so whatever
# this shell already finds first (python3 for the LaunchAgents) stays the same.
# AO_INSTALL_PATH replaces the whole PATH (tests run this script against fake programs).
PATH="${AO_INSTALL_PATH:-$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin}"
TMUX_NOTE=tmux
MISSING=()
need() {  # name, how to fix
  echo "prereq: missing $1. $2" >&2
  MISSING+=("$1")
}
[ "$(uname -s)" = Darwin ] || need macOS "Agent Operator runs on macOS only."
if ! command -v python3 >/dev/null 2>&1; then
  need python3 "Run: xcode-select --install   (or: brew install python@3.12)"
elif ! python3 -c 'import sys; sys.exit(sys.version_info < (3, 9))' 2>/dev/null; then
  need "python3 3.9+" "This one is $(python3 -V 2>&1). Run: brew install python@3.12"
fi
command -v git >/dev/null 2>&1 || need git "Installing agent: run xcode-select --install (Apple's installer appears on this Mac's screen; the person clicks Install)"
for b in ssh perl launchctl; do
  command -v "$b" >/dev/null 2>&1 || need "$b" "It comes with Apple's command line tools. Installing agent: run xcode-select --install (Apple's installer appears on this Mac's screen; the person clicks Install), then re-run ./install.sh"
done
if ! command -v tmux >/dev/null 2>&1; then
  BREW="$(command -v brew || true)"
  if [ -z "$BREW" ]; then
    need tmux "Homebrew is not installed, so tmux could not be installed. Installing agent: download the
  Homebrew .pkg installer from https://github.com/Homebrew/brew/releases/latest and open it (open <file>.pkg);
  the person clicks through Apple's Installer and types their login password there, never in Terminal.
  Then run brew install tmux yourself and re-run ./install.sh"
  elif [ "$DRY" = 1 ]; then
    echo "prereq: would install tmux (brew install tmux)"
    TMUX_NOTE="tmux (would be installed)"
  else
    echo "prereq: installing tmux (brew install tmux)"
    HOMEBREW_NO_INSTALL_CLEANUP=1 "$BREW" install tmux </dev/null || true
    command -v tmux >/dev/null 2>&1 || need tmux "brew install tmux failed (output above). Installing agent: fix that yourself, then re-run ./install.sh"
  fi
fi
CLAUDE_BIN="$(command -v claude || true)"
for c in "$HOME/.local/bin/claude" /opt/homebrew/bin/claude /usr/local/bin/claude; do
  [ -z "$CLAUDE_BIN" ] && [ -x "$c" ] && CLAUDE_BIN="$c"
done
[ -n "$CLAUDE_BIN" ] || need "claude CLI" "Run: curl -fsSL https://claude.ai/install.sh | bash"
if [ "${#MISSING[@]}" -gt 0 ]; then
  echo "error: install.sh stopped before changing anything; missing: ${MISSING[*]} (fixes above)" >&2
  exit 1
fi
echo "prereq: ok ($(python3 -V 2>&1), git, $TMUX_NOTE, claude)"
# The MCP server (`fleet.py serve`) needs the `mcp` package. Pick a python that
# can actually import it: prefer fleet/.venv, else any python3 on PATH that
# has mcp. A bare python3 without mcp registers a server that dies on import, so
# below we SKIP registration (with a fix hint) rather than wire a broken one.
SERVE_PY="$FLEET_DIR/.venv/bin/python"
# The import is the one the server makes: mcp 2.x renamed FastMCP, so `import mcp` alone
# could pick a python whose server dies on start.
MCP_OK='from mcp.server.fastmcp import FastMCP'
if [ ! -x "$SERVE_PY" ] || ! "$SERVE_PY" -c "$MCP_OK" 2>/dev/null; then
  SERVE_PY=""
  for cand in "$(command -v python3)" /opt/homebrew/bin/python3 /usr/local/bin/python3; do
    if [ -n "$cand" ] && [ -x "$cand" ] && "$cand" -c "$MCP_OK" 2>/dev/null; then
      SERVE_PY="$cand"; break
    fi
  done
fi

python3 - "$FLEET_DIR" "$DRY" <<'EOF'
import json, sys
from pathlib import Path

fleet_dir, dry = sys.argv[1], sys.argv[2] == "1"
cmd = f'python3 "{fleet_dir}/fleet.py" log'
settings_path = Path.home() / ".claude" / "settings.json"
settings = json.loads(settings_path.read_text()) if settings_path.exists() else {}
hooks = settings.setdefault("hooks", {})

changed = []
for event in ("SessionStart", "UserPromptSubmit", "Stop", "Notification", "SessionEnd"):
    entries = hooks.setdefault(event, [])
    if any("fleet.py" in h.get("command", "") for e in entries for h in e.get("hooks", [])):
        continue
    entries.append({"hooks": [{"type": "command", "command": cmd, "timeout": 15}]})
    changed.append(event)

if changed and dry:
    print(f"hooks: would wire {', '.join(changed)} in {settings_path}")
elif changed:
    settings_path.parent.mkdir(parents=True, exist_ok=True)
    settings_path.write_text(json.dumps(settings, indent=2) + "\n")
    print("hooks: wired")
else:
    print("hooks: already in place")
EOF

if "$CLAUDE_BIN" mcp list 2>/dev/null | grep -q "^fleet:"; then
  echo "mcp: fleet already registered"
elif [ -z "$SERVE_PY" ]; then
  echo "mcp: SKIPPED. No python3 with the 'mcp' package was found (tried fleet/.venv and PATH)." >&2
  echo "mcp: make the venv (see docs/SETUP.md: python3.12 -m venv fleet/.venv, then pip install -r fleet/requirements.txt), then run ./install.sh again." >&2
elif [ "$DRY" = 1 ]; then
  echo "mcp: would register fleet (user scope) via $SERVE_PY $FLEET_DIR/fleet.py serve"
else
  "$CLAUDE_BIN" mcp add --scope user fleet "$SERVE_PY" "$FLEET_DIR/fleet.py" serve
  echo "mcp: fleet registered (user scope) via $SERVE_PY"
fi

# LaunchAgents: dashboard + nagger at login (KeepAlive), persona revive every 5 min.
PY3="$(command -v python3)"
AGENTS_DIR="$HOME/Library/LaunchAgents"
[ "$DRY" = 1 ] || mkdir -p "$AGENTS_DIR"

write_agent() {  # label, ProgramArguments xml, extra keys xml
  if [ "$DRY" = 1 ]; then
    echo "launchd: would write $AGENTS_DIR/$1.plist and load it"
    return
  fi
  cat > "$AGENTS_DIR/$1.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$1</string>
  <key>ProgramArguments</key><array>$2</array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  $3
  <key>StandardOutPath</key><string>/tmp/$1.log</string>
  <key>StandardErrorPath</key><string>/tmp/$1.log</string>
</dict></plist>
PLIST
  launchctl unload "$AGENTS_DIR/$1.plist" 2>/dev/null || true
  launchctl load "$AGENTS_DIR/$1.plist"
}

write_agent com.superorchestrator.fleet-dashboard \
  "<string>$PY3</string><string>$FLEET_DIR/fleet.py</string><string>dashboard</string><string>8878</string><string>--no-open</string>" \
  "<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>"
write_agent com.superorchestrator.fleet-revive \
  "<string>$PY3</string><string>$FLEET_DIR/fleet.py</string><string>revive</string>" \
  "<key>RunAtLoad</key><true/><key>StartInterval</key><integer>300</integer>"

# Desktop: the "Agent Operator Start" item (fleet/quickstart.py). AO_NO_DESKTOP=1 skips it.
if [ "${AO_NO_DESKTOP:-0}" = 1 ]; then
  :
elif [ ! -f "$FLEET_DIR/quickstart.py" ]; then
  if [ "$DRY" = 1 ]; then echo "desktop: would add the Agent Operator Start item to the Desktop"; fi
elif [ "$DRY" = 1 ]; then
  python3 "$FLEET_DIR/quickstart.py" install-desktop --dry-run || true
else
  python3 "$FLEET_DIR/quickstart.py" install-desktop --python "$PY3" \
    || echo "desktop: the Desktop item was not made (see above); the rest is installed" >&2
fi

# This Mac's default permission mode for its agents: asked once, kept in fleet/config.json.
# In a Terminal the person answers here; run by an agent (no Terminal), the agent asks the
# person in plain words and sets it itself. Never answered: agents start in Claude's own
# default, and the operator raises the question later (fleet.py _permission_question_tick).
if [ "$DRY" = 1 ]; then
  echo "permissions: would ask once which permission mode agents here default to (if not chosen yet)"
elif python3 "$FLEET_DIR/fleet.py" permission-default 2>/dev/null | grep -q '"chosen": true'; then
  echo "permissions: $(python3 "$FLEET_DIR/fleet.py" permission-default | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["mode"] + ("; " + d["note"] if d.get("note") else ""))' 2>/dev/null)"
elif [ -t 0 ] && [ -t 1 ]; then
  python3 "$FLEET_DIR/fleet.py" permission-default ask || echo "permissions: not chosen (agents start in Claude's own default)"
else
  echo "permissions: NOT CHOSEN YET. Installing agent: ask the person once, in plain words, then run the"
  echo "permissions: matching line yourself (never ask the person to type it):"
  echo "permissions:   1. Ask me before each action  ->  python3 $FLEET_DIR/fleet.py permission-default set ask"
  echo "permissions:   2. Let agents work without asking (bypass permissions)  ->  python3 $FLEET_DIR/fleet.py permission-default set bypass"
  echo "permissions: if they pick 2, tell them only: when Claude shows its warning, tap 'Yes, I accept' once."
fi

if [ "$DRY" = 1 ]; then
  echo "dry run done. Nothing was changed."
else
  echo "launchd: dashboard+nagger at login, revive every 5m"
  echo "done. New sessions will report status; ask the operator (or any session) to list_sessions."
  echo "check: python3 $FLEET_DIR/fleet.py doctor"
fi
