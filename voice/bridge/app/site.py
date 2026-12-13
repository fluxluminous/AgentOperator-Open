"""Per-install settings shared by the bridge and the build scripts: voice/config/site.json.

The file is gitignored; voice/config/site.example.json shows every key. Missing keys
fall back to neutral defaults, so a fresh checkout runs without it. FLEETVOICE_SITE
(legacy prefix) points at another file.
"""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path

log = logging.getLogger("fleetvoice.site")

VOICE_DIR = Path(__file__).resolve().parents[2]  # .../voice
SITE_FILE = Path(os.environ.get("FLEETVOICE_SITE") or VOICE_DIR / "config" / "site.json")


def load() -> dict:
    try:
        d = json.loads(SITE_FILE.read_text())
        return d if isinstance(d, dict) else {}
    except FileNotFoundError:
        return {}
    except (OSError, json.JSONDecodeError) as e:
        log.warning("ignoring bad %s: %s", SITE_FILE, e)
        return {}


SITE = load()


NEUTRAL_OWNER = "the owner"


def owner_name(fallback: str = NEUTRAL_OWNER) -> str:
    """This install's owner by name (site.json owner_name), else `fallback`. Read at call time, so
    code never holds a personal name: every default that names him comes from here."""
    return str(SITE.get("owner_name") or "").strip()[:40] or fallback


def stock_operator() -> bool:
    """True on a stock install: neither the owner overlay ~/.agentoperator/owner/OPERATOR.md nor
    this checkout's docs/OPERATOR.md exists (the bridge's twin of fleet.py _stock_operator). Texts
    that differ between the stock product and an owner's own fleet pick by this, read at call time."""
    return not any(p.exists() for p in (Path.home() / ".agentoperator" / "owner" / "OPERATOR.md",
                                         VOICE_DIR.parent / "docs" / "OPERATOR.md"))


def path(key: str, default: Path) -> Path:
    """A path setting from site.json (with ~ expanded), else default."""
    v = SITE.get(key)
    return Path(os.path.expanduser(str(v))) if v else default
