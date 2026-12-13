"""clearstart: one start message after every clear our tools make (fleet F-082).

The owner, 2026-12-06, 6:10 PM: [the owner's words, omitted]




How it works (the wiring lives in fleet.py, "clear start"):
1. Every tool that types /clear first leaves a MARK on the session's own Mac (who asked,
   which path, the session id, its pane, its persona): the fleet's self clear
   (`_self_clear_try`) in-process, the voice app's Clear (the bridge's control action) with
   `fleet.py clear-start mark`. A clear that is refused before typing, or typed but not
   taken, takes its mark back (`unmark`, logged with why); a mark nobody used expires.
2. The new session's SessionStart hook (source "clear") is the confirmation that the clear
   happened. A fresh mark that matches it (old id, pane, or persona) is used up once, and
   the session gets ONE fleet inbox message (TEXT) delivered the way every fleet message is:
   the safe automatic wake, which types only into an idle pane with an empty input box and
   never over unsent text or a menu, retried by a detached deliverer until the message is
   read, for at most DELIVER_TIMEOUT_S; then the failure is logged and the operator told.
3. A clear no tool marked (the owner's own /clear in a terminal) is logged and left to the old
   handoff kick (PENDING with Start: NOW only), as before.

Pure: no I/O here. The setting: fleet/config.json {"clear": {"start_message": false}} turns
the start message off (default on); the old handoff kick then runs for every clear.
"""

from __future__ import annotations

# The owner, 2026-12-07 (F-085): [the owner's words, omitted]
#
# Until then
# this text ended in "reply [quiet] and stop", and agents answered every case with [quiet] (the
# rule for fleet turns), so he heard nothing. The announcement is marked for him ([news] or
# [needs you]), which the voice app shows and speaks even on a turn he did not start.
# {owner} is the owner's name from settings ("the owner" when none is set). WAIT_FOR_OWNER is the
# HANDOFF.md protocol token (handoff.py), not a name: it stays as it is.
_TEXT_TEMPLATE = (
    "[fleet] Your session was just cleared. This message is from the fleet, not from "
    "{owner}. Read HANDOFF.md in your folder now, then announce yourself to {owner} before "
    "any other work: your first text this turn is one or two short sentences, first line "
    "[news] ([needs you] when it waits on him), never [quiet]; this turn is the exception "
    "to the quiet rule for fleet messages. Say who you are and: Status PENDING with "
    "Start: NOW, what you will do next (mark it TAKEN, announce, then do its Next action); "
    "Start: WAIT_FOR_OWNER, what is waiting on him; Status NONE or no HANDOFF.md, that "
    "you are back and nothing is pending, then stop.")


def text(owner: str | None = None) -> str:
    """The start message, naming the owner (from settings when owner is None)."""
    import ownername
    name = ownername.name() if owner is None else " ".join(str(owner or "").split())
    return _TEXT_TEMPLATE.replace("{owner}", name or "the owner")


TEXT = text()

DRIVEN = "clear-start"         # the inbox row's driven value, and the free wake's origin
MARK_TTL_S = 120.0             # a mark must meet its SessionStart within this
DELIVER_TIMEOUT_S = 15 * 60    # the deliverer gives up (and tells the operator) after this
RETRY_S = (2, 3, 5, 5, 10, 10, 15, 30, 30, 60)  # deliverer's waits, then every 60 s
SENT_KEEP = 200                # sent records kept (newest), the once-per-clear guard


def running_note(items, now: float) -> str:
    """The factual list the start message carries when background work of the old conversation
    still runs (2026-12-07: a clear goes ahead past servers, and the fresh session must know
    they run, without depending on the old agent remembering). '' when nothing runs."""
    items = [x for x in items or [] if isinstance(x, dict)]
    if not items:
        return ""
    import bgwork
    lines = [f"{i}) {bgwork.describe(x, now)}" for i, x in enumerate(items[:bgwork.NOTE_MAX], 1)]
    return ("\n\nStill running from before the clear (the fleet saw these under your claude "
            "process; a clear does not stop them): " + "; ".join(lines) + ".")


def enabled(cfg: dict) -> bool:
    """fleet/config.json "clear": {"start_message": false} turns it off; default on."""
    c = (cfg or {}).get("clear") if isinstance(cfg, dict) else None
    return not (isinstance(c, dict) and c.get("start_message") is False)


def expired(mark: dict, now: float, ttl: float = MARK_TTL_S) -> bool:
    try:
        return now - float(mark.get("ts") or 0) > ttl
    except (TypeError, ValueError):
        return True


def match(marks: dict, facts: dict, now: float, same_dir=None) -> str:
    """The id of the fresh mark this SessionStart answers, or "". facts: {"preds": old ids the
    new session replaced, "pane", "cwd", "name": its persona name or ""}. Strongest first: the
    old session id, then the pane (in the same folder when both are known), then the persona.
    When several marks match, the newest of the strongest kind wins."""
    same_dir = same_dir or (lambda a, b: (a or "").rstrip("/") == (b or "").rstrip("/"))
    live = {k: m for k, m in (marks or {}).items() if isinstance(m, dict) and not expired(m, now)}
    preds = set(facts.get("preds") or [])

    def by(pred):
        hits = [k for k, m in live.items() if pred(m)]
        return max(hits, key=lambda k: float(live[k].get("ts") or 0)) if hits else ""
    return (by(lambda m: m.get("sid") and m["sid"] in preds)
            or by(lambda m: m.get("pane") and m["pane"] == facts.get("pane")
                  and (not m.get("cwd") or not facts.get("cwd") or same_dir(m["cwd"], facts["cwd"])))
            or by(lambda m: m.get("name") and facts.get("name")
                  and str(m["name"]).casefold() == str(facts["name"]).casefold()))


def next_wait(i: int) -> float:
    return RETRY_S[min(i, len(RETRY_S) - 1)]


def operator_note(name: str, machine: str, why: str, minutes: int) -> str:
    return (f"[clear start] {name} on {machine} was cleared, but its start message (read "
            f"HANDOFF.md and follow it) was not read within {minutes} minutes: {why}. It stays "
            f"in its fleet inbox and arrives with its next prompt; wake it if it should start now.")
