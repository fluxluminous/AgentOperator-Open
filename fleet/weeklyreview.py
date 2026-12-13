"""weeklyreview: the agents' weekly review and Chase after (GTD pass 3, Dec 8, 2026). Pure: no I/O,
no clock (every function takes the time it needs), so the schedule is tested with a pinned clock.

Why (the owner, the GTD spec he settled Dec 7, ~/code/TempBot/.agent/handoff/gtd-spec-for-operatorlab.md
items 1 and 6): loops go stale because nothing reviews them. Each persona walks its whole
OPEN_LOOPS.md once a week, Friday early afternoon, agents first; then he gets one spoken minute
from the operator, not a document. Solo weekly reviews "never gained traction" for him, but he
expects them to work for the agents. A loop that waits on an agent or an outside party resurfaces
to its owning agent on its `Chase after:` date. Approved Dec 8, about 12:10 AM: "Yes, go ahead and
build it all, please." The trigger wakes running sessions only: never a new `claude` start.

The fleet's part (fleet.py, on the fleet clock, clock.py): every Mac keeps a recurring
"weekly-review" clock entry (Friday 1:00 PM local by default). When it fires (late by at most the
window, until 6:00 PM: a Mac off all afternoon misses that week) it queues one "weekly-review-send"
entry per persona on that Mac, the operator last. The clock fires those one per stagger (group
"agent-wake", 3 minutes), each only while its session runs and the 1-minute load is under
max_load_per_core x cores (else a minute later; a session that never runs in the window is missed
and listed). Each entry fires once, ever (the clock's store survives restarts). Every agent ends its
review with the tool weekly_review_report (the counts below), kept on the operator's Mac, where a
"weekly-review-merge" entry sends the operator one message (operator_text) once all asked agents
reported, or report_wait_min after the last ask. Chase after: a recurring "chase-scan" entry reads
the loop files every 30 minutes from 9:00 AM and queues one "chase-after" entry per agent (each
loop once per date), fired on the same stagger.
"""

from __future__ import annotations

import re
from datetime import date, datetime, timedelta


def _ext_text(key: str, default: str) -> str:
    """extensions.text(key, default): a fleet's own words for a named line, never raising."""
    try:
        import extensions
        return extensions.text(key, default)
    except Exception:  # noqa: BLE001  an extension never stops the review
        return default


# The chase lines: an outside party is chased with a draft that waits for the owner's yes.
CHASE_ASK = ("5. Chase every wait that has lapsed (a `Chase after:` date that has come, or a reply "
             "overdue): ask the agent by fleet message; for an outside party, draft it for the "
             "owner's yes. Set the next `Chase after:` date.")
CHASE_NOW = ("Chase each now: an agent by fleet message; an outside party by drafting the message "
             "for the owner's yes (nothing goes to a person without it). Then add a dated note and "
             "set the next `Chase after:` date, or close the loop if what it waited for has come. "
             "Start your reply with [quiet].")

WEEKDAY = 4                # Friday (Monday is 0)
START = (13, 0)            # 1:00 PM local
END_HOUR = 18              # no first sends after 6:00 PM: a Mac that was off all afternoon misses it
STAGGER_MIN = 3            # one session every 3 minutes per Mac
REPORT_WAIT_MIN = 45       # the operator's message goes this long after the last ask at the latest
MAX_LOAD_PER_CORE = 1.5    # no send while the 1-minute load is above this x cores (12 on 8 cores)
CHASE_FROM_HOUR = 9        # Chase after messages go from 9:00 AM local
CHASE_SCAN_MIN = 30        # how often a Mac reads its loop files for Chase after dates
KEEP_WEEKS = 8             # weeks kept in the reports file

COUNTS = ("reviewed", "closed", "reranked", "chased", "waiting")
COUNT_WORDS = {"reviewed": "reviewed", "closed": "closed with evidence", "reranked": "re-ranked",
               "chased": "chased", "waiting": "still waiting on the owner"}


def _num(v, d, lo=0, hi=None, cast=float):
    try:
        n = cast(v)
    except (TypeError, ValueError):
        return d
    if n < lo or (hi is not None and n > hi):
        return d
    return n


