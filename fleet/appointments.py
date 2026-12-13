"""appointments: the record of sessions the owner scheduled with an agent, and whether he came
(Dec 8, 2026). Pure rules and texts; the store, the signals and the tools are in fleet.py
("Appointments").

The owner, Dec 8, 2026: [the owner's words, omitted]
Asked what helps: [the owner's words, omitted]



Every session he scheduled with an agent is an appointment: each schedule_talk (kind "talk"), each
weekly review (kind "review", with the operator) and each accepted weekly review part (kind
"review-part", with the part's agent). Each ends with one outcome:
  kept       the app's own record shows him with that agent inside the window: a message he sent
             from the app to that agent's session (the voice bridge's delivery ledger) or the
             live handoff to that agent applied (the bridge's live_handoff record). Never an
             agent's word: no tool sets it.
  moved      he changed the time; the new appointment links back (moved_from) and carries the
             count of moves of the same appointment (moves), so it never resets.
  cancelled  taken back (who, and his words when given, with the fleet's grade of them).
  missed     the window passed with no sign of him.
The window is [at - early, at + grace] (grace for a review part is longer: parts run one after
another through the review afternoon; a weekly review lasts until its send window ends).

Store: <fleet dir>/appointments.json on the operator's Mac, {"v": 1, "next": n,
"appts": {AP-n: appointment}, "series": {"weekly-review": {"calendar_event", "set_by", "set_at"}}},
written under appointments.lock. Appointment: id, kind, key (one per key), agent, machine, session,
title, at, at_local, minutes, created, created_by, entry (the clock entry K-..., talks), words (his
words, talks), day and part (reviews), state scheduled|kept|moved|cancelled|missed, outcome {at,
how, ...}, moved_from, moved_to, root (the first of its chain), moves, move {from_local, to_local,
words, at, n} (on the one that was moved), calendar_event.
"""

from __future__ import annotations

import time
from datetime import datetime

FILE = "appointments.json"
KINDS = ("talk", "review", "review-part")
STATES = ("scheduled", "kept", "moved", "cancelled", "missed")
SERIES_REVIEW = "weekly-review"
MOVED_MANY = 3          # moved this many times or more: named in the review
DEFAULTS = {"grace_min": 15, "early_min": 10, "part_grace_min": 240, "talk_minutes": 15,
            "review_minutes": 30, "spoken": "off"}

# Spoken in the weekly review only when "appointments": {"spoken": "on"} (waiting on the owner's
# yes for the wording). Facts only.
SPOKEN_COUNTS = "Sessions with agents this week: {kept} kept, {moved} moved, {missed} missed."
SPOKEN_COUNTS_CANCELLED = ("Sessions with agents this week: {kept} kept, {moved} moved, {missed} "
                           "missed, {cancelled} cancelled.")
SPOKEN_MOVED_ONE = "{title} with {agent} has been moved {n} times."
SPOKEN_MOVED_MANY = "{count} sessions have been moved three or more times."


def _num(v, default, lo, hi):
    try:
        x = float(v)
    except (TypeError, ValueError):
        return default
    return default if x != x else min(hi, max(lo, x))


def cfg(raw) -> dict:
    """fleet/config.json "appointments" (every key optional): {"grace_min": 15, "early_min": 10,
    "part_grace_min": 240, "talk_minutes": 15, "review_minutes": 30, "spoken": "off"}."""
    c = raw if isinstance(raw, dict) else {}
    sp = str(c.get("spoken", DEFAULTS["spoken"])).strip().lower()
    return {"grace_s": _num(c.get("grace_min"), 15, 1, 240) * 60,
            "early_s": _num(c.get("early_min"), 10, 0, 120) * 60,
            "part_grace_s": _num(c.get("part_grace_min"), 240, 1, 720) * 60,
            "talk_minutes": int(_num(c.get("talk_minutes"), 15, 5, 240)),
            "review_minutes": int(_num(c.get("review_minutes"), 30, 5, 240)),
            "spoken": sp in ("on", "true", "yes", "1")}


