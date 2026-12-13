"""Errands runs, the fleet side (L-254, Dec 12, 2026): the tools an agent calls when he tells it he is
heading out, and the note the to-do agent gets when a run starts or ends.

The owner, Dec 10, 2026: [the owner's words, omitted]
And: [the owner's words, omitted]
[the owner's words, omitted]

The run lives on the voice bridge (voice/bridge/app/errands.py, GET/POST /api/errands). While it is on,
loops tagged `Context: errands` fit where he is (bridge herenow.py) and reach his round. The bridge itself
tells the to-do agent (fleet/config.json "todo_agent") on every start and end (`fleet.py errands-note`),
however the run started or ended (his voice command, a tool here, his phone arriving at the shop or home,
the 6-hour cap). Registered by fleet.py build_mcp(), like liveround.py.
"""

from __future__ import annotations

import json
import time
from typing import Callable

HOW_WORDS = {"voice": "by his voice command", "tool": "by an agent he told", "button": "from the app",
             "request": "on request"}


def _j(o) -> str:
    return json.dumps(o, separators=(",", ":"))


def _clock(ts) -> str:
    try:
        t = float(ts)
    except (TypeError, ValueError):
        return ""
    return time.strftime("%-I:%M %p", time.localtime(t)) if t > 0 else ""


def _span(a, b) -> str:
    try:
        m = max(0, int((float(b) - float(a)) // 60))
    except (TypeError, ValueError):
        return ""
    return f"{m // 60} h {m % 60} min" if m >= 60 else f"{m} min"


def end_words(why: str) -> str:
    """The end's reason as the note says it."""
    w = str(why or "")
    if w.startswith("arrived at "):
        return f"his phone arrived at the {w[len('arrived at '):]}"
    if w == "cap":
        return "it ran its 6 hours"
    if w.startswith("ended by "):
        return {"voice": "he ended it by voice", "tool": "an agent he told ended it",
                "button": "he ended it in the app"}.get(w[len("ended by "):], "it was ended")
    return w or "it was ended"


def note_text(event: str, owner: str, by: str = "", how: str = "", started=None, why: str = "", at=None) -> str:
    """The one fleet message to the to-do agent (an instruction to the agent, never shown to him)."""
    if event == "start":
        who = f" ({HOW_WORDS.get(how, 'on request')}{', ' + by if by and how == 'tool' else ''})"
        return (f"[errands run started] {owner} is out on errands now, since {_clock(started) or 'just now'}{who}. "
                f"Where he is: out running errands; his loops with Context: errands now reach his round. Read "
                f"him the run in your own words: his errands grouped by stop (each loop's Where line), one stop "
                f"at a time, and tick them off as he says. Add any errand another agent handed you. The run ends "
                f"when he says so, when his phone arrives at the shop or home, or after 6 hours. Reply [quiet] "
                f"unless you are speaking to him.")
    span = _span(started, at)
    return (f"[errands run ended] {owner}'s errands run ended at {_clock(at) or 'just now'} ({end_words(why)})"
            f"{', after ' + span if span else ''}. Do the wrap-up: close or update the errands loops he did, keep "
            f"the rest for the next run, and tell him in one or two sentences only what needs him. Reply [quiet] "
            f"if nothing does.")


def register(mcp, http, caller: Callable[[str], dict]):
    """http(method, path, body, timeout): the bridge call (fleet.py _ble). caller(sender): who is calling."""

    def who(sender: str) -> str:
        me = caller(sender) or {}
        return str(me.get("name") or me.get("claimed") or sender or "an agent")[:80]

    def view(out) -> dict:
        if not isinstance(out, dict):
            return {"ok": False, "code": "bad_answer", "message": "The voice bridge gave no answer."}
        if out.get("code") in ("http_404", "http_405"):
            return {"ok": False, "code": "bridge_needs_update",
                    "message": "The voice bridge does not know errands runs yet (it needs a restart)."}
        return out

    @mcp.tool()
    def errands_start(sender: str = "") -> str:
        """Start the owner's errands run when he tells you he is heading out to do errands (his own words, not
        your guess). While it is on, loops tagged `Context: errands` reach his Lightning round, and the
        to-do agent is told to read him the run. It ends by errands_end, when his phone arrives at the
        shop or home, or after 6 hours. A run already on is kept."""
        out = view(http("POST", "/api/errands", {"on": True, "by": who(sender), "how": "tool"}, 15))
        if out.get("ok") is not False:
            out["say"] = ("Errands run on. The to-do agent was told (if that is you, read him the run now). Tell "
                          "him in one short sentence.") if out.get("changed") else "An errands run was already on."
        return _j(out)

    @mcp.tool()
    def errands_end(sender: str = "") -> str:
        """End the owner's errands run when he tells you he is done (back at the shop or home ends it by
        itself). The to-do agent is told, for the wrap-up."""
        out = view(http("POST", "/api/errands", {"on": False, "by": who(sender), "how": "tool"}, 15))
        if out.get("ok") is not False:
            out["say"] = "Errands run ended." if out.get("changed") else "No errands run was on."
        return _j(out)

    @mcp.tool()
    def errands_status(sender: str = "") -> str:
        """Whether the owner is on an errands run now: on, since (started), who started it and how, and when it
        ends at the latest (ends_at); or the last run's end and why."""
        return _j(view(http("GET", "/api/errands", None, 15)))
