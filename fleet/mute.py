"""Muted sessions (F-178, the owner, Dec 17, 2026): one switch per session that stops it reaching out.


The flag lives on the session's persona record ("muted": true, fleet personas.json on its own
Mac), so the bridge serves it with the Sessions list to every device he uses. A muted session is
never spoken unprompted, never in his line, never pulls him over, shows no bubble and adds
nothing to the needing-you count; its row stays, dimmed, and still says quietly that it has
something. He can always open it and talk to it.

Where its needs go:
  - a member of a project (its record links a project, "project"): the ask goes to its project
    leader as a fleet message in the fixed frame below; the member is told its leader has it.
  - no project: the ask is kept on the ledger, marked muted, shown quietly on its row only.
  - a hard block (blocked_on_owner) is never hidden: with no leader it surfaces at once, and
    held for a leader it surfaces when the leader has not picked it up within
    fleet/config.json "mute": {"leader_pickup_min": 30}.

Pure functions; fleet.py does the reading, writing and sending.
"""

from __future__ import annotations

import re

DEFAULTS = {"leader_pickup_min": 30.0}


def _owner_default() -> str:
    """The owner's name from settings (ownername.py: FLEET_OWNER_NAME, fleet/config.json or
    voice/config/site.json owner_name), else "the owner". Callers pass the owner anyway."""
    try:
        import os
        import sys
        here = os.path.dirname(os.path.abspath(__file__))
        if here not in sys.path:
            sys.path.insert(0, here)
        import ownername
        return ownername.called("the owner")
    except Exception:  # noqa: BLE001
        return "the owner"


OWNER = _owner_default()


def cfg(raw) -> dict:
    """fleet/config.json "mute" over DEFAULTS (a bad value keeps the default)."""
    out = dict(DEFAULTS)
    if isinstance(raw, dict):
        try:
            v = float(raw.get("leader_pickup_min", out["leader_pickup_min"]))
            if 1 <= v <= 24 * 60:
                out["leader_pickup_min"] = v
        except (TypeError, ValueError):
            pass
    return out


def on_word(v) -> bool | None:
    """True / False from the spoken or typed forms ("on", "mute", "true", "off", "unmute",
    "false"); None when it is neither."""
    if isinstance(v, bool):
        return v
    w = re.sub(r"[^a-z]", "", str(v or "").lower())
    if w in ("on", "mute", "muted", "true", "yes", "1"):
        return True
    if w in ("off", "unmute", "unmuted", "false", "no", "0"):
        return False
    return None


def is_muted(entry) -> bool:
    return isinstance(entry, dict) and entry.get("muted") is True


def leader_of(entry) -> str:
    """The project leader a muted member reports to: the project its record links ("project",
    set with fleet.py kind <agent> codebase --project <name>), or '' (a project agent itself, or
    a session with no project)."""
    if not isinstance(entry, dict) or entry.get("kind") == "project":
        return ""
    p = entry.get("project")
    return p.strip() if isinstance(p, str) and p.strip() else ""


def _one(s, n: int) -> str:
    s = re.sub(r"\s+", " ", str(s or "")).strip()
    return s if len(s) <= n else s[: n - 1].rstrip() + "..."


def checked_text(checked) -> str:
    if isinstance(checked, (list, tuple)):
        checked = "; ".join(str(x) for x in checked if str(x).strip())
    return _one(checked, 400)


def leader_frame(member: str, question: str, checked="", hard: bool = False,
                 what_unblocks: str = "", owner: str = OWNER) -> str:
    """The fixed frame a muted member's need reaches its project leader in."""
    q = _one(question, 400)
    c = checked_text(checked)
    body = q + (f" (checked: {c})" if c else "") + \
        (f" What unblocks it: {_one(what_unblocks, 200)}." if what_unblocks else "")
    head = f"{member} is muted and needs {owner or OWNER}"
    if hard:
        head += " (a hard block: its work is stopped)"
    return (f"{head}: {body}. Bring it to him yourself in your own words when it matters, or "
            f"answer it if you can.")


def member_note(leader: str, hard: bool = False, pickup_min: float = 30, owner: str = OWNER) -> str:
    """What the muted member is told after its need went to its leader."""
    owner = owner or OWNER
    s = (f"You are muted, so this went to your project leader {leader}, who has it. Its answer "
         f"or {owner}'s words come back to you as a fleet message; the ask stays on your record. "
         "Carry on with other work meanwhile.")
    if hard:
        s += (f" If {leader} has not picked it up within {pickup_min:g} minutes, the block "
              f"reaches {owner} directly.")
    return s


def quiet_note(owner: str = OWNER) -> str:
    """What a muted session with no project is told."""
    owner = owner or OWNER
    return (f"You are muted and have no project leader, so this is kept on your record and shown "
            f"quietly on your row; {owner} sees it when he opens you. Nothing is announced. Carry "
            "on with other work meanwhile.")


def picked_up(inbox_rows, leader: str, since: float) -> bool:
    """The leader has picked a held block up: a fleet message from it to the member since the
    block went to it (inbox rows: the member's inbox file, each with a sender name)."""
    want = re.sub(r"[^a-z0-9]", "", str(leader or "").lower())
    if not want:
        return False
    for r in inbox_rows or []:
        if not isinstance(r, dict):
            continue
        try:
            ts = float(r.get("ts") or 0)
        except (TypeError, ValueError):
            continue
        names = [r.get("sender"), r.get("from"), r.get("sender_name"), r.get("persona")]
        if ts >= since and any(re.sub(r"[^a-z0-9]", "", str(n or "").lower()) == want
                               for n in names if n):
            return True
    return False


def escalate_due(rec: dict, now: float, c: dict) -> bool:
    """A block held for a leader that the leader has not picked up in time."""
    if not isinstance(rec, dict) or not rec.get("held_for") or rec.get("picked_up"):
        return False
    try:
        at = float(rec.get("routed_at") or 0)
    except (TypeError, ValueError):
        return False
    return bool(at) and now - at >= float(c["leader_pickup_min"]) * 60


# The fleet-standard block for the roll-out tool (as projects.block: written, NOT rolled out here;
# the roll-out waits on his yes). OWNER is filled from settings.
STANDARD_HEADING = "Muted sessions and project leaders (fleet standard)"
_BLOCK_TEMPLATE = """## Muted sessions and project leaders (fleet standard)

OWNER can mute any session (the app's session menu, or set_session_muted when he asks by voice).
A muted session never reaches out to him on its own.

- **If you are muted and belong to a project:** ask_owner, blocked_on_owner and a `[needs you]`
  reply go to your project leader, not to him; the tool result says so. Wait for the leader's
  answer or his words by fleet message and carry on with other work. A hard block still reaches
  him if the leader does not pick it up in time.
- **If you are muted with no project:** your ask is kept on your record and shown quietly on your
  row; he sees it when he opens you.
- **If you lead a project:** a message "<member> is muted and needs OWNER: ..." is yours to carry.
  Answer it yourself when you can, and reply to the member by fleet message so it knows you have
  it (that reply is also how the fleet knows you picked up a hard block). When it needs him, bring
  it to him in your own voice, with what matters and what you propose, as your own ask. Never just
  relay a member's words word for word.
- When he talks to a muted session directly, it answers normally.
"""


def block(owner: str = "") -> str:
    """The fleet-standard block, naming the owner ("the owner" when none is set)."""
    name = " ".join(str(owner or "").split())
    return _BLOCK_TEMPLATE.replace("OWNER", name or "the owner")
