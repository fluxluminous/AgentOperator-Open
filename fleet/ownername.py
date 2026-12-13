"""ownername: the owner's name from settings, for fleet modules that do not import fleet.py.

Same reading as fleet.py _owner_name: FLEET_OWNER_NAME, then fleet/config.json owner_name, then
voice/config/site.json owner_name (the app's own setting); '' when none is set. Product code
never holds a personal name: every line that names the owner takes it from here (or from the
caller), with a neutral fallback when none is set.

Pure reads, never raises.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

_HERE = Path(__file__).resolve().parent
CONFIG = _HERE / "config.json"
SITE = _HERE.parent / "voice" / "config" / "site.json"


def _read(path: Path) -> dict:
    try:
        data = json.loads(path.read_text())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def name() -> str:
    """The owner's name from settings, '' when none is set."""
    v = os.environ.get("FLEET_OWNER_NAME") or _read(CONFIG).get("owner_name")
    if not v:
        v = _read(SITE).get("owner_name")
    return " ".join(str(v or "").split())[:40]


def called(default: str = "the owner") -> str:
    """The owner's name, else `default` (a neutral phrase such as "the owner")."""
    return name() or default
