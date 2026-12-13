"""The list round (L-154, 2026-12-06): his own lists, one item at a time, spoken, one answer each.

Its own count, never on the bolt (Lightning round is for what can be acted on at once). Its entry is
the open loops list (the bolt held): a section per list under the agents' loops.

A list is a feed, written by its own agent and read here IN PLACE at request time (never copied:
no cache on disk, nothing of its text in a log; ids, counts and decisions only). The product has
one built-in feed; an extension adds more (extensions.py list_feed, FEED_SPEC below):
  todos     the to-do agent's `state/app/round.json` {version, date, not_before, weekend,
            round_done, items: [{slug, spoken, estimate_min, kind quick|project, why, assignee,
            prompt}]}
Where each lives is per Mac config (list-round.json in the fleet folder, or the path in
FLEETVOICE_LISTROUND_CONFIG, over each feed's defaults): a machine that is not this one is read
over the fleet's own ssh (hosts.json, BatchMode). A missing, unreadable or malformed file is an
empty feed with its error (logged, no text); unknown fields are ignored; a field a feed marks not
aloud (`not_aloud: [field...]`) is never passed to the page.

Answers leave as ONE fleet message per answer to the feed's agent (fleet.py msg), never to a
person. To-do answers leave as exactly one line in the to-do agent's fixed form, nothing else,
labelled "voice-bridge todo-round":
  "[todo <slug>] done | doing start: <ISO> | done end: <ISO> | doing end: <ISO> | date: <his words>
  | hand: <agent> | drop | keep | said: <his words>", and "[todo more]"

    GET  /api/listround          {on, mode, feeds: [every feed's name, in order], <name>: feed|null
                                 for each (null: that list is off)}; each feed also carries agent
                                 and machine (whose its own file's items are), kind (its loop kind:
                                 to-do for todos) and sid when that agent has a session
    POST /api/listround/answer   {feed, id, hash?, decision, arg?, heard?, voice?, text?}
                                 -> {ok, sent} | 409 {ok: false, sent: false, why}

Each section also holds every other agent's open loop of the feed's kind (`Kind: to-do` for
todos; loop_items: id "loop:<ref>", read from the bridge's cached fleet loop feed), answered as any
loop is: decision "answer", text "[loop L-n] his words" to that agent (_answer_loop). Such a loop
tagged for a context he is not in now carries ctx_held (herenow.py): the round (web/listroundrun.js)
passes it by, the section's count and list keep it.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import json
import logging
import os
import re
import shlex
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

log = logging.getLogger("fleetvoice.listround")

SETTING = "listRound"
ALL = "all"
DEFAULT_MODE = ALL
MAX_BYTES = 512 * 1024
BATCH = 5              # a feed's batch size when it does not count its items (FEED_SPEC batch)
CONFIG_NAME = "list-round.json"
CONFIG_ENV = "FLEETVOICE_LISTROUND_CONFIG"
LABEL = "voice-bridge list round"  # a fleet message's label when a feed gives none
SLUG = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$")
OWNERS = {"", "me", "owner", "self", "him"}  # with this install's owner by name (owners())
RESERVED = ("off", ALL, "both", "feeds", "on", "mode")  # never a feed's name (response keys, modes)

# A list feed (extensions.py list_feed(name, spec)); the built-in todos below is one too.
FEED_SPEC = """
    kind          its loop kind: the fleet loop feed's `why` for loops of this list, and the kind the
                  page and the live round give its items (one lower-case word, e.g. "to-do")
    defaults      {machine, agent, ...its own keys (path, dir)}: per Mac config over these
    label         the fleet message label of its answers
    read          async (reader: Reader, cfg) -> feed {ok, items, ...} | {ok: False, error, items: []}
    answer        async (request, b: AnswerReq, cfg) -> {ok, sent, ...} | JSONResponse (refuse());
                  every answer that is not a loop answer ("loop:<ref>" ids are the product's)
    after_read    optional (feed) -> feed, before the context hold (e.g. leave out answered items)
    context_of    optional (item) -> a context tag for an item with none of its own (herenow.py)
    loop_fields   optional {field: value} added to each fleet loop item of this list
    batch         None: the feed's batch is its item count; a number: the batch it falls back to
"""


def _one(v, cap: int = 2000) -> str:
    return " ".join(str(v or "").split())[:cap]


def _minutes(v):
    try:
        n = int(v)
    except (TypeError, ValueError):
        return None
    return n if 0 < n < 100000 else None


def check_spec(name: str, spec) -> dict:
    """A feed spec as kept, or raises ValueError (extensions.py: the extension then adds nothing)."""
    if not isinstance(spec, dict):
        raise ValueError(f"list feed {name}: spec is a dict")
    kind = str(spec.get("kind") or "")
    if not re.fullmatch(r"[a-z][a-z-]{0,20}", kind):
        raise ValueError(f"list feed {name}: kind is one lower-case word")
    for k in ("read", "answer"):
        if not callable(spec.get(k)):
            raise ValueError(f"list feed {name}: {k} must be callable")
    for k in ("after_read", "context_of"):
        if spec.get(k) is not None and not callable(spec[k]):
            raise ValueError(f"list feed {name}: {k} must be callable")
    d = spec.get("defaults") or {}
    if not isinstance(d, dict) or not all(isinstance(v, str) for v in d.values()):
        raise ValueError(f"list feed {name}: defaults is {{key: text}}")
    b = spec.get("batch")
    if b is not None and (isinstance(b, bool) or not isinstance(b, int) or b < 1):
        raise ValueError(f"list feed {name}: batch is None or a whole number")
    return {"kind": kind, "defaults": dict(d), "label": _one(spec.get("label"), 80) or LABEL,
            "read": spec["read"], "answer": spec["answer"], "after_read": spec.get("after_read"),
            "context_of": spec.get("context_of"), "loop_fields": dict(spec.get("loop_fields") or {}),
            "batch": b}


def fleet_dir() -> Path:
    return Path(os.environ.get("FLEETVOICE_FLEET_DIR") or Path.home() / ".agentoperator" / "fleet")


def feeds() -> list:
    """[(name, spec)] of every list, in order: the built-in ones, then each extension's."""
    from . import extensions
    return list(BUILTIN.items()) + extensions.feeds()


def feed(name: str) -> dict | None:
    return dict(feeds()).get(name)


def names() -> tuple:
    return tuple(n for n, _ in feeds())


def kinds() -> tuple:
    """Every list's loop kind, in feed order (the live round's item kinds, the loop feed's lists)."""
    out = []
    for _, s in feeds():
        if s["kind"] not in out:
            out.append(s["kind"])
    return tuple(out)


def modes() -> list:
    return ["off", *names(), ALL]


def mode_of(v) -> str:
    v = str(v or "").strip().lower()
    if v == "both":  # the value before lists were feeds: every list
        return ALL
    return v if v in modes() else DEFAULT_MODE


def feeds_of(mode: str) -> tuple:
    m = mode_of(mode)
    return () if m == "off" else names() if m == ALL else (m,)


def config() -> dict:
    """Per Mac: list-round.json in the fleet folder (or FLEETVOICE_LISTROUND_CONFIG; an extension
    may name an older file, extensions.py file_alias) over each feed's defaults."""
    from . import extensions
    p = extensions.file_path(CONFIG_NAME, fleet_dir(), CONFIG_ENV)
    try:
        d = json.loads(p.read_text())
    except (OSError, ValueError):
        d = {}
    out = {}
    for k, spec in feeds():
        own = d.get(k) if isinstance(d, dict) and isinstance(d.get(k), dict) else {}
        out[k] = {**spec["defaults"], **{kk: vv for kk, vv in own.items() if isinstance(vv, str)}}
    return out


# ---------------------------------------------------------------- the files (pure shaping)

def _hidden(item: dict) -> set:
    """The fields this item marks not aloud (never spoken, never shown)."""
    na = item.get("not_aloud")
    if isinstance(na, str):
        na = [na]
    return {str(x).strip().lower() for x in na or [] if str(x).strip()}


_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
          "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen",
          "nineteen", "twenty"]


