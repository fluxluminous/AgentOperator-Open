"""agentnames: the name every fleet agent is expected to carry, and whether its live title is it.

The owner, Dec 9, 2026, 3:16 AM: [the owner's words, omitted]

And: [the owner's words, omitted]



Where the expected name lives (one place per Mac, nothing parallel):
- the persona registry entry (~/.agentoperator/fleet/personas.json) carries it as "title".
  The fleet's revive pass on that Mac (every 5 minutes, fleet.py _agent_titles) writes it,
  and the registry entry follows the agent to a new session id (lineage carry-over), to
  another Mac (move) and through an adopt, so the title goes with it;
- it is worked out from, strongest first: the Mac's name map (fleet/config.json "account":
  {"names": {"profit": "CoinBot"}}, keyed by launch name, tmux session or persona, case
  ignored; the only place a person sets it), then the live Claude title when it is one of
  the agent's own names (keeps "CoinBot" for persona "coinbot" launched under its folder's name),
  then the title already recorded, then the launch name (--remote-control / --name in its
  command), the launcher record's name, the fleet's "so-<Name>" tmux session, and last the
  persona's registry name.

verdict() is what the voice bridge's name check does with a live title: "ok" (it is the
expected name, case ignored), "fix" (garbled: the fleet's own nudge, a "(Branch)" copy title,
Claude's automatic name, empty, too long, more than one line: renamed when the pane is idle),
or "differs" (a name a person may have chosen: left alone and reported quietly, never fought).

Pure, stdlib only; loaded by path by the voice bridge (updater.bridge_fleet_paths covers it).
"""

from __future__ import annotations

import importlib.util
import re
import sys
from pathlib import Path

MAX = 60  # the longest name the app's rename accepts (voice/bridge/app/rename.py MAX_TITLE)
_SO = re.compile(r"^so-(.+)$")
# Claude Code's automatic name: the folder (or persona) name, lowercased, "-", 2 to 4 letters or digits
_AUTO = re.compile(r"^(.+)-[a-z0-9]{2,4}$")


def _panesend():
    """fleet/panesend.py beside this file (fleet_typed, branch_title): the fleet's own import
    when it has one, else loaded by path (the bridge loads this module by path too)."""
    here = Path(__file__).resolve().with_name("panesend.py")
    for key in ("panesend", "agentoperator_fleet_panesend", "ao_fleet_panesend"):
        m = sys.modules.get(key)
        if m is not None and Path(getattr(m, "__file__", "") or "").resolve() == here:
            return m
    spec = importlib.util.spec_from_file_location("ao_fleet_panesend", here)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["ao_fleet_panesend"] = mod
    spec.loader.exec_module(mod)
    return mod


def _fold(s) -> str:
    return " ".join(str(s or "").split()).casefold()


def so_name(tmux: str) -> str:
    """The name in a fleet launch's tmux session "so-<Name>", else ""."""
    m = _SO.match(str(tmux or "").strip())
    return m.group(1).strip() if m else ""


def map_hit(names_map: dict | None, *keys) -> str:
    """The name map's value for the first key it holds (case ignored), else ""."""
    m = {_fold(k): str(v).strip() for k, v in (names_map or {}).items() if str(v or "").strip()}
    for k in keys:
        if k and _fold(k) in m:
            return m[_fold(k)]
    return ""


def garbled(title) -> bool:
    """Not a name anyone chose: empty, more than one line, longer than MAX, the fleet's own
    typed text ("[fleet] You have 1 unread ..."), or a copied session's "<first prompt> (Branch)"."""
    t = str(title or "")
    if not t.strip() or "\n" in t.strip() or len(t.strip()) > MAX:
        return True
    ps = _panesend()
    return bool(ps.fleet_typed(t) or ps.branch_title(t))


def auto_name(title, *stems) -> bool:
    """Claude's automatic name for a folder or persona ("agentoperator-2a")."""
    m = _AUTO.fullmatch(str(title or "").strip())
    if not m:
        return False
    norm = lambda s: re.sub(r"[^a-z0-9]", "", str(s or "").lower())  # noqa: E731
    return norm(m.group(1)) in {norm(s) for s in stems if s} - {""}


def candidates(entry: dict | None, launch: str = "", tmux: str = "", record_name: str = "") -> list:
    """The agent's own names, strongest first: launch name, launcher record, so-<Name>, persona."""
    out = []
    for c in (launch, record_name, so_name(tmux), (entry or {}).get("name")):
        c = " ".join(str(c or "").split())
        if c and not garbled(c) and _fold(c) not in {_fold(x) for x in out}:
            out.append(c)
    return out


def resolve(entry: dict | None, launch: str = "", tmux: str = "", record_name: str = "",
            names_map: dict | None = None, live: str = "") -> tuple:
    """(expected name, the rule that gave it) (see the module note); ("", "") when nothing names it."""
    e = entry or {}
    hit = map_hit(names_map, launch, tmux, e.get("name"), record_name, e.get("title"))
    if hit:
        return hit, "name map (fleet/config.json account.names)"
    cands = candidates(e, launch, tmux, record_name)
    title = " ".join(str(e.get("title") or "").split())
    live = " ".join(str(live or "").split())
    if live and not garbled(live) and _fold(live) in {_fold(c) for c in cands + [title] if c}:
        return live, "its Claude title, one of its own names"
    if title and not garbled(title):
        return title, "the name already recorded"
    if not cands:
        return "", ""
    rule = {_fold(so_name(tmux)): "fleet tmux session", _fold(record_name): "launcher record",
            _fold(launch): "launch name"}.get(_fold(cands[0]), "persona name")  # last key wins a tie
    return cands[0], rule


def expected(entry: dict | None, launch: str = "", tmux: str = "", record_name: str = "",
             names_map: dict | None = None, live: str = "") -> str:
    """The name this agent should carry (see the module note), or "" when nothing names it."""
    return resolve(entry, launch, tmux, record_name, names_map, live)[0]


def verdict(title, source: str | None, want: str, folder: str = "", persona: str = "", own=()) -> str:
    """"ok" | "fix" | "differs" | "unknown" (no expected name) for a live Claude title. own: the
    agent's other names (candidates); a title that is one of them is safe to correct too."""
    if not want:
        return "unknown"
    if _fold(title) == _fold(want):
        return "ok"
    if garbled(title) or source == "derived" or auto_name(title, folder, persona, want):
        return "fix"
    if _fold(title) in {_fold(o) for o in own if o}:
        return "fix"
    return "differs"
