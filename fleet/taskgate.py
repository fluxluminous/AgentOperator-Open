"""taskgate: the code gate on tasks for the owner (task writing, part 2; pure, no I/O).

Why this exists (the owner, Dec 12, 2026, about 8:00 PM). Asked [the owner's words, omitted]
he said: "Yes. Ideally, that also has some level of code gate because it's
very easy for agents to forget things like this." His principle from earlier that day: [the owner's words, omitted]
So a vague task for him no longer depends on an agent remembering the
task-writing rule or calling the clarifier: the fleet checks every one in code.

What is a task for him (is_task): an open loop that waits on him and has a `Next:` line whose owner is
him, or names nobody the fleet knows (then it is his by default: the loop waits on him). Not a task:
  - a plain question: `Shape: quick` or `Shape: conversation` (unless it is one of his `Kind: to-do`
    loops); Lightning round asks those as questions, the ask path has its own clarify filter;
  - a loop with no Next line (the Dec 8 rule: "Only a loop with a Next line is a next action");
  - hard blocks (blocked_on_owner): those are asks, never loop rows, so they never reach here;
  - anything in front of him right now (in_front: a live round where its agent is ready with it).
The check is exactly the Dec 8 rule (loops.task_check, carried on the row as task_warnings, computed on
the loop's own Mac with every agent name): one owner first, no banned verb, one line, a Done when line,
and for his own step a First step and a Context line. Outcome is not required: the Dec 8 rule asks for
it only when a result takes more than one action (a Next too long for one line is told to become one).

Modes (fleet/config.json "tasks": {"gate": ...}, env FLEET_TASKS_GATE wins), each switch independent:
  off      (the default in a fresh install) nothing is checked or held.
  report   the check runs on every read and its result is kept (status, `fleet.py task gate`); nothing
           is held and nobody is told.
  enforce  a failing task is held out of his round, his to-do list and his counts (loopfeed reason
           task-unclear). Once per hold the fleet sends it with the exact failure to the clarifier
           ("tasks": {"clarifier": ...}) as a T-n item of the task_bounce ledger, and tells its own
           agent. With no clarifier named, or when the loop is the clarifier's own, only its agent is
           told (it fixes its own lines; never a bounce to itself). Released when the loop passes (or
           closes, or stops being his task), or after HOLD_HOURS with a flag (task_gate_released), so
           a failed clarifier never hides work from him for long. One hold per record: a loop
           released by the timeout is not held again until it has passed once.
Every hold and release is logged by the glue (loop-gate.jsonl: task-held, task-released).
"""

from __future__ import annotations

import hashlib

import loops as L

MODES = ("off", "report", "enforce")
DEFAULT_MODE = "off"
# The bound. 24 hours, not loopfeed's 12: the clarifier is one agent working through a queue and
# often has to ask the source agent (which may in turn need the owner, who is often away a day).
# 12 hours would release most items overnight before anyone could fix them; longer than a day would
# let a stuck clarifier hide his work past one day's round. ("tasks": {"hold_hours": 24})
HOLD_HOURS = 24.0
PASS_EVERY_S = 60.0       # the enforcing pass runs at most this often (each loop-feed read)
REASON = "task-unclear"   # the loopfeed reason of a held task
QUESTION_SHAPES = ("quick", "conversation")
IN_FRONT_S = 3600.0       # a round-ready opening counts as in front of him this long while its round runs

# task_check's lines, by what they say is missing (keys of fleet.py TASK_MISSING)
_MISSING_OF = (("start its next line with its one owner", "owner"),
               ("is not a physical step", "verb"),
               ("does not fit on one line", "outcome"),
               ("add `done when:`", "done_when"),
               ("add `first step:`", "first_step"),
               ("add `context:`", "context"))


def mode_of(v) -> str:
    s = str(v or "").strip().casefold()
    if s in ("1", "true", "yes", "on"):
        return "enforce"
    if s in ("0", "false", "no", ""):
        return "off"
    return s if s in MODES else DEFAULT_MODE


def _one(v) -> str:
    return " ".join(str(v or "").split())


def _lid(row: dict) -> str:
    return _one(row.get("id") or str(row.get("ref") or "").split("/")[-1])


def agent_of(row: dict) -> str:
    return _one(row.get("agent") or str(row.get("ref") or "").split("/")[0].split("@")[0])


