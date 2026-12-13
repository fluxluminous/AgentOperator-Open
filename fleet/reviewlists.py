"""reviewlists: two lists the operator brings into the owner's weekly review (Dec 12, 2026). Pure: no
I/O, no clock (the review day and the rows are given), so the schedule is tested with any day.

1. Someday items come back to him (F-165). Asked "When a step is waiting on something you put off
   with no date, should it stay quietly held, or come back to you once a month with your someday
   items?", the owner, Dec 12, 2026: [the owner's words, omitted]
   On the review days the setting picks
   (somedayReview: monthly, the default, is the first review day of a month; weekly is every review;
   never is none) the operator's weekly message lists every `Status: someday` loop, each with the
   steps held behind it (a `Blocked by:` link to it, F-121), so he can say "still someday", "do it
   now" or "drop it". Never loses anything: the loops stay listed where they always were
   (agent_loops, open_loops someday "yes"); "never" only stops bringing them to him.

2. Stalled outcomes (F-166). Asked [the owner's words, omitted],
   the owner, Dec 12, 2026: [the owner's words, omitted] Every review lists the outcomes (open loops sharing an
   `Outcome:` line, per agent, F-120) with no step in motion, with the agent and since when.

How a step of an outcome is read (step_state), from the roll-up row alone:
  live     a `Next:` line, not deferred, not held: in motion
  waiting  held by a `Blocked by:` (a link to an open loop, or a named block other than him), or no
           Next line but it waits on someone other than its own agent: someone else has it
  parked   deferred to a date, or held only behind someday loops: put off on purpose
  none     open, its own agent's, nothing to do named
An outcome is stalled when none of its steps is live or waiting and at least one is none (so one
whose every step is deferred or someday is not stalled; someday loops themselves are not open rows,
so an outcome left with only someday loops is not listed at all).
"""

from __future__ import annotations

import re
from datetime import date

SETTING = "somedayReview"
CHOICES = ("monthly", "weekly", "never")
DEFAULT = "monthly"
GROUP_OVER = 7          # more than this many: grouped by agent with the count
TITLE_MAX = 90
_DATE = re.compile(r"^\s*(\d{4}-\d{2}-\d{2})")
_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")


def choice(value) -> str:
    """The setting's value, read leniently: monthly, weekly or never; anything else: monthly."""
    v = str(value or "").strip().lower()
    return v if v in CHOICES else DEFAULT


def someday_due(setting, first_of_month: bool) -> bool:
    """True when this review day brings the someday items to him. first_of_month:
    weeklyreview.monthly(day) (the first review day of the month)."""
    c = choice(setting)
    return c == "weekly" or (c == "monthly" and bool(first_of_month))


def _one(text, n: int = TITLE_MAX) -> str:
    s = " ".join(str(text or "").split())
    return s if len(s) <= n else s[:n - 3].rstrip() + "..."


def _agent(ref) -> str:
    return str(ref or "").rpartition("/")[0]


def _canon(key, alias: dict) -> str:
    a, _, lid = str(key or "").rpartition("/")
    a = a.casefold()
    return f"{(alias or {}).get(a, a)}/{lid}"


def someday_keys(someday_rows: list, graph: dict = None) -> set:
    """Every someday loop as a canonical key (agent case folded, aliases followed): the roll-up's
    merged graph when there is one, plus the someday rows themselves."""
    alias = (graph or {}).get("alias") or {}
    keys = {_canon(k, alias) for k in (graph or {}).get("someday") or []}
    keys |= {_canon(r.get("ref"), alias) for r in someday_rows or [] if isinstance(r, dict)}
    return keys


def someday_parents(row: dict, keys: set, alias: dict = None) -> list:
    """The links of a held step that are someday loops (its after_waiting entries in keys)."""
    return [d for d in row.get("after_waiting") or [] if _canon(d, alias) in keys]


def someday_items(someday_rows: list, open_rows: list, graph: dict = None) -> list:
    """[{"ref", "agent", "title", "waits_on", "held": [{"ref", "title"}]}]: each someday loop with
    the open steps held behind it. A step held behind a someday loop no row came for (its Mac did
    not answer) is listed under that link with no title, so it is never dropped."""
    alias = (graph or {}).get("alias") or {}
    keys = someday_keys(someday_rows, graph)
    items, by = [], {}
    for r in someday_rows or []:
        if not isinstance(r, dict):
            continue
        it = {"ref": r.get("ref"), "agent": _agent(r.get("ref")), "title": _one(r.get("title")),
              "waits_on": str(r.get("waits_on") or ""), "held": []}
        items.append(it)
        by[_canon(r.get("ref"), alias)] = it
    for r in open_rows or []:
        if not isinstance(r, dict):
            continue
        for d in someday_parents(r, keys, alias):
            c = _canon(d, alias)
            if c not in by:
                by[c] = {"ref": d, "agent": _agent(d), "title": "", "waits_on": "", "held": []}
                items.append(by[c])
            by[c]["held"].append({"ref": r.get("ref"), "title": _one(r.get("title"))})
    return items


