#!/bin/bash
# Ship Agent Operator voice changes with one command: test, wait for a quiet spell,
# drain, restart the bridge, verify.
#   scripts/deploy.sh [--skip-tests] [--now] [--at-cap-gap] [--reload-now] ["reason"]
# --reload-now: after a successful restart, tell every connected page to reload into the new
# build at its next 3 s gap (instead of waiting for 2 quiet minutes).
# The restart waits until no connected page has had voice activity (talking, sending,
# a reply playing) for 2 minutes, at most 15 minutes, so a deploy never cuts the owner off.
# While a Lightning round is on (the bolt, setting rapidFire) the bridge waits instead for the
# next 3 s gap with nothing spoken, recorded or sent and no turn in flight (the owner, Dec 7: [the owner's words, omitted]
# ; sessions.py wait_round_gap); the drain line in deploys.log then says "round_gap":true.
# It never restarts while he is recording or a reply is playing. If the 15 minutes pass
# without a quiet spell, the deploy is DEFERRED: nothing restarts, deploys.log says so
# and the script exits 3 (tell the coordinator; run it again later). --at-cap-gap
# instead waits (up to 30 min more) for the next gap between his utterances and
# replies, then restarts. --now skips the quiet wait (still never mid-recording): it waits at
# most NOW_WAIT (10 s) for no page to be recording (talking, an open hands-free mic, a reply
# playing) without holding any send, then drains; if a page still records it refuses at once
# (exit 3, nothing held, nothing restarted). While a page records during the drain the
# bridge does not hold his sends either (sessions.py drain). Deploys coalesce: while one is
# waiting, another just exits, because the waiting one restarts with whatever code is
# on disk at that moment. Every deploy is logged to bridge/logs/deploys.log.
# The voice service (Kokoro TTS + Parakeet STT) is never restarted, so speech stays warm.
# The page is copied to bridge/release/web.new before the drain (a failed copy stops the deploy
# before anything is announced), refreshed after it, and swapped in just before the restart.
# A failure after the drain undoes the drain and never restarts the bridge (fail closed).
set -euo pipefail
cd "$(dirname "$0")/.."
BASE="${AO_DEPLOY_BASE:-http://127.0.0.1:8010}"  # tests point these at a fake bridge
LABEL="gui/$(id -u)/com.agentoperator.bridge"
LAUNCHCTL="${AO_DEPLOY_LAUNCHCTL:-launchctl}"  # tests: a fake, so a test never restarts the bridge
LOG="${AO_DEPLOY_LOG:-bridge/logs/deploys.log}"
RELEASE="${AO_DEPLOY_RELEASE:-bridge/release}"  # tests: a scratch folder, never the served page
# One lock for every caller. It was under $TMPDIR, which differs between the fleet updater
# (launchd) and an agent's shell, so on Dec 6, 11:25 PM two deploys waited at once, drained
# together and raced on web.new ("rsync error", "rm: web.new: Directory not empty").
LOCK="${AO_DEPLOY_LOCK:-/tmp/agentoperator-voice-deploy-$(id -u).lock}"
QUIET=120
QUIET_CAP=900
NOW_WAIT="${AO_DEPLOY_NOW_WAIT:-10}"  # --now: longest wait for a recording page to stop, in s
# The bridge tests get a hard limit (Dec 9, 2026: a run sat idle for 49 min at 0% CPU until it was
# killed by hand, and every later deploy waited behind it). A normal run takes 8 to 10 min. Past
# the limit scripts/time_limit.py stops the whole run and the deploy fails closed. A single test
# over TEST_STACKS_S prints the stack of every thread first (pytest's faulthandler_timeout), and
# the whole output is kept in TEST_LOG, so the log says where it hung.
TEST_LIMIT="${AO_DEPLOY_TEST_LIMIT:-1200}"
TEST_STACKS_S=300
TEST_LOG="${AO_DEPLOY_TEST_LOG:-bridge/logs/deploy-tests.log}"
TEST_PY="${AO_DEPLOY_TEST_PY:-.venv/bin/python}"  # relative to bridge/; runs time_limit.py
# tests: a fake test command; normally the venv's pytest
TEST_CMD="${AO_DEPLOY_TEST_CMD:-.venv/bin/python -m pytest -q -p no:cacheprovider -o faulthandler_timeout=$TEST_STACKS_S}"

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
mkdir -p "$(dirname "$LOG")"
log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$LOG"; echo "$*"; }

