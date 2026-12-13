"""importance: agents rank their loops, the owner corrects, the fleet learns (GTD pass 3, Dec 8, 2026).
Pure but for append and read of the corrections file.

Why (the owner, Dec 7, 2026, in the GTD spec he settled, item 8): [the owner's words, omitted]
that matters more", "that can
wait"), the operator logs the correction (date, loop, agent's rank, his rank, his reason if given)
to one shared importance-corrections file. Agents read it before ranking, and the weekly review
summarizes patterns in it so the ranking improves over time." With his coach Beth (Dec 7) he asked
for urgent told apart from important; [the owner's words, omitted] works for him,
so that path ranks by importance (steps due before a deadline first, then `Important: high`)
across all open work. Approved Dec 8, about 12:10 AM: "Yes, go ahead and build it all, please."

File: ~/.agentoperator/fleet/importance-corrections.jsonl on the operator's Mac (also the voice
bridge's), append-only, one JSON object a line:
  {"v": 1, "id": "I-<8 hex>", "at": epoch, "when": "Dec 11, 2:05 PM", "day": "2026-12-11",
   "agent", "machine", "loop_id", "title", "agent_rank" (high|normal|low|""), "owner_rank",
   "direction" (raised|lowered|same), "reason" (his reason if given, else ""), "words" (his exact
   words), "by" (the operator's name), "told" (the agent was messaged)}
Other Macs read it through the fleet (the importance_corrections tool, over ssh), never a shared disk.
"""

from __future__ import annotations

import json
import os
import re
import uuid
from datetime import date, datetime
from pathlib import Path

FILE = "importance-corrections.jsonl"
RANKS = ("high", "normal", "low")
_ORDER = {"high": 0, "normal": 1, "low": 2}
_UP = ("up", "higher", "more", "raise", "raised", "matters more", "more important")
_DOWN = ("down", "lower", "less", "lowered", "can wait", "less important")
_STOP = set("a an the and or but to of for in on at it is was be this that with he his him its as "
            "by from so not no do does more less can wait matters matter than just".split())


def rank_of(v) -> str:
    """A rank word as high, normal or low ("" when it is none of them). medium, med, mid: normal."""
    t = str(v or "").strip().casefold()
    if t in ("medium", "med", "mid"):
        return "normal"
    return t if t in RANKS else ""


def resolve(owner_rank: str, agent_rank: str) -> tuple:
    """(his rank, error). owner_rank: high, normal or low, or relative to the agent's rank: up,
    higher, more, "matters more" (one step up) or down, lower, less, "can wait" (one step down)."""
    r = rank_of(owner_rank)
    if r:
        return r, ""
    t = " ".join(str(owner_rank or "").casefold().split())
    base = rank_of(agent_rank) or "normal"
    if t in _UP:
        return RANKS[max(0, _ORDER[base] - 1)], ""
    if t in _DOWN:
        return RANKS[min(2, _ORDER[base] + 1)], ""
    return "", "rank is high, normal or low (or up / down from the agent's own rank)"


def direction(agent_rank: str, owner_rank: str) -> str:
    a = _ORDER.get(rank_of(agent_rank), 1)
    b = _ORDER.get(rank_of(owner_rank), 1)
    return "raised" if b < a else "lowered" if b > a else "same"


def _when(now: float) -> str:
    d = datetime.fromtimestamp(now)
    h = d.hour % 12 or 12
    return f"{d.strftime('%b')} {d.day}, {h}:{d.minute:02d} {'AM' if d.hour < 12 else 'PM'}"


def row(agent: str, machine: str, loop_id: str, title: str, agent_rank: str, owner_rank: str,
        words: str, reason: str, by: str, told: bool, now: float) -> dict:
    return {"v": 1, "id": "I-" + uuid.uuid4().hex[:8], "at": now, "when": _when(now),
            "day": date.fromtimestamp(now).isoformat(), "agent": agent, "machine": machine,
            "loop_id": loop_id, "title": " ".join(str(title or "").split())[:160],
            "agent_rank": rank_of(agent_rank), "owner_rank": owner_rank,
            "direction": direction(agent_rank, owner_rank),
            "reason": " ".join(str(reason or "").split())[:300],
            "words": " ".join(str(words or "").split())[:500], "by": by, "told": bool(told)}


def append(path: Path, rows: list) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(path), os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    with os.fdopen(fd, "a") as f:
        for r in rows:
            f.write(json.dumps(r) + "\n")


def read(path: Path) -> list:
    try:
        text = Path(path).read_text(errors="replace")
    except OSError:
        return []
    out = []
    for ln in text.splitlines():
        try:
            r = json.loads(ln)
        except ValueError:
            continue
        if isinstance(r, dict) and r.get("loop_id"):
            out.append(r)
    return out


