"""attention: spoken attention requests, the pure decisions (no I/O).


Plan: .agent/handoff/attention-requests-plan-2026-12-04.md. In short:

  Source   the ask ledger's own queue (asks.queue: checked and fresh, not answered or put off):
           asks registered with ask_owner, and hard blocks (blocked_on_owner, mirrored in by
           the heartbeat). Asks only detected in a reply (waiting_on_owner, not checked) and
           alert_owner are not announced.
  Tiers    urgent: a hard block, or an ask_owner ask whose `urgent` (what is lost and by when)
           passed the guard at ask time (check_urgent, budget). Everything else is routine.
  Guard    urgent needs a stated reason with a time in it, and each agent gets at most
           urgent_per_day urgent asks in 24 hours; over that, or without a time, the ask is
           kept as routine and the agent is told why. Priority 3 alone is not urgent here.
  Routine  said once, never repeated, in a real pause (the page decides the pause); several
           waiting are folded into one line; an agent whose routine line was said in the last
           routine_agent_gap_h hours is not announced again (its ask stays in the operator's
           queue). Not said in quiet hours.
  Urgent   said in the first gap after the reply that is playing, then again after
           urgent_repeat_min (10, then 10 more minutes), at most urgent_max_said times in all,
           never repeated in quiet hours. Stops when he opens that session, dismisses it, or
           the ask leaves the queue (answered, put off, unblocked, stale).

The voice bridge (voice/bridge/app/attention.py) keeps the announcement state and serves the
page; the fleet (fleet.py ask_owner) applies the guard when an ask is recorded.
"""

from __future__ import annotations

import re

DEFAULTS = {
    "urgent_per_day": 2,          # urgent asks per agent per 24 hours; more are routine
    "routine_agent_gap_h": 3.0,   # one routine line per agent in this many hours
    # minutes before the 2nd saying, then before the 3rd: 0, +10, +20. An ask_owner ask leaves the
    # ledger queue 30 minutes after the agent checked it (asks.py fresh_min), so a longer rhythm
    # would never reach its 3rd saying.
    "urgent_repeat_min": [10.0, 10.0],
    "urgent_max_said": 3,         # an urgent request is said at most this many times
    "headline_words": 8,          # a longer headline is cut to this many words
    "keep_days": 2.0,             # announcement state of asks no longer queued is kept this long
}
URGENT_MAX = 120                  # characters of the urgent reason
HEADLINE_MAX = 80                 # characters of the headline, whatever its word count
SOURCES = ("ask_owner", "hard_block")  # ledger sources that are announced

# A time in the urgent reason: a clock time or number, or a word that names when.
_WHEN = re.compile(
    r"(?i)\d|\b(?:today|tonight|tomorrow|noon|midnight|morning|afternoon|evening|hours?|"
    r"minutes?|mins?|hrs?|deadline|before|until|till|closes?|closing|ships?|expires?|"
    r"monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend)\b")
_COUNT = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"]


def cfg(raw) -> dict:
    """fleet/config.json "attention" over DEFAULTS; garbage keeps the default."""
    raw = raw if isinstance(raw, dict) else {}
    out = dict(DEFAULTS)
    for k, d in DEFAULTS.items():
        v = raw.get(k, d)
        if isinstance(d, list):
            ok = isinstance(v, list) and v and all(
                isinstance(x, (int, float)) and not isinstance(x, bool) and x > 0 for x in v)
            out[k] = [float(x) for x in v] if ok else list(d)
            continue
        try:
            out[k] = type(d)(v) if not isinstance(v, bool) and float(v) >= 0 else d
        except (TypeError, ValueError):
            out[k] = d
    return out


def one_line(text, n: int = 0) -> str:
    s = " ".join(str(text or "").split())
    return s[:n].rstrip() if n and len(s) > n else s


_TAG = re.compile(r"<[^>]{0,200}>")
_MDLINK = re.compile(r"!?\[([^\]]{0,200})\]\([^)]{0,500}\)")
_URL = re.compile(r"(?i)\b(?:https?://|www\.)\S+")
_MARK = re.compile(r"[*_`#~|<>\[\]{}\\^]+")