def local(at: float) -> str:
    return datetime.fromtimestamp(float(at)).astimezone().isoformat(timespec="minutes")


def empty() -> dict:
    return {"v": 1, "next": 1, "appts": {}, "series": {}}


def norm(doc) -> dict:
    d = doc if isinstance(doc, dict) else {}
    if not isinstance(d.get("appts"), dict):
        d["appts"] = {}
    if not isinstance(d.get("series"), dict):
        d["series"] = {}
    d.setdefault("v", 1)
    try:
        d["next"] = max(int(d.get("next") or 1), 1)
    except (TypeError, ValueError):
        d["next"] = 1
    return d


def by_key(doc: dict, key: str):
    return next((a for a in doc["appts"].values() if isinstance(a, dict) and a.get("key") == key), None)


def find(doc: dict, ref: str):
    """An appointment by its id (AP-n) or its clock entry (K-...)."""
    ref = str(ref or "").strip()
    if not ref:
        return None
    a = doc["appts"].get(ref)
    if a:
        return a
    return next((x for x in doc["appts"].values() if isinstance(x, dict) and x.get("entry") == ref), None)


def add(doc: dict, kind: str, key: str, agent: str, at: float, now: float, title: str = "",
        machine: str = "", session: str = "", minutes: int = 15, created_by: str = "",
        **extra) -> tuple:
    """(appointment, created). A key already present returns that one (created False)."""
    if key:
        old = by_key(doc, key)
        if old:
            return old, False
    aid = f"AP-{doc['next']}"
    doc["next"] += 1
    a = {"id": aid, "kind": kind, "key": key, "agent": agent, "machine": machine, "session": session,
         "title": title, "at": float(at), "at_local": local(at), "minutes": int(minutes),
         "created": float(now), "created_by": created_by, "state": "scheduled", "root": aid,
         "moves": 0}
    a.update({k: v for k, v in extra.items() if v not in (None, "")})
    doc["appts"][aid] = a
    return a, True


def move(doc: dict, old: dict, at: float, now: float, words: str = "", grade: str = "",
         by: str = "", **fields) -> dict:
    """Close old as moved and open its successor at the new time, linked both ways; the move
    count follows the appointment (the successor's moves is old's plus one)."""
    n = int(old.get("moves") or 0) + 1
    new, _ = add(doc, old["kind"], fields.pop("key", ""), old["agent"], at, now,
                 fields.pop("title", old.get("title") or ""), old.get("machine") or "",
                 fields.pop("session", old.get("session") or ""),
                 int(fields.pop("minutes", 0) or old.get("minutes") or 15),
                 by or old.get("created_by") or "", **fields)
    new.update(moved_from=old["id"], root=old.get("root") or old["id"], moves=n)
    for k in ("calendar_event", "part", "series"):
        if old.get(k) and not new.get(k):
            new[k] = old[k]
    old.update(state="moved", moved_to=new["id"],
               move={"from_local": old.get("at_local"), "to_local": new["at_local"],
                     "words": str(words or "")[:600], "grade": grade, "at": float(now), "n": n,
                     "by": by},
               outcome={"at": float(now), "how": "moved"})
    return new


def cancel(a: dict, now: float, by: str, words: str = "", grade: str = "", why: str = "") -> None:
    a.update(state="cancelled", outcome={"at": float(now), "how": "cancelled", "by": by,
                                         **({"words": str(words)[:600], "grade": grade} if words else {}),
                                         **({"why": why} if why else {})})


def window(a: dict, c: dict, review_end: float = 0.0) -> tuple:
    at = float(a.get("at") or 0)
    if a.get("kind") == "review-part":
        end = at + c["part_grace_s"]
    elif a.get("kind") == "review" and review_end:
        end = max(at + c["grace_s"], float(review_end))
    else:
        end = at + c["grace_s"]
    return at - c["early_s"], end


