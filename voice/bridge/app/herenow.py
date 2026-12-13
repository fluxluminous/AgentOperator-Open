"""Where he is now (GTD pass 1b, 2026-12-08): his current contexts, computed in ONE place.

The owner, Dec 8, about 12:10 AM, after hearing the plan ([the owner's words, omitted]

): "Yes, go ahead and build it all, please." Earlier in the
same talk: [the owner's words, omitted]
The spec (TempBot, item 2): "Lightning round
filters to matching items: driving means voice only; phone in hand means voice and screen; at
home means voice, screen and desk; at the shop means all four."

The set, from these signals only (never a calendar, never a place's note):
  - driving mode on (the setting drivingMode): voice, nothing else, whatever the rest says.
  - otherwise voice and screen (the phone in his hand),
  - plus what the place he is inside adds: its own contexts when he said them (places.json
    "contexts", desk and, or, shop; an empty list adds none; the owner, Dec 8: [the owner's words, omitted]

    ), else by its name: desk and shop inside the place named shop, desk inside the
    one named home (PLACE_CONTEXTS, case folded; one small table),
  - plus desk when the device he used last is a Mac (the page's POST /api/device/active kind).
  - His location is unknown when no saved place maps to a context, or no iPhone reports that it
    watches places with Location "Always" (places.py watch reports, POST /api/places/watch):
    then every context but what driving forbids (nothing held back forever for want of a fix).

Used by: the loop feed (loopfeed.py: each Lightning round item outside the set carries ctx_held;
the page leaves it out of the round, never out of a count), the list round's fleet loops
(listround.py, the same mark), the round's refresh request (the set rides along so a refreshed
question fits), and agents (GET /api/herenow; fleet agent_loops and places). Never a place name
or coordinate in what agents get here: the set and why only (the places tool, for agents he
allowed, already names the place and its note).

The global setting contextFilter (default on, no Settings control) switches all of it off: then
nothing is marked and nothing is added anywhere, exactly as before.

Kinds of work (the owner, Dec 8, about 10 AM, by voice, to [the owner's words, omitted]


: "Yes, please."): desk and shop are no longer fixed. Beyond voice and screen (built in: they
depend on driving and the phone, not the place) the contexts are his list of kinds of work
(places.json "kinds", places.py), each {id, name}; seeded with desk ("Computer work") and shop
("Hands-on work"), so every tag and place from before reads as it did. A loop's tag may be a
kind's id or its name. A tag that is no current kind (never one, or removed) is untagged: never
held, so nothing waits forever for a kind he took away.

In words (Dec 10, where() below): the live round's prepare message and the app note on his answer
carry one line, where he is as a coarse label (driving, at the shop, at home, at a saved place, out,
unknown) and what he can and cannot do there, so an agent never prepares an opening that needs him
somewhere else.

Logged: context-set (bridge.log: from, to, why, which signal changed, the signals with place
names; loop-gate.jsonl: the same without place names) each time the set changes, as seen by the
next read (the page reads the loop feed every 20 s with Lightning round on, every 2 min off).
"""

from __future__ import annotations

import json
import logging
import threading
from pathlib import Path

log = logging.getLogger("fleetvoice.herenow")

CONTEXTS = ("voice", "screen", "desk", "shop")   # the seeded set (old callers; all_contexts() is now)
BUILTIN = ("voice", "screen")   # never in his list of kinds of work
DEFAULT_KINDS = ({"id": "desk", "name": "Computer work"}, {"id": "shop", "name": "Hands-on work"})
# His list as the bridge last read it (signals_of, each view): the default until then. The bridge
# serves one owner, so held() without kinds uses it; tests pass kinds explicitly.
_KINDS: list = [dict(k) for k in DEFAULT_KINDS]
# A saved place's name (case folded, single spaces) -> the contexts he has there, beyond voice and
# screen. By name only (the owner names his places); never read from the place's free-text note.
PLACE_CONTEXTS = {
    "shop": ("desk", "shop"),
    "home": ("desk",),
}
DESK_KINDS = ("mac", "desktop")   # the active device's kind (web/mirror.js deviceKind) that is a Mac
WATCH_AUTH = ("always",)          # an iPhone watching places with this Location permission is trusted
SETTING = "contextFilter"
WHY = ("driving", "location-unknown", "known", "errands")
# Errands (L-254; the owner, Dec 10, 2026: [the owner's words, omitted]
# ): a fifth context that fits ONLY while an errands run is on
# (errands.py: started by his voice command or an agent's errands_start, ended by errands_end, his phone
# arriving at the shop or home, or the 6-hour cap). Never part of all_contexts(): an unknown location does
# not let errands loops in. With a run on, the set is voice, screen and errands (driving: voice and
# errands), and where() says he is out running errands.
ERRANDS = "errands"


