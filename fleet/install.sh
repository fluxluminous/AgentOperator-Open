#!/bin/bash
# Install the fleet extension on this machine. Idempotent.
# 1. Wires fleet.py `log` (and the report-only web use log, webuse.py) into the global Claude
#    Code hooks (~/.claude/settings.json).
# 2. Registers the fleet MCP server (user scope, all projects).
# 3. LaunchAgents: dashboard at login, persona revive every 5 minutes.
# 4. The "Agent Operator Start" item on the Desktop (fleet/quickstart.py; AO_NO_DESKTOP=1 skips).
# 5. Reports fleetHelper (screen control, docs/SETUP.md step 8): its status, or the command to
#    install it. Never runs its installer.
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
# An owner's own fleet (its own operator file, never published) keeps its own fix texts; a stock
# install's texts speak to the installing agent (fleet.py _stock_operator is the same test).
OWN=0
if [ -f "$FLEET_DIR/../docs/OPERATOR.md" ] || [ -f "$HOME/.agentoperator/owner/OPERATOR.md" ]; then OWN=1; fi
[ "$(uname -s)" = Darwin ] || need macOS "Agent Operator runs on macOS only."
if ! command -v python3 >/dev/null 2>&1; then
  need python3 "Run: xcode-select --install   (or: brew install python@3.12)"
elif ! python3 -c 'import sys; sys.exit(sys.version_info < (3, 9))' 2>/dev/null; then
  need "python3 3.9+" "This one is $(python3 -V 2>&1). Run: brew install python@3.12"
fi
if [ "$OWN" = 1 ]; then
  command -v git >/dev/null 2>&1 || need git "Run: xcode-select --install"
else
  command -v git >/dev/null 2>&1 || need git "Installing agent: run xcode-select --install (Apple's installer appears on this Mac's screen; the person clicks Install)"
fi
for b in ssh perl launchctl; do
  if [ "$OWN" = 1 ]; then
    command -v "$b" >/dev/null 2>&1 || need "$b" "It ships with macOS; run: xcode-select --install"
  else
    command -v "$b" >/dev/null 2>&1 || need "$b" "It comes with Apple's command line tools. Installing agent: run xcode-select --install (Apple's installer appears on this Mac's screen; the person clicks Install), then re-run ./install.sh"
  fi
done
if ! command -v tmux >/dev/null 2>&1; then
  BREW="$(command -v brew || true)"
  if [ -z "$BREW" ] && [ "$OWN" = 1 ]; then
    need tmux "Homebrew is not installed, so tmux could not be installed. At this Mac (it asks for the login password), run:
  /bin/bash -c \"\$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)\"
  brew install tmux
then re-run ./install.sh"
  elif [ -z "$BREW" ]; then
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
    if [ "$OWN" = 1 ]; then
      command -v tmux >/dev/null 2>&1 || need tmux "brew install tmux failed (output above). Run it yourself, then re-run ./install.sh"
    else
      command -v tmux >/dev/null 2>&1 || need tmux "brew install tmux failed (output above). Installing agent: fix that yourself, then re-run ./install.sh"
    fi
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
# can actually import it: prefer fleet/.venv (fleet/requirements.txt), then an older
# checkout's own venv, else any python3 on PATH that has mcp. A bare python3 without mcp
# registers a server that dies on import, so below we SKIP registration (with a fix hint)
# rather than wire a broken one. An already registered server is never changed.
# The import is the one the server makes: mcp 2.x renamed FastMCP, so `import mcp` alone
# could pick a python whose server dies on start.
MCP_OK='from mcp.server.fastmcp import FastMCP'
SERVE_PY=""
for cand in "$FLEET_DIR/.venv/bin/python" "$FLEET_DIR/../backend/.venv/bin/python" \
            "$(command -v python3)" /opt/homebrew/bin/python3 /usr/local/bin/python3; do
  if [ -n "$cand" ] && [ -x "$cand" ] && "$cand" -c "$MCP_OK" 2>/dev/null; then
    SERVE_PY="$cand"; break
  fi
done

python3 - "$FLEET_DIR" "$DRY" "${AO_SUBAGENT_CAP:-0}" <<'EOF'
import json, sys
from pathlib import Path

fleet_dir, dry = sys.argv[1], sys.argv[2] == "1"
subagent_cap = sys.argv[3] == "1"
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

# The sub-agent context rule (subagentctx.py): PostToolUse on every tool, so it is a tiny
# standalone script run isolated (-I -S, about 25 ms), guarded so a missing checkout is a no-op.
# Off by default (the owner, 2026-12-05; code kept): wired only
# with AO_SUBAGENT_CAP=1, and even then it stays silent until config.json enables it.
sub = f'[ -f "{fleet_dir}/subagentctx.py" ] && python3 -I -S "{fleet_dir}/subagentctx.py" || true'
entries = hooks.get("PostToolUse", [])
if subagent_cap and not any("subagentctx.py" in h.get("command", "")
                            for e in entries for h in e.get("hooks", [])):
    entries = hooks.setdefault("PostToolUse", [])
    entries.append({"hooks": [{"type": "command", "command": sub, "timeout": 5}]})
    changed.append("PostToolUse")

