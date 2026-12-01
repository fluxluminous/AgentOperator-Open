#!/bin/bash
# Run the Agent Operator link sidecar by hand (foreground; Ctrl-C stops it).
# Builds on first use. State: ${AO_LINK_HOME:-~/.agentoperator/link}. Extra args go to `serve`,
# for example: voice/link/run.sh --bridge 127.0.0.1:18010
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
BIN=target/release/ao-link
if [ ! -x "$BIN" ] || [ -n "$(find src Cargo.toml Cargo.lock -newer "$BIN" 2>/dev/null | head -1)" ]; then
  cargo build --release --locked --quiet
fi
exec "$BIN" serve "$@"