def cfg(raw) -> dict:
    """fleet/config.json "weekly_review" (per Mac; every key optional): {"enabled": true,
    "weekday": 4, "start": "13:00", "end_hour": 18, "stagger_min": 3, "report_wait_min": 45,
    "max_load_per_core": 1.5, "include_operator": true, "chase": true, "chase_from_hour": 9}.
    Also the bare forms `"weekly_review": false` (off) and `"weekly_review": "off"`."""
    if raw is False or str(raw).strip().lower() in ("off", "false", "no", "0"):
        raw = {"enabled": False}
    c = raw if isinstance(raw, dict) else {}
    start = START
    m = re.match(r"^\s*(\d{1,2}):(\d{2})\s*$", str(c.get("start") or ""))
    if m and int(m.group(1)) < 24 and int(m.group(2)) < 60:
        start = (int(m.group(1)), int(m.group(2)))
    en = c.get("enabled", True)
    return {"enabled": en is not False and str(en).strip().lower() not in ("off", "false", "no", "0"),
            "weekday": _num(c.get("weekday"), WEEKDAY, 0, 6, int),
            "start": start,
            "end_hour": _num(c.get("end_hour"), END_HOUR, 1, 24, int),
            "stagger_s": _num(c.get("stagger_min"), STAGGER_MIN, 0, 60) * 60,
            "report_wait_s": _num(c.get("report_wait_min"), REPORT_WAIT_MIN, 1, 600) * 60,
            "max_load_per_core": _num(c.get("max_load_per_core"), MAX_LOAD_PER_CORE, 0.1, 50),
            "include_operator": c.get("include_operator", True) is not False,
            "chase": c.get("chase", True) is not False,
            "chase_from_hour": _num(c.get("chase_from_hour"), CHASE_FROM_HOUR, 0, 23, int),
            "chase_scan_s": _num(c.get("chase_scan_min"), CHASE_SCAN_MIN, 1, 1440) * 60}


def week_of(local: datetime, c: dict) -> str:
    """The review day a report made at local belongs to: the latest review day on or before
    it (a report on Monday still counts for last Friday)."""
    back = (local.weekday() - c["weekday"]) % 7
    return (local.date() - timedelta(days=back)).isoformat()


def monthly(day: str) -> bool:
    """The first review day of a month also walks the someday loops."""
    try:
        return date.fromisoformat(day).day <= 7
    except ValueError:
        return False


def load_ok(load1: float, cores: int, c: dict) -> bool:
    return float(load1) <= c["max_load_per_core"] * max(1, int(cores or 1))


def order(names: list, operator: str, include_operator: bool = True) -> list:
    """Send order: the agents by name, the operator last (its own review after everyone's, so its
    weekly message comes when it is free), or left out."""
    rest = sorted((n for n in names if n.casefold() != str(operator or "").casefold()), key=str.casefold)
    if include_operator and any(n.casefold() == str(operator or "").casefold() for n in names):
        rest.append(next(n for n in names if n.casefold() == str(operator).casefold()))
    return rest


def review_text(agent: str, day: str, owner: str = "the owner", someday: bool = False) -> str:
    """The one weekly message to an agent (agent-only words; the owner hears none of it)."""
    o = owner or "the owner"
    steps = [
        f"[weekly review] It is {o}'s weekly review day ({day}). Agents review first; then the "
        f"operator gives {o} one spoken minute. Walk your whole OPEN_LOOPS.md now, every open loop, "
        "the oldest first (old things get wrapped up; age never closes a loop):",
        "1. Close what is done. A loop that waits on " + o + " you close on your own only on hard "
        "evidence the system can check (the device came online, the file exists, the payment "
        "cleared), written in the closing note; anything that rests on reading his intent stays "
        "open until his clear yes.",
        "2. Give every open loop a `- Next:` line (one owner, one verb) where it has none.",
        f"3. On each loop that waits on {o}: set `- Context:` (voice, screen, desk or shop), "
        "`- Shape:` (quick or conversation), `- Important:` (high, normal or low; read "
        "importance_corrections first) and `- Estimate:` from loop_times (never ask him).",
        "4. Confirm each open loop is still live and stamp `- Reviewed: " + day + "` on it (a "
        "loop_confirm counts as a review too).",
        _ext_text("weeklyreview.chase_ask", CHASE_ASK),
        "6. End every deferral whose `Deferred until:` date has passed: take the loop up again or "
        "give it a new date with a reason.",
        "7. Flag any loop whose ranking looks mis-weighted against your other work and fix its "
        "`Important:` line.",
    ]
    if someday:
        steps.append("8. First review of the month: also walk your `Status: someday` loops. Close "
                     "what no longer matters; move back to open only what is now committed.")
    steps.append("Then call weekly_review_report(reviewed, closed, reranked, chased, waiting) with "
                 "the counts: loops you reviewed, closed with evidence, re-ranked, chased, and still "
                 f"waiting on {o}; add one short note only if something needs the operator. Ask "
                 f"{o} nothing during the review. Start your reply with [quiet].")
    return "\n".join(steps)


