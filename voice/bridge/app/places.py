"""Places: named spots (the shop, home) the iPhone watches, so agents hear when the owner arrives
or leaves (2026-11-22, [the owner's words, omitted]).

The phone does region monitoring (voice/ios/native/App/App/Places.swift, CLCircularRegion):
iOS wakes the app when he crosses a place's edge, even with the app in the background or
closed, and the app posts one event here. No continuous tracking and no location trail: the
phone sends only "entered shop" or "left shop", plus how rough its last fix was.

  GET    /api/places                  {places, subs, allowed, effective, dormant}
  PUT    /api/places/{name}           {lat?, lon?, radius_m?, by?}: add or move a place (radius only: resize)
  DELETE /api/places/{name}           ?by=
  POST   /api/places/{name}/here      {radius_m?, by?}: asks the open iPhone app for one fix
                                      (the page answers on POST /api/places/fix) and saves it
  POST   /api/places/event            {device, place, kind: enter|exit, at, accuracy_m} from the phone
  GET    /api/places/state            where he is now (by place name) and last enter / exit times
  POST   /api/places/subscribe        {place | "*", kind: enter|exit|both, session, machine?, remove?, by?}
  POST   /api/places/access           {agent: {name, persona?, session_id?, machine?}, allow}: the owner only
                                      {all_agents: true, allow}: his "All agents" choice, the owner only
  POST   /api/places/{name}/note      {note, by?}: what agents should know there, the owner only
  POST   /api/places/{name}/note/said {note, mode?, session_id, words, whole, by}: the same note,
                                      written by an agent on his own word (save_place_note)
  POST   /api/places/watch            {device, enabled, auth}: the paired iPhone's own Places switch
                                      and Location permission (web/places.js, on each sync), so the
                                      bridge knows whether "inside" can be trusted (herenow.py)

Who may know where he is (the owner, 2026-11-23: [the owner's words, omitted]
): the allow list in places.json, chosen by the owner in the app
(Settings > Places, one switch per agent). Nobody is on it by default, the operator included.
It is written only by a request carrying a paired device's token (devices.py, "Authorization:
Device <token>") and never with an agent sender, so no agent can allow itself or another.

"All agents" (the owner, 2026-12-07: [the owner's words, omitted]
): one more choice on the same list, off by default, kept as all_agents in
places.json and written only through the same route and check. While it is on, every agent
counts as allowed (it may read places and subscribe, and its subscriptions are live), but an
agent allowed only through it hears only what it subscribed to itself: no default arrivals, so
one place event does not wake the whole fleet. The per-agent list is kept untouched, so
switching All agents off leaves exactly the agents he switched on one by one.
Everything else here answers only the paired app or an allowed agent (by = "agent:<name>"); any
other caller is refused with where the owner can allow it.

An event goes to allowed agents only, as a fleet wake ("Places: the owner arrived at shop,
2:14 PM."): a real turn when the session can take one, its inbox otherwise. An allowed agent
with no subscriptions of its own hears every arrival (enter) at every place and no departures;
once it subscribes to something (a place or "*", enter or exit), exactly its subscriptions
apply. A subscription of an agent that is not allowed is kept but dormant: it starts working
when the owner allows that agent.

What agents should know here (the owner, 2026-12-08: [the owner's words, omitted]
):
one short plain-text note per place (at most 500 characters), his own words about what he can
and cannot do there. Kept with the place in places.json, written only through the same
paired-device check as the allow list, kept when an agent moves or resizes the place, shown
to every allowed agent and added to arrival and departure messages. Never interpreted; the
change log records only its length.

A note on his word (the owner, 2026-12-08: [the owner's words, omitted]
):
the one agent route to a note, used by the fleet's save_place_note after its owner-quote check
graded his words "confirmed". This route checks again on its own record, never on the caller's
say: `whole` (his whole message) must be in the delivery ledger (delivery.py, what the app sent)
for that session, sent in the last WORDS_FRESH_S, and `words` must be part of it. Without mode
the words must name the place or carry the note's key words (words_ask_for). An existing note
is never overwritten silently: the answer is a conflict with that note, and mode replace or
append then needs a later message of his (sent after the conflict was reported, within
ASKED_KEEP_S). A new name is saved where his phone is now (the same one-fix ask as /here; no
fix, nothing saved). The allow list is not needed (he is telling the agent himself); the answer
names only this place and never has coordinates. Each attempt goes to places_log.jsonl
(outcome, why, mode, chars; no words, no coordinates).

What he can do at a place (the owner, 2026-12-08, asked whether an agent saving a place should also
ask what he can do there: [the owner's words, omitted]
): each place may carry its own
contexts, a list from desk and shop (an empty list: neither), kept beside the note and kept on a
move or resize. Not set: herenow.py's name table applies as before. Written only on his word,
on the same route and record as the note: the words name the place and say what he can do there
(contexts_asked_for), or answer the question an agent was told to ask after saving a new place
without them (ask_contexts, within ASKED_KEEP_S, sent after it). Different contexts already
kept follow the note's conflict rule (replace, or append: joined). Agents allowed to read places
see each place's contexts (what it adds beyond voice and screen) and whether he said them.

Kinds of work (the owner, 2026-12-08, about 10 AM, by voice, to [the owner's words, omitted]


: "Yes, please."; earlier the same turn: [the owner's words, omitted]
): the list
lives here, places.json "kinds" [{id, name}] in his order, absent = the seed: desk "Computer
work", shop "Hands-on work" (the ids every place and loop already used, so nothing migrates). An
id never changes on a rename; a new kind's id comes from its name. A place's own contexts are ids
from this list. Only his paired app edits the list (POST /api/workkinds) or ticks a place
(POST /api/places/{name}/contexts); anyone on the bridge may read it (GET /api/workkinds), so
agents tag from it. Removing a kind takes it off every place; loops tagged with it then count as
untagged and are offered everywhere (herenow.py). Changes go to places_log.jsonl (action kinds).

Bounces are dropped: a repeat of the same kind for the same place within 5 minutes, an event
older than the last one for that place, the same event posted twice (a retry), and an event
whose fix was too rough. An event that reached the bridge more than 2 hours late (he was off
the tailnet) updates where he is but is not sent to anyone.

Privacy: coordinates live only in config/places.json on this Mac and go only to the paired
app (agents get place names, never coordinates). They are never written to client.log, the
event log (config/places_events.jsonl: place names, kinds and times) or the bridge's own log.
Changes to places, subscriptions and the allow list go to config/places_log.jsonl (who, what,
when), like settings_log.jsonl.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import secrets
import threading
import time
from pathlib import Path
from typing import Callable

from . import site

log = logging.getLogger("fleetvoice.places")

MAX_PLACES = 20          # iOS monitors at most 20 regions per app
DEFAULT_RADIUS = 150
MIN_RADIUS, MAX_RADIUS = 100, 2000  # iOS region events are only about 100 to 200 m sharp
REPEAT_S = 5 * 60        # the same kind for the same place within this: a bounce
LATE_NOTE_S = 10 * 60    # reached the bridge this late: the message says so
LATE_DROP_S = 2 * 60 * 60  # this late: where he is is updated, nobody is told
MAX_ACCURACY_M = 1000    # a fix rougher than this (and 3x the radius) is not trusted
HERE_WAIT_S = 25
HERE_MAX_ACCURACY_M = 300
RESERVED = {"state", "event", "fix", "subscribe", "access", "*"}
KINDS = ("enter", "exit")
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9 '_-]{0,39}$")
SESSION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$")
MACHINE_RE = re.compile(r"^[A-Za-z0-9._-]{0,40}$")
SID_RE = re.compile(r"^[A-Za-z0-9_-]{0,64}$")
NOTE_MAX = 500           # characters in a place's note
WATCH_MAX = 10           # devices whose watch report is kept
WORDS_FRESH_S = 10 * 60  # a note on his word: his message is at most this old
ASKED_KEEP_S = 10 * 60   # a reported conflict waits this long for his answer
NOTE_MODES = ("replace", "append")
# What he can do at a place beyond voice and screen (herenow.py): his own word, kept with the place.
PLACE_CTX = ("desk", "shop")   # the seeded kinds' ids (DEFAULT_KINDS)
DEFAULT_KINDS = ({"id": "desk", "name": "Computer work"}, {"id": "shop", "name": "Hands-on work"})
KINDS_MAX = 12            # kinds of work in his list
KIND_NAME_MAX = 40
KIND_RESERVED = ("voice", "screen", "agenda", "errand", "errands")  # built in, or other tags (loops.py)
KIND_ACTIONS = ("add", "rename", "remove")
# Words that say what he can do somewhere (contexts_asked_for): light computer work, hands-on work.
CTX_CUES = frozenset("desk computer computers laptop mac email typing screen keyboard office "
                     "shop tools tool hands solder soldering install installs installation installations "
                     "bench build building workshop both neither none nothing".split())
# common words that do not make a note's words his (words_ask_for)
KEY_STOP = frozenset("this that here there with have from they them what when where which will would should "
                     "could about their your just like some into only also than then been were because "
                     "agents know save note context place please currently".split())
NOTE_BAD = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")  # control characters other than tab and newline
def where_to_allow() -> str:
    """Where an agent is sent when it may not know where he is (his name from site.json owner_name)."""
    return f"{site.owner_name('The owner')} can allow it in the app: Settings > Places."


class PlaceError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message

    def body(self) -> dict:
        return {"ok": False, "code": self.code, "message": self.message, "detail": self.message}


def clean_name(name) -> str:
    """A place's name as kept: lower case, single spaces, 1 to 40 characters."""
    n = " ".join(str(name or "").lower().replace("’", "'").split())
    if not NAME_RE.match(n) or n in RESERVED:
        raise PlaceError(400, "bad_name", "A place name is 1 to 40 letters, digits, spaces, ' - or _ "
                                          "(not state, event, fix, subscribe or access).")
    return n


