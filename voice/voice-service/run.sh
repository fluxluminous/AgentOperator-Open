#!/bin/bash
# Start the voice-service (mlx-audio server) on 127.0.0.1:8000.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:$PATH"
mkdir -p logs
exec .venv/bin/mlx_audio.server --host 127.0.0.1 --port 8000 --log-dir ./logs
