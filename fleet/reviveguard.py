"""reviveguard: the guards around starting and resuming Claude sessions (F-159 to F-163).

Why this exists (bluemac, 2026-12-10 to 2026-12-12): bluemac booted with its clock at April 1,
1976. Revive resumed three agents in that window, so their conversation files got 1976 dates,
and Claude Code's cleanup of old conversations (cleanupPeriodDays, default 30 days) deleted
them on Dec 11 at 11:26 AM once the clock was right. Revive then ran `claude --resume` on the
missing conversations every 5 minutes, 880 times over 31 hours, and nobody was told: it only
repeated a line in the roll call. The owner's principle (Dec 12): [the owner's words, omitted]


This file holds the decisions; fleet.py holds the thin glue (files, ssh, alerts):

  1. Clock guard (judge_clock): a Mac whose clock is not plausible starts and resumes nothing.
     Plausible: when another fleet Mac answers, within PEER_SKEW_S of its clock; when none
     answers, not earlier than the local floor (the newest of the repo's last commit, the
     fleet's last recorded event and the running code's file time) minus FLOOR_MARGIN_S.
  2. Revive backoff (record_fail, due): a persona whose revive failed waits BACKOFF_S
     (5, 15, 60 minutes, then every 6 hours) before the next try, never every 5 minutes.
     A persona whose conversation file is gone is "missing": never launched, never retried,
     until the file is back, its persona entry changes, or `fleet.py revive-guard reset`.
  3. Alerts (record_fail returns alert=True once per incident): after ALERT_AFTER consecutive
     failures, at once for a missing conversation or a bad clock. Never repeated; cleared when
     the agent is up again (record_up says whether to send the one "back up" note).
  4. Transcript retention (retention_merge): ~/.claude/settings.json cleanupPeriodDays raised to
     RETENTION_DAYS, every other key kept.

Pure: no I/O here (fleet.py passes the clock, files and answers in).
"""

from __future__ import annotations

import hashlib
import json

FLOOR_MARGIN_S = 3600          # a commit or event up to an hour "ahead" (another Mac's skew) is fine
PEER_SKEW_S = 300              # two fleet Macs more than 5 minutes apart: one clock is wrong
PEER_CACHE_S = 600             # a good peer check is reused for 10 minutes (no ssh every call)
BACKOFF_S = (5 * 60, 15 * 60, 60 * 60)
LONG_BACKOFF_S = 6 * 3600      # after the third failure: every 6 hours
ALERT_AFTER = 2                # consecutive failed revives before he is told
RETENTION_KEY = "cleanupPeriodDays"
# 100 years. The CLI (2.1.346 settings schema): "Number of days to retain chat transcripts before
# automatic cleanup (default: 30). Minimum 1. Use a large value for long retention." No maximum is
# stated; 36500 keeps the date arithmetic far from any limit and covers a file dated 1970.
RETENTION_DAYS = 36500
# The CLI's words when --resume names a conversation it cannot find (read from the installed
# binary, 2.1.346; the CLI was not run). The fleet does not rely on reading them from a pane (the
# pane is gone when claude exits): it checks the conversation file before it launches.
NO_CONVERSATION_TEXT = "No conversation found with session ID:"

MISSING = "missing"
FAILED = "failed"


# ------------------------------------------------------------------------------- clock
def clock_floor(*stamps) -> float:
    """The newest of the given times (None and garbage ignored); 0 when none."""
    good = [float(s) for s in stamps if isinstance(s, (int, float)) and not isinstance(s, bool) and s > 0]
    return max(good) if good else 0.0


def judge_clock(now: float, floor: float, peers: list) -> dict:
    """{"ok", "why", "how"} for this Mac's clock. peers: [(name, their_now_minus_ours or None)].
    A peer that answered and agrees within PEER_SKEW_S settles it as right (even over a floor that
    an earlier wrong-ahead clock pushed up). Peers that answered and all disagree: wrong. No peer
    answered: the local floor decides."""
    answered = [(n, s) for n, s in peers if isinstance(s, (int, float))]
    for n, skew in answered:
        if abs(skew) <= PEER_SKEW_S:
            return {"ok": True, "why": "", "how": f"agrees with {n} ({int(skew)} s apart)"}
    if answered:
        n, skew = min(answered, key=lambda p: abs(p[1]))
        return {"ok": False, "how": f"{n} differs by {int(abs(skew))} s",
                "why": f"this Mac's clock is {_span(abs(skew))} {'behind' if skew > 0 else 'ahead of'} {n}'s"}
    if floor and now < floor - FLOOR_MARGIN_S:
        return {"ok": False, "how": "local floor",
                "why": f"this Mac's clock is {_span(floor - now)} earlier than the fleet's own last records"}
    return {"ok": True, "why": "", "how": "local floor" if floor else "nothing to compare"}