def _num(v, what: str) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise PlaceError(400, "bad_value", f"{what} is a number.")
    return float(v)


def check_point(lat, lon, radius) -> tuple[float, float, int]:
    lat, lon = _num(lat, "lat"), _num(lon, "lon")
    if not -90 <= lat <= 90 or not -180 <= lon <= 180:
        raise PlaceError(400, "bad_value", "lat is -90 to 90 and lon -180 to 180.")
    r = DEFAULT_RADIUS if radius is None else _num(radius, "radius_m")
    if not MIN_RADIUS <= r <= MAX_RADIUS:
        raise PlaceError(400, "bad_value", f"radius_m is {MIN_RADIUS} to {MAX_RADIUS} meters "
                                           "(iOS region alerts are only about 100 to 200 m sharp).")
    return round(lat, 6), round(lon, 6), int(round(r))


def clean_note(note) -> str:
    """A place's note as kept: plain text, newlines kept, at most NOTE_MAX characters."""
    if note is None:
        return ""
    if not isinstance(note, str):
        raise PlaceError(400, "bad_note", "note is text.")
    n = NOTE_BAD.sub("", note.replace("\r\n", "\n").replace("\r", "\n").replace("\t", " ")).strip()
    if len(n) > NOTE_MAX:
        raise PlaceError(400, "too_long", f"A place's note is at most {NOTE_MAX} characters.")
    return n


def _fold_words(s) -> str:
    """Words only, case folded: punctuation and markdown dropped."""
    import unicodedata
    return " ".join(re.sub(r"[\W_]+", " ", unicodedata.normalize("NFKC", str(s or "")).casefold()).split())


def words_ask_for(words, place, note) -> bool:
    """Do his words plausibly ask for this place's note? Only this, on purpose: they contain the
    place's name (as whole words), or at least two of the note's words of four or more letters
    (the one such word when the note has only one), common words (KEY_STOP) aside."""
    w = f" {_fold_words(words)} "
    p = _fold_words(place)
    if p and f" {p} " in w:
        return True
    keys = {t for t in _fold_words(note).split() if len(t) >= 4 and t not in KEY_STOP}
    need = min(2, len(keys))
    return need > 0 and len(keys & set(w.split())) >= need


def _kfold(s) -> str:
    return " ".join(str(s or "").split()).casefold()


def clean_kinds(v) -> list:
    """His list of kinds of work as kept: [{id, name}] in his order; anything unreadable (or no
    list yet) is the seed."""
    out, seen = [], set()
    for k in v if isinstance(v, list) else ():
        if isinstance(k, dict) and isinstance(k.get("id"), str) and isinstance(k.get("name"), str) \
                and k["id"] and k["id"] not in seen:
            seen.add(k["id"])
            out.append({"id": k["id"], "name": k["name"]})
    return out if isinstance(v, list) else [dict(k) for k in DEFAULT_KINDS]


def clean_kind_name(name) -> str:
    """A kind's name as kept: one line, single spaces, 1 to KIND_NAME_MAX characters."""
    n = " ".join(NOTE_BAD.sub("", str(name or "") if isinstance(name, str) else "").split())
    if not n or len(n) > KIND_NAME_MAX:
        raise PlaceError(400, "bad_kind_name", f"A kind of work's name is 1 to {KIND_NAME_MAX} characters.")
    if _kfold(n) in KIND_RESERVED:
        raise PlaceError(400, "bad_kind_name", "voice and screen are built in (and agenda and errand are other "
                                               "tags): pick another name.")
    return n


def kind_id_for(name: str, kinds: list) -> str:
    """A new kind's id: its name in lower-case letters and digits joined by "-" (at most 30), made
    unique against the list and the reserved words."""
    base = "-".join(re.findall(r"[a-z0-9]+", _kfold(name)))[:30].strip("-") or "kind"
    taken = {k["id"] for k in kinds} | set(KIND_RESERVED)
    i, cand = 2, base
    while cand in taken:
        cand, i = f"{base[:27]}-{i}", i + 1
    return cand


def kind_of(value, kinds: list) -> str:
    """A kind of work named by its id or its name (any case), as its id; "" when none."""
    v = _kfold(value)
    for k in kinds:
        if v and v in (_kfold(k["id"]), _kfold(k["name"])):
            return k["id"]
    return ""


def clean_contexts(v, kinds=None) -> list | None:
    """A place's own contexts as kept: None (not given), or ids from his kinds of work (each given
    by id or name) in the list's order (an empty list: neither). kinds None: the seed."""
    kinds = [dict(k) for k in DEFAULT_KINDS] if kinds is None else kinds
    say = ("contexts is a list of his kinds of work, by id or name ("
           + ", ".join(f"{k['id']}: {k['name']}" for k in kinds) + "); an empty list: none of them.")
    if v is None:
        return None
    if not isinstance(v, (list, tuple)) or any(not isinstance(x, str) for x in v):
        raise PlaceError(400, "bad_contexts", say)
    ids = {kind_of(x, kinds) for x in v}
    if "" in ids:
        raise PlaceError(400, "bad_contexts", say)
    return [k["id"] for k in kinds if k["id"] in ids]


def contexts_asked_for(words, place, kinds=None) -> bool:
    """Do his words plausibly say what he can do at this place? Only this, on purpose: they
    name the place (as whole words) and carry one word about what he can do (CTX_CUES, or a word
    of one of his kinds' names)."""
    w = f" {_fold_words(words)} "
    p = _fold_words(place)
    cues = set(CTX_CUES) | {t for k in (kinds or ()) for t in _fold_words(k.get("name")).split() if len(t) >= 4}
    return bool(p) and f" {p} " in w and bool(cues & set(w.split()))


def ampm(ts: float) -> str:
    t = time.localtime(ts)
    return f"{t.tm_hour % 12 or 12}:{t.tm_min:02d} {'AM' if t.tm_hour < 12 else 'PM'}"


def _norm(s) -> str:
    """A name as compared: lower case letters and digits only ("OKR bot" == "okrbot")."""
    return re.sub(r"[^a-z0-9]", "", str(s or "").lower())


def agent_matches(entry: dict, ref, machine: str = "") -> bool:
    """Is this session reference (a persona's name, a session's name or its id) the agent of
    this allow list entry? A machine given on both sides must agree."""
    ref = str(ref or "").strip()
    if not ref:
        return False
    if machine and entry.get("machine") and machine != entry["machine"]:
        return False
    if entry.get("session_id") and ref == entry["session_id"]:
        return True
    n = _norm(ref)
    return bool(n) and n in {_norm(entry.get("persona")), _norm(entry.get("name"))} - {""}