def plain(text, n: int = 0) -> str:
    """An agent's words made safe to say and show: one line, no tags, markdown, links or
    markup characters (so nothing like "**" or a URL is ever spoken), cut to n characters."""
    s = _MDLINK.sub(r"\1", _TAG.sub(" ", str(text or "")))
    s = _MARK.sub(" ", _URL.sub(" ", s))
    return one_line(s, n)


def clean_headline(text, words: int = DEFAULTS["headline_words"]) -> tuple:
    """(headline, note). A short topic as in '<agent> would like to talk about <headline>':
    one line, plain words (plain()), no closing punctuation, no leading 'about', at most
    `words` words and HEADLINE_MAX characters."""
    h = plain(text, HEADLINE_MAX).strip(" .!?;:,")
    h = re.sub(r"(?i)^(?:to talk\s+)?about\s+", "", h).strip()
    if not h:
        return "", ""
    w = h.split()
    if len(w) > words:
        return " ".join(w[:words]).rstrip(",;:"), f"headline cut to {words} words"
    return h, ""


def check_urgent(text) -> tuple:
    """(reason, error). The urgent reason must say what is lost and by when, in one short line
    with a time in it ('the supplier order closes at 5 PM')."""
    t = plain(text).strip(" .")
    if not t:
        return "", ""
    if len(t) > URGENT_MAX:
        return "", f"urgent is {len(t)} characters; say what is lost and by when in at most {URGENT_MAX}"
    if len(t.split()) < 3:
        return "", "urgent is too short: say what is lost and by when (\"the order closes at 5 PM\")"
    if not _WHEN.search(t):
        return "", "urgent names no time: say by when (\"the order closes at 5 PM\", \"before tonight\")"
    return t, ""


def agent_key(rec: dict) -> str:
    """Who asked, for budgets and folding: the agent's name (a persona keeps it across a
    /clear), else its session."""
    name = one_line((rec or {}).get("agent")).casefold()
    return name or str((rec or {}).get("sid") or "")


def urgent_used(ledger: dict, key: str, now: float) -> int:
    """Urgent asks this agent made in the last 24 hours (hard blocks do not count)."""
    n = 0
    for r in ((ledger or {}).get("asks") or {}).values():
        if (isinstance(r, dict) and r.get("attention") == "urgent" and agent_key(r) == key
                and now - float(r.get("created") or 0) < 86400):
            n += 1
    return n


def decide(urgent, headline, ledger: dict, key: str, now: float, c: dict = None) -> dict:
    """The attention fields of an ask about to be recorded (ask_owner), and a note for the agent
    when its urgent was not taken: {"attention", "headline", "urgent_why", "note"}."""
    c = c or DEFAULTS
    h, hnote = clean_headline(headline, int(c["headline_words"]))
    why, err = check_urgent(urgent)
    out = {"attention": "routine", "headline": h, "urgent_why": "", "note": ""}
    notes = [hnote] if hnote else []
    if err:
        notes.append(err + "; announced as routine")
    elif why:
        used = urgent_used(ledger, key, now)
        if used >= int(c["urgent_per_day"]):
            notes.append(f"you already made {used} urgent asks in the last 24 hours (the limit is "
                         f"{int(c['urgent_per_day'])}); this one is announced as routine")
        else:
            out.update(attention="urgent", urgent_why=why)
    out["note"] = "; ".join(notes)
    return out


def announced(rec: dict) -> bool:
    """Is this ledger record one the voice announces at all?"""
    if not isinstance(rec, dict):
        return False
    return (rec.get("source") in SOURCES or rec.get("registered") == "ask_owner"
            or rec.get("kind") == "hard_block")


def tier(rec: dict) -> str:
    return "urgent" if (rec.get("kind") == "hard_block" or rec.get("attention") == "urgent") \
        else "routine"


def item(rec: dict) -> dict:
    """What the page and the line need of one queued ask."""
    return {"id": rec.get("id") or "", "sid": rec.get("sid") or "",
            "agent": one_line(rec.get("agent")) or "An agent", "machine": rec.get("machine") or "",
            "tier": tier(rec), "headline": plain(rec.get("headline"), HEADLINE_MAX),
            "why": plain(rec.get("urgent_why"), URGENT_MAX), "hard_block": rec.get("kind") == "hard_block",
            "important": one_line(rec.get("important"), 20).lower(),
            "key": agent_key(rec)}


