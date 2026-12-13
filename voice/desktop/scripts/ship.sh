#!/bin/bash
# Build once, then install on every Mac in the list, relaunching wherever it was running.
#   desktop/scripts/ship.sh [--launch] [--no-build] [host ...]
# Hosts: the arguments, else this Mac plus voice/config/site.json mac.install_hosts
# (the owner's: redmac + bluemac greenmac graymac). A host that does not answer ssh within a few
# tries is skipped with a SKIP line; a failed install prints FAIL and the rest still run.
# Exit status: 0 if every reachable host installed, 1 if any install failed.
set -uo pipefail
cd "$(dirname "$0")"
launch=""; build=1; hosts=()
for a in "$@"; do
  case "$a" in
    --launch) launch="--launch" ;;
    --no-build) build=0 ;;
    *) hosts+=("$a") ;;
  esac
done
if [ ${#hosts[@]} -eq 0 ]; then
  hosts=("$(hostname -s)")
  for h in $(../../scripts/site-get.py mac.install_hosts 2>/dev/null); do hosts+=("$h"); done
fi
here=$(hostname -s)

if [ "$build" = 1 ]; then ./build.sh || { echo "FAIL build"; exit 1; }; fi
[ -f ../build/AgentOperator.zip ] || { echo "FAIL no build/AgentOperator.zip (run without --no-build)"; exit 1; }

reachable() {  # 3 tries, 10 s connect timeout each
  for i in 1 2 3; do
    ssh -o ConnectTimeout=10 -o BatchMode=yes "$1" true 2>/dev/null && return 0
    [ "$i" -lt 3 ] && sleep 5
  done
  return 1
}

failed=0; summary=()
for host in "${hosts[@]}"; do
  echo "== $host"
  if [ "$host" = "$here" ] || [ "$host" = localhost ]; then
    if ./install-local.sh $launch; then summary+=("OK   $host"); else summary+=("FAIL $host"); failed=1; fi
  elif ! reachable "$host"; then
    echo "SKIP $host: no ssh answer after 3 tries"
    summary+=("SKIP $host (unreachable)")
  elif FLEETVOICE_HOST="$host" ./install-remote.sh $launch; then
    summary+=("OK   $host")
  else
    summary+=("FAIL $host"); failed=1
  fi
done
echo "== summary"; printf '%s\n' "${summary[@]}"
exit $failed
