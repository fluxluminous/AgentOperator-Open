#!/bin/sh
# The tracked mic number: visible mic failures per 100 sends, per day and per path (native
# iPhone engine or WebKit getUserMedia), from the client log.
#   scripts/mic-stall-rate.sh [--days 7] [--log path/to/client.log] [--by-input] [--client IP]
# Definition (mic-stall-root-causes-2026-11-10.md, section 6): a visible failure is a
# mic-outage event (logged by the page when an outage ends, or when it is hidden or
# unloaded with one open) lasting 3 s or more, or any ignored tap (kind tap-ignored).
# Sends: "send" events from the same builds; only builds that log mic-outage also put
# `path` on send, so older sends are left out of the rate (counted at the bottom).
cd "$(dirname "$0")/.." || exit 1
LOG=bridge/logs/client.log; DAYS=7; BY_INPUT=0; CLIENT=
while [ $# -gt 0 ]; do
  case "$1" in
    --log) LOG=$2; shift 2;;
    --days) DAYS=$2; shift 2;;
    --by-input) BY_INPUT=1; shift;;
    --client) CLIENT=$2; shift 2;;
    *) echo "unknown arg $1" >&2; exit 2;;
  esac
done
[ -r "$LOG" ] || { echo "no client log at $LOG" >&2; exit 1; }
python3 - "$LOG" "$DAYS" "$BY_INPUT" "$CLIENT" <<'PY'
import json, sys, time
from collections import defaultdict
log, days, by_input, client = sys.argv[1], float(sys.argv[2]), sys.argv[3] == "1", sys.argv[4]
since = time.time() - days * 86400
day = lambda ms: time.strftime("%Y-%m-%d", time.localtime(ms / 1000))
sends = defaultdict(int)          # (day, path) -> sends
fails = defaultdict(list)         # (day, path) -> visible outages
inputs = defaultdict(lambda: [0, 0])  # (path, input) -> [visible outages, all outages]
kinds = defaultdict(int)
old_sends = 0
with open(log, errors="replace") as f:
    for line in f:
        try:
            b = json.loads(line)
        except ValueError:
            continue
        if client and b.get("ip") != client:
            continue
        for e in b.get("events") or []:
            t = e.get("t") or 0
            if t / 1000 < since:
                continue
            ev = e.get("ev")
            if ev == "send":
                if e.get("path"):
                    sends[(day(t), e["path"])] += 1
                else:
                    old_sends += 1
            elif ev == "mic-outage":
                path = e.get("path") or "?"
                visible = (e.get("ms") or 0) >= 3000 or e.get("kind") == "tap-ignored"
                inputs[(path, e.get("input") or "?")][1] += 1
                if visible:
                    fails[(day(t), path)].append(e)
                    inputs[(path, e.get("input") or "?")][0] += 1
                    kinds[e.get("kind") or "?"] += 1
keys = sorted(set(sends) | set(fails))
if not keys:
    print("no sends or mic-outage events from builds that log them in the last %g days" % days)
print("%-10s %-7s %6s %8s %9s %9s" % ("day", "path", "sends", "visible", "per 100", "down min"))
tot = defaultdict(lambda: [0, 0, 0])
for k in keys:
    n, v = sends.get(k, 0), fails.get(k, [])
    down = sum(min(e.get("ms") or 0, 600000) for e in v) / 60000
    rate = "%.1f" % (100 * len(v) / n) if n else "-"
    print("%-10s %-7s %6d %8d %9s %9.1f" % (k[0], k[1], n, len(v), rate, down))
    t = tot[k[1]]
    t[0] += n; t[1] += len(v); t[2] += down
for p, (n, v, down) in sorted(tot.items()):
    print("%-10s %-7s %6d %8d %9s %9.1f" % ("total", p, n, v, "%.1f" % (100 * v / n) if n else "-", down))
if kinds:
    print("visible by kind: " + ", ".join("%s %d" % kv for kv in sorted(kinds.items(), key=lambda kv: -kv[1])))
if by_input:
    print("by input (visible / all outages):")
    for (p, i), (v, a) in sorted(inputs.items()):
        print("  %-7s %-28s %4d / %d" % (p, i, v, a))
if old_sends:
    print("(%d sends from older builds without outage logging are not counted)" % old_sends)
PY