def minutes_words(n: int) -> str:
    """"about ten minutes" (the brief's own example); digits past twenty."""
    w = _WORDS[n] if 0 <= n < len(_WORDS) else str(n)
    return f"about {w} minute{'s' if n != 1 else ''}"


STALE_S = 24 * 3600  # a to-do file whose generated_at is older than a day is stale: no round from it


def _stale(generated_at, now: dt.datetime | None) -> bool:
    if not generated_at:
        return False
    try:
        g = dt.datetime.fromisoformat(str(generated_at).replace("Z", "+00:00"))
    except ValueError:
        return False
    now = now or dt.datetime.now(dt.timezone.utc)
    if g.tzinfo is None:
        g = g.astimezone()
    return (now - g).total_seconds() > STALE_S


def owners() -> set:
    """The assignee words that mean him: OWNERS and his name (site.json owner_name)."""
    from . import site
    return OWNERS | {site.owner_name("").casefold()}


def todos_view(d, now: dt.datetime | None = None) -> dict:
    """The to-do agent's round.json as the page gets it: only the fields the round uses, his own
    items only (another person's item is never asked of him), each with the line to speak."""
    if not isinstance(d, dict) or not isinstance(d.get("items", []), list):
        return {"ok": False, "error": "malformed", "items": []}
    if _stale(d.get("generated_at"), now):
        return {"ok": False, "error": "stale", "items": []}
    items, skipped = [], {}
    def skip(why):
        skipped[why] = skipped.get(why, 0) + 1
    for it in d.get("items") or []:
        if not isinstance(it, dict):
            skip("malformed")
            continue
        slug = str(it.get("slug") or "").strip()
        if not SLUG.match(slug):
            skip("no-slug")
            continue
        if _one(it.get("assignee")).casefold() not in owners():
            skip("someone-else")
            continue
        hide = _hidden(it) | ({"prompt", "spoken"} if it.get("aloud") is False else set())
        est = _minutes(it.get("estimate_min"))
        prompt = _one(it.get("prompt"), 600) if "prompt" not in hide else ""
        spoken = _one(it.get("spoken"), 300) if "spoken" not in hide else ""
        if not prompt and spoken:  # the brief's line: the spoken title plus the estimate
            prompt = f"{spoken.rstrip('.')}, {minutes_words(est)}." if est else (
                spoken if spoken.endswith((".", "?", "!")) else f"{spoken}.")
        if not prompt:
            skip("no-line")
            continue
        kind = str(it.get("kind") or "quick").lower()
        items.append({"feed": "todos", "id": slug, "line": prompt, "title": spoken,
                      "estimate_min": est, "kind": kind if kind in ("quick", "project") else "quick",
                      "not_before": _one(it.get("not_before"), 40),
                      **({"context": _one(it.get("context"), 40)} if it.get("context") else {})})
    return {"ok": True, "items": items, "skipped": skipped, "date": _one(d.get("date"), 20),
            "not_before": _one(d.get("not_before"), 40), "weekend": bool(d.get("weekend")),
            "round_done": bool(d.get("round_done")) and not items,
            "batch": len(items) or None, "version": d.get("version")}