OWN = ("desk", "shop")   # the seeded kinds' ids (old callers)


def _fold(name) -> str:
    return " ".join(str(name or "").split()).casefold()


def set_kinds(kinds) -> None:
    """His current list of kinds of work (places.py PlacesStore.kinds), for held() and friends."""
    global _KINDS
    if isinstance(kinds, (list, tuple)):
        _KINDS = [dict(k) for k in kinds if isinstance(k, dict) and k.get("id")]


def kinds_now() -> list:
    return [dict(k) for k in _KINDS]


def _kind_ids(kinds=None) -> list:
    return [str(k["id"]) for k in (_KINDS if kinds is None else kinds) if isinstance(k, dict) and k.get("id")]


def all_contexts(kinds=None) -> list:
    """Every context there is now: voice, screen, then his kinds of work in his order."""
    return list(BUILTIN) + [i for i in _kind_ids(kinds) if i not in BUILTIN]


def resolve(value, kinds=None) -> str:
    """A tag as written (an id or a name, any case; words after "(" are an aside) as the context
    it means now: voice, screen or a current kind's id; "" when it is none of them."""
    raw = _fold(value)
    if raw.split(":")[0].split("(")[0].strip() in ("errand", "errands"):
        return ERRANDS  # "errands", "errand: hardware store", "errands (post office)"
    v = _fold(str(value or "").split("(")[0])
    if not v:
        return ""
    if v in BUILTIN:
        return v
    for k in (_KINDS if kinds is None else kinds):
        if isinstance(k, dict) and k.get("id") and v in (_fold(k["id"]), _fold(k.get("name"))):
            return str(k["id"])
    return ""


def place_contexts(name, own=None, kinds=None) -> tuple:
    """The contexts a saved place adds: its own (his word, places.json "contexts", a list; an
    empty list adds none) when set, else by its name (case folded) from PLACE_CONTEXTS; ()
    when it maps to none. Only current kinds count (one he removed adds nothing)."""
    ids = _kind_ids(kinds)
    if isinstance(own, (list, tuple)):
        return tuple(c for c in ids if c in own)
    return tuple(c for c in PLACE_CONTEXTS.get(_fold(name), ()) if c in ids)


def _ordered(s, kinds=None) -> list:
    return [c for c in all_contexts(kinds) if c in s]


def compute(*, driving: bool = False, places=(), here=(), watching: bool = False,
            device_kind: str = "", kinds=None, errands: bool = False) -> dict:
    """{contexts: [...] in CONTEXTS order, why, signals}. places: the saved places, each a name or
    {name, contexts?} (contexts: his own word for that place, which wins over the name table);
    here: the names he is inside now; watching: an iPhone reports it watches them (Always). A
    place with its own contexts counts as mapped even when they are empty (he said: neither).
    kinds: his list of kinds of work (None: the bridge's current one)."""
    kinds = kinds_now() if kinds is None else [dict(k) for k in kinds]
    table = {}
    for p in places or ():
        n = _fold(p.get("name") if isinstance(p, dict) else p)
        own = p.get("contexts") if isinstance(p, dict) and isinstance(p.get("contexts"), (list, tuple)) else None
        if n:
            table[n] = (place_contexts(n, own, kinds), own is not None)

    def entry(n):
        return table.get(n) or (place_contexts(n, None, kinds), False)
    mapped = sorted(n for n, (c, said) in table.items() if c or said)
    at = sorted({_fold(p) for p in here or () if any(entry(_fold(p)))})
    kind = str(device_kind or "").strip().lower()
    signals = {"driving": bool(driving), "watching": bool(watching), "mapped": mapped, "at": at,
               "device": kind,
               "own": sorted(f"{n}:{'+'.join(c) or 'none'}" for n, (c, said) in table.items() if said),
               "errands": bool(errands)}
    if errands:  # an errands run (L-254): he is out; errands loops fit, nothing at a Mac or the shop does
        return {"contexts": ["voice", ERRANDS] if driving else ["voice", "screen", ERRANDS], "why": "errands",
                "signals": signals, "kinds": kinds}
    if driving:
        return {"contexts": ["voice"], "why": "driving", "signals": signals, "kinds": kinds}
    if not (watching and mapped):
        return {"contexts": all_contexts(kinds), "why": "location-unknown", "signals": signals,
                "kinds": kinds}
    s = {"voice", "screen"}
    for p in at:
        s.update(entry(p)[0])
    if kind in DESK_KINDS:
        s.add("desk")
    return {"contexts": _ordered(s, kinds), "why": "known", "signals": signals, "kinds": kinds}