def entry_key(e: dict) -> str:
    if e.get("persona"):
        return "p:" + _norm(e["persona"])
    if e.get("session_id"):
        return "s:" + e["session_id"]
    return "n:" + _norm(e.get("name"))


def wake_ref(e: dict) -> str:
    """How fleet wake finds the agent: a persona by its name, anything else by its id."""
    return str(e.get("persona") or e.get("session_id") or e.get("name") or "")


class PlacesStore:
    """config/places.json {v: 2, places: {name: {name, lat, lon, radius_m, updated, by}}, subs:
    {place | "*": {kind: [{session, machine}]}}, allowed: [{name, persona, session_id, machine,
    at, by}]}; config/places_state.json where he is. A file from before the allow list (no
    "allowed") reads as nobody allowed: its places and subscriptions are kept, nothing is sent."""

    def __init__(self, config_dir: Path, now: Callable[[], float] = time.time):
        self.dir = Path(config_dir)
        self.path = self.dir / "places.json"
        self.state_path = self.dir / "places_state.json"
        self.log_path = self.dir / "places_log.jsonl"
        self.events_path = self.dir / "places_events.jsonl"
        self.now = now
        self._lock = threading.Lock()
        self.asked: dict[str, float] = {}  # "place\nsession id" -> when a note conflict was reported

    # ---- files
    def _read(self, p: Path) -> dict:
        try:
            d = json.loads(p.read_text())
        except (OSError, ValueError):
            return {}
        return d if isinstance(d, dict) else {}

    def _write(self, p: Path, d: dict) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps(d, indent=1, ensure_ascii=False))
        os.replace(tmp, p)

    def _append(self, p: Path, rec: dict) -> None:
        try:
            self.dir.mkdir(parents=True, exist_ok=True)
            with p.open("a") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        except OSError:
            pass

    def _load(self) -> dict:
        d = self._read(self.path)
        places = d.get("places") if isinstance(d.get("places"), dict) else {}
        subs = d.get("subs") if isinstance(d.get("subs"), dict) else {}
        allowed = d.get("allowed") if isinstance(d.get("allowed"), list) else []
        allowed = [e for e in allowed if isinstance(e, dict) and wake_ref(e)]
        return {"v": 2, "places": places, "subs": subs, "allowed": allowed, "all_agents": d.get("all_agents") is True,
                **({"kinds": clean_kinds(d["kinds"])} if isinstance(d.get("kinds"), list) else {})}

    # ---- places
    def places(self) -> list[dict]:
        return sorted(self._load()["places"].values(), key=lambda p: p.get("name", ""))

    def get(self, coords: bool = True) -> dict:
        """Places, subscriptions and who may know. coords=False (an agent asking): no lat / lon."""
        from .herenow import place_contexts
        d = self._load()
        names = sorted(d["places"])
        kinds = clean_kinds(d.get("kinds"))

        def ctx(p: dict) -> dict:  # what the place adds beyond voice and screen, and whether he said so
            own = p.get("contexts") if isinstance(p.get("contexts"), list) else None
            return {"contexts": list(place_contexts(p.get("name"), own, kinds)), "contexts_said": own is not None}
        pl = [dict(d["places"][n], note=d["places"][n].get("note") or "", **ctx(d["places"][n])) if coords else
              {**{k: d["places"][n].get(k) for k in ("name", "radius_m", "updated", "by")}, "note": d["places"][n].get("note") or "",
               **ctx(d["places"][n])}
              for n in names]
        return {"places": pl, "kinds": kinds, "subs": d["subs"], "allowed": d["allowed"], "all_agents": d["all_agents"],
                "effective": {n: {k: self.subscribers(n, k, d) for k in KINDS} for n in names},
                "dormant": self.dormant(d)}

    def put(self, name, lat, lon, radius=None, by: str = "?") -> dict:
        """Add or move a place. lat and lon both None: keep an existing place's spot (a resize)."""
        name = clean_name(name)
        with self._lock:
            d = self._load()
            old = d["places"].get(name)
            if radius is None and old:
                radius = old.get("radius_m")
            if lat is None and lon is None:
                if not old:
                    raise PlaceError(404, "unknown_place", f"No place '{name}' yet: give lat and lon, or here=true.")
                lat, lon = old.get("lat"), old.get("lon")
            lat, lon, r = check_point(lat, lon, radius)
            if old is None and len(d["places"]) >= MAX_PLACES:
                raise PlaceError(409, "too_many", f"At most {MAX_PLACES} places (the iPhone watches up to 20).")
            rec = {"name": name, "lat": lat, "lon": lon, "radius_m": r,
                   "updated": int(self.now() * 1000), "by": str(by)[:80]}
            if old and old.get("note"):
                rec["note"] = old["note"]  # The owner's note stays when a place is moved or resized
            if old and isinstance(old.get("contexts"), list):
                rec["contexts"] = old["contexts"]  # and so do the contexts he gave it
            d["places"][name] = rec
            self._write(self.path, d)
            self._append(self.log_path, {"ts": round(self.now(), 3), "place": name, "action": "move" if old else "add",
                                         "old": old and {k: old.get(k) for k in ("lat", "lon", "radius_m")},
                                         "new": {k: rec[k] for k in ("lat", "lon", "radius_m")}, "by": rec["by"]})
            return rec

    def set_note(self, name, note, by: str) -> dict:
        """The owner's note for one place. Only the route's paired device check leads here."""
        name, note = clean_name(name), clean_note(note)
        with self._lock:
            d = self._load()
            rec = d["places"].get(name)
            if rec is None:
                raise PlaceError(404, "unknown_place", f"No place '{name}'.")
            changed = (rec.get("note") or "") != note
            if note:
                rec["note"] = note
            else:
                rec.pop("note", None)
            self._write(self.path, d)
            if changed:
                self._append(self.log_path, {"ts": round(self.now(), 3), "place": name, "action": "note",
                                             "chars": len(note), "by": str(by)[:80]})
            return {"ok": True, "place": name, "note": note, "changed": changed}

    def place(self, name) -> dict | None:
        return self._load()["places"].get(clean_name(name))

    def set_contexts(self, name, contexts, by: str) -> dict:
        """What he can do at one place beyond voice and screen (ids or names from his kinds of
        work; empty: none). Only his word (post_note_said) or his Settings (post_contexts)."""
        name, contexts = clean_name(name), clean_contexts(contexts, self.kinds())
        if contexts is None:
            raise PlaceError(400, "bad_contexts", "contexts is a list of his kinds of work (an empty list: none).")
        with self._lock:
            d = self._load()
            rec = d["places"].get(name)
            if rec is None:
                raise PlaceError(404, "unknown_place", f"No place '{name}'.")
            changed = rec.get("contexts") != contexts
            rec["contexts"] = contexts
            self._write(self.path, d)
            if changed:
                self._append(self.log_path, {"ts": round(self.now(), 3), "place": name, "action": "contexts",
                                             "contexts": contexts, "by": str(by)[:80]})
            return {"ok": True, "place": name, "contexts": contexts, "changed": changed}

    def _expire_asked(self, now: float) -> None:
        for k in [k for k, t in self.asked.items() if now - t > ASKED_KEEP_S]:
            self.asked.pop(k, None)

    def ask_contexts(self, name, sid: str) -> None:
        """A new place was saved on his word without contexts: the agent asks him what he can do
        there, and his answer (sent after now, within ASKED_KEEP_S) may set them without naming
        the place again."""
        with self._lock:
            self._expire_asked(self.now())
            self.asked[f"{clean_name(name)}\n{sid}\nctx"] = self.now()

    def check_contexts_words(self, name, sid: str, said_at: float, words: str) -> bool:
        """His words say what he can do at this place, or answer the question put after it was
        saved (ask_contexts). PlaceError not_asked_contexts otherwise. True: that answer was used."""
        if contexts_asked_for(words, name, self.kinds()):
            return False
        asked = self.asked.get(f"{name}\n{sid}\nctx")
        if asked is not None and said_at > asked:
            return True
        raise PlaceError(403, "not_asked_contexts", "His words do not name the place and say what he can do there, "
                                                    "and are not his answer to that question.")

    def note_on_word(self, name, note, mode: str, sid: str, said_at: float, words: str, by: str,
                     contexts=None) -> dict:
        """An agent's note and, or, contexts for an existing place on his word (the route has
        checked the words on the delivery record). Never a silent overwrite: an existing,
        different note or contexts without mode is a conflict (recorded, so his answer can be told
        from what came before); mode then needs his message sent after that (replace; append adds
        to the note and joins the contexts). The same note or contexts as kept change nothing.
        Returns {ok, place, note, contexts, changed}, or {ok: False, code: conflict, note?, contexts?}."""
        name, note, contexts = clean_name(name), clean_note(note), clean_contexts(contexts, self.kinds())
        mode = str(mode or "").strip().lower()
        if mode and mode not in NOTE_MODES:
            raise PlaceError(400, "bad_mode", "mode is replace or append (or empty).")
        key, now = f"{name}\n{sid}", self.now()
        used_ctx_answer = False
        with self._lock:
            self._expire_asked(now)
            rec = self._load()["places"].get(name)
            if rec is None:
                raise PlaceError(404, "unknown_place", f"No place '{name}'.")
            old = str(rec.get("note") or "")
            old_ctx = rec.get("contexts") if isinstance(rec.get("contexts"), list) else None
            note_conflict = bool(note) and bool(old) and note != old
            ctx_conflict = contexts is not None and old_ctx is not None and contexts != old_ctx
            new, new_ctx = (note if note and note != old else None), (contexts if contexts != old_ctx else None)
            if (note_conflict or ctx_conflict) and mode:
                asked = self.asked.get(key)
                if asked is None:
                    raise PlaceError(409, "conflict_not_shown", "replace or append comes only after he was told of "
                                                                "what is kept: call again without mode first.")
                if said_at <= asked:
                    raise PlaceError(403, "no_fresh_answer", "replace or append needs his answer to the question "
                                                             "about what is kept, said after it was asked.")
                if note_conflict and mode == "append":
                    new = (old.rstrip() + "\n" + note).strip()
                    if len(new) > NOTE_MAX:
                        raise PlaceError(400, "too_long", f"Added to the existing note it would be {len(new)} "
                                                          f"characters; a place's note is at most {NOTE_MAX} "
                                                          f"({NOTE_MAX - len(old) - 1} left). Ask him what to keep.")
                if ctx_conflict and mode == "append":
                    new_ctx = [k["id"] for k in self.kinds() if k["id"] in set(old_ctx) | set(contexts)]
                # a part that was not in conflict still needs words that ask for it
                if new is not None and not note_conflict and not words_ask_for(words, name, note):
                    raise PlaceError(403, "not_asked", "His words do not name the place or what the note says.")
                if new_ctx is not None and not ctx_conflict:
                    used_ctx_answer = self.check_contexts_words(name, sid, said_at, words)
                self.asked.pop(key, None)
            else:
                if new is not None and not words_ask_for(words, name, note):
                    raise PlaceError(403, "not_asked", "His words do not name the place or what the note says.")
                if new_ctx is not None:
                    used_ctx_answer = self.check_contexts_words(name, sid, said_at, words)
                if note_conflict or ctx_conflict:
                    self.asked[key] = now
                    return {"ok": False, "code": "conflict", "place": name,
                            **({"note": old} if note_conflict else {}),
                            **({"contexts": old_ctx} if ctx_conflict else {})}
            if used_ctx_answer:
                self.asked.pop(f"{name}\n{sid}\nctx", None)
        changed = False
        if new is not None:
            changed = self.set_note(name, new, by)["changed"] or changed
        if new_ctx is not None:
            changed = self.set_contexts(name, new_ctx, by)["changed"] or changed
        rec = self._load()["places"].get(name) or {}
        return {"ok": True, "place": name, "note": str(rec.get("note") or ""),
                "contexts": rec.get("contexts") if isinstance(rec.get("contexts"), list) else None, "changed": changed}

    # ---- kinds of work (his list; Settings > Places)
    def kinds(self) -> list:
        """His list of kinds of work, [{id, name}] in his order (the seed until he changes it)."""
        return clean_kinds(self._load().get("kinds"))

    def edit_kinds(self, action: str, kind_id: str = "", name: str = "", by: str = "?") -> dict:
        """add (name), rename (id, name) or remove (id). A name already used by another kind is
        refused. Removing takes the id off every place that ticked it. Returns {ok, kinds, id}."""
        action = str(action or "").strip().lower()
        if action not in KIND_ACTIONS:
            raise PlaceError(400, "bad_action", "action is add, rename or remove.")
        with self._lock:
            d = self._load()
            kinds = clean_kinds(d.get("kinds"))
            k = next((x for x in kinds if x["id"] == str(kind_id or "")), None)
            if action != "add" and k is None:
                raise PlaceError(404, "unknown_kind", f"No kind of work '{str(kind_id)[:40]}'.")
            old = dict(k) if k else None
            if action in ("add", "rename"):
                n = clean_kind_name(name)
                if any(_kfold(x["name"]) == _kfold(n) or _kfold(x["id"]) == _kfold(n) for x in kinds if x is not k):
                    raise PlaceError(409, "kind_exists", f"There is already a kind of work called {n}.")
                if action == "add":
                    if len(kinds) >= KINDS_MAX:
                        raise PlaceError(409, "too_many", f"At most {KINDS_MAX} kinds of work.")
                    k = {"id": kind_id_for(n, kinds), "name": n}
                    kinds.append(k)
                else:
                    k["name"] = n
            else:
                kinds = [x for x in kinds if x is not k]
                for p in d["places"].values():
                    if isinstance(p.get("contexts"), list) and k["id"] in p["contexts"]:
                        p["contexts"] = [c for c in p["contexts"] if c != k["id"]]
            d["kinds"] = kinds
            self._write(self.path, d)
            self._append(self.log_path, {"ts": round(self.now(), 3), "action": "kinds", "change": action,
                                         "id": k["id"], "old": old and old["name"],
                                         "name": k["name"] if action != "remove" else None, "by": str(by)[:80]})
        return {"ok": True, "kinds": kinds, "id": k["id"]}

    def log_said(self, place: str, outcome: str, **extra) -> None:
        """One attempt at a note on his word, in the change log (never words or coordinates)."""
        self._append(self.log_path, {"ts": round(self.now(), 3), "place": str(place or "")[:40],
                                     "action": "note_said", "outcome": outcome,
                                     **{k: v for k, v in extra.items() if v not in (None, "")}})

    def remove(self, name, by: str = "?") -> bool:
        name = clean_name(name)
        with self._lock:
            d = self._load()
            old = d["places"].pop(name, None)
            if old is None:
                return False
            d["subs"].pop(name, None)
            self._write(self.path, d)
            self._append(self.log_path, {"ts": round(self.now(), 3), "place": name, "action": "remove",
                                         "old": {k: old.get(k) for k in ("lat", "lon", "radius_m")}, "by": str(by)[:80]})
        with self._lock:
            st = self._state()
            if name in st["here"] or name in st["last"]:
                st["here"].pop(name, None)
                st["last"].pop(name, None)
                self._write(self.state_path, st)
        return True

    # ---- who may know (the owner's allow list)
    def allowed(self, ref, machine: str = "", d: dict | None = None) -> dict | None:
        """The allow list entry for this agent (a persona's name, a session's name or id), or None.
        With All agents on, any named agent not on the list gets {name, all_agents: True}."""
        d = d or self._load()
        e = next((e for e in d["allowed"] if agent_matches(e, ref, machine)), None)
        if e is None and d.get("all_agents") and str(ref or "").strip():
            return {"name": str(ref).strip(), "all_agents": True}
        return e

    def require_allowed(self, ref: str) -> dict:
        e = self.allowed(ref)
        if e is None:
            raise PlaceError(403, "not_allowed", f"{ref or 'This agent'} is not allowed to know where "
                                                 f"{self.user_name()} is. {where_to_allow()}")
        return e

    def set_access(self, agent, allow: bool, by: str) -> dict:
        """The owner's switch for one agent. Only the route's paired device check leads here."""
        if not isinstance(agent, dict):
            raise PlaceError(400, "bad_agent", "agent is {name, persona?, session_id?, machine?}.")
        e = {"name": " ".join(str(agent.get("name") or "").split())[:80],
             "persona": " ".join(str(agent.get("persona") or "").split())[:80],
             "session_id": str(agent.get("session_id") or "").strip(),
             "machine": str(agent.get("machine") or "").strip()}
        if (not wake_ref(e) or any(e[k] and not SESSION_RE.match(e[k]) for k in ("name", "persona"))
                or not SID_RE.match(e["session_id"]) or not MACHINE_RE.match(e["machine"])):
            raise PlaceError(400, "bad_agent", "agent is {name, persona?, session_id?, machine?}: "
                                               "a session's name or id.")
        e["name"] = e["name"] or e["persona"] or e["session_id"]
        key = entry_key(e)
        with self._lock:
            d = self._load()
            had = any(entry_key(x) == key for x in d["allowed"])
            d["allowed"] = [x for x in d["allowed"] if entry_key(x) != key]
            if allow:
                d["allowed"].append(dict(e, at=int(self.now() * 1000), by=str(by)[:80]))
            self._write(self.path, d)
            changed = had != bool(allow)
            if changed:
                self._append(self.log_path, {"ts": round(self.now(), 3), "action": "allow" if allow else "disallow",
                                             "agent": e["name"],
                                             **{k: e[k] for k in ("persona", "session_id", "machine") if e[k]},
                                             "by": str(by)[:80]})
            return {"ok": True, "allowed": d["allowed"], "all_agents": d["all_agents"], "changed": changed}

    def set_all_agents(self, allow: bool, by: str) -> dict:
        """The owner's "All agents" choice. Only the route's paired device check leads here. The
        per-agent list is not touched."""
        with self._lock:
            d = self._load()
            changed = d["all_agents"] != bool(allow)
            d["all_agents"] = bool(allow)
            self._write(self.path, d)
            if changed:
                self._append(self.log_path, {"ts": round(self.now(), 3), "action": "allow" if allow else "disallow",
                                             "agent": "*", "by": str(by)[:80]})
            return {"ok": True, "allowed": d["allowed"], "all_agents": d["all_agents"], "changed": changed}

    # ---- subscriptions
    def _own_subs(self, e: dict, d: dict) -> bool:
        """Has this allowed agent subscribed to anything itself? Then only that applies."""
        return any(agent_matches(e, s.get("session"), s.get("machine") or "")
                   for kinds in d["subs"].values() if isinstance(kinds, dict)
                   for lst in kinds.values() if isinstance(lst, list)
                   for s in lst if isinstance(s, dict))

    def dormant(self, d: dict | None = None) -> list[dict]:
        """Subscriptions of agents the owner has not allowed: kept, not used."""
        d = d or self._load()
        return [{"place": p, "kind": k, "session": s.get("session"), "machine": s.get("machine") or ""}
                for p, kinds in sorted(d["subs"].items()) if isinstance(kinds, dict)
                for k, lst in sorted(kinds.items()) if isinstance(lst, list)
                for s in lst if isinstance(s, dict) and not self.allowed(s.get("session"), s.get("machine") or "", d)]

    def subscribers(self, place: str, kind: str, d: dict | None = None) -> list[dict]:
        """Who hears this place's enter / exit: allowed agents only. Their own subscriptions
        (this place and "*"), and for arrivals every agent allowed one by one with none of its
        own (never everyone that All agents covers: that would wake the whole fleet)."""
        d = d or self._load()
        out = []
        for key in (place, "*"):
            for s in (d["subs"].get(key) or {}).get(kind) or []:
                if isinstance(s, dict) and self.allowed(s.get("session"), s.get("machine") or "", d):
                    out.append(s)
        if kind == "enter":
            out += [{"session": wake_ref(e), "machine": e.get("machine") or ""}
                    for e in d["allowed"] if not self._own_subs(e, d)]
        seen, uniq = set(), []
        for s in out:
            key = (str(s.get("session", "")).casefold(), str(s.get("machine") or ""))
            if s.get("session") and key not in seen:
                seen.add(key)
                uniq.append({"session": s["session"], "machine": s.get("machine") or ""})
        return uniq

    def subscribe(self, place, kind: str, session: str, machine: str = "", remove: bool = False,
                  by: str = "?") -> dict:
        place = "*" if str(place).strip() == "*" else clean_name(place)
        kinds = KINDS if kind == "both" else (kind,)
        if any(k not in KINDS for k in kinds):
            raise PlaceError(400, "bad_kind", "kind is enter, exit or both.")
        session, machine = " ".join(str(session or "").split()), str(machine or "").strip()
        if not SESSION_RE.match(session) or not MACHINE_RE.match(machine):
            raise PlaceError(400, "bad_session", "session is a session's name or id; machine a Mac's name.")
        with self._lock:
            d = self._load()
            if place != "*" and place not in d["places"]:
                raise PlaceError(404, "unknown_place", f"No place '{place}'.")
            subs = d["subs"].setdefault(place, {})
            for k in kinds:
                cur = subs[k] if isinstance(subs.get(k), list) else []
                cur = [s for s in cur if not (str(s.get("session", "")).casefold() == session.casefold()
                                              and (s.get("machine") or "") == machine)]
                if not remove:
                    cur.append({"session": session, "machine": machine})
                subs[k] = cur
            self._write(self.path, d)
            self._append(self.log_path, {"ts": round(self.now(), 3), "place": place, "action": "unsubscribe" if remove else "subscribe",
                                         "kind": kind, "session": session, "machine": machine, "by": str(by)[:80]})
            out = {"ok": True, "place": place, "subs": subs}
            if not remove and not self.allowed(session, machine, d):
                out.update(dormant=True, message=f"Kept, but {session} is not allowed to know where {self.user_name()} "
                                                 f"is, so it hears nothing until then. {where_to_allow()}")
            return out

    # ---- events
    def _state(self) -> dict:
        st = self._read(self.state_path)
        for k in ("here", "last", "watch"):
            if not isinstance(st.get(k), dict):
                st[k] = {}
        if not isinstance(st.get("seen"), list):
            st["seen"] = []
        return st

    def set_watch(self, device, enabled: bool, auth: str) -> dict:
        """An iPhone's report of its own Places switch and Location permission (GTD pass 1b): kept
        per device in places_state.json (at most WATCH_MAX devices, newest kept). Returns
        {ok, changed, watching}."""
        device = re.sub(r"[^A-Za-z0-9_.-]", "", str(device or ""))[:64] or "?"
        auth = re.sub(r"[^A-Za-z]", "", str(auth or ""))[:20]
        with self._lock:
            st = self._state()
            old = st["watch"].get(device) or {}
            changed = old.get("enabled") != bool(enabled) or old.get("auth") != auth
            st["watch"][device] = {"enabled": bool(enabled), "auth": auth, "at": round(self.now(), 3)}
            if len(st["watch"]) > WATCH_MAX:
                keep = sorted(st["watch"], key=lambda k: -float(st["watch"][k].get("at") or 0))[:WATCH_MAX]
                st["watch"] = {k: st["watch"][k] for k in keep}
            self._write(self.state_path, st)
        if changed:
            log.info("places watch from %s: %s, %s", device, "on" if enabled else "off", auth or "?")
        return {"ok": True, "changed": changed, "watching": self.watching()}

    def watching(self) -> bool:
        """Does an iPhone watch the places now (its switch on, Location Always)? Its last report."""
        return any(isinstance(v, dict) and v.get("enabled") is True and v.get("auth") in ("always",)
                   for v in self._state()["watch"].values())

    def state(self) -> dict:
        st = self._state()
        names = [p["name"] for p in self.places()]
        return {"here": [{"place": n, **v} for n, v in sorted(st["here"].items())],
                "places": {n: {"inside": n in st["here"], **(st["last"].get(n) or {})} for n in names},
                "last_event": st.get("last_event")}

    def event(self, body: dict) -> tuple[dict, list[dict], str]:
        """Decide what one phone event means. Returns (answer, subscribers to tell, message)."""
        now = self.now()
        device = re.sub(r"[^A-Za-z0-9_.-]", "", str(body.get("device") or ""))[:64] or "?"
        kind = body.get("kind")
        if kind not in KINDS:
            raise PlaceError(400, "bad_kind", "kind is enter or exit.")
        try:
            name = clean_name(body.get("place"))
        except PlaceError:
            return self._skip({"device": device, "place": str(body.get("place"))[:40], "kind": kind}, "unknown_place")
        at = body.get("at")
        if isinstance(at, bool) or not isinstance(at, (int, float)) or not math.isfinite(at) or at <= 0:
            at = now
        at = at / 1000.0 if at > 1e11 else float(at)  # ms from the phone
        at = min(at, now)
        acc = body.get("accuracy_m")
        acc = None if isinstance(acc, bool) or not isinstance(acc, (int, float)) or not math.isfinite(acc) else float(acc)
        rec = {"device": device, "place": name, "kind": kind, "at": round(at, 3),
               "accuracy_m": None if acc is None else round(acc)}
        d = self._load()
        place = d["places"].get(name)
        if place is None:
            return self._skip(rec, "unknown_place")
        with self._lock:
            st = self._state()
            key = f"{device}|{name}|{kind}|{int(at)}"
            if key in st["seen"]:  # a retry of one already taken (its answer was lost)
                return self._skip(rec, "duplicate")
            last = st["last"].get(name) or {}
            if acc is not None and acc > max(MAX_ACCURACY_M, 3 * place.get("radius_m", DEFAULT_RADIUS)):
                return self._skip(rec, "inaccurate")
            if at < max(last.get("enter", 0), last.get("exit", 0)):
                return self._skip(rec, "out_of_order")
            if at - last.get(kind, -1e18) < REPEAT_S:
                return self._skip(rec, "bounce")
            st["seen"] = (st["seen"] + [key])[-50:]
            last[kind] = round(at, 3)
            st["last"][name] = last
            if kind == "enter":
                st["here"][name] = {"since": round(at, 3), "device": device}
            else:
                st["here"].pop(name, None)
            st["last_event"] = {"place": name, "kind": kind, "at": round(at, 3)}
            self._write(self.state_path, st)
        late = now - at
        if late > LATE_DROP_S:
            return self._skip(rec, "late")
        who = self.subscribers(name, kind, d)
        text = message(name, kind, at, late, self.user_name(), place.get("note") or "")
        return self._done(rec, "delivering" if who else "no_subscribers", to=[s["session"] for s in who]), who, text

    def _done(self, rec: dict, outcome: str, **extra) -> dict:
        """One line in the event log (no coordinates: the phone sends none) and the answer."""
        self._append(self.events_path, {"ts": round(self.now(), 3), **rec, "outcome": outcome, **extra})
        log.info("place event %s %s from %s: %s", rec.get("kind"), rec.get("place"), rec.get("device"), outcome)
        return {"ok": True, "outcome": outcome, "place": rec.get("place"), "kind": rec.get("kind"), **extra}

    def _skip(self, rec: dict, outcome: str) -> tuple[dict, list, str]:
        return self._done(rec, outcome), [], ""

    def user_name(self) -> str:
        """His name as agents' greetings say it (the userName setting)."""
        try:
            from .settings import SettingsStore
            return str(SettingsStore(self.dir / "settings.json").value("userName") or site.owner_name())
        except Exception:  # noqa: BLE001
            return site.owner_name()

    def delivered(self, place: str, kind: str, to: str, ok: bool, detail: str = "") -> None:
        self._append(self.events_path, {"ts": round(self.now(), 3), "place": place, "kind": kind,
                                        "delivery": to, "ok": ok, **({"detail": detail[:200]} if detail else {})})


