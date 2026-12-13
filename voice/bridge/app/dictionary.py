"""The dictionary on the phone (Dec 12, 2026): see it, add to it, take from it, and learn from his edits.

The owner, Dec 12: [the owner's words, omitted]




And on how it learns: "Maybe there's a small pop-up that says add the dictionary that you can
select yes on within a few seconds." So nothing is added without his Yes (the page decides when
to ask, web/dictlearn.js); this module stores what he said yes to or added by hand.

The dictionary is the fleet's names list (fleet/namebook.py, ~/.agentoperator/fleet/names.json):
a name with its heard_as forms, put back by the bridge after transcription (heardas.py). Written
under the same lock file as fleet.py's _names_edit, with a line in names.jsonl.

  GET  /api/dictionary            {"ok", "entries": [{"heard", "meant", "learned"}]}
  POST /api/dictionary            {"heard", "meant", "learned"} -> {"ok", "meant", "heard", "note"?}
  POST /api/dictionary/remove     {"heard", "meant"} -> {"ok", "removed"}

Agent names (every session's name, expected name and nickname) are always in it: the live roster
is read for each request and merged in (dictation_names), never written, never shown on the
screen. A correction of an agent name ("DeskPot" for "DeskBot") is his, so it is shown.
A heard form that is ordinary words ("calm spot") is never stored (heard_problem: putting it back
would change ordinary speech); the name is still added and the page is told why in plain words.
Each change is logged (heard -> meant, learned or by hand), never a message.
"""

from __future__ import annotations

import fcntl
import json
import logging
import os
import re
import socket
import time

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from . import attention

log = logging.getLogger("fleetvoice.dictionary")
router = APIRouter()

WHO = {"name": "owner (phone)", "via": "phone"}
_SUFFIX = re.compile(r"\s*\([^)]*\)\s*$")


def _nb():
    return attention._load("namebook")


def _path():
    return attention.fleet_dir() / "names.json"


def _words() -> frozenset:
    from . import namefix

    return namefix.dictionary()


def _read() -> dict:
    d = attention._json(_path())
    if not isinstance(d.get("entries"), dict):
        d["entries"] = {}
    d.setdefault("v", 1)
    return d


def _edit(mutate) -> dict:
    """mutate(doc) under names.lock (the same lock as fleet.py); the file is written when it says changed."""
    p = _path()
    p.parent.mkdir(parents=True, exist_ok=True)
    with open(p.with_suffix(".lock"), "w") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)
        doc = _read()
        out = mutate(doc)
        if out.get("changed"):
            tmp = p.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(doc, indent=1))
            os.replace(tmp, p)
        return out


def _journal(event: str, name: str, **extra) -> None:
    try:
        with (attention.fleet_dir() / "names.jsonl").open("a") as f:
            f.write(json.dumps({"at": time.time(), "event": event, "name": name, "by": WHO["name"],
                                "machine": socket.gethostname().split(".")[0], **extra}) + "\n")
    except OSError:
        pass


def agent_names(sessions) -> list:
    """Every agent's name (its own name, without a trailing "(Mac)"), expected name and nicknames
    from the roster, spelled once, in roster order."""
    nb = _nb()
    out, seen = [], set()

    def put(n):
        c = nb.clean_name(_SUFFIX.sub("", str(n or "")).strip())
        if c and len(c) >= 3 and nb.fold(c) not in seen:
            seen.add(nb.fold(c))
            out.append(c)
    for s in sessions or []:
        if not isinstance(s, dict) or s.get("scratch") or s.get("internal"):
            continue
        if s.get("name_source") in ("claude", "persona"):
            put(s.get("name"))
        put(s.get("expected_name"))
        for n in s.get("nicknames") or []:
            put(n)
    return out


async def roster_agents(request: Request) -> list:
    m = getattr(request.app.state, "mgr", None)
    if m is None:
        return []
    try:
        return agent_names(await m.roster())
    except Exception:  # noqa: BLE001  the agents are a bonus here: the list still answers
        log.exception("dictionary: roster unreadable")
        return []


def rows(entries: dict, agents=()) -> list:
    """What the screen shows: each heard -> meant pair, and each name with none, but never a bare
    agent name (an agent entry, or a name in the roster)."""
    nb = _nb()
    hide = {nb.fold(a) for a in agents}
    out = []
    for e in (entries or {}).values():
        if not isinstance(e, dict) or not e.get("name"):
            continue
        learned = {nb.fold(x) for x in e.get("learned_heard") or []}
        heard = [h for h in e.get("heard_as") or [] if nb.fold(h) != nb.fold(e["name"])]
        for h in heard:
            out.append({"heard": h, "meant": e["name"], "learned": nb.fold(h) in learned})
        if not heard and e.get("kind") != "agent" and nb.fold(e["name"]) not in hide:
            out.append({"heard": "", "meant": e["name"], "learned": bool(e.get("learned"))})
    return sorted(out, key=lambda r: (nb.fold(r["meant"]), nb.fold(r["heard"])))


