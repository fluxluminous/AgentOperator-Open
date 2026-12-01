#!/bin/sh
# Was "sent" true? Per day, from the page's one "delivery" event per message (delivery.js,
# truthful-delivery-2026-11-11.md): how many messages, how many reached the terminal, how many
# failed for good (the lost-message rate), how long until delivered, how many needed the
# outbox to post again (offline, bridge updating) and what they waited on in the terminal.
#   scripts/delivery-rate.sh [--days 7] [--log path/to/client.log] [--client IP]
# "legacy" counts messages sent while the bridge had no delivery truth (accepted = delivered).
cd "$(dirname "$0")/.." || exit 1
LOG=bridge/logs/client.log; DAYS=7; CLIENT=
while [ $# -gt 0 ]; do
  case "$1" in
    --log) LOG=$2; shift 2;;
    --days) DAYS=$2; shift 2;;
    --client) CLIENT=$2; shift 2;;
    *) echo "unknown arg $1" >&2; exit 2;;
  esac
done
[ -r "$LOG" ] || { echo "no client log at $LOG" >&2; exit 1; }
python3 - "$LOG" "$DAYS" "$CLIENT" <<'PY'
import json, sys, time
from collections import Counter, defaultdict
log, days, client = sys.argv[1], float(sys.argv[2]), sys.argv[3]
since = time.time() - days * 86400
day = lambda ms: time.strftime("%Y-%m-%d", time.localtime(ms / 1000))

def pct(v, q):
    v = sorted(v)
    return v[max(0, min(len(v) - 1, int(round(q * (len(v) - 1)))))] if v else 0

rows = defaultdict(lambda: {"n": 0, "delivered": 0, "failed": 0, "legacy": 0, "retried": 0, "ms": [], "waited": Counter(), "codes": Counter()})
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
            if t / 1000 < since or e.get("ev") != "delivery":
                continue
            r = rows[day(t)]
            r["n"] += 1
            if e.get("legacy"):
                r["legacy"] += 1
            if e.get("outcome") == "delivered":
                r["delivered"] += 1
                if not e.get("legacy") and e.get("ms") is not None:
                    r["ms"].append(e["ms"])
            elif e.get("outcome") == "failed":
                r["failed"] += 1
                r["codes"][e.get("code") or "?"] += 1
            if e.get("retries"):
                r["retried"] += 1
            if e.get("waited"):
                r["waited"][e["waited"]] += 1
if not rows:
    print("no delivery events in the last %g days (pages from before truthful delivery log none)" % days)
    sys.exit(0)
print("%-10s %5s %9s %6s %6s %8s %8s %8s %7s  %s" % ("day", "n", "delivered", "failed", "lost%", "med ms", "p90 ms", "retried", "legacy", "waited on / failed why"))
for d in sorted(rows):
    r = rows[d]
    lost = 100.0 * r["failed"] / r["n"] if r["n"] else 0.0
    why = ", ".join(f"{k} {v}" for k, v in r["waited"].most_common()) or "-"
    if r["codes"]:
        why += " / " + ", ".join(f"{k} {v}" for k, v in r["codes"].most_common())
    print("%-10s %5d %9d %6d %6.1f %8d %8d %8d %7d  %s" % (d, r["n"], r["delivered"], r["failed"], lost, pct(r["ms"], 0.5), pct(r["ms"], 0.9), r["retried"], r["legacy"], why))
PY