if ! mkdir "$LOCK" 2>/dev/null; then
  log "coalesced: a deploy is already waiting and will ship this too ($REASON)"
  exit 0
fi
# PHASE: "drained" from the drain until the restart. Any exit in between (a failed copy, a
# failed swap, anything set -e stops on) undoes the drain, so his sends are not held, and logs
# one FAILED line; the bridge is never restarted then.
PHASE=""
on_exit() {
  local rc=$?
  if [[ "$rc" != 0 && "$PHASE" == drained ]]; then
    curl -s -X POST --max-time 5 "$BASE/api/admin/undrain" >/dev/null 2>&1 || true
    log "FAILED: stopped after the drain (exit $rc${FAIL_WHY:+, $FAIL_WHY}); drain undone, bridge not restarted, nothing shipped ($REASON)"
  fi
  rmdir "$LOCK" 2>/dev/null || true
}
trap on_exit EXIT
FAIL_WHY=""
# Copy the page into web.new (fresh, or refreshed: --delete drops files gone from web/), then each
# extension's page files into web.new/x/<name>/ (the bridge serves them from there when it serves
# the released page: bridge/app/extensions.py web_roots), so they ship with the tested page too.
# Same folders as fleet/extensions.py discover(): no ".", "_" or example-* names.
stage_page() {
  # Every step returns on failure: set -e does not apply inside the `if ! err=$(stage_page)` below.
  rsync -a --delete --exclude node_modules web/ "$RELEASE/web.new/" || return
  local d n
  for d in ../extensions/*/web; do
    [[ -f "$d/index.js" ]] || continue
    n="$(basename "$(dirname "$d")")"
    [[ "$n" == .* || "$n" == _* || "$n" == example-* ]] && continue
    # The rsync above has just removed web.new/x (web/ has none), so a plain copy is fresh. cp -p
    # keeps the times: the page's version hash (bridge main.py web_version) stays put across deploys.
    mkdir -p "$RELEASE/web.new/x/$n" || return
    cp -Rp "$d/." "$RELEASE/web.new/x/$n/" || return
  done
  return 0
}

if [[ "$SKIP_TESTS" == 0 ]]; then
  echo "== tests (limit ${TEST_LIMIT}s; output also in $TEST_LOG)"
  mkdir -p "$(dirname "$TEST_LOG")"
  # shellcheck disable=SC2086  # TEST_CMD is a command line, split on purpose
  set +e
  (cd bridge && exec "$TEST_PY" ../scripts/time_limit.py "$TEST_LIMIT" $TEST_CMD) 2>&1 | tee "$TEST_LOG"
  trc=${PIPESTATUS[0]}
  set -e
  if [[ "$trc" == 124 ]]; then
    log "FAILED: the bridge tests ran over ${TEST_LIMIT}s and were stopped (a test hung); nothing drained or restarted ($REASON); output and stacks in $TEST_LOG"
    echo "FAILED: bridge tests ran over the ${TEST_LIMIT}s limit (a hang); see $TEST_LOG" >&2
    exit 124
  elif [[ "$trc" != 0 ]]; then
    exit "$trc"
  fi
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

if [[ "$NOW" == 1 ]]; then
  # Never drain under an open mic (2026-12-06: a --now drain held his sends for a minute,
  # "Not sent yet: the Mac is updating", then deferred). Ask the bridge (read only) whether a
  # page is recording; wait up to NOW_WAIT s, sends untouched, then go or refuse at once.
  # A bridge without /api/admin/activity answers nothing here and the deploy goes on as before.
  waited=0
  while act=$(curl -s --max-time 2 "$BASE/api/admin/activity" 2>/dev/null) \
        && [[ "$act" =~ \"recording\"[[:space:]]*:[[:space:]]*true ]]; do
    if (( waited >= NOW_WAIT )); then
      log "REFUSED --now: a page was still recording after ${NOW_WAIT}s (an open mic or a reply playing); nothing drained, no send held ($REASON); $act"
      echo "not deployed: the owner's mic is open or a reply is playing (waited ${NOW_WAIT}s). No send was held. Run again later, or without --now to wait for a quiet spell." >&2
      exit 3
    fi
    sleep 1
    waited=$((waited + 1))
  done
  if (( waited > 0 )); then log "--now: waited ${waited}s for recording to stop ($REASON)"; fi
  Q=0
else
  Q=$QUIET
fi
# Stage the page before the drain: the drain tells every page the Mac is updating and holds his
# sends, so a copy that cannot be made must stop the deploy here, before anything is announced
# (Dec 6, 11:25 PM: the copy failed after the drain, the phone said [the owner's words, omitted], nothing shipped).
echo "== stage the page"
if ! err=$({ mkdir -p "$RELEASE" && rm -rf "$RELEASE/web.new" "$RELEASE/web.old" && stage_page; } 2>&1); then
  log "FAILED: the page copy failed before the drain; nothing announced, bridge not restarted ($REASON); ${err//$'\n'/ | }"
  echo "not deployed: the page copy failed (nothing announced, nothing restarted): $err" >&2
  exit 1
fi
log "deploy waiting: $REASON (quiet ${Q}s, cap ${QUIET_CAP}s)"
echo "== wait for ${Q}s without voice activity (max ${QUIET_CAP}s), then drain"
# While it waits every page shows "Update now" with the build's short id; his press (or an agent on
# his word, the fleet's update_now) ends the wait at once (the owner, Dec 9, 2026; sessions.py drain).
COMMIT="$(git rev-parse --short HEAD 2>/dev/null || true)"
if ! out=$(curl -sS -X POST -G --max-time $((QUIET_CAP + 1800 + 90)) \
      --data-urlencode "commit=$COMMIT" --data-urlencode "reason=$REASON" \
      "$BASE/api/admin/drain?timeout=60&quiet=$Q&quiet_timeout=$QUIET_CAP&at_cap=$AT_CAP"); then
  out="(bridge not answering; restarting anyway)"
fi
PHASE=drained
echo "$out"
if [[ "$out" == *'"still_recording":["'* ]]; then
  # A bridge from before this rule drained anyway: undo it rather than cut him off.
  curl -s -X POST "$BASE/api/admin/undrain" >/dev/null || true
  out="${out%\}},\"deferred\":true}"
fi
if [[ "$out" == *'"ignored_stuck":["'* ]]; then
  # A page reported recording without a break for over 20 min (a stuck flag): the bridge did
  # not let it hold this deploy.
  log "STUCK: a page reported recording for over 20 min without a break; not waiting for it ($REASON); $out"
fi
if [[ "$out" == *'"deferred":true'* ]]; then
  PHASE=""  # nothing drained (or the bridge already undid it)
  log "DEFERRED: the owner was active the whole time, not restarting ($REASON); $out"
  echo "deferred: the owner is active; nothing restarted. Run again later (or with --at-cap-gap)." >&2
  exit 3
fi

echo "== release the page"
# The bridge serves the page from bridge/release/web (see app/main.py pick_web_dir), swapped in
# only here, after the tests and the quiet wait, so a bare `git pull` of the checkout (the
# fleet auto-updater) never ships an untested page. web.new is refreshed first, so the restart
# ships whatever code is on disk now (a coalesced deploy's too). Times are kept, so the build
# hash is the same one the checkout would give. Any failure here: the old page stays served,
# the drain is undone (on_exit) and the bridge is not restarted.
if ! err=$(stage_page 2>&1); then
  FAIL_WHY="the page copy failed: ${err//$'\n'/ | }"
  echo "ERROR: $FAIL_WHY" >&2
  exit 1
fi
if [[ -d "$RELEASE/web" ]] && ! mv "$RELEASE/web" "$RELEASE/web.old"; then
  FAIL_WHY="could not move the served page aside"
  exit 1
fi
if ! mv "$RELEASE/web.new" "$RELEASE/web"; then
  [[ -d "$RELEASE/web.old" && ! -d "$RELEASE/web" ]] && mv "$RELEASE/web.old" "$RELEASE/web"
  FAIL_WHY="could not swap in the new page; the old one is served again"
  exit 1
fi
rm -rf "$RELEASE/web.old" || true

echo "== restart bridge"
PHASE=restarting
"$LAUNCHCTL" kickstart -k "$LABEL"

echo "== health"
for _ in $(seq 1 60); do
  if h=$(curl -s --max-time 2 "$BASE/api/health") && [[ "$h" == *'"bridge":"ok"'* ]]; then
    echo "$h"
    if [[ "$out" == *'"released":{'* ]]; then log "Update now: he released the quiet wait ($REASON)"; fi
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