def tag_of(item, kinds=None) -> str:
    """The loop's Context tag as a context the filter knows now (voice, screen or a current kind
    of work, by id or name; the fleet's reading, else the line as written), else "" (no tag, an
    unknown word, a kind he removed, agenda: and errand: are treated as untagged)."""
    if not isinstance(item, dict):
        return ""
    return resolve(item.get("context") or item.get("context_raw"), kinds)


def held(item, contexts, kinds=None) -> bool:
    """Outside his current set: not brought to him now (it stays in every count). contexts None:
    the filter is off, nothing is held."""
    if contexts is None:
        return False
    t = tag_of(item, kinds)
    return bool(t) and t not in set(contexts)


def changed_signals(old: dict | None, new: dict) -> list:
    if not old:
        return ["start"]
    return [k for k in ("driving", "watching", "mapped", "at", "device", "own", "errands")
            if (old.get("signals") or {}).get(k) != (new.get("signals") or {}).get(k)] or ["setting"]


class Tracker:
    """The last set seen, so each change is logged once (with the signal that changed it)."""

    def __init__(self):
        self.last: dict | None = None
        self.lock = threading.Lock()

    def observe(self, view: dict, filter_on: bool) -> bool:
        cur = dict(view, filter=bool(filter_on))
        with self.lock:
            old = self.last
            same = old is not None and old.get("contexts") == cur["contexts"] and \
                old.get("filter") == cur["filter"] and old.get("why") == cur["why"]
            if same:
                self.last = cur
                return False
            self.last = cur
        what = changed_signals(old, cur)
        if old is not None and old.get("filter") != cur["filter"]:
            what = ["setting"]
        row = {"from": (old or {}).get("contexts"), "to": cur["contexts"], "why": cur["why"],
               "filter": cur["filter"], "changed": what}
        log.info("context-set: %s", json.dumps(dict(row, signals=cur.get("signals") or {})))
        try:
            from .loopfeed import gate_log
            gate_log({"event": "context-set", **row})  # no place names: the daily audit reads it
        except Exception:  # noqa: BLE001
            pass
        return True


def _tracker(app) -> Tracker:
    t = getattr(app.state, "herenow", None)
    if t is None:
        t = app.state.herenow = Tracker()
    return t


def _active_kind(request) -> str:
    rec = getattr(request.app.state, "active_device", None)
    if not isinstance(rec, dict):
        try:
            rec = json.loads((Path(request.app.state.mgr.config_dir) / "active_device.json").read_text())
        except (OSError, ValueError, AttributeError, TypeError):
            rec = {}
    return str((rec or {}).get("kind") or "") if isinstance(rec, dict) else ""


def signals_of(request) -> dict:
    """compute()'s arguments from the bridge's own stores. Raises when they cannot be read."""
    from . import places as places_mod
    from . import settings as settings_mod
    st = settings_mod._store(request)
    ps = places_mod._store(request)
    state = ps.state()
    kinds = ps.kinds()
    set_kinds(kinds)
    try:  # an errands run on now (errands.py; it ends itself at its cap here, and tells the to-do agent)
        from . import errands as errands_mod
        on_errands = errands_mod.is_on(request.app)
    except Exception:  # noqa: BLE001  no store: no run
        on_errands = False
    return {"driving": st.value("drivingMode") is True, "kinds": kinds, "errands": on_errands,
            "places": [{"name": p.get("name"), **({"contexts": p["contexts"]}
                                                   if isinstance(p.get("contexts"), list) else {})}
                       for p in ps.places()],
            "here": [h.get("place") for h in state.get("here") or []],
            "watching": ps.watching(),
            "device_kind": _active_kind(request)}