def report_row(counts: dict, note: str = "") -> tuple:
    """(row, error): the agent's counts as whole numbers 0 or more, and its note in one line."""
    row = {}
    for k in COUNTS:
        v = counts.get(k)
        try:
            n = int(v)
        except (TypeError, ValueError):
            return {}, f"{k} is a whole number (0 or more)"
        if n < 0 or n > 10000:
            return {}, f"{k} is a whole number (0 or more)"
        row[k] = n
    note = " ".join(str(note or "").split())[:300]
    if note:
        row["note"] = note
    return row, ""


def week_record(doc: dict, day: str) -> dict:
    """The reports file's record for one review day (created empty)."""
    weeks = doc.setdefault("weeks", {})
    return weeks.setdefault(day, {"asked": {}, "macs": {}, "reports": {}})


def prune(doc: dict, keep: int = KEEP_WEEKS) -> dict:
    weeks = doc.get("weeks") or {}
    for k in sorted(weeks)[:-keep] if len(weeks) > keep else []:
        weeks.pop(k, None)
    return doc


def merge_due(rec: dict, now: float, c: dict) -> str:
    """"" or why the operator's message goes now: "all" (every asked agent reported and every Mac
    that asked anyone finished its sends) or "waited" (report_wait_s after the last ask or Mac
    finish). Never twice, never before anyone was asked."""
    if (rec.get("summary") or {}).get("sent_at"):
        return ""
    asked = rec.get("asked") or {}
    if not asked:
        return ""
    reports = {k.casefold() for k in rec.get("reports") or {}}
    macs = rec.get("macs") or {}
    last = max([float(v.get("at") or 0) for v in asked.values()]
               + [float(v.get("at") or 0) for v in macs.values()])
    if all(k.casefold() in reports for k in asked) and macs and all(v.get("done") for v in macs.values()):
        return "all"
    return "waited" if now - last >= c["report_wait_s"] else ""


def merge(rec: dict) -> dict:
    """{"totals": {count: n}, "agents": [{"agent", **counts}], "missing": [agent@machine asked
    without a report], "skipped": [agent@machine: why], "late"} from a week's record."""
    reports = rec.get("reports") or {}
    totals = {k: 0 for k in COUNTS}
    agents = []
    for key in sorted(reports, key=str.casefold):
        r = reports[key] or {}
        for k in COUNTS:
            totals[k] += int(r.get(k) or 0)
        agents.append(dict({"agent": key}, **{k: int(r.get(k) or 0) for k in COUNTS},
                           **({"note": r["note"]} if r.get("note") else {})))
    have = {k.casefold() for k in reports}
    missing = sorted((k for k in rec.get("asked") or {} if k.casefold() not in have), key=str.casefold)
    skipped = []
    asked = {k.casefold() for k in rec.get("asked") or {}}
    for m, v in sorted((rec.get("macs") or {}).items()):
        done = v.get("skipped") or {}
        for n, why in sorted(done.items(), key=lambda t: t[0].casefold()):
            skipped.append(f"{n}@{m}: {why}")
        for n in sorted(v.get("planned") or [], key=str.casefold):  # still waiting to run
            if f"{n}@{m}".casefold() not in asked and n not in done:
                skipped.append(f"{n}@{m}: not running yet")
    return {"totals": totals, "agents": agents, "missing": missing, "skipped": skipped,
            "asked": len(rec.get("asked") or {}), "reported": len(reports)}


def _counts_line(d: dict) -> str:
    return ", ".join(f"{d.get(k, 0)} {COUNT_WORDS[k]}" for k in COUNTS)


