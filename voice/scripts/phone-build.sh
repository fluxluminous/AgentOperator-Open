#!/bin/sh
# One line per connected/recent client: shell build, latest OTA build, up to date, last seen.
curl -fsS http://127.0.0.1:8010/api/admin/clients | python3 -c '
import json,sys,time
d=json.load(sys.stdin); lb=d.get("latest_build")
for c in d["clients"]:
    u={True:"yes",False:"NO",None:"unknown"}[c.get("upToDate")]
    ago=int(time.time()-c.get("lastSeen",0))
    print("build=%s latest=%s up-to-date=%s web=%s %s last-seen=%ss ago %s" % (c.get("shellBuild"),lb,u,c.get("webVersion"),"connected" if c.get("connected") else "offline",ago,(c.get("ua") or "")[:40]))
if not d["clients"]: print("no clients seen yet (latest=%s)" % lb)
'
