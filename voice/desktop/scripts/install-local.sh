#!/bin/bash
# Install the built app on this Mac.  desktop/scripts/install-local.sh [--launch]
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f build/AgentOperator.zip ] || scripts/build.sh
bash scripts/install-app.sh build/AgentOperator.zip "${1:-}"