def failures(row: dict, owner: str = "", agents=None) -> list:
    """The task-writing rule's lines for this loop: loops.task_check itself, run on the row (the
    roll-up row carries next, done_when, first_step and context), so a row from any Mac, on any
    code, is judged by the same rule. agents: every fleet agent name (who may own a Next line)."""
    lp = dict(row, id=_lid(row))
    return L.task_check(lp, owner, agent_of(row), list(agents) if agents else None)


def missing(fails: list) -> list:
    out = []
    for w in fails:
        low = w.casefold()
        k = next((k for t, k in _MISSING_OF if t in low), "")
        if k and k not in out:
            out.append(k)
    return out


def _next_is_owners(row: dict, owner: str, agents=None) -> bool:
    """The Next line's owner is him, or nobody the fleet knows (the loop waits on him)."""
    who = L.next_owner(_one(row.get("next")), owner, agent_of(row), list(agents) if agents else None)
    return who in ("owner", "")


def is_question(row: dict) -> bool:
    shape = _one(row.get("shape")).casefold()
    return shape in QUESTION_SHAPES and _one(row.get("kind")).casefold() != "to-do"


def is_task(row: dict, owner: str = "", agents=None) -> bool:
    if not isinstance(row, dict) or str(row.get("status") or "open") != "open":
        return False
    if not _one(row.get("next")) or is_question(row):
        return False
    return _next_is_owners(row, owner, agents)


def front_key(agent: str, lid: str) -> str:
    return f"{_one(agent).casefold()}|{_one(lid).upper()}"


def in_front_of(events: list, now: float, window_s: float = IN_FRONT_S) -> set:
    """front_key of every loop an agent is ready with in a live round that has not ended
    (live-rounds.jsonl rows: round-ready with agent and loop, round-end), within window_s."""
    ready, ended = {}, set()
    for e in events or []:
        if not isinstance(e, dict):
            continue
        rid = str(e.get("round") or "")
        if e.get("event") == "round-end":
            ended.add(rid)
        elif e.get("event") == "round-ready" and e.get("loop") and e.get("agent"):
            ready.setdefault(rid, set()).add(front_key(e["agent"], e["loop"]))
            ready.setdefault("_at" + rid, set()).add(float(e.get("ts") or 0))
    out = set()
    for rid, keys in ready.items():
        if rid.startswith("_at") or rid in ended:
            continue
        if max(ready.get("_at" + rid) or {0}) >= now - window_s:
            out |= keys
    return out


def sig(row: dict) -> str:
    """What the check reads, so a rewritten loop is told apart from the one that was held."""
    parts = [_one(row.get(k)) for k in ("next", "done_when", "first_step", "context", "outcome")]
    return hashlib.sha1("\x1f".join(parts).encode()).hexdigest()[:12]


def candidate(row: dict, fails: list, key: str = "") -> dict:
    return {"ref": key or str(row.get("ref") or ""), "agent": agent_of(row),
            "machine": _one(row.get("machine")), "id": _lid(row), "title": _one(row.get("title")),
            "next": _one(row.get("next")), "fails": fails, "missing": missing(fails), "sig": sig(row)}


def row_key(row: dict) -> str:
    """One loop across the fleet: "<agent>@<machine>/L-n" (loopfeed.ref)."""
    return f"{agent_of(row)}@{_one(row.get('machine'))}/{_lid(row)}"


def check(rows: list, owner: str = "", in_front=(), agents=None) -> dict:
    """{"tasks": n, "failing": [candidate...], "exempt_in_front": [refs]} over feed rows."""
    front = set(in_front or ())
    n, failing, exempt = 0, [], []
    for row in rows or []:
        if not is_task(row, owner, agents):
            continue
        n += 1
        fails = failures(row, owner, agents)
        if not fails:
            continue
        if front_key(agent_of(row), _lid(row)) in front:
            exempt.append(row_key(row))
            continue
        failing.append(candidate(row, fails, row_key(row)))
    return {"tasks": n, "failing": failing, "exempt_in_front": exempt}


def report(res: dict, examples: int = 3) -> dict:
    """The report-only numbers: how many would be held, by agent, with examples."""
    by = {}
    for c in res.get("failing") or []:
        k = f"{c['agent']}@{c['machine']}"
        by[k] = by.get(k, 0) + 1
    return {"tasks": int(res.get("tasks") or 0), "would_hold": len(res.get("failing") or []),
            "by_agent": dict(sorted(by.items(), key=lambda kv: -kv[1])),
            "examples": [{k: c[k] for k in ("ref", "next", "missing", "fails")}
                         for c in (res.get("failing") or [])[:examples]],
            "exempt_in_front": list(res.get("exempt_in_front") or [])}


