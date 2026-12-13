#!/bin/bash
# Install the fleet's helper types (fleet/agents/*.md) into ~/.claude/agents on this Mac.
# Idempotent and safe to run on every deploy (scripts/deploy_all.sh, deploy_remote.sh) and from
# install.sh. A file the fleet wrote carries the marker line below; a file of the same name
# without it is someone's own and is never overwritten. No dialogs, no sudo, no network.
#
#   fleet/install_agents.sh [--dry-run]
set -uo pipefail

MARK="# agent-operator-fleet:"
DRY=0
[ "${1:-}" = "--dry-run" ] && DRY=1
SRC="$(cd "$(dirname "$0")" && pwd)/agents"
DEST="$HOME/.claude/agents"

[ -d "$SRC" ] || { echo "agents: none to install ($SRC missing)"; exit 0; }
for f in "$SRC"/*.md; do
  [ -f "$f" ] || continue
  name="${f##*/}"
  t="$DEST/$name"
  if ! grep -q "^$MARK" "$f"; then
    echo "agents: skipped $name (the source has no fleet marker line)"
  elif [ -f "$t" ] && ! grep -q "^$MARK" "$t"; then
    echo "agents: kept $t (not written by the fleet)"
  elif [ -f "$t" ] && cmp -s "$f" "$t"; then
    echo "agents: $name already in place"
  elif [ "$DRY" = 1 ]; then
    echo "agents: would install $t"
  else
    mkdir -p "$DEST" && cp "$f" "$t.tmp.$$" && mv -f "$t.tmp.$$" "$t" \
      && echo "agents: installed $t" || echo "agents: FAILED to install $t" >&2
  fi
done
exit 0
