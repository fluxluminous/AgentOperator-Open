#!/bin/bash
# Launch the built app with the self-test injected and print what it reports:
# loader -> bridge page, roster rows, getUserMedia, and a hotkey hold (cancelled with Escape,
# nothing is sent). FV_SELFTEST_NOMIC=1 skips the microphone part (no system prompt).
# Launched through `open` so macOS treats Agent Operator (not the terminal) as
# the app asking for the microphone.
#   desktop/scripts/selftest.sh [seconds] [app]
set -euo pipefail
cd "$(dirname "$0")/.."
secs="${1:-30}"
app="${2:-build/Agent Operator.app}"
out=$(mktemp -t fvselftest)
pkill -x AgentOperator 2>/dev/null && sleep 1 || true
envs=(--env "FV_SELFTEST=$secs")
[ -n "${FLEETVOICE_URL:-}" ] && envs+=(--env "FLEETVOICE_URL=$FLEETVOICE_URL")
[ -n "${FV_SELFTEST_NOMIC:-}" ] && envs+=(--env FV_SELFTEST_NOMIC=1)
open -n -W "${envs[@]}" --stdout "$out" --stderr "$out" "$app" &
pid=$!
# Bring it forward the way a user would (a launch from a script is not activated, and WebKit
# only starts microphone capture for a focused window).
for _ in $(seq 1 40); do grep -q "booted=" "$out" 2>/dev/null && break; sleep 0.5; done
open "$app"
wait $pid || true
grep -E "FVSELFTEST|AgentOperator:" "$out" || { echo "no output"; cat "$out"; exit 1; }
grep -q "booted=true" "$out" && { [ -n "${FV_SELFTEST_NOMIC:-}" ] || grep -q "getUserMedia ok" "$out"; } && echo PASS || { echo FAIL; exit 1; }
