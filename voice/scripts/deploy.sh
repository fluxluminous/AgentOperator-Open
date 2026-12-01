#!/bin/bash
# Ship Agent Operator voice changes with one command: test, wait for a quiet spell,
# drain, restart the bridge, verify.
#   scripts/deploy.sh [--skip-tests] [--now] [--at-cap-gap] [--reload-now] ["reason"]
# --reload-now: after a successful restart, tell every connected page to reload into the new
# build at its next 3 s gap (instead of waiting for 2 quiet minutes).
# The restart waits until no connected page has had voice activity (talking, sending,
# a reply playing) for 2 minutes, at most 15 minutes, so a deploy never cuts the owner off.
# It never restarts while the user is recording or a reply is playing. If the 15 minutes pass
# without a quiet spell, the deploy is DEFERRED: nothing restarts, deploys.log says so
# and the script exits 3 (tell the coordinator; run it again later). --at-cap-gap
# instead waits (up to 30 min more) for the next gap between the user's utterances and
# replies, then restarts. --now skips the quiet wait (still never mid-recording). Deploys coalesce: while one is
# waiting, another just exits, because the waiting one restarts with whatever code is
# on disk at that moment. Every deploy is logged to bridge/logs/deploys.log.
# The voice service (Kokoro TTS + Parakeet STT) is never restarted, so speech stays warm.
# Just before the restart the page is copied to bridge/release/web, which the bridge serves.
set -euo pipefail
cd "$(dirname "$0")/.."
BASE="http://127.0.0.1:8010"
LABEL="gui/$(id -u)/com.agentoperator.bridge"
LOG="bridge/logs/deploys.log"
LOCK="${TMPDIR:-/tmp}/agentoperator-voice-deploy.lock"
QUIET=120
QUIET_CAP=900

SKIP_TESTS=0
NOW=0
AT_CAP=defer
RELOAD_NOW=0
REASON=""
for a in "$@"; do
  case "$a" in
    --skip-tests) SKIP_TESTS=1 ;;
    --now) NOW=1 ;;
    --at-cap-gap) AT_CAP=gap ;;
    --reload-now) RELOAD_NOW=1 ;;
    *) REASON="$a" ;;
  esac
done
[[ -n "$REASON" ]] || REASON="$(git log -1 --format='%h %s' 2>/dev/null || echo manual)"
mkdir -p bridge/logs
log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$LOG"; echo "$*"; }

if ! mkdir "$LOCK" 2>/dev/null; then
  log "coalesced: a deploy is already waiting and will ship this too ($REASON)"
  exit 0
fi
trap 'rmdir "$LOCK" 2>/dev/null || true' EXIT

if [[ "$SKIP_TESTS" == 0 ]]; then
  echo "== tests"
  (cd bridge && .venv/bin/python -m pytest -q)
  # A passing test prints its last line; a failing one prints its name and its whole
  # output (stdout, then stderr) and stops the deploy with its exit code.
  terr=$(mktemp "${TMPDIR:-/tmp}/voice-deploy-test.XXXXXX")
  for t in web/tests/*.test.mjs; do
    if out=$(node "$t" 2>"$terr"); then
      printf '%s\n' "$out" | tail -1
      cat "$terr" >&2
    else
      rc=$?
      { echo "FAILED: $t (exit $rc)"; printf '%s\n' "$out"; cat "$terr"; } >&2
      rm -f "$terr"
      exit "$rc"
    fi
  done
  rm -f "$terr"
fi

if [[ "$NOW" == 1 ]]; then Q=0; else Q=$QUIET; fi
log "deploy waiting: $REASON (quiet ${Q}s, cap ${QUIET_CAP}s)"
echo "== wait for ${Q}s without voice activity (max ${QUIET_CAP}s), then drain"
if ! out=$(curl -sS -X POST --max-time $((QUIET_CAP + 1800 + 90)) \
      "$BASE/api/admin/drain?timeout=60&quiet=$Q&quiet_timeout=$QUIET_CAP&at_cap=$AT_CAP"); then
  out="(bridge not answering; restarting anyway)"
fi
echo "$out"
if [[ "$out" == *'"still_recording":["'* ]]; then
  # A bridge from before this rule drained anyway: undo it rather than cut the user off.
  curl -s -X POST "$BASE/api/admin/undrain" >/dev/null || true
  out="${out%\}},\"deferred\":true}"
fi
if [[ "$out" == *'"ignored_stuck":["'* ]]; then
  # A page reported recording without a break for over 20 min (a stuck flag): the bridge did
  # not let it hold this deploy.
  log "STUCK: a page reported recording for over 20 min without a break; not waiting for it ($REASON); $out"
fi
if [[ "$out" == *'"deferred":true'* ]]; then
  log "DEFERRED: the owner was active the whole time, not restarting ($REASON); $out"
  echo "deferred: the owner is active; nothing restarted. Run again later (or with --at-cap-gap)." >&2
  exit 3
fi

echo "== release the page"
# The bridge serves the page from bridge/release/web (see app/main.py pick_web_dir), filled
# only here, after the tests and the quiet wait, so a bare `git pull` of the checkout (the
# fleet auto-updater) never ships an untested page. Times are kept, so the build hash is
# the same one the checkout would give.
mkdir -p bridge/release
rm -rf bridge/release/web.new bridge/release/web.old
rsync -a --exclude node_modules web/ bridge/release/web.new/
[[ -d bridge/release/web ]] && mv bridge/release/web bridge/release/web.old
mv bridge/release/web.new bridge/release/web
rm -rf bridge/release/web.old

echo "== restart bridge"
launchctl kickstart -k "$LABEL"

echo "== health"
for _ in $(seq 1 60); do
  if h=$(curl -s --max-time 2 "$BASE/api/health") && [[ "$h" == *'"bridge":"ok"'* ]]; then
    echo "$h"
    log "deployed: $REASON; drain $out"
    if [[ "$h" != *'"voice_service":true'* ]]; then
      echo "WARNING: bridge is up but the voice service is not answering" >&2
      exit 2
    fi
    if [[ "$RELOAD_NOW" == 1 ]]; then
      # Pages reconnect after the restart; give them a moment, then ask them to reload.
      sleep 6
      echo "== reload now: $(curl -s -X POST --max-time 5 "$BASE/api/admin/reload-now" || echo failed)"
      log "reload-now sent ($REASON)"
    fi
    echo "deployed"
    exit 0
  fi
  sleep 0.5
done
log "FAILED: bridge did not come back ($REASON)"
echo "ERROR: bridge did not come back within 30 s; see bridge/logs/bridge.err.log" >&2
exit 1
