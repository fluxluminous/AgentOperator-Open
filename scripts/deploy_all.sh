#!/usr/bin/env bash
# Deploy the fleet to every Mac: this machine + every host in the fleet registry.
#
# Usage:
#   scripts/deploy_all.sh
#
# For the local machine it runs `git pull --ff-only` (usually a no-op right after
# you push) then kickstarts the dashboard; for each registered remote it calls
# deploy_remote.sh over SSH. Fail-closed throughout: a host whose pull fails is
# reported and skipped, never kicked onto stale code. Requires every Mac to have
# an `origin` it can pull from without a prompt (for example SSH with a deploy key).
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOSTS_FILE="${AGENTOPERATOR_HOME:-$HOME/.agentoperator}/fleet/hosts.json"
LABEL="com.superorchestrator.fleet-dashboard"
fail=0

echo "=== local ($(hostname -s)) ==="
if git -C "$REPO" pull --ff-only origin main | tail -1 \
   && launchctl kickstart -k "gui/$(id -u)/${LABEL}"; then
  echo "[deploy] local restarted @ $(git -C "$REPO" rev-parse --short HEAD)"
else
  echo "[deploy] LOCAL FAILED — not kicked onto stale code"; fail=1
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
  if "$REPO/scripts/deploy_remote.sh" "$T" "$LABEL"; then
    :
  else
    echo "[deploy] REMOTE $T FAILED"; fail=1
  fi
done

if [ "$fail" -eq 0 ]; then
  echo "[deploy] all machines up to date + restarted"
else
  echo "[deploy] finished WITH FAILURES — see above" >&2
fi
exit "$fail"
