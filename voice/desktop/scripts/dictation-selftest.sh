#!/bin/bash
# Dictation self-test on this Mac: opens an empty TextEdit document, then launches the app in
# the background with AO_DICTATION_SELFTEST, which runs a spoken WAV (made with `say`) through
# the real pipeline: pill and sounds, Parakeet transcription, paste into TextEdit with Cmd+V and
# the clipboard restored. The helper then reads back the focused field (Accessibility).
#   desktop/scripts/dictation-selftest.sh [app]
# With --keys it instead runs the real key listener with the WAV standing in for the microphone
# and holds fn with synthetic events (needs Accessibility for Agent Operator AND for the
# terminal running this script).
set -euo pipefail
cd "$(dirname "$0")/.."
mode=wav
[ "${1:-}" = "--keys" ] && { mode=keys; shift; }
app="${1:-build/Agent Operator.app}"
tmp=$(mktemp -d -t aodictate)
say -o "$tmp/speech.wav" --data-format=LEI16@22050 "Hello from the dictation test, this is working."
: > "$tmp/target.txt"
pkill -x AgentOperator 2>/dev/null && sleep 1 || true
open -a TextEdit "$tmp/target.txt"; sleep 2
printf 'clipboard before the test' | pbcopy
out="$tmp/out.txt"
if [ "$mode" = wav ]; then
  open -g -n --env "AO_DICTATION_SELFTEST=$tmp/speech.wav" --stdout "$out" --stderr "$out" "$app"
  sleep 1.5; open -a TextEdit "$tmp/target.txt" # the app's window may have taken the front
else
  open -g -n --env "AO_DICTATION_FAKEMIC=$tmp/speech.wav" --env AO_DICTATION_DEBUG=1 --stdout "$out" --stderr "$out" "$app"
  for _ in $(seq 1 20); do grep -q '"listening"\|waiting_accessibility' "$out" 2>/dev/null && break; sleep 0.5; done
  open -a TextEdit "$tmp/target.txt"; sleep 1
  swiftc -O -o "$tmp/postkeys" dictation/postkeys.swift
  "$tmp/postkeys" fn-down sleep:3.5 fn-up
fi
for _ in $(seq 1 40); do grep -q '"readback"\|"error"\|paste_skipped' "$out" 2>/dev/null && break; sleep 0.5; done
sleep 1
pkill -x AgentOperator 2>/dev/null || true
grep "dictation" "$out" || cat "$out"
echo "clipboard after: $(pbpaste)"
if grep -q '"readback".*Hello from the dictation test' "$out"; then echo PASS
elif grep -q '"text".*Hello from the dictation test' "$out" && grep -q 'Accessibility' "$out"; then
  echo "PARTIAL: transcription ok; pasting needs Accessibility for Agent Operator (menu bar > Enable dictation)"
  exit 2
else echo FAIL; exit 1; fi