def operator_text(day: str, m: dict, closed: dict, corrections: dict, owner: str = "the owner",
                  why: str = "", parts_lines: list = None, lists_lines: list = None) -> str:
    """The operator's one message after the agents' reviews: merged counts, the week's Closed by
    agents list, importance corrections, and what to do with it. Agent-only words: the operator
    says what it says to him in its own words."""
    o = owner or "the owner"
    lines = [f"[weekly review] The agents' weekly review of {day} is in "
             f"({m['reported']} of {m['asked']} asked agents reported"
             + ("; the wait ran out" if why == "waited" and m["missing"] else "") + ").",
             "Totals: " + _counts_line(m["totals"]) + "."]
    for a in m["agents"]:
        lines.append(f"- {a['agent']}: " + _counts_line(a) + (f". Note: {a['note']}" if a.get("note") else ""))
    if m["missing"]:
        lines.append("No report yet: " + ", ".join(m["missing"]) + ".")
    if m["skipped"]:
        lines.append("Not asked (session not running): " + ", ".join(m["skipped"]) + ".")
    c = (closed or {}).get("counts") or {}
    items = list((closed or {}).get("items") or [])
    lines.append(f"Closed by agents this week: {c.get('closes', len(items))} closes "
                 f"({c.get('reopened', 0)} reopened), {c.get('bounces', 0)} asks sent back, "
                 f"{c.get('unclarified', 0)} urgent asks let through unclarified, "
                 f"{c.get('followup_after_quick', 0)} follow-ups after a quick answer.")
    for e in items[:12]:
        if e.get("reopened"):
            continue
        lines.append(f"- {e.get('id')} {e.get('agent')} {e.get('loop_id')}: "
                     f"{str(e.get('title') or '')[:80]} ({str(e.get('reason') or '')[:100]})")
    if len(items) > 12:
        lines.append(f"(and {len(items) - 12} more: closed_by_agents(days=7))")
    corr = list((corrections or {}).get("items") or [])
    if corr:
        lines.append(f"Importance corrections this week: {len(corr)}.")
        for p in (corrections or {}).get("patterns") or []:
            lines.append(f"- {p.get('line')}")
    else:
        lines.append("Importance corrections this week: none.")
    lines.extend(lists_lines or [])   # someday items due back to him, stalled outcomes (reviewlists.py)
    lines.extend(parts_lines or [])   # the accepted parts and how to run them (reviewparts.py)
    lines.append(
        f"At a natural moment (not while he is busy with something else), give {o} a one-minute "
        "spoken summary in your own words: what the agents closed and what still waits on him, the "
        "few closes worth a glance, and any ranking that looks off. If he says \"reopen\" for one, "
        "call closed_by_agents_reopen(entry_id, his words). If he re-ranks a loop (\"that matters "
        "more\", \"that can wait\"), call importance_correct. When you have given the summary, call "
        "weekly_review_spoken(). Start this reply with [quiet].")
    return "\n".join(lines)


# ---- Chase after (spec item 6): a loop that waits on an agent or an outside party resurfaces to
# its owning agent on that date (not to the owner), once per loop and date.

def chase_key(agent: str, lid: str, day: str) -> str:
    return f"{str(agent).casefold()}|{lid}|{day}"


def chase_due(loops: list, agent: str, today: str, sent: dict) -> list:
    """The agent's open loops (loops.parse rows) whose Chase after date has come, that wait on an
    agent or an outside party, are not deferred to a later day, and were not chased for that date."""
    out = []
    for lp in loops or []:
        if lp.get("status") != "open" or lp.get("deferred"):
            continue
        day = str(lp.get("chase_after") or "")
        if not day or day > today:
            continue
        if (lp.get("waits_on") or {}).get("kind") not in ("agent", "external"):
            continue
        if chase_key(agent, lp.get("id"), day) in (sent or {}):
            continue
        out.append(lp)
    return out


def chase_text(rows: list, today: str) -> str:
    """One fleet message to the owning agent for its loops whose Chase after date has come."""
    lines = ["[chase after] These loops of yours wait on someone else, and their Chase after date "
             f"has come (today is {today}):"]
    for lp in rows:
        who = (lp.get("waits_on") or {}).get("raw") or "someone"
        lines.append(f"- {lp.get('id')} ({str(lp.get('title') or '')[:80]}): waits on {who}, "
                     f"chase after {lp.get('chase_after')}.")
    lines.append(_ext_text("weeklyreview.chase_now", CHASE_NOW))
    return "\n".join(lines)
