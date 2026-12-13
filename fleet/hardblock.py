"""hardblock: an agent marks a HARD BLOCK, its work stopped until the owner acts.

Why this exists (2026-12-02, the owner, after an agent sat over an hour blocked on a Wi-Fi
step only he could do): "Stuff like that, that literally stops agents from being able to
accomplish their task is something that is worthy of flagging your attention or being able
to Trigger a system notification."

Distinct from an ordinary waiting question (waiting_on_owner, set by a turn-end reply that
asks him something): a hard block is declared by the agent itself, reaches the owner at once
through the break-through alert (priority 3) and repeats while it stays open.

Flow (fleet.py glue, this file holds the pure decisions):
  1. blocked_on_owner(ask, what_unblocks) (MCP, or `fleet.py blocked`): the caller is the
     fleet-verified session itself. One open block per session, kept in
     ~/.agentoperator/fleet/hard-blocks.json on the session's own Mac. The first call
     alerts the owner (priority 3) and tells the operator (inbox, priority 3). A second
     call replaces the ask and alerts again only when the last alert is MIN_GAP old.
  2. The dashboard's 60 s heartbeat (nag_loop) repeats the alert: first_repeat_min after
     the last alert, then every repeat_min (fleet/config.json "hard_block"). Repeats are
     held in quiet hours unless quiet_repeats is true. No new timer or launch agent.
  3. Cleared when the owner himself next prompts that session (the same last_human_ts
     signal that clears waiting_on_owner), when the session ends, or when the agent calls
     unblocked(). Clearing stops the repeats.

Pure: no I/O here.
"""

from __future__ import annotations

ASK_MAX = 300            # one standalone sentence; longer is refused
UNBLOCKS_MAX = 200
DEFAULTS = {"repeat": True, "first_repeat_min": 20.0, "repeat_min": 60.0,
            "min_gap_min": 5.0, "quiet_repeats": False}


def _one_line(text) -> str:
    return " ".join(str(text or "").split())


def clean_ask(ask, what_unblocks="") -> tuple:
    """(ask, what_unblocks, error). The ask must be one non-empty line of at most ASK_MAX
    characters (whitespace folded); what_unblocks is optional, at most UNBLOCKS_MAX."""
    a, w = _one_line(ask), _one_line(what_unblocks)
    if not a:
        return "", "", ("ask is empty: give one standalone sentence the owner can act on "
                        "by voice or at a screen")
    if len(a) > ASK_MAX:
        return "", "", (f"ask is {len(a)} characters; keep it to one sentence of at most "
                        f"{ASK_MAX} (put detail in your reply or notes)")
    if len(w) > UNBLOCKS_MAX:
        return "", "", (f"what_unblocks is {len(w)} characters; keep it under {UNBLOCKS_MAX}")
    return a, w, ""


def cfg(raw) -> dict:
    """fleet/config.json "hard_block" over DEFAULTS; garbage keeps the default."""
    raw = raw if isinstance(raw, dict) else {}
    out = dict(DEFAULTS)
    for k, d in DEFAULTS.items():
        v = raw.get(k, d)
        if isinstance(d, bool):
            out[k] = v if isinstance(v, bool) else d
        else:
            try:
                out[k] = float(v) if float(v) > 0 else d
            except (TypeError, ValueError):
                out[k] = d
    return out


def upsert(old, ask: str, what_unblocks: str, name: str, now: float, c: dict) -> tuple:
    """(record, alert_now). A new block alerts at once. A replaced ask keeps since and the
    alert count, and alerts again only when the last alert is min_gap_min old."""
    if isinstance(old, dict) and old.get("since"):
        rec = dict(old, ask=ask, what_unblocks=what_unblocks, name=name or old.get("name"),
                   updated=now)
        alert = now - float(old.get("last_alert") or 0) >= c["min_gap_min"] * 60
        return rec, alert
    return ({"ask": ask, "what_unblocks": what_unblocks, "name": name, "since": now,
             "alerts": 0, "last_alert": 0.0}, True)


def next_due(rec: dict, c: dict) -> float:
    """When the next repeat is due: first_repeat_min after the first alert, then every
    repeat_min after the last one. A record never alerted is due at once."""
    n, last = int(rec.get("alerts") or 0), float(rec.get("last_alert") or 0)
    if n <= 0 or not last:
        return 0.0
    return last + (c["first_repeat_min"] if n == 1 else c["repeat_min"]) * 60


def cleared_by(rec: dict, info: dict) -> str:
    """Why an open block is over, from the session's hook record, or "": "owner" when the
    owner prompted it after the block began (last_human_ts, the same signal that clears
    waiting_on_owner), "ended" when the session ended after it began."""
    since = float(rec.get("since") or 0)
    info = info or {}
    if float(info.get("last_human_ts") or 0) > since:
        return "owner"
    if info.get("last_event") == "SessionEnd" and float(info.get("last_event_ts") or 0) > since:
        return "ended"
    return ""


def alert_text(name: str, ask: str, what_unblocks: str = "", since_text: str = "",
               repeat: bool = False) -> str:
    """'<name> is blocked: <ask>' plus what unblocks it, and on a repeat since when."""
    t = f"{name} is blocked: {ask.rstrip()}"
    if what_unblocks:
        t = t.rstrip(".") + f". Unblocks when: {what_unblocks}"
    if repeat and since_text:
        t = t.rstrip(".") + f". Blocked since {since_text}."
    return t


def operator_text(name: str, machine: str, ask: str, what_unblocks: str = "") -> str:
    """The operator's inbox line: plain facts it can chase."""
    t = (f"[hard block] {name} on {machine} is blocked until the owner acts: {ask}")
    if what_unblocks:
        t += f" (unblocks when: {what_unblocks})"
    return t + (" The owner was alerted at priority 3 and is re-alerted while it stays "
                "open. It clears when he next prompts that session or it calls unblocked().")
