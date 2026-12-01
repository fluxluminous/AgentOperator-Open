#!/usr/bin/env python3
"""Print one value from voice/config/site.json for shell scripts.
  scripts/site-get.py ios.team_id [default]
Lists print one item per line. A missing file or key prints the default (or nothing).
FLEETVOICE_SITE (legacy prefix) points at another file."""
import json
import os
import sys
from pathlib import Path

site = Path(os.environ.get("FLEETVOICE_SITE") or Path(__file__).resolve().parent.parent / "config" / "site.json")
default = sys.argv[2] if len(sys.argv) > 2 else ""
try:
    v = json.loads(site.read_text())
    for k in sys.argv[1].split("."):
        v = v[k]
except (OSError, ValueError, KeyError, TypeError, IndexError):
    v = None
if v is None or v == "":
    print(default)
elif isinstance(v, list):
    print("\n".join(str(x) for x in v))
else:
    print(v)
