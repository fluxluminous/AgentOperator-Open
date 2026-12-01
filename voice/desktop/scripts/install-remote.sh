#!/bin/bash
# Install the built app on another Mac over ssh: FLEETVOICE_HOST (legacy name), else the first of
# voice/config/site.json mac.install_hosts.
#   desktop/scripts/install-remote.sh [--launch]
set -euo pipefail
cd "$(dirname "$0")/.."
host="${FLEETVOICE_HOST:-$(../scripts/site-get.py mac.install_hosts | head -1)}"
[ -n "$host" ] || { echo "no host: set FLEETVOICE_HOST or mac.install_hosts in voice/config/site.json" >&2; exit 1; }
[ -f build/AgentOperator.zip ] || scripts/build.sh
rdir=$(ssh "$host" 'mktemp -d /tmp/agentoperator-install.XXXXXX')
scp -q build/AgentOperator.zip scripts/install-app.sh "$host:$rdir/"
ssh "$host" "bash '$rdir/install-app.sh' '$rdir/AgentOperator.zip' ${1:-}; rm -rf '$rdir'"