# ---------------------------------------------------------------- the fleet's loops of a list's kind
# Dec 7, 2026: a loop of any other agent marked `Kind: to-do` (or titled "To-do:") was left out of
# Lightning round, the open loops list's agent rows and one-agent rounds ("their own round"), but
# this round read only the lists' own files, so it was shown nowhere (F-093). So each such loop is
# an item of its section here, after the feed's own items. The feed's own agent's loops are left
# out (its file is their place here). Deferred, dismissed, Later and just-answered loops stay out,
# as in Lightning round. His answer goes to that agent as "[loop L-n] ..." (post_answer), like any
# loop answer.

LOOP_PREFIX = "loop:"


def loop_items(res: dict | None, feed: str, own_agent: str = "", *, answered: dict | None = None,
               dismissed: dict | None = None, later: dict | None = None, rows: list | None = None,
               now: float = 0.0, contexts: list | None = None) -> list:
    """The fleet loop feed's open loops of this section's kind (fleet loopfeed `all`, why the
    feed's kind), as items of the section: id "loop:<ref>", the line Lightning round would say, and
    loop {ref, sig, id, agent, machine, sid, confirmed}. In the fleet's order. contexts: where he
    is now (herenow.py; None: the filter is off): a loop tagged for another context carries
    ctx_held (the round passes it by, the section's count keeps it; GTD pass 1b)."""
    from . import herenow
    from . import loopfeed as lf
    spec = dict(feeds()).get(feed)
    if spec is None:
        return []
    F = lf._feed()
    why = spec["kind"]
    own = str(own_agent or "").casefold()
    out = []
    for it in (res or {}).get("all") or []:
        if not isinstance(it, dict) or it.get("why") != why or not it.get("ref"):
            continue
        if own and str(it.get("agent") or "").casefold() == own:
            continue  # the feed's own list holds these
        if it.get("held"):
            continue  # stale, parked or covered (F-051): its agent is asked to recheck it first
        r, s = str(it["ref"]), str(it.get("sig") or "")
        if F.is_dismissed(dismissed, r, s) or lf.later_hides(later, r, now) or \
                F.answered_pending(answered, r, s, now, it.get("confirmed"), it.get("qsig")):
            continue
        line = _one(it.get("say") or it.get("line") or it.get("title"), 600)
        if not line:
            continue
        loop = {"ref": r, "sig": s, "id": str(it.get("id") or ""), "agent": str(it.get("agent") or ""),
                "machine": str(it.get("machine") or ""), "confirmed": str(it.get("confirmed") or ""),
                **({"qsig": str(it["qsig"])} if it.get("qsig") else {}),
                **({"note": _one(it["note"], 300)} if it.get("note") else {}),  # its latest note (Dec 9)
                "sid": lf.session_for(rows or [], it.get("agent"), it.get("machine"))}
        base = {"feed": feed, "id": LOOP_PREFIX + r, "line": line,
                "title": _one(it.get("title"), 300) or line, "estimate_min": _minutes(it.get("estimate_min")),
                "not_before": "", "due": str(it.get("due") or ""), "since": _one(it.get("since"), 20),
                "priority": _one(it.get("priority"), 20), "loop": loop}
        if herenow.held(it, contexts):
            base["ctx_held"] = True
        base.update(spec["loop_fields"])
        out.append(base)
    return out


