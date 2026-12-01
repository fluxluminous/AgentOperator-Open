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


def path(key: str, default: Path) -> Path:
    """A path setting from site.json (with ~ expanded), else default."""
    v = SITE.get(key)
    return Path(os.path.expanduser(str(v))) if v else default
