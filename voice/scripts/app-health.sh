#!/bin/sh
# App health in one call: bridge, voice service, and one block per client. --json dumps raw.
if [ "$1" = "--json" ]; then exec curl -fsS http://127.0.0.1:8010/api/admin/health; fi
curl -fsS http://127.0.0.1:8010/api/admin/health | python3 -c '
import json,sys,time
d=json.load(sys.stdin); b=d["bridge"]; vs=b["voiceService"]; now=time.time()
hm=lambda t: time.strftime("%H:%M:%S",time.localtime(t)) if t else "?"
print("bridge ok=%s up=%ds web=%s | voice-service ok=%s %sms | latest OTA build=%s" % (b["ok"],b["uptime_s"],b["webVersion"],vs["ok"],vs["latency_ms"],d["latestOtaBuild"]))
for c in d["clients"]:
    m=c["mic"]; cs=c.get("lastCaptureStats") or {}; r=c.get("lastAudioRoute") or {}
    print("")
    print("[%s] %s | %s" % (c["status"].upper(),(c.get("ua") or "")[:50],c["reason"]))
    print("  build=%s web=%s up-to-date=%s %s last-seen=%ds ago" % (c["shellBuild"],c["webVersion"],c["upToDate"],"connected" if c["connected"] else "offline",now-(c["lastSeen"] or 0)))
    print("  mic=%s%s mode=%s" % (m["state"],(" err="+m["lastError"]) if m["lastError"] else "",c["voiceMode"]))
    print("  ws-reconnects=%s engine-restarts=%s fps=%s drops=%s route=%s%s" % (c["wsReconnects15m"],c["nativeEngineRestarts15m"],cs.get("fps"),cs.get("drops"),",".join(r.get("outputs") or []) or "?"," (headphones)" if r.get("headphones") else ""))
    if c.get("wsClosedCodes15m"): print("  ws-closed codes: %s" % ", ".join("%s x%s"%kv for kv in sorted(c["wsClosedCodes15m"].items())))
    lf=c.get("lifecycle")
    if lf: print("  lifecycle: %s (%s)%s at %s" % (lf.get("state"),lf.get("source") or "?",(" away %ds"%(lf["awayMs"]/1000)) if lf.get("awayMs") else "",hm(lf.get("t"))))
    k=c.get("lastCrashReport")
    if k: print("  last crash report %s %s: gap=%ss hiddenAtDeath=%s prev=%s last events: %s | lifecycle: %s" % (hm(k["t"]),k["kind"],(k.get("gapMs") or 0)//1000,k.get("hiddenAtDeath"),k.get("prevVersion"),",".join(k["lastEvents"]),",".join(k["lifecycle"])))
    for e in c["errors15m"][-5:][::-1]:
        print("  %s %s %s" % (hm(e["t"]),e["ev"],e["err"]))
if not d["clients"]: print("no clients seen yet")
'