def decide(a: dict, now: float, c: dict, signals: list, review_end: float = 0.0):
    """The outcome of a scheduled appointment now, or None (not decided yet). signals: the app's
    own records of him with this agent, [{"at": epoch, "how": "turn" | "handoff", ...}]."""
    if a.get("state") != "scheduled":
        return None
    lo, hi = window(a, c, review_end)
    if now < lo:
        return None
    hits = sorted((s for s in signals or [] if isinstance(s, dict)
                   and lo <= float(s.get("at") or 0) <= hi), key=lambda s: float(s["at"]))
    if hits:
        s = hits[0]
        return {"state": "kept", "outcome": {"at": float(now), "how": s.get("how") or "turn",
                                             "seen_at": float(s["at"]), "seen_local": local(s["at"]),
                                             "late_min": max(0, round((float(s["at"]) - float(a["at"])) / 60))}}
    if now > hi:
        return {"state": "missed", "outcome": {"at": float(now), "how": "no sign of the owner",
                                               "window_end": local(hi)}}
    return None


def chain(doc: dict, a: dict) -> list:
    """The appointment's chain, first to last (moved_from links)."""
    out, seen, x = [], set(), a
    while x and x["id"] not in seen:
        seen.add(x["id"])
        out.insert(0, x)
        x = doc["appts"].get(x.get("moved_from") or "")
    return out


def public(doc: dict, a: dict) -> dict:
    """One appointment as the tools show it: its latest time and state, the move count and each
    move (from, to, his words)."""
    ch = chain(doc, a)
    row = {k: a.get(k) for k in ("id", "kind", "agent", "machine", "title", "at_local", "minutes",
                                 "state", "moves") if a.get(k) not in (None, "")}
    row["moves"] = int(a.get("moves") or 0)
    if a.get("outcome"):
        row["outcome"] = a["outcome"]
    cal = a.get("calendar_event")
    if cal:
        row["calendar_event"] = cal
    if a.get("entry"):
        row["entry"] = a["entry"]
    if a.get("part"):
        row["part"] = a["part"]
    if a.get("approval"):
        row["approval"] = a["approval"]   # how his yes came: own session or relayed (and by whom)
    if len(ch) > 1:
        row["history"] = [dict(x.get("move") or {}, id=x["id"]) for x in ch[:-1]]
    return row


def heads(doc: dict) -> list:
    """The latest appointment of every chain (moved ones are inside their successor)."""
    return sorted((a for a in doc["appts"].values() if isinstance(a, dict) and a.get("state") != "moved"),
                  key=lambda a: float(a.get("at") or 0))


def summarize(doc: dict, since: float, until: float = None) -> dict:
    """Counts over appointments whose time falls in [since, until] (moves counted when they
    happened): overall and per agent, plus the current streak of kept weekly reviews."""
    until = float("inf") if until is None else until

    def blank():
        return {"kept": 0, "moved": 0, "missed": 0, "cancelled": 0, "upcoming": 0}
    total, per = blank(), {}
    for a in doc["appts"].values():
        if not isinstance(a, dict):
            continue
        ag = str(a.get("agent") or "?")
        st = a.get("state")
        if st == "moved":
            t = float((a.get("move") or {}).get("at") or 0)
            if since <= t <= until:
                total["moved"] += 1
                per.setdefault(ag, blank())["moved"] += 1
            continue
        when = float((a.get("outcome") or {}).get("at") or 0) if st == "cancelled" else float(a.get("at") or 0)
        if st == "scheduled":
            if float(a.get("at") or 0) < since:
                continue
        elif not since <= when <= until:  # a cancel counts when it happened, like a move
            continue
        k = "upcoming" if st == "scheduled" else st
        if k in total:
            total[k] += 1
            per.setdefault(ag, blank())[k] += 1
    many = [{"id": a["id"], "title": a.get("title"), "agent": a.get("agent"), "moves": int(a.get("moves") or 0)}
            for a in heads(doc) if int(a.get("moves") or 0) >= MOVED_MANY
            and (a.get("state") == "scheduled" or since <= float(a.get("at") or 0) <= until)]
    return {"total": total, "agents": per, "moved_many": many, "review_streak": review_streak(doc)}