def hold_own(f: dict | None, contexts: list | None, context_of=None) -> dict | None:
    """The feed's own items held for where he is, as a fleet loop's are (herenow.py; GTD pass 1b):
    an item's own Context tag, else the feed's context_of(item). Held items carry ctx_held: the
    round passes them by while he is elsewhere (driving: voice only), every count keeps them.
    contexts None (the filter off): nothing held."""
    if contexts is None or not isinstance(f, dict) or not f.get("ok"):
        return f
    from . import herenow
    items = []
    for it in f.get("items") or []:
        tag = (it.get("context") if isinstance(it, dict) else "") or (context_of(it) if context_of else "")
        items.append(dict(it, ctx_held=True) if tag and herenow.held({"context": tag}, contexts) else it)
    return dict(f, items=items)


def merge_loops(f: dict | None, loops: list) -> dict | None:
    """The section's feed with the fleet loops after its own items. A feed that could not be read
    (missing, stale) still offers the loops (feed_error keeps why)."""
    if not loops:
        return f
    spec = feed(loops[0]["feed"]) or {}
    counted = spec.get("batch") is None  # its batch is its item count
    f = dict(f or {})
    if f.get("ok"):
        items = list(f.get("items") or []) + loops
        return dict(f, items=items, round_done=False, loops=len(loops),
                    **({"batch": len(items)} if counted else {}))
    return {"ok": True, "items": list(loops), "skipped": {}, "round_done": False, "loops": len(loops),
            "batch": len(loops) if counted else spec.get("batch") or BATCH,
            "feed_error": f.get("error") or "unknown", "not_before": ""}


# ---------------------------------------------------------------- reading in place

def _parse(raw):
    if raw is None:
        return None, "missing"
    if len(raw) > MAX_BYTES:
        return None, "too-large"
    try:
        return json.loads(raw), ""
    except ValueError:
        return None, "malformed"


def _local(path: str):
    p = Path(os.path.expanduser(path))
    try:
        if p.stat().st_size > MAX_BYTES:
            return "x" * (MAX_BYTES + 1)
        return p.read_text(errors="replace")
    except OSError:
        return None


async def _remote(target: str, path: str):
    from . import remote as remote_mod
    rest = path[2:] if path.startswith("~/") else path
    arg = f'"$HOME"/{shlex.quote(rest)}' if path.startswith("~/") else shlex.quote(path)
    rc, out = await remote_mod.ssh(target, f"cat -- {arg} 2>/dev/null", timeout=10)
    return out if rc == 0 else None


