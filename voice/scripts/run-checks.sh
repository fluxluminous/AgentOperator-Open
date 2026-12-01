#!/bin/bash
# Run every headless browser check, one at a time, muted, and print a table of pass and fail
# counts: voice/web/tests/*.check.mjs, then voice/web/dev/cdp/*_cdp.py.
#   voice/scripts/run-checks.sh                 (all)
#   voice/scripts/run-checks.sh links viewfollow replay_cdp   (some, by name)
#   ONLY=web | ONLY=cdp                         (one family)
# Each check starts its own mock server (a free port proven by a per-run token) and its own
# muted headless Chrome (a free debug port proven by its own profile), and closes both. One
# browser at a time; waits while the 1-minute load average is above 20 (the Mac is shared).
# Runs niced (+10, every child too): the owner's live speech (the voice service, Interactive at nice 0)
# always comes first (2026-11-12: at load 444 a clip took up to 60 s; "Getting audio" stuck).
# CHECK_TIMEOUT (seconds, default 600) bounds one check. Logs: $LOGDIR (default a temp folder).
# Exit status: 0 when every check passed.
set -u
if [ -z "${RUN_CHECKS_NICED:-}" ]; then export RUN_CHECKS_NICED=1; exec nice -n 10 "$0" "$@"; fi
repo="$(cd "$(dirname "$0")/../.." && pwd)"
web="$repo/voice/web"
LOGDIR="${LOGDIR:-$(mktemp -d "${TMPDIR:-/tmp}/run-checks.XXXXXX")}"
mkdir -p "$LOGDIR"
want=("$@")
picked() { [ ${#want[@]} -eq 0 ] && return 0; for w in "${want[@]}"; do [ "$w" = "$1" ] && return 0; done; return 1; }
loadgate() {
  while :; do
    l=$(sysctl -n vm.loadavg | awk '{print int($2)}')
    [ "$l" -le 20 ] && return
    echo "   (load $l, waiting)" >&2; sleep 15
  done
}
rows=(); np=0; nf=0
row() {  # name result okcount failcount seconds
  rows+=("$(printf '%-22s %-5s %5s %5s %6ss' "$1" "$2" "$3" "$4" "$5")")
  if [ "$2" = PASS ]; then np=$((np+1)); else nf=$((nf+1)); fi
  printf '%-22s %-5s ok %s, failed %s, %ss\n' "$1" "$2" "$3" "$4" "$5"
}
if [ "${ONLY:-web}" != cdp ]; then
  for f in "$web"/tests/*.check.mjs; do
    n="$(basename "$f" .check.mjs)"; picked "$n" || continue
    loadgate
    t0=$(date +%s)
    perl -e 'alarm shift; exec @ARGV' "${CHECK_TIMEOUT:-600}" node "$f" >"$LOGDIR/$n.log" 2>&1; rc=$?
    s=$(( $(date +%s) - t0 ))
    ok=$(grep -c '^ok ' "$LOGDIR/$n.log"); bad=$(grep -c '^FAIL' "$LOGDIR/$n.log")
    if [ $rc -eq 0 ] && [ "$bad" -eq 0 ]; then row "$n" PASS "$ok" 0 "$s"; else row "$n" FAIL "$ok" "$((bad > 0 ? bad : 1))" "$s"; fi
  done
fi
if [ "${ONLY:-cdp}" != web ]; then
  for f in "$web"/dev/cdp/*_cdp.py; do
    n="$(basename "$f" .py)"; picked "$n" || continue
    loadgate
    t0=$(date +%s)
    CDP_TIMEOUT="${CHECK_TIMEOUT:-600}" CDP_GREP='.' CDP_CUT=400 "$web/dev/cdp/run.sh" "$n" >"$LOGDIR/$n.log" 2>&1; rc=$?
    s=$(( $(date +%s) - t0 ))
    ok=$(grep -c '^PASS' "$LOGDIR/$n.log"); bad=$(grep -c '^FAIL' "$LOGDIR/$n.log")
    if [ $rc -eq 0 ]; then row "$n" PASS "$ok" "$bad" "$s"; else row "$n" FAIL "$ok" "$((bad > 0 ? bad : 1))" "$s"; fi
  done
fi
echo
printf '%-22s %-5s %5s %5s %7s\n' check result ok fail time
for r in ${rows[@]+"${rows[@]}"}; do echo "$r"; done
echo
echo "checks: $((np+nf))  passed: $np  failed: $nf   logs: $LOGDIR"
[ "$nf" -eq 0 ]