def review_streak(doc: dict) -> int:
    """Kept weekly reviews in a row, from the latest decided one back."""
    revs = sorted((a for a in heads(doc) if a.get("kind") == "review" and a.get("state") != "scheduled"),
                  key=lambda a: float(a.get("at") or 0), reverse=True)
    n = 0
    for a in revs:
        if a.get("state") != "kept":
            break
        n += 1
    return n


def spoken(summary: dict) -> list:
    """The weekly review's one or two sentences (facts only), [] when nothing was scheduled."""
    t = summary.get("total") or {}
    if not any(t.get(k) for k in ("kept", "moved", "missed", "cancelled")):
        return []
    tpl = SPOKEN_COUNTS_CANCELLED if t.get("cancelled") else SPOKEN_COUNTS
    out = [tpl.format(**{k: int(t.get(k) or 0) for k in ("kept", "moved", "missed", "cancelled")})]
    many = summary.get("moved_many") or []
    if len(many) == 1:
        m = many[0]
        out.append(SPOKEN_MOVED_ONE.format(title=_sentence_start(m.get("title") or "One session"),
                                           agent=m.get("agent") or "an agent", n=m["moves"]))
    elif many:
        out.append(SPOKEN_MOVED_MANY.format(count=len(many)))
    return out


def _sentence_start(s: str) -> str:
    s = str(s).strip().rstrip(".")
    return s[:1].upper() + s[1:]


def report(summary: dict) -> dict:
    """The weekly review report's section (facts, for the agents and the operator)."""
    t = summary.get("total") or {}
    return {"kept": t.get("kept", 0), "moved": t.get("moved", 0), "missed": t.get("missed", 0),
            "cancelled": t.get("cancelled", 0), "upcoming": t.get("upcoming", 0),
            "review_streak": summary.get("review_streak", 0),
            "moved_many": summary.get("moved_many") or [], "agents": summary.get("agents") or {}}


def calendar_hint(a: dict, action: str, old: dict = None) -> dict:
    """What a calling agent needs to mirror the appointment to the owner's calendar with its own
    calendar connector. action: create | move | cancel."""
    h = {"action": action, "appointment": a["id"], "title": calendar_title(a),
         "start": a.get("at_local"), "minutes": int(a.get("minutes") or 15),
         "calendar_event": a.get("calendar_event") or "",
         "then": ("after you make or change the event, record its id or link with "
                  f"appointment_calendar('{a['id']}', <event id or link>) so a later move finds it")}
    if old is not None:
        h["old_start"] = old.get("at_local")
    if action == "cancel":
        h.pop("then")
    return h


def notice(a: dict, event: str, old: dict = None) -> dict:
    """The JSON object of one `APPOINTMENT <event>` message to the calendar agent."""
    o = {"id": a["id"], "agent": a.get("agent") or "", "title": calendar_title(a),
         "kind": str(a.get("kind") or "").replace("-", "_"), "start": a.get("at_local"),
         "minutes": int(a.get("minutes") or 15), "moves": int(a.get("moves") or 0)}
    if a.get("calendar_event"):
        o["calendar_event"] = a["calendar_event"]
    if event == "moved" and old is not None:
        o["old_start"] = old.get("at_local")
        o["moved_from"] = old.get("id")
    if event in ("kept", "missed", "cancelled"):
        o["outcome"] = event
    return o


def calendar_title(a: dict) -> str:
    who = a.get("agent") or "an agent"
    if a.get("kind") == "review":
        return "Weekly review"
    if a.get("kind") == "review-part":
        return f"Weekly review: {a.get('title') or 'a part'} ({who})"
    return f"Talk with {who}: {a.get('title') or ''}".rstrip(": ")


def since_days(now: float, days: float) -> float:
    return float(now) - max(0.0, float(days)) * 86400


def now_or(now):
    return time.time() if now is None else float(now)
