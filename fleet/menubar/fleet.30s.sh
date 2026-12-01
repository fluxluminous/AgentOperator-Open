#!/bin/bash
# SwiftBar plugin: the fleet at a glance in the menu bar.
# Title shows how many sessions wait on you (● N) or a quiet ◦.
# Dropdown: one line per live session per machine — state, project, hint.
# Install: fleet/install_menubar.sh (points SwiftBar at this file's folder).

DATA=$(curl -s -m 20 http://127.0.0.1:8878/data 2>/dev/null)
if [ -z "$DATA" ]; then
  echo "◦ fleet ?"
  echo "---"
  echo "dashboard not running on :8878 | color=#ff5d5d"
  echo "start: fleet.py dashboard | font=Menlo size=11"
  exit 0
fi

DATA="$DATA" python3 <<'EOF'
import json, os

machines = json.loads(os.environ["DATA"])
WAIT = ("needs_attention", "blocked", "idle")
COLOR = {"working": "#4c9aff", "needs_attention": "#ff9f43", "blocked": "#ff9f43",
         "idle": "#8b8f98", "done": "#34c759", "starting": "#4c9aff"}

waiting = sum(1 for m in machines for s in m.get("sessions", [])
              if s.get("state") in WAIT)
print(f"● {waiting}" if waiting else "◦ fleet")
print("---")
for m in machines:
    err = m.get("error")
    name = m["machine"]
    if err:
        print(f"{name} — unreachable | color=#ff5d5d")
        continue
    sessions = [s for s in m.get("sessions", []) if s.get("state") != "closed"]
    personas = {p["session_id"]: p["name"] for p in m.get("personas", [])}
    print(f"{name} · {len(sessions)} | size=12")
    for s in sorted(sessions, key=lambda s: (s.get("state") not in WAIT, -s.get("last_event_ts", 0))):
        state = s.get("state", "?")
        label = personas.get(s["session_id"]) or "/".join((s.get("cwd") or "").split("/")[-1:])
        hint = (s.get("hint") or s.get("summary") or "")[:60].replace("|", "·")
        mark = {"needs_attention": "●", "blocked": "●", "idle": "○", "done": "✓",
                "working": "▸", "starting": "▸"}.get(state, "·")
        color = COLOR.get(state, "#8b8f98")
        print(f"{mark} {label} — {hint} | color={color} size=12 trim=true")
    print("---")
print("open dashboard | href=http://127.0.0.1:8878")
EOF
