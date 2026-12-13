"""Names for dictation: the fleet's names list, for the phone's transcriber (Dec 8, 2026).

The owner, Dec 8: [the owner's words, omitted]
. The fleet keeps the list
(fleet/namebook.py, ~/.agentoperator/fleet/names.json on this Mac); the page fetches it now and
then and adds it after the words it already gives the phone's transcriber (the wake targets and
its usual words come first and are never displaced; the transcriber keeps the first 100).

  GET /api/dictation-names   {"ok", "names": [written forms, best first], "count"}

Every agent's name, expected name and nickname from the live roster is always in it, first
(Dec 12, dictionary.py), whether or not the list has it. Order: agents first, then the other names newest first (namebook.dictation), at most 100.
Readable by any app client, like the settings (a scoped client is not let through). The names
are never logged here, only the count.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from . import attention

log = logging.getLogger("fleetvoice.dictnames")
router = APIRouter()


def names(agents=()) -> list:
    """The list for the transcriber, best first ([] with no list or one that cannot be read).
    agents: the roster's agent names (dictionary.agent_names), always in it and first (Dec 12)."""
    d = attention._json(attention.fleet_dir() / "names.json")
    ents = d.get("entries") if isinstance(d.get("entries"), dict) else {}
    try:
        nb = attention._load("namebook")
        rows = [{"name": a, "kind": "agent", "updated_at": float("inf")} for a in agents]
        return nb.dictation(rows + [e for e in ents.values() if isinstance(e, dict)])
    except Exception:  # noqa: BLE001  a list in an odd shape: nothing extra for the transcriber
        log.exception("dictation names: list unreadable")
        return []


@router.get("/api/dictation-names")
async def get_dictation_names(request: Request):
    from . import dictionary

    out = names(await dictionary.roster_agents(request))
    return JSONResponse({"ok": True, "names": out, "count": len(out)},
                        headers={"Cache-Control": "no-store"})