def recent(rows: list, now: float, days: float = 30, agent: str = "") -> list:
    """Newest first, within days (0: all), one agent's when agent is given."""
    cut = now - float(days) * 86400 if days and float(days) > 0 else 0
    a = str(agent or "").casefold()
    keep = [r for r in rows if float(r.get("at") or 0) >= cut
            and (not a or str(r.get("agent") or "").casefold() == a)]
    return sorted(keep, key=lambda r: -float(r.get("at") or 0))


def _words(text: str) -> list:
    return [w for w in re.findall(r"[a-z][a-z'-]{2,}", str(text or "").casefold()) if w not in _STOP]


def patterns(rows: list) -> list:
    """A short summary per agent, by plain counting: [{"agent", "raised", "lowered", "same",
    "reasons": [the most common reasons, as he gave them], "words": [common reason words],
    "line"}], the agents with most corrections first."""
    by: dict = {}
    for r in rows:
        a = str(r.get("agent") or "?")
        p = by.setdefault(a.casefold(), {"agent": a, "raised": 0, "lowered": 0, "same": 0,
                                         "_r": {}, "_w": {}})
        d = r.get("direction") if r.get("direction") in ("raised", "lowered", "same") else "same"
        p[d] += 1
        reason = " ".join(str(r.get("reason") or "").split())
        if reason:
            k = reason.casefold().rstrip(".")
            p["_r"].setdefault(k, [reason.rstrip("."), 0])[1] += 1
            for w in set(_words(reason)):
                p["_w"][w] = p["_w"].get(w, 0) + 1
    out = []
    for p in by.values():
        reasons = [t for t, n in sorted(p["_r"].values(), key=lambda x: (-x[1], x[0].casefold()))][:3]
        words = [w for w, n in sorted(p["_w"].items(), key=lambda x: (-x[1], x[0])) if n > 1][:5]
        n = p["raised"] + p["lowered"] + p["same"]
        line = (f"{p['agent']}: {n} correction{'s' if n != 1 else ''} ({p['raised']} raised, "
                f"{p['lowered']} lowered)")
        if reasons:
            line += "; reasons: " + "; ".join(f'"{t}"' for t in reasons)
        out.append({"agent": p["agent"], "raised": p["raised"], "lowered": p["lowered"],
                    "same": p["same"], "reasons": reasons, "words": words, "line": line})
    return sorted(out, key=lambda p: (-(p["raised"] + p["lowered"] + p["same"]), p["agent"].casefold()))


def tell_text(lid: str, title: str, agent_rank: str, owner_rank: str, words: str, reason: str,
              owner: str = "the owner") -> str:
    """The fleet message to the owning agent (agent-only words)."""
    o = owner or "the owner"
    was = f"Important: {agent_rank}" if agent_rank else "no Important line"
    why = f" His reason: {reason}." if reason else ""
    return (f"[importance] {o} re-ranked your loop {lid} (\"{str(title or '')[:100]}\") from {was} "
            f"to Important: {owner_rank}.{why} His words: \"{words}\". Set `- Important: "
            f"{owner_rank}` on that loop in your OPEN_LOOPS.md now (only you edit it), and weigh "
            "your other loops the way he would. The fleet logged it for every agent "
            "(importance_corrections). Start your reply with [quiet].")


# ---- The overwhelm path: rank all open work by importance (not Lightning round's order).

def importance_rank(v) -> int:
    """high 0, normal 1, no Important line 2, low 3."""
    r = rank_of(v)
    return {"high": 0, "normal": 1, "low": 3}.get(r, 2)


def overwhelm_key(row: dict, today: date, soon_days: int = 7):
    """Steps due before a deadline first (overdue, today, tomorrow, within soon_days; soonest
    first), then Important (high, normal, none, low), then Priority, then the longest waiting."""
    due = _day(row.get("due"))
    if due is not None and (due - today).days <= soon_days:
        tier, n = 0, (due - today).days
    else:
        tier, n = 1, 0
    since = str(row.get("since") or "")
    since = since[:10] if re.match(r"^\d{4}-\d{2}-\d{2}", since) else "9999"
    return (tier, n, importance_rank(row.get("important")), _prio(row.get("priority")), since,
            str(row.get("ref") or "").casefold())


def _day(v):
    m = re.match(r"^\s*(\d{4})-(\d{2})-(\d{2})", str(v or ""))
    if not m:
        return None
    try:
        return date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return None


def _prio(p) -> int:
    t = str(p or "").strip().lower()
    m = re.search(r"\d+", t)
    if m:
        return int(m.group(0))
    for k, v in (("urgent", 0), ("critical", 0), ("high", 1), ("medium", 2), ("normal", 2), ("low", 3)):
        if t.startswith(k):
            return v
    return 99


def sort_by_importance(rows: list, today: date, soon_days: int = 7) -> list:
    return sorted(rows or [], key=lambda r: overwhelm_key(r, today, soon_days))
