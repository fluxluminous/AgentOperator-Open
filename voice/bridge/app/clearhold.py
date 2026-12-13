"""An approved self clear that is still waiting, on its agent's row (2026-12-09).

The owner, Dec 9, about 6:17 AM: [the owner's words, omitted]



The fleet (fleet.py _self_clear_try) keeps each open request in that Mac's
~/.agentoperator/fleet/self-clear.json; an approved one that waits carries a "hold": what it
waits for in plain words, each ticked off as it ends ("done"), "since" (his yes), "gives_up"
(the cap) and "updated". This copies that onto the agent's roster row as "clearing":
{"items": [{"what", "done"}], "since", "gives_up", "updated"} in epoch ms on this Mac's clock
(another Mac's times corrected by the probe's clock skew). The page words it (clearhold.js).
Pure apart from load(); never raises into the roster.
"""

from __future__ import annotations

import json
from pathlib import Path

ITEMS_MAX = 8


def load(path: Path) -> dict:
    """This Mac's self-clear.json, or {} when absent or unreadable."""
    try:
        d = json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return {}
    return d if isinstance(d, dict) else {}


def parse(text: str) -> dict:
    """The probe's @@SELFCLEAR section (another Mac's self-clear.json), or {}."""
    try:
        d = json.loads(text or "{}")
    except ValueError:
        return {}
    return d if isinstance(d, dict) else {}


def _ms(t, skew: float):
    try:
        return int((float(t) + skew) * 1000) if t else None
    except (TypeError, ValueError):
        return None


def view(req: dict, skew: float = 0.0) -> dict | None:
    """The row's "clearing" for one open request, or None (not approved yet, or not ours)."""
    if not isinstance(req, dict) or req.get("state") != "approved":
        return None
    hold = req.get("hold") if isinstance(req.get("hold"), dict) else {}
    items = [{"what": str(x.get("what") or "")[:160], "done": bool(x.get("done"))}
             for x in (hold.get("items") or []) if isinstance(x, dict) and x.get("what")]
    return {"items": items[:ITEMS_MAX], "since": _ms(hold.get("since") or req.get("approved"), skew),
            "gives_up": _ms(hold.get("gives_up"), skew), "updated": _ms(hold.get("updated"), skew)}


def annotate(rows: list[dict], docs: dict) -> None:
    """docs: {machine: (self-clear.json dict, skew seconds)}. Sets or removes row["clearing"]."""
    want = {}
    for machine, (doc, skew) in (docs or {}).items():
        for req in (doc or {}).values():
            v = view(req, skew or 0.0)
            if v and req.get("sid"):
                want[(machine, req["sid"])] = v
    for r in rows:
        v = want.get((r.get("machine"), r.get("session_id")))
        if v:
            r["clearing"] = v
        else:
            r.pop("clearing", None)
