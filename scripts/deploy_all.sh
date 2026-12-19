#!/usr/bin/env bash
# Deploy the fleet to every Mac: this machine + every host in the fleet registry.
#
# Usage:
#   scripts/deploy_all.sh
#
# For the local machine it runs `git pull --ff-only` (usually a no-op right after
# you push) then kickstarts the dashboard; for each registered remote it calls
# deploy_remote.sh over SSH. Fail-closed throughout: a host whose pull fails is
# reported and skipped, never kicked onto stale code. After each restart it
# proves the dashboard came back (scripts/check_dashboard.sh asks :8878 for a
# page for about 15 s); a Mac whose dashboard never answers is FAILED in the
# summary and the exit status. Requires every Mac to have an SSH `origin` + an
# authorized GitHub key (the 2026-07-07 setup).
#
# NEVER touches the frozen :8766 work backend.
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOSTS_FILE="${AGENTOPERATOR_HOME:-$HOME/.agentoperator}/fleet/hosts.json"
LABEL="com.superorchestrator.fleet-dashboard"
fail=0
FAILED=()   # one "host: reason" line per failed Mac, for the summary

echo "=== local ($(hostname -s)) ==="
if git -C "$REPO" pull --ff-only origin main | tail -1 \
   && launchctl kickstart -k "gui/$(id -u)/${LABEL}"; then
  echo "[deploy] local restarted @ $(git -C "$REPO" rev-parse --short HEAD)"
  bash "$REPO/fleet/install_agents.sh" || true   # helper types into ~/.claude/agents
  python3 "$REPO/fleet/webuse.py" install || true   # report-only web use log (L-260)
  python3 "$REPO/fleet/gitguard.py" install || true   # the git history guard (L-309)
  python3 "$REPO/fleet/gitkeep.py" install || true    # keep copy job, keeper Mac only (L-309)
  if ! "$REPO/scripts/check_dashboard.sh" "$LABEL"; then
    FAILED+=("local ($(hostname -s)): dashboard did not come back"); fail=1
  fi
else
  echo "[deploy] LOCAL FAILED — not kicked onto stale code"; fail=1
  FAILED+=("local ($(hostname -s)): pull or restart failed")
fi

# SSH targets from the fleet registry (no jq dependency; bash 3.2 has no mapfile,
# so read line-by-line — macOS ships bash 3.2).
TARGETS=()
while IFS= read -r line; do
  [ -n "$line" ] && TARGETS+=("$line")
done < <(python3 - "$HOSTS_FILE" <<'PY'
import json, sys
try:
    hosts = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(0)
for name, cfg in hosts.items():
    ssh = (cfg or {}).get("ssh")
    if ssh:
        print(ssh)
PY
)

for T in ${TARGETS[@]+"${TARGETS[@]}"}; do
  echo "=== remote ($T) ==="
  rc=0
  "$REPO/scripts/deploy_remote.sh" "$T" "$LABEL" || rc=$?
  if [ "$rc" -eq 3 ]; then
    echo "[deploy] REMOTE $T FAILED: dashboard did not come back"; fail=1
    FAILED+=("$T: dashboard did not come back")
  elif [ "$rc" -ne 0 ]; then
    echo "[deploy] REMOTE $T FAILED"; fail=1
    FAILED+=("$T: pull, ssh or restart failed (exit $rc)")
  fi
done

if [ "$fail" -eq 0 ]; then
  echo "[deploy] all machines up to date, restarted, dashboards answering"
else
  echo "[deploy] finished WITH FAILURES:" >&2
  for F in ${FAILED[@]+"${FAILED[@]}"}; do
    echo "[deploy]   FAILED $F" >&2
  done
fi
exit "$fail"