if changed and dry:
    print(f"hooks: would wire {', '.join(changed)} in {settings_path}")
elif changed:
    settings_path.parent.mkdir(parents=True, exist_ok=True)
    settings_path.write_text(json.dumps(settings, indent=2) + "\n")
    print("hooks: wired")
else:
    print("hooks: already in place")
EOF

# The report-only web use log (fleet/webuse.py, L-260): a PostToolUse hook that records agent,
# tool, host and time for web reads and changes nothing. Every deploy runs the same step.
if [ "$DRY" = 1 ]; then python3 "$FLEET_DIR/webuse.py" install --dry-run || true
else python3 "$FLEET_DIR/webuse.py" install || true; fi

# The fleet git guard (fleet/gitguard.py, L-309): a PreToolUse hook that refuses force pushes,
# history rewrites and repository deletion in every session. Every deploy runs the same step.
if [ "$DRY" = 1 ]; then python3 "$FLEET_DIR/gitguard.py" install --dry-run || true
else python3 "$FLEET_DIR/gitguard.py" install || true; fi

# The keep copy (fleet/gitkeep.py, L-309): a daily job only on the keeper Mac named in
# ~/.agentoperator/fleet/git-keep.json; on every other Mac this removes nothing and adds nothing.
if [ "$DRY" = 1 ]; then python3 "$FLEET_DIR/gitkeep.py" install --dry-run || true
else python3 "$FLEET_DIR/gitkeep.py" install || true; fi

# Conversations kept (F-163): Claude Code deletes conversation files older than cleanupPeriodDays
# (30 by default); bluemac lost three on 2026-12-11 after a boot with a 1976 clock. Raised to 100
# years, every other setting kept, a backup beside it. The dashboard checks it again at each start.
if [ "$DRY" = 1 ]; then
  echo "conversation keep: $(python3 "$FLEET_DIR/fleet.py" transcripts-keep --check 2>/dev/null)"
else
  echo "conversation keep: $(python3 "$FLEET_DIR/fleet.py" transcripts-keep 2>/dev/null || echo 'not checked')"
fi

if "$CLAUDE_BIN" mcp list 2>/dev/null | grep -q "^fleet:"; then
  echo "mcp: fleet already registered"
elif [ -z "$SERVE_PY" ]; then
  echo "mcp: SKIPPED. No python3 with the 'mcp' package was found (tried fleet/.venv and PATH)." >&2
  echo "mcp: make the venv (python3 -m venv fleet/.venv, then fleet/.venv/bin/pip install -r fleet/requirements.txt), then run ./install.sh again." >&2
elif [ "$DRY" = 1 ]; then
  echo "mcp: would register fleet (user scope) via $SERVE_PY $FLEET_DIR/fleet.py serve"
else
  "$CLAUDE_BIN" mcp add --scope user fleet "$SERVE_PY" "$FLEET_DIR/fleet.py" serve
  echo "mcp: fleet registered (user scope) via $SERVE_PY"
fi

# Helper types (fleet/agents/*.md) into ~/.claude/agents; never overwrites a file the fleet did not write.
# Dry runs over ssh happen before the checkout exists there, so a missing script is only reported.
if [ ! -f "$FLEET_DIR/install_agents.sh" ]; then
  echo "agents: would install the fleet's helper types into ~/.claude/agents"
elif [ "$DRY" = 1 ]; then
  bash "$FLEET_DIR/install_agents.sh" --dry-run
else
  bash "$FLEET_DIR/install_agents.sh"
fi

# LaunchAgents: dashboard + nagger at login (KeepAlive), persona revive every 5 min.
# LANG: launchd gives none, so Python coerces the C locale (PEP 538) by exporting
# LC_CTYPE=C.UTF-8, and a tmux server these jobs start keeps that as its global env with no
# LANG: panes then render UTF-8 badly (redmac, 2026-12-05). With LANG set, no coercion.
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
    <key>LANG</key><string>en_US.UTF-8</string>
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

# Desktop: the "Agent Operator Start" item (fleet/quickstart.py). AO_NO_DESKTOP=1 skips it. A
# checkout that carries its owner's own operator file (docs/OPERATOR.md, never published) is a
# fleet that already runs its own way: no new Desktop item there unless AO_DESKTOP=1.
if [ "${AO_NO_DESKTOP:-0}" = 1 ]; then
  :