def _span(s: float) -> str:
    s = abs(float(s))
    if s >= 2 * 365 * 86400:
        return f"about {int(s // (365 * 86400))} years"
    if s >= 2 * 86400:
        return f"about {int(s // 86400)} days"
    if s >= 2 * 3600:
        return f"about {int(s // 3600)} hours"
    return f"about {max(1, int(s // 60))} minutes"


# ------------------------------------------------------------------------------- backoff
def fingerprint(entry: dict) -> str:
    """What must change before a missing conversation is tried again: its name and folder."""
    e = entry if isinstance(entry, dict) else {}
    raw = json.dumps([e.get("name"), e.get("cwd"), bool(e.get("external"))], sort_keys=True)
    return hashlib.sha1(raw.encode()).hexdigest()[:12]


def delay_after(fails: int) -> float:
    """Seconds to wait after the fails-th consecutive failure."""
    if fails <= 0:
        return 0.0
    return float(BACKOFF_S[fails - 1]) if fails <= len(BACKOFF_S) else float(LONG_BACKOFF_S)


def due(rec, now: float, fp: str, transcript_there: bool) -> tuple:
    """(may_start, rec_or_None, why). rec_or_None: the record to keep (None: drop it).
    A missing conversation is never due while the file is still gone and the entry unchanged."""
    if not isinstance(rec, dict):
        return (True, None, "") if transcript_there else (False, None, MISSING)
    if rec.get("fp") and rec.get("fp") != fp:  # the persona entry changed: a fresh start
        return (True, None, "") if transcript_there else (False, None, MISSING)
    if not transcript_there:
        return False, rec, MISSING
    if rec.get("state") == MISSING:  # the file is back (a restore): try once now
        rec = {k: v for k, v in rec.items() if k not in ("state", "next_try")}
        rec["fails"] = 0
        return True, rec, ""
    nxt = float(rec.get("next_try") or 0)
    # A clock that went back (next_try far ahead of any backoff): not trusted, tried now.
    if now < nxt and nxt - now <= LONG_BACKOFF_S + 60:
        return False, rec, FAILED
    return True, rec, ""


def record_fail(rec, now: float, name: str, fp: str, missing: bool = False) -> tuple:
    """(rec, alert_now). Counts one consecutive failure (or marks missing) and says whether this
    is the moment to tell him: the ALERT_AFTER-th failure, or the first missing, once."""
    rec = dict(rec) if isinstance(rec, dict) else {}
    rec.setdefault("since", now)
    rec.update(name=name, fp=fp, last_try=now)
    if missing:
        rec["state"] = MISSING
        rec.pop("next_try", None)
    else:
        rec["state"] = FAILED
        rec["fails"] = int(rec.get("fails") or 0) + 1
        rec["next_try"] = now + delay_after(rec["fails"])
    alert = not rec.get("alerted") and (missing or int(rec.get("fails") or 0) >= ALERT_AFTER)
    if alert:
        rec["alerted"] = now
        rec["alerted_for"] = MISSING if missing else FAILED
    return rec, alert


def record_up(rec) -> bool:
    """True when this persona's incident had been told to him (send one "back up" note)."""
    return isinstance(rec, dict) and bool(rec.get("alerted"))


# ------------------------------------------------------------------------------- words
def down_text(name: str, mac: str, since_text: str, why: str) -> str:
    """One plain sentence or two for his phone: who, where, since when, what is needed."""
    if why == MISSING:
        return (f"{name} on {mac} is down since {since_text}: its conversation is gone from that Mac, "
                f"so it cannot pick up where it left off. It needs a fresh start from its handoff notes; "
                f"tell the operator if you want that.")
    return (f"{name} on {mac} is down since {since_text} and did not come back after two tries. "
            f"The fleet keeps trying, less often; nothing is needed from you unless it stays down.")


def clock_text(mac: str, reads: str, why: str) -> str:
    return (f"{mac}'s clock is wrong (it reads {reads}; {why}), so no agent there is started or resumed. "
            f"They start by themselves once the clock is right; if it stays wrong, set the date on {mac}.")


def up_text(name: str, mac: str) -> str:
    return f"{name} on {mac} is back up."


# ------------------------------------------------------------------------------- retention
def retention_merge(settings, days: int = RETENTION_DAYS) -> tuple:
    """(new_settings, changed, before). Raises cleanupPeriodDays to `days` when it is missing,
    not a whole number, or lower; a higher value is kept. Every other key is left as it is.
    settings that are not a dict (a broken file) are not touched: (settings, False, None)."""
    if not isinstance(settings, dict):
        return settings, False, None
    before = settings.get(RETENTION_KEY)
    good = isinstance(before, int) and not isinstance(before, bool) and before >= days
    if good:
        return settings, False, before
    out = dict(settings)
    out[RETENTION_KEY] = int(days)
    return out, True, before
