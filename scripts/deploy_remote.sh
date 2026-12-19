#!/usr/bin/env bash
# Pull latest origin/main + restart a remote Agent Operator fleet dashboard over SSH.
#
# Usage:
#   scripts/deploy_remote.sh <ssh-host> [launchd-label]
#
# Examples:
#   scripts/deploy_remote.sh redmac
#   scripts/deploy_remote.sh bluemac@bluemac
#
# Defaults to the fleet dashboard label (com.superorchestrator.fleet-dashboard);
# the launchd LABELS stay com.superorchestrator.* by design (they are names, not
# folders). The remote is assumed to have the repo at ~/code/AgentOperator with
# an SSH `origin` and an authorized GitHub SSH key (all three Macs are set up
# this way as of 2026-07-07). Fail-closed: a failed pull aborts before the
# kickstart, so a machine never gets restarted onto stale code. For the
# dashboard label it then proves the dashboard came back: the remote runs
# scripts/check_dashboard.sh from its own (just pulled) checkout, which asks
# :8878 for a page for about 15 s. Exit 3 means "pulled and restarted, but the
# dashboard never answered" (the log tail is printed); other labels are not probed.
#
# NEVER use this against the frozen :8766 work backend — it is deploy-exempt.
set -euo pipefail

HOST="${1:?usage: deploy_remote.sh <ssh-host> [launchd-label]}"
LABEL="${2:-com.superorchestrator.fleet-dashboard}"
# The remote's origin is set to this checkout's own origin (AO_ORIGIN_URL overrides it),
# always in its SSH form: an https GitHub URL is rewritten to git@github.com:.
SSH_URL="${AO_ORIGIN_URL:-$(git -C "$(dirname "$0")/.." remote get-url origin)}"
case "$SSH_URL" in
  https://github.com/*) SSH_URL="git@github.com:${SSH_URL#https://github.com/}" ;;
esac
[ -n "$SSH_URL" ] || { echo "[deploy] no origin URL found" >&2; exit 1; }
DASHBOARD_LABEL="com.superorchestrator.fleet-dashboard"

CHECK=":"
if [ "$LABEL" = "$DASHBOARD_LABEL" ]; then
  CHECK="bash scripts/check_dashboard.sh ${LABEL}"
fi

echo "[deploy] ${HOST}: git pull --ff-only + restart ${LABEL}"
# Remote runs with `set -eo pipefail` so a failed pull (even through a pipe)
# aborts before the kickstart. `origin` is set defensively to the SSH URL each
# time in case it ever reverts to HTTPS (which cannot auth headlessly).
ssh "$HOST" "set -eo pipefail
  cd ~/code/AgentOperator
  git remote set-url origin ${SSH_URL}
  git fetch -q origin
  git pull --ff-only origin main | tail -1
  launchctl kickstart -k \"gui/\$(id -u)/${LABEL}\"
  echo \"[deploy] restarted ${LABEL} on \$(hostname -s) @ \$(git rev-parse --short HEAD)\"
  bash fleet/install_agents.sh || true
  python3 fleet/webuse.py install || true
  python3 fleet/gitguard.py install || true
  python3 fleet/gitkeep.py install || true
  ${CHECK}"
