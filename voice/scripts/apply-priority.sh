#!/bin/bash
# Give the installed voice launchd jobs ProcessType Interactive (scheduled like an app, never
# throttled as background work), matching the repo templates (heavy builds of other projects can starve a throttled
# job and the phone shows "Reconnecting to the Mac").
#   voice/scripts/apply-priority.sh --dry-run            print what would change, touch nothing
#   voice/scripts/apply-priority.sh                      edit the installed plists (backup first)
#   voice/scripts/apply-priority.sh --reload             edit, then bootout + bootstrap each changed job
#   voice/scripts/apply-priority.sh bridge voice         only some jobs (bridge, voice, link)
# Editing alone changes nothing that runs: launchd reads a plist only at bootstrap, and
# kickstart -k restarts the process from the definition already loaded. --reload restarts
# the job (the bridge restart drops the phone's connection for a few seconds).
# No Nice key: a negative nice needs root, and a user LaunchAgent cannot set it.
# Undo: copy the printed .bak file back over the plist, then reload the same way.
# LAUNCH_AGENTS_DIR overrides ~/Library/LaunchAgents (tests).
set -euo pipefail
DIR="${LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}"
DRY=0; RELOAD=0; want=()
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --reload) RELOAD=1 ;;
    bridge|voice|link) want+=("$a") ;;
    *) echo "usage: $0 [--dry-run] [--reload] [bridge] [voice] [link]" >&2; exit 2 ;;
  esac
done
[ ${#want[@]} -eq 0 ] && want=(bridge voice link)
stamp="$(date +%Y%m%d-%H%M%S)"
domain="gui/$(id -u)"
changed=()
for short in "${want[@]}"; do
  label="com.agentoperator.$short"
  plist="$DIR/$label.plist"
  if [ ! -f "$plist" ]; then echo "$short: not installed ($plist), skipped"; continue; fi
  # plutil prints its error on stdout when the key is missing, so keep its output only on success.
  cur="$(plutil -extract ProcessType raw "$plist" 2>/dev/null)" || cur=none
  if [ "$cur" = Interactive ]; then echo "$short: already Interactive"; continue; fi
  bak="$plist.bak-$stamp"
  if [ "$DRY" = 1 ]; then
    echo "$short: would set ProcessType Interactive (now $cur) in $plist; backup $bak"
    continue
  fi
  cp -p "$plist" "$bak"
  plutil -replace ProcessType -string Interactive "$plist"
  plutil -lint "$plist" >/dev/null
  echo "$short: ProcessType $cur -> Interactive; backup $bak (undo: cp -p '$bak' '$plist')"
  changed+=("$label")
done
[ ${#changed[@]} -eq 0 ] && exit 0
if [ "$RELOAD" = 0 ]; then
  echo "not reloaded: takes effect at the next bootstrap (login, reboot, or --reload):"
  for label in "${changed[@]}"; do
    echo "  launchctl bootout $domain/$label; launchctl bootstrap $domain $DIR/$label.plist"
  done
  exit 0
fi
for label in "${changed[@]}"; do
  launchctl bootout "$domain/$label" 2>/dev/null || true
  # bootout returns before the job is gone; bootstrap too early fails with error 5.
  for _ in $(seq 1 20); do launchctl print "$domain/$label" >/dev/null 2>&1 || break; sleep 0.5; done
  for _ in 1 2 3 4 5; do launchctl bootstrap "$domain" "$DIR/$label.plist" && break; sleep 1; done
  echo "reloaded $label"
done