class Reader:
    """Reads one feed's file where its config says (this Mac, or another over ssh)."""

    def __init__(self, this_machine: str = "", hosts: dict | None = None):
        self.this = (this_machine or "").casefold()
        self.hosts = hosts or {}

    def _target(self, machine: str):
        m = (machine or "").casefold()
        if not m or m == self.this:
            return None, ""
        t = next((v for k, v in self.hosts.items() if k.casefold() == m), None)
        return (t, "") if t else (None, "unknown-mac")

    def is_here(self, machine: str) -> bool:
        return not self._target(machine)[0]

    async def read(self, machine: str, path: str):
        target, err = self._target(machine)
        if err:
            return None, err
        raw = await _remote(target, path) if target else _local(path)
        return _parse(raw)

    async def todos(self, cfg: dict) -> dict:
        d, err = await self.read(cfg.get("machine", ""), cfg.get("path", ""))
        if err:
            return {"ok": False, "error": err, "items": []}
        return todos_view(d)


# ---------------------------------------------------------------- answers (pure)

def _iso(v) -> str:
    try:
        return dt.datetime.fromisoformat(str(v).replace("Z", "+00:00")).isoformat(timespec="seconds")
    except ValueError:
        return ""


def todo_text(slug: str, decision: str, arg: str = "", at: str = ""):
    """The fleet message for the to-do agent, or None (not a to-do answer)."""
    if decision == "more":
        return "[todo more]"
    if not SLUG.match(slug or ""):
        return None
    tag = f"[todo {slug}]"
    a = _one(arg, 200)
    when = _iso(at)
    if decision == "done":
        return f"{tag} done end: {when}" if when and arg == "end" else f"{tag} done"
    if decision == "doing":
        return f"{tag} doing start: {when}" if when else None
    if decision == "stopped":
        return f"{tag} doing end: {when}" if when else None
    if decision == "date":
        return f"{tag} date: {a}" if a else None
    if decision == "hand":
        return f"{tag} hand: {a}" if a else None
    if decision in ("drop", "keep"):
        return f"{tag} {decision}"
    if decision == "said":  # his own words the list could not place (Dec 8): the agent reads them
        w = _one(arg, 2000)
        return f"{tag} said: {w}" if w else None
    return None


# ---------------------------------------------------------------- routes

router = APIRouter()


def mode(request: Request | None) -> str:
    try:
        from . import extensions
        from . import settings as settings_mod
        extensions.load()  # its settings aliases, before the value is read
        v = settings_mod._store(request).value(SETTING) if request is not None else None
    except Exception:  # noqa: BLE001  no settings store: the default
        v = None
    return mode_of(v)


def reader(request: Request) -> Reader:
    r = getattr(request.app.state, "listround_reader", None)
    if r is not None:
        return r
    m = getattr(request.app.state, "mgr", None)
    hosts = {}
    try:
        hosts = m.hosts_loader() if m is not None else {}
    except Exception:  # noqa: BLE001
        hosts = {}
    return Reader(getattr(m, "machine", "") or "", hosts)


_logged: dict = {}


def _log_feed(name: str, f: dict) -> None:
    """Counts and errors on change only (no text)."""
    held = sum(1 for it in f.get("items") or [] if isinstance(it, dict) and it.get("ctx_held"))
    sig = json.dumps([f.get("ok"), f.get("error"), len(f.get("items") or []), f.get("skipped"), held],
                     sort_keys=True)
    if _logged.get(name) == sig:
        return
    _logged[name] = sig
    if f.get("ok"):
        log.info("listround-feed %s: %s", name, json.dumps({"items": len(f.get("items") or []),
                                                             "skipped": f.get("skipped") or {},
                                                             **({"ctx_held": held} if held else {})}))
    else:
        log.warning("listround-feed-error %s: %s", name, f.get("error"))


async def read_round(request: Request) -> tuple:
    """(mode, {name: feed or None} for every list in order): what GET /api/listround returns."""
    m = mode_of(mode(request))
    all_feeds = feeds()
    out = {n: None for n, _ in all_feeds}
    if m == "off":
        return m, out
    cfg, rd = config(), reader(request)
    fleet = await _fleet_loops(request)
    from . import herenow
    ctx = herenow.current(request)
    on = feeds_of(m)
    for name, spec in all_feeds:
        if name not in on:
            continue
        try:
            f = await spec["read"](rd, cfg[name])
        except Exception as e:  # noqa: BLE001  one list's error never takes the others down
            f = {"ok": False, "error": f"read-failed: {type(e).__name__}", "items": []}
        loops = loop_items(fleet[0], name, cfg[name].get("agent", ""), **fleet[1],
                           **({"contexts": ctx} if ctx is not None else {})) if fleet else []
        _log_feed(f"{name}-loops", {"ok": True, "items": loops})
        if spec["after_read"]:
            f = spec["after_read"](f)
        f = hold_own(f, ctx, spec["context_of"])  # his own items for another context wait
        _log_feed(name, f)
        rows = (fleet[1].get("rows") if fleet else None) or getattr(getattr(request.app.state, "mgr", None), "_last_rows", None) or []
        out[name] = with_owner(merge_loops(f, loops), cfg[name], getattr(rd, "this", ""), rows)
    return m, out


