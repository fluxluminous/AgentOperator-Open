"""Poke agents (the owner, Dec 17, 2026, V-177 in docs/features/voice-app.md).


POST /api/poke {"group": [session ids] | null, "left_out": [session ids]} from the Flow button's hold
menu. group: the selected group's agents (null: everyone). left_out: the agents the page leaves out of
rounds (the operator, rapidExcludeOperator); skipped unless they are in the group. Each target agent
gets the poke message (fleet/liveround.py POKE, first line `[poke: what do you need]`) through
`fleet.py poke`, the Lightning round prepare's sending path (inbox plus the safe wake, never typed
over unsent text or a menu). Archived, closed and out-of-usage sessions are skipped, and an agent
poked in the last 5 minutes is not poked again. No round starts and he is moved nowhere: an agent that
then asks joins his line as any ask does. The answer comes at once; the sends run in the background.
Every poke is logged in the bridge log (poke: who was poked, who was skipped and why).
"""
from __future__ import annotations

import asyncio
import json
import logging
import sys
import time
from pathlib import Path

from fastapi import APIRouter, Request

from . import procs

log = logging.getLogger("fleetvoice.poke")
router = APIRouter()

FLEET_SRC = Path(__file__).resolve().parents[3] / "fleet"
GUARD_S = 300.0       # at most one poke per agent per 5 minutes
RUN_TIMEOUT_S = 90.0  # the whole fleet.py poke run (its ssh sends have 20 s)


def agent_of(r: dict) -> str:
    """The fleet name a roster row's agent goes by: its persona, else its name."""
    return str(r.get("persona") or r.get("name") or "").strip()


def pick(rows: list, group, left_out, last: dict, now: float) -> tuple[list, dict]:
    """(targets [{"agent", "machine", "session_id"}], skipped {agent: why}). group None: everyone.
    last: {(agent, machine) casefolded: time of its last poke}."""
    want = None if group is None else {str(x) for x in group}
    out_ = {str(x) for x in left_out or []}
    rows = [r for r in rows or [] if isinstance(r, dict) and r.get("session_id")]
    # The main session of an agent first, then a live one, then the newest: one poke per agent.
    rows.sort(key=lambda r: (not r.get("persona_main"), not r.get("live"), -(r.get("last_active") or 0)))
    targets, skipped, seen = [], {}, set()
    for r in rows:
        sid = str(r["session_id"])
        if want is not None and sid not in want:
            continue
        agent, machine = agent_of(r), str(r.get("machine") or "")
        if not agent:
            continue
        key = (agent.casefold(), machine.casefold())
        if key in seen:
            continue
        why = ("archived" if r.get("archived") else "closed" if r.get("state") == "closed"
               else "cannot work now" if r.get("cannot_work")
               else "left out of rounds" if want is None and sid in out_
               else "poked a moment ago" if now - float(last.get(key) or 0) < GUARD_S else "")
        if why:
            if not (r.get("archived") or r.get("state") == "closed"):
                seen.add(key)  # a live row decides for the agent; an archived copy never does
            skipped.setdefault(agent, why)
            continue
        seen.add(key)
        skipped.pop(agent, None)
        targets.append({"agent": agent, "machine": machine, "session_id": sid})
    return targets, skipped


async def run_poke(targets: list) -> dict:
    """fleet.py poke on this Mac, at low priority (it goes on over ssh to other Macs)."""
    proc = await asyncio.create_subprocess_exec(
        "nice", "-n", "10", sys.executable, str(FLEET_SRC / "fleet.py"), "poke",
        "--targets", json.dumps([{"agent": t["agent"], "machine": t["machine"]} for t in targets]),
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, start_new_session=True)
    out, _ = await procs.communicate(proc, RUN_TIMEOUT_S)
    return json.loads((out or b"").decode(errors="replace").strip().splitlines()[-1])


_tasks: set = set()


async def _send(app, targets: list) -> None:
    runner = getattr(app.state, "poker", None) or run_poke
    try:
        res = await runner(targets)
    except Exception as e:  # noqa: BLE001  logged; his next poke (after 5 minutes) asks again
        res = {"ok": False, "error": f"{type(e).__name__}: {str(e)[:120]}"}
    res = res if isinstance(res, dict) else {"ok": False, "error": "no answer"}
    log.info("poke-sent: %s", json.dumps({k: res.get(k) for k in ("ok", "asked", "failed", "unwoken", "error")
                                          if res.get(k)}))


@router.post("/api/poke")
async def poke(request: Request):
    try:
        b = await request.json()
    except ValueError:
        b = {}
    b = b if isinstance(b, dict) else {}
    group = b.get("group") if isinstance(b.get("group"), list) else None
    left_out = b.get("left_out") if isinstance(b.get("left_out"), list) else []
    mgr = getattr(request.app.state, "mgr", None)
    rows = list(getattr(mgr, "_last_rows", None) or [])
    if not rows and mgr is not None:
        try:
            rows = await mgr.roster()
        except Exception as e:  # noqa: BLE001
            log.info("poke: no roster: %r", e)
    last = getattr(request.app.state, "poke_last", None)
    if last is None:
        last = request.app.state.poke_last = {}
    now = time.time()
    targets, skipped = pick(rows, group, left_out, last, now)
    for t in targets:
        last[(t["agent"].casefold(), t["machine"].casefold())] = now
    recent = sum(1 for w in skipped.values() if w == "poked a moment ago")
    log.info("poke: %s", json.dumps({"group": "all" if group is None else len(group),
                                     "poked": [f"{t['agent']}@{t['machine']}" for t in targets],
                                     "skipped": skipped}))
    if targets:
        t = asyncio.get_running_loop().create_task(_send(request.app, targets))
        _tasks.add(t)
        t.add_done_callback(_tasks.discard)
    return {"ok": True, "poked": len(targets), "recent": recent,
            "skipped": {w: sum(1 for x in skipped.values() if x == w) for w in set(skipped.values())}}
