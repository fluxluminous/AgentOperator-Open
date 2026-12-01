#!/bin/bash
# Start the Agent Operator bridge on 127.0.0.1:8010.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:$HOME/.local/bin:$PATH"
exec .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8010 "$@"