@router.get("/api/listround")
async def get_round(request: Request):
    m, fs = await read_round(request)
    out = {"on": m != "off", "mode": m, "feeds": list(fs)}
    for name, f in fs.items():
        spec = feed(name)
        out[name] = dict(f, kind=spec["kind"]) if isinstance(f, dict) and spec else f
    return out


def with_owner(f: dict | None, cfg: dict, this: str = "", rows: list | None = None) -> dict | None:
    """The section with the agent and Mac its own file's items belong to (the page counts them on
    that agent's row of the Sessions list, web/kindcounts.js; Dec 8). A fleet loop's item carries
    its own (loop.agent, loop.machine). The config's Mac, else this one. sid: that agent's session,
    as a loop's is chosen (loopfeed.py session_for: its main session first, then a live one): Dec 9,
    7:53 PM, a helper session started in an agent's folder stood first in the Sessions list and took
    the section's items, so Lightning round went to a session with no history."""
    if not isinstance(f, dict):
        return f
    from . import loopfeed as lf
    agent, machine = str(cfg.get("agent") or ""), str(cfg.get("machine") or this or "")
    sid = lf.session_for(rows or [], agent, machine) if rows else None
    return dict(f, agent=agent, machine=machine, **({"sid": sid} if sid else {}))


async def _fleet_loops(request: Request):
    """(the fleet loop feed's last read, the stores and rows loop_items applies), or None when it has
    none yet. The bridge's one cached read (loopfeed.Feed): never a fleet run of its own."""
    from . import loopfeed as lf
    import time
    try:
        st = lf._state(request)
        await st.ensure()
    except Exception as e:  # noqa: BLE001  no loops: the files' items as before
        log.warning("listround-loops-error: %s", type(e).__name__)
        return None
    if not isinstance(st.res, dict):
        return None
    rows = getattr(getattr(request.app.state, "mgr", None), "_last_rows", None) or []
    return st.res, {"answered": st.store.read(), "dismissed": st.dismissed.read(),
                    "later": st.later.read(), "rows": rows, "now": time.time()}


class AnswerReq(BaseModel):
    feed: str = Field(max_length=20)
    id: str = Field(default="", max_length=200)
    hash: str = Field(default="", max_length=120)
    decision: str = Field(max_length=20)
    arg: str = Field(default="", max_length=4000)
    heard: str = Field(default="", max_length=4000)
    at: str = Field(default="", max_length=40)
    voice: bool = False  # heard is the phone's own transcript in the round (never typed)
    text: str = Field(default="", max_length=6000)  # a fleet loop's answer: "[loop L-n] ..." (listround.js)


async def send(request: Request, cfg: dict, text: str) -> bool:
    """One fleet message to the feed's agent on its own Mac."""
    fn = getattr(request.app.state, "listround_send", None)
    if fn is not None:
        return await fn(cfg, text)
    from . import newagent
    m = getattr(request.app.state, "mgr", None)
    this = getattr(m, "machine", "") or ""
    machine = cfg.get("machine") or this
    target = None
    if machine.casefold() != this.casefold():
        target = next((v for k, v in (m.hosts_loader() if m else {}).items()
                       if k.casefold() == machine.casefold()), None)
        if not target:
            return False
    try:
        # Priority 1 and woken (Dec 6): the bridge is not a session, so the wake is asked for
        # explicitly.
        rc, out = await newagent.fleet_exec(target, machine, ["msg", cfg.get("agent", ""), text,
                                                              cfg.get("label") or LABEL,
                                                              "--priority", "1", "--wake"], 90)
    except Exception:  # noqa: BLE001
        return False
    return rc == 0 and '"error"' not in (out or "")


