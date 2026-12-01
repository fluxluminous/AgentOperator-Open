#!/bin/sh
# Interaction timeline: what was pressed, how long, and what the app did as a result.
#   scripts/app-events.sh [--client phone] [--since 15m] [--until ISO] [--ev ui-gesture,action,state] [--limit 500] [--chains] [--json]
# Default: the phone, last 15 min, gestures, actions, state changes, errors and wake near misses.
CLIENT=phone; SINCE=15m; UNTIL=; EV="ui-gesture,action,state,fail,error,timeout,tap-,hold-,capture-stop,wake-nearmiss,wake-fuzzy,wake-ask,wake-drop,crash-report-prev,ws-closed,ws-open,ws-reconnect,ws-connect-timeout,ws-stale,ws-dead,foreground-probe,longtask,freeze-recovered,app-lifecycle,webkit-process-terminated,webview-,audio-resume-reload,native-audio-,native-app-active,native-capture-,play-stall"; LIMIT=500; MODE=lines
while [ $# -gt 0 ]; do
  case "$1" in
    --client) CLIENT=$2; shift 2;;
    --since) SINCE=$2; shift 2;;
    --until) UNTIL=$2; shift 2;;
    --ev) EV=$2; shift 2;;
    --limit) LIMIT=$2; shift 2;;
    --chains) MODE=chains; shift;;
    --json) MODE=json; shift;;
    *) echo "unknown arg $1" >&2; exit 2;;
  esac
done
URL="http://127.0.0.1:8010/api/admin/timeline"
if [ "$MODE" = json ]; then
  exec curl -fsSG "$URL" --data-urlencode "client=$CLIENT" --data-urlencode "since=$SINCE" --data-urlencode "until=$UNTIL" --data-urlencode "ev=$EV" --data-urlencode "limit=$LIMIT"
fi
curl -fsSG "$URL" --data-urlencode "client=$CLIENT" --data-urlencode "since=$SINCE" --data-urlencode "until=$UNTIL" --data-urlencode "ev=$EV" --data-urlencode "limit=$LIMIT" | python3 -c '
import json,sys,time
mode=sys.argv[1]
d=json.load(sys.stdin)
if mode=="chains":
    for c in d["chains"]:
        g=c["gesture"] or {}
        print(time.strftime("%H:%M:%S",time.localtime((g.get("downT") or 0)/1000)), c["summary"])
    sys.exit()
SKIP={"ts","ip","ua","t","ev","dtMs","chain","g","gAge","gDown","name","role","cls","pt","downT","end"}
for r in d["events"]:
    ts=r["ts"]; t=time.strftime("%H:%M:%S",time.localtime(ts))+".%03d"%int((ts%1)*1000)
    dt="+%dms"%r["dtMs"] if r.get("dtMs") is not None else ""
    ev=r["ev"]
    if ev=="ui-gesture":
        body="g%s %s on %s %sms dx=%s dy=%s%s%s"%(r.get("g"),r.get("gesture"),r.get("target"),r.get("ms"),r.get("dx"),r.get("dy"),(" "+r["pt"]) if r.get("pt") else "",(" prevented" if r.get("prevented") else "")+(" CANCELED" if r.get("canceled") else ""))
    elif ev=="action":
        body="%s%s"%(r.get("name"),(" <- g%s %s%dms"%(r["g"],"+" if not r.get("gDown") else "during down ",r.get("gAge",0))) if r.get("g") else " (no gesture)")
        extra={k:v for k,v in r.items() if k not in SKIP}
        if extra: body+=" "+json.dumps(extra,separators=(",",":"))[:90]
    elif ev=="state":
        body="%s %s -> %s%s%s"%(r.get("name"),r.get("from"),r.get("to"),(" ("+r["why"]+")") if r.get("why") else "",(" <- g%s"%r["g"]) if r.get("g") else "")
    else:
        extra={k:v for k,v in r.items() if k not in SKIP}
        body=json.dumps(extra,separators=(",",":"))[:110] if extra else ""
    print("%s %8s %-14s %s"%(t,dt,ev,body))
if not d["events"]: print("no events (client offline, nothing in the window, or the phone has not loaded the trace build yet)")
' "$MODE"
