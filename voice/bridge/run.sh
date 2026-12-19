#!/bin/bash
# Start the Agent Operator bridge on 127.0.0.1:8010.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:$HOME/.local/bin:$PATH"
# A restart (a deploy, his Update now) waits at most 2 s for open page streams to close: the pages
# reconnect by themselves, and on Dec 16 the old process spent 5.5 to 5.9 s waiting for them.
exec .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8010 --timeout-graceful-shutdown 2 "$@"