def due(it: dict, st: dict, now: float, c: dict = None, quiet: bool = False,
        agent_last: float = 0.0) -> str:
    """Why this item is or is not to be said now: "due", or "done", "said", "wait",
    "quiet" or "agent_gap" (routine only: its agent was announced recently, so it is folded
    away for good). st: its announcement state ({"said": [ts...], "done": ...})."""
    c = c or DEFAULTS
    st = st or {}
    if st.get("done"):
        return "done"
    said = [float(x) for x in (st.get("said") or [])]
    if it["tier"] == "routine":
        if said:
            return "said"
        if agent_last and now - agent_last < float(c["routine_agent_gap_h"]) * 3600:
            return "agent_gap"
        return "quiet" if quiet else "due"
    if not said:
        return "due"  # urgent: the first saying goes at any hour
    if len(said) >= int(c["urgent_max_said"]):
        return "said"
    gaps = list(c["urgent_repeat_min"]) or [10.0]
    gap = gaps[min(len(said) - 1, len(gaps) - 1)] * 60
    if now - max(said) < gap:
        return "wait"
    return "quiet" if quiet else "due"


def next_due(it: dict, st: dict, c: dict = None) -> float:
    """When an urgent item that has been said is due again (0: never, or not urgent)."""
    c = c or DEFAULTS
    said = [float(x) for x in ((st or {}).get("said") or [])]
    if it["tier"] != "urgent" or not said or (st or {}).get("done") \
            or len(said) >= int(c["urgent_max_said"]):
        return 0.0
    gaps = list(c["urgent_repeat_min"]) or [10.0]
    return max(said) + gaps[min(len(said) - 1, len(gaps) - 1)] * 60


def _names(names: list) -> str:
    if len(names) <= 1:
        return "".join(names)
    return f"{', '.join(names[:-1])} and {names[-1]}"


def _sentence(text: str) -> str:
    t = one_line(text).rstrip(" .")
    return (t[:1].upper() + t[1:] + ".") if t else ""


def urgent_line(it: dict, repeat: bool = False) -> str:
    """'Urgent: CoinBot would like to talk about the order quantity. The order closes at 5
    PM.' A repeat starts 'Still urgent:'. A hard block: 'Urgent: Sketch2CNC is blocked and
    needs you.'"""
    head = "Still urgent:" if repeat else "Urgent:"
    who = it.get("agent") or "An agent"
    h = it.get("headline") or ""
    if it.get("hard_block"):
        return f"{head} {who} is blocked and needs you" + (f", about {h}." if h else ".")
    out = f"{head} {who} would like to talk" + (f" about {h}." if h else ".")
    why = _sentence(it.get("why") or "")
    return f"{out} {why}" if why else out


def routine_line(items: list) -> str:
    """One line for every routine request said together:
    'FitBot would like to talk about the daily check-in.' (one)
    'FitBot would like to talk about two things.' (one agent, several)
    'FitBot and DeskBot would like to talk.' / 'A, B and C would like to talk.'
    'A, B and two others would like to talk.' (more than three agents)."""
    if not items:
        return ""
    order, by = [], {}
    for it in items:
        k = it.get("key") or it.get("agent")
        if k not in by:
            order.append(k)
            by[k] = []
        by[k].append(it)
    names = [by[k][0].get("agent") or "An agent" for k in order]
    if len(order) == 1:
        group = by[order[0]]
        if len(group) == 1:
            h = group[0].get("headline") or ""
            return f"{names[0]} would like to talk" + (f" about {h}." if h else ".")
        n = len(group)
        return f"{names[0]} would like to talk about {_COUNT[n] if n < len(_COUNT) else n} things."
    if len(names) <= 3:
        return f"{_names(names)} would like to talk."
    rest = len(names) - 2
    return f"{names[0]}, {names[1]} and {_COUNT[rest] if rest < len(_COUNT) else rest} others would like to talk."


def line(urgent: list, routine: list) -> str:
    """The whole announcement: at most two urgent lines (each with its why), then '<n> more are
    urgent.' for the rest, then the folded routine line."""
    parts = [urgent_line(it, bool(it.get("repeat"))) for it in urgent[:2]]
    if len(urgent) > 2:
        n = len(urgent) - 2
        parts.append(f"{(_COUNT[n] if n < len(_COUNT) else str(n)).capitalize()} more "
                     f"{'is' if n == 1 else 'are'} urgent.")
    r = routine_line(routine)
    if r:
        parts.append(r)
    return " ".join(p for p in parts if p)