def add(doc: dict, heard, meant, learned: bool, now: float, agents=(), words=frozenset()) -> dict:
    """Add meant (and heard as its mishearing when it can be used). {"changed", "meant", "heard",
    "note"} or {"refused", "why"}."""
    nb = _nb()
    name = nb.clean_name(meant)
    if not name:
        return {"refused": "bad_name", "why": "That cannot go in the dictionary: a word or name of up to 60 letters."}
    ents = doc.setdefault("entries", {})
    h = nb.clean_name(heard)
    if h and nb.fold(h) == nb.fold(name):
        h = ""
    note = ""
    if h:
        why = nb.heard_problem(h, name, ents, words)
        if why:
            log.info("dictionary: heard form not kept %r -> %r: %s", h, name, why)
            note = (f'"{name}" is in the dictionary. "{h}" is ordinary words, so it is not changed '
                    "when you say it.") if nb.ordinary(h, words) else \
                f'"{name}" is in the dictionary. "{h}" already stands for another name, so it is left as it is.'
            h = ""
    kind = (ents.get(nb.fold(name)) or {}).get("kind") or \
        ("agent" if nb.fold(name) in {nb.fold(a) for a in agents} else "other")
    by = dict(WHO, machine=socket.gethostname().split(".")[0])
    r = nb.add(doc, name, kind, by, now, heard_as=h, words=words)
    if r.get("refused"):
        return r
    e = r["entry"]
    changed = bool(r.get("created")) or not r.get("same")
    if learned:
        if r.get("created"):
            e["learned"] = True
        if h:
            lh = list(e.get("learned_heard") or [])
            if nb.fold(h) not in {nb.fold(x) for x in lh}:
                e["learned_heard"] = lh + [h]
                changed = True
    return {"changed": changed, "meant": e["name"], "heard": h, "note": note, "created": bool(r.get("created"))}


def remove(doc: dict, heard, meant) -> dict:
    """Take one row away: a heard form from its name, or a name with no heard form. A name that
    only came in with a learned correction goes with it."""
    nb = _nb()
    ents = doc.setdefault("entries", {})
    e = ents.get(nb.fold(meant))
    if not isinstance(e, dict):
        return {"refused": "not_found", "why": "That is no longer in the dictionary."}
    h = nb.fold(heard)
    if h:
        keep = [x for x in e.get("heard_as") or [] if nb.fold(x) != h]
        if len(keep) == len(e.get("heard_as") or []):
            return {"refused": "not_found", "why": "That is no longer in the dictionary."}
        e["heard_as"] = keep
        e["learned_heard"] = [x for x in e.get("learned_heard") or [] if nb.fold(x) != h]
        e["updated_at"] = time.time()
        if not keep and e.get("learned") and e.get("kind") != "agent":
            ents.pop(nb.fold(meant), None)
        return {"changed": True, "removed": heard}
    ents.pop(nb.fold(meant), None)
    return {"changed": True, "removed": e.get("name") or meant}


@router.get("/api/dictionary")
async def get_dictionary(request: Request):
    agents = await roster_agents(request)
    out = rows(_read()["entries"], agents)
    return JSONResponse({"ok": True, "entries": out}, headers={"Cache-Control": "no-store"})


@router.post("/api/dictionary")
async def post_dictionary(request: Request):
    try:
        b = await request.json()
    except ValueError:
        b = {}
    b = b if isinstance(b, dict) else {}
    agents = await roster_agents(request)
    words = _words()
    learned = b.get("learned") is True
    r = _edit(lambda d: add(d, b.get("heard"), b.get("meant"), learned, time.time(), agents, words))
    if r.get("refused"):
        log.info("dictionary: not added (%s)", r["refused"])
        return JSONResponse({"ok": False, "why": r["why"]}, status_code=400)
    how = "learned from an edit" if learned else "added by hand"
    log.info("dictionary: %s %s%s", how, f"{r['heard']} -> " if r["heard"] else "", r["meant"])
    if r["changed"]:
        _journal("learned" if learned else "added", r["meant"], **({"heard_as": r["heard"]} if r["heard"] else {}))
    return {"ok": True, "meant": r["meant"], "heard": r["heard"], **({"note": r["note"]} if r["note"] else {})}


@router.post("/api/dictionary/remove")
async def remove_dictionary(request: Request):
    try:
        b = await request.json()
    except ValueError:
        b = {}
    b = b if isinstance(b, dict) else {}
    r = _edit(lambda d: remove(d, str(b.get("heard") or ""), str(b.get("meant") or "")))
    if r.get("refused"):
        return JSONResponse({"ok": False, "why": r["why"]}, status_code=404)
    log.info("dictionary: removed %s%s", f"{b.get('heard')} -> " if b.get("heard") else "", b.get("meant"))
    _journal("removed", str(b.get("meant") or ""), **({"heard_as": b["heard"]} if b.get("heard") else {}))
    return {"ok": True, "removed": r["removed"]}