def message(place: str, kind: str, at: float, late: float = 0.0, who: str | None = None, note: str = "") -> str:
    who = who or site.owner_name()
    verb = "arrived at" if kind == "enter" else "left"
    s = f"Places: {who} {verb} {place}, {ampm(at)}."
    if late > LATE_NOTE_S:
        s += f" (The phone reported it {int(late // 60)} minutes late.)"
    note = " ".join(str(note or "").split())  # one line: the message is one wake
    if note:
        s += f" What agents should know here: {note}"
    return s


# ---------------------------------------------------------------------------------------
# Routes
try:
    from fastapi import APIRouter, Request
    from fastapi.responses import JSONResponse
    from pydantic import BaseModel, Field
except ImportError:  # pragma: no cover
    router = None
else:
    router = APIRouter()

    def _store(request: Request) -> PlacesStore:
        s = getattr(request.app.state, "places", None)
        cfg = request.app.state.mgr.config_dir
        if s is None or s.dir != Path(cfg):
            s = request.app.state.places = PlacesStore(cfg)
        return s

    def _err(e: PlaceError) -> JSONResponse:
        return JSONResponse(status_code=e.status, content=e.body())

    def _device(request: Request) -> dict | None:
        """The owner's paired app (devices.py: "Authorization: Device <token>"), or None."""
        from .devices import device_token
        devs = getattr(request.app.state, "devices", None)
        return devs.verify(device_token(request)) if devs is not None else None

    def _caller(request: Request, store: PlacesStore, by: str | None) -> tuple[bool, str]:
        """(is the owner's paired app, who for the logs). An agent (by = "agent:<name>") must be on
        the owner's allow list; anyone else is refused."""
        dev = _device(request)
        if dev is not None:
            return True, (by if by and not by.startswith("agent:") else dev.get("name") or dev.get("id") or "device")[:80]
        who = str(by or "").strip()
        if who.startswith("agent:") and len(who) > 6:
            store.require_allowed(who[6:])
            return False, who[:80]
        raise PlaceError(401, "not_paired", f"Places answer only {site.owner_name()}'s paired app, or an agent he allowed "
                                            "(pass by = agent:<your name>). " + where_to_allow())

    def _changed(request: Request) -> None:
        """Open pages re-sync the phone's regions at once (places.js)."""
        m = getattr(request.app.state, "mgr", None)
        if m is not None:
            try:
                m.broadcast_all({"type": "places_changed"})
            except Exception:  # noqa: BLE001 - never fail a saved place over a page notice
                pass

    class PutReq(BaseModel):
        lat: float | None = None
        lon: float | None = None
        radius_m: float | None = None
        by: str | None = Field(default=None, max_length=80)

    class HereReq(BaseModel):
        radius_m: float | None = None
        by: str | None = Field(default=None, max_length=80)

    class FixReq(BaseModel):
        req: str = Field(max_length=40)
        device: str | None = Field(default=None, max_length=80)
        lat: float | None = None
        lon: float | None = None
        accuracy_m: float | None = None
        error: str | None = Field(default=None, max_length=200)

    class SubReq(BaseModel):
        place: str = Field(max_length=40)
        kind: str = Field(max_length=10)
        session: str = Field(max_length=80)
        machine: str | None = Field(default="", max_length=40)
        remove: bool = False
        by: str | None = Field(default=None, max_length=80)

    class NoteReq(BaseModel):
        note: str | None = Field(default="", max_length=4000)  # cut to NOTE_MAX by clean_note
        by: str | None = Field(default=None, max_length=80)

    class SaidNoteReq(BaseModel):
        note: str | None = Field(default="", max_length=4000)  # cut to NOTE_MAX by clean_note
        mode: str | None = Field(default="", max_length=10)
        session_id: str = Field(default="", max_length=80)
        words: str = Field(default="", max_length=2000)  # his words asking for it, part of whole
        whole: str = Field(default="", max_length=20000)  # his whole message, as the app sent it
        contexts: list[str] | None = Field(default=None, max_length=KINDS_MAX)  # kinds' ids or names; [] = none; None = not given
        by: str | None = Field(default=None, max_length=80)

    class AccessReq(BaseModel):
        agent: dict | None = None
        all_agents: bool = False  # The owner's "All agents" choice instead of one agent
        allow: bool
        by: str | None = Field(default=None, max_length=80)

    @router.get("/api/places")
    async def get_places(request: Request, by: str | None = None):
        store = _store(request)
        try:
            owner, _ = _caller(request, store, by)
        except PlaceError as e:
            return _err(e)
        return JSONResponse(store.get(coords=owner), headers={"Cache-Control": "no-store"})

    @router.get("/api/places/state")
    async def get_state(request: Request, by: str | None = None):
        store = _store(request)
        try:
            _caller(request, store, by)
        except PlaceError as e:
            return _err(e)
        return JSONResponse(store.state(), headers={"Cache-Control": "no-store"})

    def _owner_only(request: Request, by: str | None) -> dict | None:
        """His paired app and not an agent (by agent:..., or the agent key), or None. The one
        gate for what only the owner sets: who may know (and All agents) and the places' notes."""
        dev = _device(request)
        if dev is None or str(by or "").startswith("agent:") or \
                (request.headers.get("authorization") or "")[:6].lower() == "agent ":
            return None
        return dev

    @router.post("/api/places/access")
    async def post_access(req: AccessReq, request: Request):
        """The owner's switch: may this agent know where he is? Only his paired app, never an agent."""
        dev = _owner_only(request, req.by)
        if dev is None:
            log.warning("places access change refused (by %s)", (req.by or "?")[:80])
            return _err(PlaceError(403, "human_only", f"Only {site.owner_name()} chooses who may know his location, in the app: "
                                                      "Settings > Places. Agents cannot change it."))
        try:
            who = str(dev.get("name") or dev.get("id") or "device") + (f" ({req.by})" if req.by else "")
            if req.all_agents:
                out = _store(request).set_all_agents(req.allow, who)
            else:
                out = _store(request).set_access(req.agent, req.allow, who)
        except PlaceError as e:
            return _err(e)
        log.info("places access: %s %s", "allowed" if req.allow else "not allowed",
                 "all agents" if req.all_agents else str(req.agent.get("name"))[:80])
        return out

    @router.post("/api/places/event")
    async def post_event(request: Request):
        try:
            body = await request.json()
        except Exception:  # noqa: BLE001
            body = None
        if not isinstance(body, dict):
            return JSONResponse(status_code=400, content={"ok": False, "code": "bad_args", "detail": "a JSON object"})
        store = _store(request)
        try:
            ans, who, text = store.event(body)
        except PlaceError as e:
            return _err(e)
        if ans.get("kind") == "enter" and ans.get("outcome") in ("delivering", "no_subscribers"):
            try:  # back at the shop or home: an errands run ends (L-254, errands.py arrived)
                from . import errands
                errands.arrived(request.app, ans.get("place") or "")
            except Exception as e:  # noqa: BLE001  never fails the phone's event
                log.info("errands arrival not checked: %r", e)
        if who:  # in the background: the phone has only seconds before iOS suspends it
            tasks = getattr(request.app.state, "places_tasks", None)
            if tasks is None:
                tasks = request.app.state.places_tasks = set()
            t = asyncio.create_task(deliver_all(request.app, store, ans["place"], ans["kind"], who, text))
            tasks.add(t)
            t.add_done_callback(tasks.discard)
        return ans

    class WatchReq(BaseModel):
        device: str = Field(max_length=80)
        enabled: bool
        auth: str = Field(default="", max_length=40)

    @router.post("/api/places/watch")
    async def post_watch(req: WatchReq, request: Request):
        """The paired iPhone's Places switch and Location permission (web/places.js sync): whether
        where he is can be trusted for his contexts (herenow.py). Only a paired device."""
        if _device(request) is None:
            return _err(PlaceError(401, "not_paired", f"Only {site.owner_name()}'s paired app reports whether it watches places."))
        return _store(request).set_watch(req.device, req.enabled, req.auth)

    @router.post("/api/places/subscribe")
    async def post_subscribe(req: SubReq, request: Request):
        store = _store(request)
        try:
            _, who = _caller(request, store, req.by)
            return store.subscribe(req.place, req.kind, req.session, req.machine or "", req.remove, who)
        except PlaceError as e:
            return _err(e)

    @router.post("/api/places/fix")
    async def post_fix(req: FixReq, request: Request):
        """The open iPhone app's answer to places_here: one fix, or why not."""
        waits = getattr(request.app.state, "places_here", {})
        fut = waits.get(req.req)
        if fut is None or fut.done():
            return {"ok": False, "code": "not_waiting"}
        fut.set_result(req.model_dump())
        return {"ok": True}

    @router.put("/api/places/{name}")
    async def put_place(name: str, req: PutReq, request: Request):
        store = _store(request)
        try:
            owner, who = _caller(request, store, req.by)
            if (req.lat is None) != (req.lon is None) or (req.lat is None and req.radius_m is None):
                raise PlaceError(400, "bad_args", "Give lat and lon, or radius_m alone to resize a place.")
            rec = store.put(name, req.lat, req.lon, req.radius_m, who)
        except PlaceError as e:
            return _err(e)
        log.info("place %s saved by %s", rec["name"], rec["by"])
        _changed(request)
        return {"ok": True, "place": rec if owner else {k: rec[k] for k in ("name", "radius_m", "updated", "by")}}

    @router.delete("/api/places/{name}")
    async def delete_place(name: str, request: Request, by: str | None = None):
        store = _store(request)
        try:
            _, who = _caller(request, store, by)
            gone = store.remove(name, who)
        except PlaceError as e:
            return _err(e)
        if not gone:
            return JSONResponse(status_code=404, content={"ok": False, "code": "unknown_place", "detail": f"No place '{name}'."})
        _changed(request)
        return {"ok": True, "removed": clean_name(name)}

    @router.post("/api/places/{name}/note")
    async def post_note(name: str, req: NoteReq, request: Request):
        """The owner's note for a place: what agents should know there. Only his paired app."""
        dev = _owner_only(request, req.by)
        if dev is None:
            log.warning("place note change refused (by %s)", (req.by or "?")[:80])
            return _err(PlaceError(403, "human_only", f"Only {site.owner_name()} writes what agents should know at a place, in the "
                                                      "app: Settings > Places. Agents cannot change it."))
        try:
            who = str(dev.get("name") or dev.get("id") or "device") + (f" ({req.by})" if req.by else "")
            out = _store(request).set_note(name, req.note, who)
        except PlaceError as e:
            return _err(e)
        log.info("place %s note %s by %s", out["place"], "set" if out["note"] else "cleared", who[:80])
        return out

    class ContextsReq(BaseModel):
        contexts: list[str] = Field(max_length=KINDS_MAX)  # ids of his kinds of work; [] = none
        by: str | None = Field(default=None, max_length=80)

    @router.post("/api/places/{name}/contexts")
    async def post_contexts(name: str, req: ContextsReq, request: Request):
        """What he can do at a place ("What you can do here", Settings > Places): the kinds of
        work he ticked. Only his paired app, never an agent (agents: save_place_note on his word)."""
        dev = _owner_only(request, req.by)
        if dev is None:
            log.warning("place contexts change refused (by %s)", (req.by or "?")[:80])
            return _err(PlaceError(403, "human_only", f"Only {site.owner_name()} ticks what he can do at a place, in the app: "
                                                      "Settings > Places. Agents save it only on his word "
                                                      "(save_place_note)."))
        try:
            who = str(dev.get("name") or dev.get("id") or "device") + (f" ({req.by})" if req.by else "")
            out = _store(request).set_contexts(name, req.contexts, who)
        except PlaceError as e:
            return _err(e)
        log.info("place %s contexts %s by %s", out["place"], "+".join(out["contexts"]) or "none", who[:80])
        _changed(request)
        return out

    class KindReq(BaseModel):
        action: str = Field(max_length=10)       # add, rename, remove
        id: str | None = Field(default="", max_length=40)
        name: str | None = Field(default="", max_length=200)
        by: str | None = Field(default=None, max_length=80)

    @router.get("/api/workkinds")
    async def get_workkinds(request: Request):
        """His list of kinds of work ([{id, name}], his order) beside the built-in voice and
        screen: what a loop's Context and an ask's context may name. No place names."""
        return JSONResponse({"ok": True, "kinds": _store(request).kinds(), "builtin": ["voice", "screen"]},
                            headers={"Cache-Control": "no-store"})

    @router.post("/api/workkinds")
    async def post_workkinds(req: KindReq, request: Request):
        """Add, rename or remove a kind of work (Settings > Places). Only his paired app."""
        dev = _owner_only(request, req.by)
        if dev is None:
            log.warning("kinds of work change refused (by %s)", (req.by or "?")[:80])
            return _err(PlaceError(403, "human_only", f"Only {site.owner_name()} edits his kinds of work, in the app: "
                                                      "Settings > Places. Agents cannot change them."))
        try:
            who = str(dev.get("name") or dev.get("id") or "device") + (f" ({req.by})" if req.by else "")
            out = _store(request).edit_kinds(req.action, req.id or "", req.name or "", who)
        except PlaceError as e:
            return _err(e)
        log.info("kinds of work: %s %s by %s", req.action, out["id"], who[:80])
        _changed(request)
        return out

    async def _phone_fix(request: Request, name: str) -> dict:
        """One fix from the open iPhone app (Places on), or PlaceError no_app, no_fix, rough_fix."""
        waits = getattr(request.app.state, "places_here", None)
        if waits is None:
            waits = request.app.state.places_here = {}
        rid = secrets.token_hex(6)
        fut = asyncio.get_running_loop().create_future()
        waits[rid] = fut
        try:
            n = request.app.state.mgr.broadcast_all({"type": "places_here", "req": rid, "place": name})
            if not n:
                raise PlaceError(409, "no_app", "No app is open. Open Agent Operator on the iPhone (Places on in "
                                                "Settings) and try again.")
            try:
                fix = await asyncio.wait_for(fut, getattr(request.app.state, "places_here_wait", HERE_WAIT_S))
            except asyncio.TimeoutError:
                raise PlaceError(504, "no_fix", "The iPhone gave no location in time. Is Agent Operator open in front "
                                                "with Places on in Settings?") from None
        finally:
            waits.pop(rid, None)
        if fix.get("error") or fix.get("lat") is None or fix.get("lon") is None:
            raise PlaceError(502, "no_fix", f"The iPhone could not get a location: {fix.get('error') or 'no fix'}.")
        acc = fix.get("accuracy_m")
        if isinstance(acc, (int, float)) and acc > HERE_MAX_ACCURACY_M:
            raise PlaceError(422, "rough_fix", f"The iPhone's location is only good to {int(acc)} m. Try again with "
                                               "Wi-Fi on or outside.")
        return fix

    def _said_at(request: Request, store: PlacesStore, sid: str, words: str, whole: str) -> float:
        """When the app sent his message `whole` to session sid, from the bridge's own delivery
        record (never the caller's say), with `words` part of it; PlaceError otherwise."""
        from .delivery import text_digest
        if not sid or not str(words or "").strip() or not str(whole or "").strip():
            raise PlaceError(400, "no_words", "Give his exact words, his whole message and your session id.")
        if f" {_fold_words(words)} " not in f" {_fold_words(whole)} ":
            raise PlaceError(403, "not_on_record", "Those words are not part of the message given as his.")
        led = getattr(getattr(request.app.state, "mgr", None), "delivery", None)
        d = text_digest(whole)
        sent = []
        for e in list(getattr(led, "items", {}).values()):
            if isinstance(e, dict) and e.get("sid") == sid and e.get("owner_digest") == d and not e.get("kind"):
                try:
                    sent.append(float(e.get("created") or 0))
                except (TypeError, ValueError):
                    continue
        now = store.now()
        sent = [t for t in sent if t <= now + 120]
        if not sent:
            raise PlaceError(403, "not_on_record", f"The voice app has no record of {site.owner_name()} sending those words to "
                                                   "this session.")
        if max(sent) < now - WORDS_FRESH_S:
            raise PlaceError(403, "stale_words", f"His words are older than {WORDS_FRESH_S // 60} minutes.")
        return max(sent)

    @router.post("/api/places/{name}/note/said")
    async def post_note_said(name: str, req: SaidNoteReq, request: Request):
        """A place's note written by an agent on the owner's own word (fleet save_place_note): checked
        here on the bridge's own delivery record. The allow list is not needed; the answer names
        only this place, never coordinates."""
        store = _store(request)
        who = str(req.by or "agent:?")[:60] + " (his words)"
        mode = str(req.mode or "").strip().lower()
        place, created = str(name or "").strip().lower()[:40], False
        try:
            if not place:
                raise PlaceError(400, "needs_name", "No place name.")
            place = clean_name(name)
            said = _said_at(request, store, req.session_id, req.words, req.whole)
            note = clean_note(req.note)
            contexts = clean_contexts(req.contexts, store.kinds())
            if not note and contexts is None:
                raise PlaceError(400, "no_note", "Give the note: what he says is true at this place.")
            if store.place(place) is None:
                if mode and mode not in NOTE_MODES:
                    raise PlaceError(400, "bad_mode", "mode is replace or append (or empty).")
                if note and not words_ask_for(req.words, place, note):
                    raise PlaceError(403, "not_asked", "His words do not name the place or what the note says.")
                if contexts is not None and not contexts_asked_for(req.words, place, store.kinds()):
                    raise PlaceError(403, "not_asked_contexts", "His words do not name the place and say what he "
                                                                "can do there.")
                fix = await _phone_fix(request, place)
                store.put(place, fix["lat"], fix["lon"], None, who)
                created = True
                _changed(request)
                if note:
                    store.set_note(place, note, who)
                if contexts is not None:
                    store.set_contexts(place, contexts, who)
                else:
                    store.ask_contexts(place, req.session_id)
                p = store.place(place) or {}
                out = {"ok": True, "note": str(p.get("note") or ""),
                       "contexts": p.get("contexts") if isinstance(p.get("contexts"), list) else None}
            else:
                out = store.note_on_word(place, note, mode, req.session_id, said, req.words, who, contexts=contexts)
        except PlaceError as e:
            store.log_said(place, "refused", why=e.code, mode=mode, by=who)
            log.info("place %s note on his word refused: %s", place, e.code)
            return _err(e)
        if out.get("code") == "conflict":
            store.log_said(place, "conflict", why="conflict", by=who,
                           parts="+".join(k for k in ("note", "contexts") if k in out))
            return JSONResponse(status_code=409, content={**out, "message": "That place already has a note."
                                                          if "contexts" not in out else
                                                          "That place already has what is kept."})
        p = store.place(place) or {}
        store.log_said(place, "saved", mode=mode, chars=len(out.get("note") or ""), created=created or None, by=who,
                       contexts=out.get("contexts"))
        log.info("place %s note set on his word by %s", place, who)
        ans = {"ok": True, "place": place, "note": out.get("note") or "", "created": created,
               "radius_m": p.get("radius_m"), "contexts": out.get("contexts")}
        if created and out.get("contexts") is None:
            ans["ask_contexts"] = True  # the agent asks what he can do there (save_place_note)
        return ans

    @router.post("/api/places/{name}/here")
    async def place_here(name: str, req: HereReq, request: Request):
        """Save where the phone is now as this place: asks the open iPhone app (Places on) for
        one fix and waits for it."""
        store = _store(request)
        try:
            owner, who = _caller(request, store, req.by)
            name = clean_name(name)
            if req.radius_m is not None:
                check_point(0, 0, req.radius_m)
        except PlaceError as e:
            return _err(e)
        try:
            fix = await _phone_fix(request, name)
            rec = store.put(name, fix["lat"], fix["lon"], req.radius_m, who)
        except PlaceError as e:
            return _err(e)
        acc = fix.get("accuracy_m")
        log.info("place %s saved from the phone's fix by %s", name, rec["by"])
        _changed(request)
        return {"ok": True, "place": rec if owner else {k: rec[k] for k in ("name", "radius_m", "updated", "by")},
                "accuracy_m": None if acc is None else round(acc), "device": fix.get("device")}


async def deliver_all(app, store: PlacesStore, place: str, kind: str, who: list[dict], text: str) -> None:
    """A fleet wake to each subscriber (fleet.py wake <session> <text> places), on its Mac."""
    from . import newagent
    m = app.state.mgr
    run = getattr(app.state, "fleet_exec", None) or newagent.fleet_exec
    for s in who:
        machine = s.get("machine") or ""
        target = None
        if machine and machine != m.machine:
            target = m.hosts_loader().get(machine)
            if not target:
                store.delivered(place, kind, s["session"], False, f"unknown Mac {machine}")
                continue
        try:
            rc, out = await run(target, machine or m.machine, ["wake", s["session"], text, "places"], 90)
        except Exception as e:  # noqa: BLE001
            rc, out = 1, type(e).__name__
        ok = rc == 0 and '"error"' not in (out or "")
        store.delivered(place, kind, s["session"], ok, "" if ok else (out or "").strip()[-200:])
        log.info("place %s %s -> %s: %s", kind, place, s["session"], "sent" if ok else "failed")