def pending(rows: list, state: dict, now: float, c: dict = None, quiet: bool = False) -> list:
    """Every queued ask the voice announces, with where it stands: items with "status" (due()),
    "said" (times said), "next_at" (an urgent repeat's time) and "done". rows: asks.queue()
    output; state: the bridge's attention.json ({"items": {id: {...}}, "agents": {key: ts}})."""
    c = c or DEFAULTS
    st_items = (state or {}).get("items") or {}
    agents = (state or {}).get("agents") or {}
    out = []
    for r in rows or []:
        if not announced(r):
            continue
        it = item(r)
        st = st_items.get(it["id"]) or {}
        it["status"] = due(it, st, now, c, quiet, float(agents.get(it["key"]) or 0))
        it["said"] = len(st.get("said") or [])
        it["next_at"] = next_due(it, st, c)
        it["done"] = st.get("done") or ""
        out.append(it)
    return out


def take(rows: list, state: dict, now: float, c: dict = None, quiet: bool = False,
         routine_ok: bool = True, urgent_ok: bool = True, here: str = "", only=None) -> dict:
    """What to say now, and the state after saying it (state is changed in place):
    {"line", "items" (said now), "folded" (routine asks folded away for good: their agent was
    announced recently), "opened" (asks of the session on screen: he is there already)}.
    routine_ok: the page found a real pause and the setting allows routine; urgent_ok: the
    setting allows urgent; here: the session on screen on the page asking; only: the ids that
    may be said now (the page's interrupt rule, Dec 17: Important high, or an agent he started
    with in the last hour, and its pill on screen); None: any. The rest are left as they are."""
    c = c or DEFAULTS
    state.setdefault("items", {})
    state.setdefault("agents", {})
    urgent, routine, folded, opened = [], [], [], []
    for it in pending(rows, state, now, c, quiet):
        if it["status"] in ("done", "said"):
            continue
        st = state["items"].setdefault(it["id"], {})
        st.update(agent=it["agent"], sid=it["sid"], tier=it["tier"])
        if here and it["sid"] == here:
            st.update(done="opened", at=now)  # he is on that session: it reaches him there
            opened.append(it)
            continue
        if only is not None and it["id"] not in only:
            continue  # it may not interrupt him: it waits as its pill
        if it["status"] == "agent_gap":
            if routine_ok:
                st.update(done="folded", at=now)  # never said: its agent was announced recently
                folded.append(it)
            continue
        if it["status"] != "due":
            continue
        if it["tier"] == "urgent" and urgent_ok:
            it["repeat"] = it["said"] > 0
            urgent.append(it)
        elif it["tier"] == "routine" and routine_ok:
            routine.append(it)
    text = line(urgent, routine)
    for it in urgent + routine:
        st = state["items"][it["id"]]
        st["said"] = list(st.get("said") or []) + [now]
        st["line"] = text
        if it["tier"] == "routine":
            state["agents"][it["key"]] = now
    return {"line": text, "items": urgent + routine, "folded": folded, "opened": opened}


def close(state: dict, rid: str, how: str, now: float) -> bool:
    """He dismissed it ("dismissed") or opened its session ("opened"): it is never said again.
    False for an unknown id with nothing to record."""
    if not rid or how not in ("dismissed", "opened"):
        return False
    st = state.setdefault("items", {}).setdefault(rid, {})
    if not st.get("done"):
        st.update(done=how, at=now)
    return True


def prune(state: dict, queued_ids, now: float, c: dict = None) -> list:
    """Forget the state of asks that left the queue more than keep_days ago (state changed in
    place); returns the ids dropped. A queued ask's state is kept (its last sight renewed)."""
    c = c or DEFAULTS
    keep = float(c["keep_days"]) * 86400
    queued = set(queued_ids or [])
    dropped = []
    for rid, st in list(((state or {}).get("items") or {}).items()):
        if rid in queued:
            st["seen"] = now
            continue
        last = max([float(st.get("seen") or 0), float(st.get("at") or 0)]
                   + [float(x) for x in (st.get("said") or [])])
        if now - last > keep:
            del state["items"][rid]
            dropped.append(rid)
    for k, ts in list(((state or {}).get("agents") or {}).items()):
        if now - float(ts or 0) > keep:
            del state["agents"][k]
    return dropped