def _self(row: dict) -> bool:
    w = str(row.get("waits_on") or "").strip().casefold()
    return w in ("", "self") or w == _agent(row.get("ref")).casefold()


def step_state(row: dict, keys: set = frozenset(), alias: dict = None) -> str:
    """live, waiting, parked or none (see the module notes)."""
    if row.get("deferred"):
        return "parked"
    after = row.get("after_waiting") or []
    if after:
        return "parked" if all(_canon(d, alias) in keys for d in after) else "waiting"
    if row.get("blocked_by") and row.get("blocked_kind") != "owner":
        return "waiting"
    if row.get("next"):
        return "live"
    return "none" if _self(row) else "waiting"


def _day_of(text) -> str:
    m = _DATE.match(str(text or ""))
    return m.group(1) if m else ""


def stalled_outcomes(open_rows: list, someday_rows: list = None, graph: dict = None) -> list:
    """[{"agent", "outcome", "project", "since", "steps": [refs]}] for each agent's outcome with no
    step in motion, the longest quiet first. since: the latest date anything happened on its open
    steps (a step's Since or its newest dated note); "" when none is dated."""
    alias = (graph or {}).get("alias") or {}
    keys = someday_keys(someday_rows, graph)
    by = {}
    for r in open_rows or []:
        if not isinstance(r, dict) or r.get("status") == "someday":
            continue
        o = " ".join(str(r.get("outcome") or "").split())
        if not o:
            continue
        k = (_agent(r.get("ref")).casefold(), o.casefold())
        e = by.setdefault(k, {"agent": _agent(r.get("ref")), "outcome": o, "project": "",
                              "since": "", "steps": [], "states": set()})
        if r.get("project") and not e["project"]:
            e["project"] = " ".join(str(r["project"]).split())
        e["steps"].append(r.get("ref"))
        e["states"].add(step_state(r, keys, alias))
        for d in (_day_of(r.get("since")), _day_of(r.get("last_note"))):
            if d > e["since"]:
                e["since"] = d
    out = []
    for e in by.values():
        st = e.pop("states")
        if "none" in st and not st & {"live", "waiting"}:
            out.append(e)
    out.sort(key=lambda e: (e["since"] or "0", e["agent"].casefold(), e["outcome"].casefold()))
    return out


def day_words(day: str) -> str:
    """2026-12-08 -> "Dec 8"."""
    try:
        d = date.fromisoformat(str(day))
    except ValueError:
        return ""
    return f"{_MONTHS[d.month - 1]} {d.day}"


def _counts(names: list) -> str:
    c = {}
    for n in names:
        c[n] = c.get(n, 0) + 1
    return ", ".join(f"{n} {k}" for n, k in sorted(c.items(), key=lambda t: (-t[1], t[0].casefold())))


def someday_lines(items: list, setting: str, owner: str = "the owner") -> list:
    """The operator's lines for the someday items (agent-only words: it speaks to him in its own)."""
    if not items:
        return []
    o = owner or "the owner"
    held = sum(len(i["held"]) for i in items)
    when = {"weekly": "every week", "monthly": "once a month"}.get(choice(setting), "once a month")
    lines = [f"Someday items to bring back to {o} ({when}, his setting): {len(items)} put off with no "
             "date" + (f", and {held} step{'s' if held != 1 else ''} held behind them" if held else "")
             + ". For each, say what it is and what waits on it; he says \"still someday\", \"do it "
             "now\" or \"drop it\". Tell its agent his words with message_session (still someday: no "
             "change; do it now: it goes back to open; drop it: it closes with his words; for a held "
             "step, do it now means its agent drops the link)."]
    if len(items) > GROUP_OVER:
        lines.append(f"- More than {GROUP_OVER}, so by agent: {_counts([i['agent'] for i in items])}. "
                     "Give him the counts and go through the agents he picks "
                     "(open_loops(someday=\"yes\") lists them).")
        return lines
    for i in items:
        what = i["title"] or "(its Mac did not answer)"
        s = f"- {i['ref']}: {what}"
        if i["held"]:
            s += "; held behind it: " + "; ".join(f"{h['ref']} {h['title']}".strip() for h in i["held"])
        lines.append(s + ".")
    return lines


def stalled_lines(items: list, owner: str = "the owner") -> list:
    """The operator's lines for the stalled outcomes."""
    if not items:
        return []
    o = owner or "the owner"
    lines = [f"Outcomes with no step in motion: {len(items)} (no live next action, nothing waiting on "
             "anyone, not all put off). Mention them to " + o + " briefly; if he says what should "
             "happen, tell its agent his words with message_session."]
    if len(items) > GROUP_OVER:
        lines.append(f"- More than {GROUP_OVER}, so by agent: {_counts([i['agent'] for i in items])}. "
                     "Give him the counts; agent_loops(agent) has each one's outcomes.")
        return lines
    for i in items:
        since = day_words(i["since"])
        lines.append(f"- {i['agent']}: {_one(i['outcome'])}"
                     + (f" (no step in motion since {since})" if since else " (no dated step)") + ".")
    return lines