def run_pass(state: dict, res: dict, present: set, down: set, now: float, mode: str,
             hold_hours: float = HOLD_HOURS) -> tuple:
    """One pass over the check's result. state: {"holds": {ref: rec}}. present: refs of every open
    loop on him now (the feed's rows). down: Macs that did not answer (their holds are kept as they
    are). Returns (state, actions); actions are {"do": "hold" | "release", ...} for the glue to tell
    and log. In report mode only state["report"] changes."""
    state = state if isinstance(state, dict) else {}
    holds = state.get("holds") if isinstance(state.get("holds"), dict) else {}
    state["holds"] = holds
    state["report"] = dict(report(res), at=now, mode=mode)
    if mode != "enforce":
        return state, []
    acts = []
    failing = {c["ref"]: c for c in res.get("failing") or []}
    for ref, c in failing.items():
        rec = holds.get(ref)
        if rec is None:
            holds[ref] = {"ref": ref, "agent": c["agent"], "machine": c["machine"], "id": c["id"],
                          "title": c["title"], "next": c["next"], "missing": c["missing"],
                          "fails": c["fails"], "sig": c["sig"], "first": now, "state": "held"}
            acts.append({"do": "hold", **holds[ref]})
        elif rec.get("state") == "held":
            rec.update(missing=c["missing"], fails=c["fails"], next=c["next"], sig=c["sig"])
            if hold_hours and now - float(rec.get("first") or now) >= hold_hours * 3600:
                rec.update(state="released", released={"at": now, "why": "timeout"})
                acts.append({"do": "release", "why": "timeout", **rec})
    for ref, rec in list(holds.items()):
        if ref in failing or str(rec.get("machine") or "").casefold() in down:
            continue
        why = "fixed" if ref in present else "gone"
        if rec.get("state") == "held":
            rec.update(state="released", released={"at": now, "why": why})
            acts.append({"do": "release", "why": why, **rec})
        holds.pop(ref, None)  # it passed or left: a later failure is a new hold
    return state, acts


def hold_rows(rows: list, state: dict) -> list:
    """The feed's rows with held tasks marked (task_hold) and timeout releases flagged
    (task_released); copies only where marked."""
    holds = (state or {}).get("holds") if isinstance((state or {}).get("holds"), dict) else {}
    out = []
    for row in rows or []:
        rec = holds.get(row_key(row)) if isinstance(row, dict) else None
        if rec and rec.get("state") == "held":
            row = dict(row, task_hold={k: rec.get(k) for k in
                                       ("first", "missing", "fails", "clarifier", "item_id", "told_at")
                                       if rec.get(k) is not None})
        elif rec and rec.get("state") == "released" and (rec.get("released") or {}).get("why") == "timeout":
            row = dict(row, task_released={"at": rec["released"]["at"], "missing": rec.get("missing"),
                                           "why": "timeout"})
        out.append(row)
    return out


def say_fails(rec: dict) -> str:
    return " ".join(rec.get("fails") or []) or "its next action does not meet the task-writing rule"


def agent_text(rec: dict, owner: str, clarifier: str, hold_hours: float = HOLD_HOURS) -> str:
    """The one note to the loop's own agent when its task is held."""
    via = (f" {clarifier} (the clarifier) has it too and may send it back with questions"
           f"{' as ' + rec['item_id'] if rec.get('item_id') else ''}."
           if clarifier else "")
    return (f"[task held {rec.get('id')}] Your {rec.get('id')} ('{rec.get('next')}') is held from "
            f"{owner} because it does not meet the task-writing rule: {say_fails(rec)}.{via} Fix its "
            f"lines in OPEN_LOOPS.md and it reaches {owner} on the next read. If nothing changes it "
            f"reaches him anyway after {int(hold_hours)} hours, marked as unclear.")


def clarifier_text(rec: dict, owner: str, hold_hours: float = HOLD_HOURS) -> str:
    """The one note to the clarifier when the fleet hands it a held task."""
    return (f"[task to clarify {rec.get('item_id') or ''}] The fleet held {rec.get('agent')}'s "
            f"{rec.get('id')} ('{rec.get('next')}') from {owner}: {say_fails(rec)} Missing: "
            f"{', '.join(rec.get('missing') or []) or 'see above'}. Draft the fix for {rec.get('agent')}, or "
            f"send it back with task_bounce(source=\"{rec.get('agent')}\", item_id=\""
            f"{rec.get('item_id') or ''}\", missing=...) saying what is missing. It is released as soon "
            f"as the loop's lines pass, or after {int(hold_hours)} hours with a flag.")
