#!/usr/bin/env bash
# Pull latest origin/main + restart a remote Agent Operator fleet dashboard over SSH.
#
# Usage:
#   scripts/deploy_remote.sh <ssh-host> [launchd-label]
#
# Examples:
#   scripts/deploy_remote.sh othermac
#   scripts/deploy_remote.sh alex@othermac
#
# Defaults to the fleet dashboard label (com.superorchestrator.fleet-dashboard);
# the launchd LABELS stay com.superorchestrator.* by design (they are names, not
# folders). The remote is assumed to have the repo at ~/code/AgentOperator with
# an `origin` it can pull from without a prompt (an SSH remote with a deploy key
# works well). Fail-closed: a failed pull aborts before the kickstart, so a
# machine never gets restarted onto stale code.
set -euo pipefail

HOST="${1:?usage: deploy_remote.sh <ssh-host> [launchd-label]}"
LABEL="${2:-com.superorchestrator.fleet-dashboard}"

echo "[deploy] ${HOST}: git pull --ff-only + restart ${LABEL}"
# Remote runs with `set -eo pipefail` so a failed pull (even through a pipe)
# aborts before the kickstart.
ssh "$HOST" "set -eo pipefail
  cd ~/code/AgentOperator
  git fetch -q origin
  git pull --ff-only origin main | tail -1
  launchctl kickstart -k \"gui/\$(id -u)/${LABEL}\"
  echo \"[deploy] restarted ${LABEL} on \$(hostname -s) @ \$(git rev-parse --short HEAD)\""