def refuse(why: str, b: AnswerReq, event: str = "listround-refused"):
    log.info("%s: %s", event, json.dumps({"feed": b.feed, "id": b.id[:60], "decision": b.decision,
                                         "why": why}))
    return JSONResponse({"ok": False, "sent": False, "why": why}, status_code=409)


@router.post("/api/listround/answer")
async def post_answer(request: Request, b: AnswerReq):
    m = mode(request)
    spec = feed(b.feed)
    if spec is None or b.feed not in feeds_of(m):
        return refuse("off", b)
    cfg = {**config()[b.feed], "label": spec["label"]}
    if b.id.startswith(LOOP_PREFIX):
        return await _answer_loop(request, b, cfg)
    return await spec["answer"](request, b, cfg)


async def _todo_answer(request: Request, b: AnswerReq, cfg: dict):
    text = todo_text(b.id, b.decision, b.arg, b.at)
    if not text:
        return refuse("bad-answer", b)
    ok = await send(request, cfg, text)
    log.info("listround-answer: %s", json.dumps({"feed": b.feed, "id": b.id[:60], "decision": b.decision,
                                                  "sent": ok}))
    return {"ok": ok, "sent": ok}


async def _answer_loop(request: Request, b: AnswerReq, cfg: dict):
    """His answer to a fleet loop of this section: the same path as a Lightning round loop answer.
    "[loop L-n] his words" (the page's text, listround.js loopText) goes to the agent's session
    through the bridge's send (a repeat never typed twice); no session: a fleet message to that
    agent. Once sent, the loop is held out as answered (until the agent stamps a new Confirmed line)
    and his words go into the loop as a dated note on its own Mac, as /api/loops/answered does."""
    import hashlib
    import time
    from . import loopfeed as lf
    if b.decision != "answer":
        return refuse("bad-answer", b)
    fleet = await _fleet_loops(request)
    ref = b.id[len(LOOP_PREFIX):]
    item = next((x for x in (loop_items(fleet[0], b.feed, cfg.get("agent", ""), **fleet[1]) if fleet else [])
                 if x["loop"]["ref"] == ref), None)
    if not item:
        return refuse("not-in-round", b)
    lp = item["loop"]
    text = str(b.text or "").strip()
    if not lp["id"] or not text.startswith(f"[loop {lp['id']}] ") or not _one(b.arg):
        return refuse("bad-answer", b)
    st = lf._state(request)
    row = {"agent": lp["agent"], "machine": lp["machine"], "id": lp["id"], "ref": ref, "feed": b.feed}
    key = f"{ref}#{lp['sig']}#{hashlib.sha1(text.encode()).hexdigest()[:10]}"
    ok, why = await lf._deliver(request, lp["sid"], text, key, row, "listround-loop")
    via = "session" if ok else ""
    if not ok:
        ok = await send(request, {"machine": lp["machine"], "agent": lp["agent"], "label": cfg["label"]}, text)
        via = "fleet" if ok else ""
    asked = lf._feed().asked_back(b.arg)  # a question back (Dec 9): sent, never recorded as his answer
    if ok and not asked:
        now = time.time()
        st.store.record(ref, lp["sig"], now, lp["confirmed"], lp.get("qsig"))
        t = asyncio.create_task(st.note(ref, b.arg, now))
        st.notes.add(t)
        t.add_done_callback(st.notes.discard)
    log.info("listround-answer: %s", json.dumps({"feed": b.feed, "id": b.id[:200], "decision": "answer",
                                                  "sent": ok, "via": via, **({"asked_back": True} if asked else {}),
                                                  **({"why": why} if not ok else {})}))
    return {"ok": ok, "sent": ok}


async def _read_todos(rd: Reader, cfg: dict) -> dict:
    return await rd.todos(cfg)


# The built-in list. Its agent and file are this install's defaults until per Mac config names them.
BUILTIN = {
    "todos": check_spec("todos", {
        "kind": "to-do",
        # Neutral defaults (machine "" is this Mac); per Mac config or an extension names the real
        # to-do agent and its file.
        "defaults": {"machine": "", "path": "~/code/Taskmaster/state/app/round.json", "agent": "taskmaster"},
        "label": "voice-bridge todo-round",  # the to-do agent's sender check reads this label
        "read": _read_todos, "answer": _todo_answer,
        "loop_fields": {"kind": "quick"},
        "batch": None,
    }),
}