elif [ -f "$FLEET_DIR/../docs/OPERATOR.md" ] && [ "${AO_DESKTOP:-0}" != 1 ]; then
  echo "desktop: skipped (this checkout has its own docs/OPERATOR.md; AO_DESKTOP=1 adds the Start item)"
elif [ ! -f "$FLEET_DIR/quickstart.py" ]; then
  if [ "$DRY" = 1 ]; then echo "desktop: would add the Agent Operator Start item to the Desktop"; fi
elif [ "$DRY" = 1 ]; then
  python3 "$FLEET_DIR/quickstart.py" install-desktop --dry-run || true
else
  python3 "$FLEET_DIR/quickstart.py" install-desktop --python "$PY3" \
    || echo "desktop: the Desktop item was not made (see above); the rest is installed" >&2
fi

# fleetHelper (docs/SETUP.md step 8): the standard screen tool for agents. Report only: never
# runs its installer (that is a separate step with its own prompts), never fails this install.
FH_REPO="$HOME/code/fleetHelper"
FH_BIN="$(command -v fleet-helper || true)"
[ -z "$FH_BIN" ] && [ -x "$HOME/.local/bin/fleet-helper" ] && FH_BIN="$HOME/.local/bin/fleet-helper"
# The owner's name from settings (fleet/ownername.py), "The owner" when none is set.
FH_OWNER="$(python3 -c 'import sys; sys.path.insert(0, sys.argv[1]); import ownername; print(ownername.called("The owner"))' "$FLEET_DIR" 2>/dev/null || true)"
FH_GRANTS="${FH_OWNER:-The owner} turns on FleetBun in System Settings > Privacy & Security, under 'Screen & System Audio Recording' and under 'Accessibility'"
if [ -n "$FH_BIN" ]; then
  # status is read only (no prompt); perl alarm so a hung call cannot stall the install.
  FH_LINE="$(perl -e 'alarm 10; exec @ARGV' "$FH_BIN" status </dev/null 2>/dev/null | python3 -c '
import json, sys
try:
    s = json.load(sys.stdin)
except ValueError:
    sys.exit(1)
p = s.get("permissions") or {}
line = " ".join(f"{k}={str(bool(p.get(k))).lower()}" for k in ("screenRecording", "accessibility", "postEvents"))
print(line + (" PAUSED" if s.get("paused") else "") + ("" if all(p.get(k) for k in ("screenRecording", "accessibility")) else " (grants missing)"))
' 2>/dev/null || true)"
  echo "fleethelper: installed, ${FH_LINE:-status unreadable (run: fleet-helper status)}"
  case "$FH_LINE" in *"grants missing"*) echo "fleethelper: $FH_GRANTS" ;; esac
elif [ -d "$FH_REPO" ]; then
  echo "fleethelper: not installed. Run: cd $FH_REPO && ./install.sh --no-permissions"
  echo "fleethelper: then $FH_GRANTS. Check: fleet-helper selftest"
else
  echo "fleethelper: skipped, no $FH_REPO on this Mac (screen control for agents; see docs/SETUP.md step 8)"
fi

# This Mac's default permission mode for its agents (the owner, 2026-12-10)
# Asked once, in a Terminal only;
# kept in fleet/config.json. Run by an agent or over ssh, the question is printed for the agent
# to ask the person. Never answered: agents start in Claude's own default, as before.
if [ "$DRY" = 1 ]; then
  echo "permissions: would ask once which permission mode agents here default to (if not chosen yet)"
elif python3 "$FLEET_DIR/fleet.py" permission-default 2>/dev/null | grep -q '"chosen": true'; then
  echo "permissions: $(python3 "$FLEET_DIR/fleet.py" permission-default | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["mode"] + ("; " + d["note"] if d.get("note") else ""))' 2>/dev/null)"
elif [ -t 0 ] && [ -t 1 ]; then
  python3 "$FLEET_DIR/fleet.py" permission-default ask || echo "permissions: not chosen (agents start in Claude's own default)"
else
  echo "permissions: NOT CHOSEN YET. Ask the person once, in plain words, then run one line yourself (never ask them to):"
  echo "permissions:   1. Ask me before each action  ->  python3 $FLEET_DIR/fleet.py permission-default set ask"
  echo "permissions:   2. Let agents work without asking (bypass permissions)  ->  python3 $FLEET_DIR/fleet.py permission-default set bypass"
  echo "permissions: the full question: python3 $FLEET_DIR/fleet.py permission-default"
fi

if [ "$DRY" = 1 ]; then
  echo "dry run done. Nothing was changed."
else
  echo "launchd: dashboard+nagger at login, revive every 5m"
  echo "done. New sessions will report status; attach any session and ask it to list_sessions."
  echo "check: python3 $FLEET_DIR/fleet.py doctor"
fi
