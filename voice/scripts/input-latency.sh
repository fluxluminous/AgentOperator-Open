#!/bin/sh
# The tracked input-latency numbers: median and p90 per segment, per day, per path (native
# iPhone engine, webkit) and per mode, from the client log (input-latency-2026-11-10.md).
#   scripts/input-latency.sh [--days 2] [--log path/to/client.log] [--client IP] [--derived]
# Segments (one "input-latency" event per sent utterance, from builds that log it):
#   a press->fb    press of the mic to the first frame painted after the press feedback (hold)
#   b release->fb  release of a hold to the first frame painted after the release feedback
#   c end->send    end of speech to the send request: a hold from the release; hands-free
#                  from the last voiced frame (includes the pause threshold, shown as pause);
#                  a "Hey" message from the last voiced frame (includes its send pause)
#      end->upload, stt: the parts of c after the end (upload request; transcription round trip)
#   d send->typed  send request to the terminal having the text (the relay's "typed")
#   e send->delivered  send to the bridge's "delivered" (delivery.js; waits on the terminal
#                  included). Delivery outcomes and the lost-message rate: scripts/delivery-rate.sh
# --derived: the same segments where older builds allow, from the events they already log
# (mic-release, speech-end, send, thinking-start, tap-latency), no input-latency event needed.
cd "$(dirname "$0")/.." || exit 1
LOG=bridge/logs/client.log; DAYS=2; CLIENT=; DERIVED=0
while [ $# -gt 0 ]; do
  case "$1" in
    --log) LOG=$2; shift 2;;
    --days) DAYS=$2; shift 2;;
    --client) CLIENT=$2; shift 2;;
    --derived) DERIVED=1; shift;;
    *) echo "unknown arg $1" >&2; exit 2;;
  esac
done
[ -r "$LOG" ] || { echo "no client log at $LOG" >&2; exit 1; }
python3 - "$LOG" "$DAYS" "$CLIENT" "$DERIVED" <<'PY'
import json, sys, time
from collections import defaultdict
log, days, client, derived = sys.argv[1], float(sys.argv[2]), sys.argv[3], sys.argv[4] == "1"
since = time.time() - days * 86400
day = lambda ms: time.strftime("%Y-%m-%d", time.localtime(ms / 1000))

def pct(v, q):
    v = sorted(v)
    return v[max(0, min(len(v) - 1, int(round(q * (len(v) - 1)))))]

def show(rows, title):
    print(title)
    if not rows:
        print("  (nothing in the last %g days)" % days)
        return
    print("  %-10s %-7s %-11s %-18s %5s %7s %7s" % ("day", "path", "mode", "segment", "n", "median", "p90"))
    for k in sorted(rows):
        v = rows[k]
        print("  %-10s %-7s %-11s %-18s %5d %7d %7d" % (k + (len(v), pct(v, 0.5), pct(v, 0.9))))

sessions = defaultdict(list)  # (ip, page session) -> events, for --derived
rows = defaultdict(list)
with open(log, errors="replace") as f:
    for line in f:
        try:
            b = json.loads(line)
        except ValueError:
            continue
        if client and b.get("ip") != client:
            continue
        mac = "Macintosh" in (b.get("ua") or "")
        for e in b.get("events") or []:
            t = e.get("t") or 0
            if t / 1000 < since:
                continue
            if derived:
                sessions[(b.get("ip"), b.get("session_id"), mac)].append(e)
            if e.get("ev") != "input-latency":
                continue
            k = (day(t), "desktop" if mac else e.get("path") or "?", e.get("mode") or "?")
            seg = {
                "a press->fb": e.get("pressFbMs"),
                "b release->fb": e.get("releaseFbMs"),
                "c end->send": e.get("lastVoiceToPostMs") if e.get("lastVoiceToPostMs") is not None else e.get("endToPostMs"),
                "  end->upload": e.get("endToUploadMs"),
                "  stt": e.get("sttMs"),
                "  pause": e.get("pauseMs"),
                "d send->typed": e.get("typedMs"),
                "e send->delivered": e.get("deliveredMs"),
            }
            if e.get("mode") == "hands-free" and e.get("voiceToEndMs") is not None and e.get("endToPostMs") is not None:
                seg["c end->send"] = e["voiceToEndMs"] + e["endToPostMs"]
            for name, v in seg.items():
                if v is not None:
                    rows[k + (name,)].append(v)
show(rows, "input-latency events (ms):")

if derived:
    d = defaultdict(list)

    def after(evs, i, pred, within):
        for x in evs[i + 1:]:
            if x["t"] - evs[i]["t"] > within:
                return None
            r = pred(x)
            if r == "stop":
                return None
            if r:
                return x
        return None

    for (ip, sid, mac), evs in sessions.items():
        evs.sort(key=lambda e: e.get("t") or 0)
        native = any(str(e.get("ev", "")).startswith("native-") or e.get("path") == "native" for e in evs)
        p = "desktop" if mac else "native" if native else "webkit"
        for i, e in enumerate(evs):
            ev, t = e.get("ev"), e.get("t") or 0
            if ev == "tap-latency":
                d[(day(t), p, "any", "press->capture" if e.get("warm") else "press->cap cold")].append(e.get("ms") or 0)
            elif ev == "action" and e.get("name") == "mic-release" and e.get("kind") == "hold":
                stop = lambda x: "stop" if x.get("ev") == "action" and x.get("name") in ("mic-press", "discard") else False
                s = after(evs, i, lambda x: stop(x) or x.get("ev") == "send", 30000)
                if s:
                    d[(day(t), p, "hold", "c release->send")].append(s["t"] - t)
            elif ev == "speech-end" and not e.get("hold") and not e.get("suppress"):
                stop = lambda x: "stop" if x.get("ev") in ("speech-start", "dictation-start") or (x.get("ev") == "action" and x.get("name") == "mic-press") else False
                s = after(evs, i, lambda x: stop(x) or x.get("ev") == "send", 20000)
                if s:
                    d[(day(t), p, "hands-free", "c end->send-pause")].append(s["t"] - t)
            elif ev == "send":
                th = after(evs, i, lambda x: x.get("ev") == "thinking-start", 20000)
                if th:
                    d[(day(t), p, "any", "d send->accept")].append(th["t"] - t)
    show(d, "derived from older events (ms; hands-free c excludes the pause threshold, 2500 by default):")
PY
