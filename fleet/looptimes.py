"""looptimes: how long the owner's open loops really take him (the loop timers, the owner, Dec 6).

The owner (Dec 6): [the owner's words, omitted]


And:
[the owner's words, omitted]


The voice app measures, never asks: a timer runs while he is in the agent's session for a loop
(opened from the open loops list or reached in Lightning round), paused while the app is in the
background, and stops when the loop closes, he answers it (Kind answer or none), or he leaves.
The bridge appends one line per visit to loop-times.jsonl in the fleet folder of the bridge's
Mac (voice/bridge/app/looptimes.py), mode 600, no message text:

    {"v": 1, "start": ISO, "end": ISO, "day": "YYYY-MM-DD" (local, of start), "agent",
     "machine", "loop_id": "L-n", "ref", "kind": answer|conversation|"", "estimate_min": int|null,
     "actual_min": float, "active_s": int, "title", "reason": closed|answered|left|..., "source":
     list|round}

Here (pure, no I/O but read()): the ledger read, grouped per loop (visits summed), and the
estimate against the actual by kind with the median error, for `fleet.py loop-times` and the
loop_times tool; and one day's entries for the timesheet (CoinBot reads `--day D --all
--json`).
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from statistics import median

FILE = "loop-times.jsonl"
KINDS = ("answer", "conversation")
DONE = ("closed", "answered")  # a loop whose time is complete (else he left part-way)


def read(path) -> list:
    """Every well-formed line of the ledger, oldest first. Never raises."""
    out = []
    try:
        text = Path(path).read_text(errors="replace")
    except OSError:
        return out
    for line in text.splitlines():
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if isinstance(d, dict) and d.get("agent") and d.get("loop_id"):
            out.append(d)
    return out


def _num(v):
    try:
        n = float(v)
    except (TypeError, ValueError):
        return None
    return n if n >= 0 else None


def _same(a, b) -> bool:
    return str(a or "").casefold() == str(b or "").casefold()


def for_agent(entries: list, agent: str = "") -> list:
    return [e for e in entries or [] if not agent or _same(e.get("agent"), agent)]


def for_day(entries: list, day: str) -> list:
    """The entries of one local day (by when the visit started)."""
    day = str(day or "")
    return [e for e in entries or [] if str(e.get("day") or str(e.get("start") or "")[:10]) == day]


def per_loop(entries: list) -> list:
    """One row per loop, visits summed: {agent, machine, loop_id, title, kind, estimate_min,
    actual_min, visits, first, last, done (a visit ended it: closed or answered)}. The latest
    kind, estimate and title win (an agent may add them later). Newest last."""
    rows = {}
    for e in entries or []:
        key = (str(e.get("agent") or "").casefold(), str(e.get("machine") or "").casefold(),
               str(e.get("loop_id") or ""))
        r = rows.setdefault(key, {"agent": e.get("agent"), "machine": e.get("machine") or "",
                                  "loop_id": e.get("loop_id"), "title": "", "kind": "",
                                  "estimate_min": None, "actual_min": 0.0, "visits": 0,
                                  "first": e.get("start") or "", "last": "", "done": False})
        r["visits"] += 1
        r["actual_min"] = round(r["actual_min"] + (_num(e.get("actual_min")) or 0.0), 1)
        r["last"] = e.get("end") or e.get("start") or r["last"]
        for k in ("title", "kind"):
            if e.get(k):
                r[k] = e[k]
        if _num(e.get("estimate_min")):
            r["estimate_min"] = int(_num(e["estimate_min"]))
        if e.get("reason") in DONE:
            r["done"] = True
    return sorted(rows.values(), key=lambda r: str(r["last"]))


def by_kind(loops: list) -> dict:
    """{kind or "unset": {loops, done, with_estimate, median_actual_min, median_estimate_min,
    median_error_min (actual minus estimate: above 0 took longer than guessed),
    median_ratio (actual over estimate)}} over the loops a visit ended."""
    out = {}
    for r in loops or []:
        k = r.get("kind") if r.get("kind") in KINDS else "unset"
        b = out.setdefault(k, {"loops": 0, "done": 0, "_act": [], "_est": [], "_err": [],
                               "_ratio": []})
        b["loops"] += 1
        if not r.get("done"):
            continue
        b["done"] += 1
        b["_act"].append(r["actual_min"])
        if r.get("estimate_min"):
            b["_est"].append(r["estimate_min"])
            b["_err"].append(r["actual_min"] - r["estimate_min"])
            b["_ratio"].append(r["actual_min"] / r["estimate_min"])
    for b in out.values():
        b["with_estimate"] = len(b["_est"])
        b["median_actual_min"] = round(median(b["_act"]), 1) if b["_act"] else None
        b["median_estimate_min"] = round(median(b["_est"]), 1) if b["_est"] else None
        b["median_error_min"] = round(median(b["_err"]), 1) if b["_err"] else None
        b["median_ratio"] = round(median(b["_ratio"]), 2) if b["_ratio"] else None
        for k in ("_act", "_est", "_err", "_ratio"):
            b.pop(k)
    return out


def summary(entries: list, agent: str = "", recent: int = 15) -> dict:
    """An agent's history (agent "" : everyone's): {agent, loops (the newest `recent`), by_kind,
    visits, total_min}."""
    mine = for_agent(entries, agent)
    loops = per_loop(mine)
    return {"agent": agent, "visits": len(mine),
            "total_min": round(sum(_num(e.get("actual_min")) or 0.0 for e in mine), 1),
            "by_kind": by_kind(loops), "loops": loops[-recent:] if recent else loops}


def day_entries(entries: list, day: str, agent: str = "") -> list:
    """The timesheet's rows for one day: {start, end, agent, machine, loop_id, kind, title,
    estimate_min, actual_min, reason}, oldest first."""
    keep = ("start", "end", "agent", "machine", "loop_id", "kind", "title", "estimate_min",
            "actual_min", "reason")
    rows = for_day(for_agent(entries, agent), day)
    return [{k: e.get(k) for k in keep} for e in sorted(rows, key=lambda e: str(e.get("start")))]


# The estimate is always the system's (GTD spec, the owner, Dec 7: he is never asked for one; he cannot
# judge durations). An ask sent without estimate_min gets one here, from the loops a visit finished.
ESTIMATE_MIN_AGENT = 3   # finished loops of this agent (of the ask's kind) needed to use them
ESTIMATE_MIN_FLEET = 5   # else finished loops of every agent (of that kind)


def estimate_for(entries: list, agent: str = "", shape: str = "") -> tuple:
    """(minutes or None, source) for a new ask: the median of the owner's real minutes on
    finished loops, rounded up, at least 1. shape quick reads Kind answer loops, conversation
    reads conversation loops, none reads every kind. First this agent's own history
    (ESTIMATE_MIN_AGENT finished loops), else the whole fleet's (ESTIMATE_MIN_FLEET); source
    "loop_times: agent" / "loop_times: fleet" (", <kind>" added), or (None, "none") when there is
    not enough history."""
    import math
    kind = {"quick": "answer", "answer": "answer", "conversation": "conversation"}.get(
        str(shape or "").strip().lower(), "")
    for scope, who, need in (("agent", agent, ESTIMATE_MIN_AGENT), ("fleet", "", ESTIMATE_MIN_FLEET)):
        if scope == "agent" and not who:
            continue
        done = [r for r in per_loop(for_agent(entries, who)) if r.get("done")
                and (not kind or r.get("kind") == kind) and (_num(r.get("actual_min")) or 0) > 0]
        if len(done) >= need:
            m = median(r["actual_min"] for r in done)
            return max(1, int(math.ceil(m))), f"loop_times: {scope}" + (f", {kind}" if kind else "")
    return None, "none"


def valid_day(v: str) -> bool:
    return bool(re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(v or "")))


def report_text(s: dict) -> str:
    """Plain text for `fleet.py loop-times [agent]`."""
    who = s.get("agent") or "every agent"
    if not s.get("visits"):
        return f"No measured loop time yet for {who}."
    lines = [f"Measured loop time for {who}: {s['visits']} visits, {s['total_min']} min."]
    for k, b in sorted((s.get("by_kind") or {}).items()):
        part = f"  {k}: {b['done']} of {b['loops']} loops finished"
        if b["median_actual_min"] is not None:
            part += f", median {b['median_actual_min']} min"
        if b["median_error_min"] is not None:
            sign = "+" if b["median_error_min"] >= 0 else ""
            part += (f"; against the estimate ({b['with_estimate']}): median error "
                     f"{sign}{b['median_error_min']} min, actual/estimate {b['median_ratio']}")
        lines.append(part)
    lines.append("Recent loops:")
    for r in reversed(s.get("loops") or []):
        est = f"est {r['estimate_min']} min, " if r.get("estimate_min") else ""
        state = "" if r.get("done") else " (not finished)"
        lines.append(f"  {r['agent']} {r['loop_id']} [{r.get('kind') or 'unset'}] {est}"
                     f"actual {r['actual_min']} min{state}: {r.get('title') or ''}".rstrip(": "))
    return "\n".join(lines)
