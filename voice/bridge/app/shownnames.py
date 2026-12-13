"""shownnames: the bridge's door to fleet/displaynames.py, the one map from any name an agent has
had to the name the owner sees (Dec 12, 2026, his words: [the owner's words, omitted]
).

The table is built from the same records the fleet uses: this Mac's persona registry, the other
Macs' registries (the roster probe's remote_cache) and the fleet's last view of them
(shown-names-seen.json), the Mac's name map (fleet/config.json account.names) and the system
agent's earlier names (displaynames.KNOWN_RENAMES). Rebuilt at most every TTL_S.

At the output boundary (what is shown or spoken to him):
- display(ref): any identifier (persona name, session id, former name) to the current name;
- shown(text, where, sid): recorded former names replaced as whole words, with the module's
  exclusions (code, links, paths, quotes, rename talk); each replacement is logged as
  "name-shown" (where, sid, from, to), never the rest of the text.

Hooked at: replies as their marker is stripped (relay.Follower, transcript history), phone
alerts (phonealerts.judge), approval cards (approvals.register), loops for the page (loopfeed).
Routing never goes through here: old names still address the agent.
"""

from __future__ import annotations

import json
import logging
import time
from pathlib import Path

from . import attention

log = logging.getLogger("bridge.shownnames")

TTL_S = 30.0
_STATE: dict = {"at": 0.0, "table": None, "mgr": None}


def bind(mgr) -> None:
    """The session manager whose personas_path and remote_cache feed the table."""
    _STATE["mgr"] = mgr
    _STATE["at"] = 0.0


def _mod():
    return attention._load("displaynames")


def _entries() -> list:
    mgr = _STATE.get("mgr")
    out = []
    path = getattr(mgr, "personas_path", None)
    if path is None:
        from .relay import PERSONAS
        path = PERSONAS
    regs = [attention._json(Path(path))]
    for d in (getattr(mgr, "remote_cache", None) or {}).values():
        if isinstance(d, dict) and isinstance(d.get("registry"), dict):
            regs.append(d["registry"])
    for reg in regs:
        out += [dict(e, session_id=sid) for sid, e in reg.items() if isinstance(e, dict)]
    seen = attention._json(attention.fleet_dir() / "shown-names-seen.json").get("agents") or []
    out += [e for e in seen if isinstance(e, dict)]
    return out


def _names_map() -> dict:
    """This Mac's name map (fleet/config.json account.names {old: new})."""
    names = ((attention._config().get("account") or {}).get("names")) or {}
    return names if isinstance(names, dict) else {}


def table(fresh: bool = False) -> dict:
    now = time.monotonic()
    if not fresh and _STATE["table"] is not None and now - _STATE["at"] < TTL_S:
        return _STATE["table"]
    D = _mod()
    t = D.build(_entries(), _names_map(), D.KNOWN_RENAMES)
    _STATE.update(at=now, table=t)
    return t


def display(ref) -> str:
    """The name he sees for any identifier of an agent; ref unchanged when unknown or on error."""
    try:
        return _mod().display(ref, table())
    except Exception as e:  # noqa: BLE001 - a name never breaks what carries it
        log.warning("name-shown-failed: %r", e)
        return str(ref or "")


def shown(text, where: str = "", sid: str = "") -> str:
    """`text` with recorded former names replaced (displaynames.scrub); unchanged on error."""
    if not text or not isinstance(text, str):
        return text
    try:
        out, done = _mod().scrub(text, table())
    except Exception as e:  # noqa: BLE001
        log.warning("name-shown-failed: %r", e)
        return text
    for d in done:
        log.info("name-shown: %s", json.dumps({"where": where, "sid": (sid or "")[:8], **d}))
    return out