def filter_on(request) -> bool:
    try:
        from . import settings as settings_mod
        return settings_mod._store(request).value(SETTING) is not False
    except Exception:  # noqa: BLE001  no settings store: the default (on)
        return True


def view(request) -> dict | None:
    """The set now ({contexts, why, signals, filter}), logged when it changed; None when the
    signals cannot be read (no settings or places store: a test app, a broken file)."""
    on = filter_on(request)
    try:
        v = compute(**signals_of(request))
    except Exception as e:  # noqa: BLE001  never fail a read over it: then no filter
        if not getattr(request.app.state, "herenow_failed", False):
            request.app.state.herenow_failed = True
            log.warning("context-set unreadable: %s", type(e).__name__)
        return None
    _tracker(request.app).observe(v, on)
    return dict(v, filter=on)


def current(request) -> list | None:
    """The contexts the filter applies now, or None (the filter is off, or the set unknown)."""
    v = view(request)
    return v["contexts"] if v and v.get("filter") else None


def public(v: dict | None) -> dict:
    """What a page or an agent gets: the set and why, never a place name."""
    if not v:
        return {"ok": False, "code": "unknown", "message": "Where he is cannot be read now."}
    return {"ok": True, "contexts": list(v["contexts"]), "why": v["why"], "filter": bool(v.get("filter")),
            "kinds": [{"id": k["id"], "name": k.get("name") or k["id"]} for k in v.get("kinds") or kinds_now()]}


# ----------------------------------------------------------------------------- where he is, in words
# The owner, Dec 10, 2026, about 10:35 AM, by voice in a Lightning round: [the owner's words, omitted]
#
#
# 
# So the round's prepare message (fleet/liveround.py) and the app note on his answer (web liveround.js
# liveNote) carry one plain line: where he is now, as a coarse label only (driving, at the shop, at home,
# at one of his saved places, out, unknown), never a place's own name beyond shop and home, never a
# coordinate or address, and what he can and cannot do there, from the same set the filter uses.
WATCH_STALE_S = 24 * 3600   # the iPhone's last report that it watches places older than this: unknown
PLACES = ("driving", "shop", "home", "place", "out", "unknown", "errands")
LABEL = {"driving": "driving", "shop": "at the shop", "home": "at home",
         "place": "at one of his saved places, not the shop", "out": "out, not at the shop or home",
         "unknown": "unknown", "errands": "out running errands (an errands run is on)"}
CAN = {"voice": "talk", "screen": "look at and tap his phone", "desk": "do computer work at a Mac",
       "shop": "do hands-on work at the shop (hardware, the shop Macs)",
       ERRANDS: "run errands (the stops on his errands list)"}


def _phrase(c: str, kinds=None) -> str:
    if c in CAN:
        return CAN[c]
    for k in (_KINDS if kinds is None else kinds):
        if isinstance(k, dict) and k.get("id") == c:
            n = str(k.get("name") or c).strip()
            return "do " + (n[:1].lower() + n[1:])
    return "do " + c


def _join(xs: list, word: str = "and") -> str:
    return xs[0] if len(xs) == 1 else ", ".join(xs[:-1]) + f" {word} " + xs[-1]


def place_of(v: dict | None, watch_age_s: float | None) -> str:
    """The coarse label for where he is: driving, shop, home, place, out or unknown. Unknown, never a
    guess, when the set cannot be read, no iPhone watches his places, or its last watch report is
    older than WATCH_STALE_S (or its age cannot be read). Driving wins over a place (the geofence's
    exit can come minutes after he drove off, bridge.log Dec 10, 9:12 AM)."""
    if not v:
        return "unknown"
    if v.get("why") == "errands":  # his own word: an errands run is on (L-254), whatever the fixes say
        return "errands"
    if v.get("why") == "driving":
        return "driving"
    if v.get("why") != "known" or watch_age_s is None or watch_age_s > WATCH_STALE_S:
        return "unknown"
    return coarse((v.get("signals") or {}).get("at") or [])


def coarse(names) -> str:
    """The coarse label for a set of his saved places' names: shop, home, place (another one) or out
    (none). The one place this wording lives; macplaces.py uses it for his Macs too."""
    at = {" ".join(str(n or "").split()).casefold() for n in names or ()} - {""}
    if "shop" in at:
        return "shop"
    if "home" in at:
        return "home"
    return "place" if at else "out"


def where(v: dict | None, watch_age_s: float | None, kinds=None, macs: dict | None = None) -> dict:
    """{place, line}: the coarse label and the one line an agent gets, such as "Where he is now: at
    home. He can talk, look at and tap his phone and do computer work at a Mac; he cannot do hands-on
    work at the shop (hardware, the shop Macs)." No place name beyond shop and home, no coordinate.
    macs: macplaces.now_view's answer (Dec 10, [the owner's words, omitted]
    ): one more sentence, which Macs are with him and where the
    rest are (macplaces.sentence); left out when no Mac's place is known."""
    p = place_of(v, watch_age_s)
    tail = _macs_tail(macs)
    if p == "driving":
        return {"place": p, "line": "Where he is now: driving. Voice only: he can talk, but he cannot look at "
                                    "a screen or touch anything." + tail}
    if p == "unknown":
        return {"place": p, "line": "Where he is now: unknown (the app cannot tell right now)." + tail}
    have = [c for c in (v.get("contexts") or [])]
    every = all_contexts(kinds) + ([ERRANDS] if p == "errands" else [])
    if p == "errands" and (v.get("signals") or {}).get("driving"):
        line = (f"Where he is now: {LABEL[p]}, driving between stops. He can {_join([_phrase(c, kinds) for c in every if c in have])}; "
                "he cannot look at a screen, do computer work at a Mac or do hands-on work at the shop.")
        return {"place": p, "line": line + tail}
    can = [_phrase(c, kinds) for c in every if c in have]
    cannot = [_phrase(c, kinds) for c in every if c not in have]
    line = f"Where he is now: {LABEL[p]}. He can {_join(can)}"
    line += f"; he cannot {_join(cannot, 'or')}." if cannot else ": everything is possible there."
    return {"place": p, "line": line + tail}


def _macs_tail(macs: dict | None) -> str:
    """" <sentence>" about his Macs, or "" when none has a known place and none is known to be with
    him (nothing useful to say)."""
    if not isinstance(macs, dict):
        return ""
    rows = [m for m in macs.get("machines") or [] if isinstance(m, dict)]
    if not any(m.get("place") not in (None, "", "unknown") or m.get("with_him") is True for m in rows):
        return ""
    from .macplaces import sentence
    s = sentence(rows, bool((macs.get("him") or {}).get("known")))
    return (" " + s) if s else ""


def macs_now(request, v: dict | None, watch_age_s: float | None) -> dict | None:
    """macplaces.now_view for the bridge now (it learns as it reads); None when it cannot be read."""
    try:
        from . import macplaces
        return macplaces.now_view(request, v, watch_age_s)
    except Exception:  # noqa: BLE001
        return None


def watch_age(request, now: float | None = None) -> float | None:
    """Seconds since the newest report of an iPhone that watches his places (on, Location Always);
    None when there is none or it cannot be read."""
    import time
    try:
        from . import places as places_mod
        w = places_mod._store(request)._state().get("watch") or {}
        ats = [float(x.get("at") or 0) for x in w.values()
               if isinstance(x, dict) and x.get("enabled") is True and x.get("auth") in WATCH_AUTH]
    except Exception:  # noqa: BLE001
        return None
    return max(0.0, (time.time() if now is None else now) - max(ats)) if ats and max(ats) > 0 else None


def where_now(request) -> dict:
    """where() for the bridge now. Never raises: unknown when anything cannot be read. With the
    setting contextFilter off nothing is added anywhere (its rule above): {place: "", line: ""}."""
    try:
        v = view(request)
        if v is not None and not v.get("filter"):
            return {"place": "", "line": ""}
        age = watch_age(request)
        return where(v, age, macs=macs_now(request, v, age))
    except Exception:  # noqa: BLE001
        return where(None, None)


try:
    from fastapi import APIRouter, Request
except ImportError:  # pragma: no cover
    router = None
else:
    router = APIRouter()

    @router.get("/api/herenow")
    async def get_herenow(request: Request):
        """His current contexts (voice, screen and his kinds of work) and why (driving,
        location-unknown, known), whether the round filters by them (contextFilter), and his
        list of kinds of work (kinds: [{id, name}]). No place names."""
        return public(view(request))
