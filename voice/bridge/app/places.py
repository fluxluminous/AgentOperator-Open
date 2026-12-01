"""Places: named spots (the shop, home) the iPhone watches, so agents hear when the owner arrives
or leaves (geofenced actions, such as a reminder on arriving at a place).

The phone does region monitoring (voice/ios/native/App/App/Places.swift, CLCircularRegion):
iOS wakes the app when the owner crosses a place's edge, even with the app in the background or
closed, and the app posts one event here. No continuous tracking and no location trail: the
phone sends only "entered shop" or "left shop", plus how rough its last fix was.

  GET    /api/places                  {places, subs, allowed, effective, dormant}
  PUT    /api/places/{name}           {lat?, lon?, radius_m?, by?}: add or move a place (radius only: resize)
  DELETE /api/places/{name}           ?by=
  POST   /api/places/{name}/here      {radius_m?, by?}: asks the open iPhone app for one fix
                                      (the page answers on POST /api/places/fix) and saves it
  POST   /api/places/event            {device, place, kind: enter|exit, at, accuracy_m} from the phone
  GET    /api/places/state            where the owner is now (by place name) and last enter / exit times
  POST   /api/places/subscribe        {place | "*", kind: enter|exit|both, session, machine?, remove?, by?}
  POST   /api/places/access           {agent: {name, persona?, session_id?, machine?}, allow}: the owner only

Who may know where the user is (location access per agent is an opt-in setting): the allow
list in places.json, chosen by the owner in the app
(Settings > Places, one switch per agent). Nobody is on it by default, the operator included.
It is written only by a request carrying a paired device's token (devices.py, "Authorization:
Device <token>") and never with an agent sender, so no agent can allow itself or another.
Everything else here answers only the paired app or an allowed agent (by = "agent:<name>"); any
other caller is refused with where the owner can allow it.

An event goes to allowed agents only, as a fleet wake ("Places: the owner arrived at shop,
2:14 PM."): a real turn when the session can take one, its inbox otherwise. An allowed agent
with no subscriptions of its own hears every arrival (enter) at every place and no departures;
once it subscribes to something (a place or "*", enter or exit), exactly its subscriptions
apply. A subscription of an agent that is not allowed is kept but dormant: it starts working
when the owner allows that agent.

Bounces are dropped: a repeat of the same kind for the same place within 5 minutes, an event
older than the last one for that place, the same event posted twice (a retry), and an event
whose fix was too rough. An event that reached the bridge more than 2 hours late (the owner was off
the tailnet) updates where the owner is but is not sent to anyone.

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

log = logging.getLogger("fleetvoice.places")

MAX_PLACES = 20          # iOS monitors at most 20 regions per app
DEFAULT_RADIUS = 150
MIN_RADIUS, MAX_RADIUS = 100, 2000  # iOS region events are only about 100 to 200 m sharp
REPEAT_S = 5 * 60        # the same kind for the same place within this: a bounce
LATE_NOTE_S = 10 * 60    # reached the bridge this late: the message says so
LATE_DROP_S = 2 * 60 * 60  # this late: where the owner is is updated, nobody is told
MAX_ACCURACY_M = 1000    # a fix rougher than this (and 3x the radius) is not trusted
HERE_WAIT_S = 25
HERE_MAX_ACCURACY_M = 300
RESERVED = {"state", "event", "fix", "subscribe", "access", "*"}
KINDS = ("enter", "exit")
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9 '_-]{0,39}$")
SESSION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$")
MACHINE_RE = re.compile(r"^[A-Za-z0-9._-]{0,40}$")
SID_RE = re.compile(r"^[A-Za-z0-9_-]{0,64}$")
WHERE_TO_ALLOW = "The owner can allow it in the app: Settings > Places."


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


def ampm(ts: float) -> str:
    t = time.localtime(ts)
    return f"{t.tm_hour % 12 or 12}:{t.tm_min:02d} {'AM' if t.tm_hour < 12 else 'PM'}"


def _norm(s) -> str:
    """A name as compared: lower case letters and digits only ("Planner bot" == "plannerbot")."""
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
    at, by}]}; config/places_state.json where the owner is. A file from before the allow list (no
    "allowed") reads as nobody allowed: its places and subscriptions are kept, nothing is sent."""

    def __init__(self, config_dir: Path, now: Callable[[], float] = time.time):
        self.dir = Path(config_dir)
        self.path = self.dir / "places.json"
        self.state_path = self.dir / "places_state.json"
        self.log_path = self.dir / "places_log.jsonl"
        self.events_path = self.dir / "places_events.jsonl"
        self.now = now
        self._lock = threading.Lock()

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
        return {"v": 2, "places": places, "subs": subs, "allowed": allowed}

    # ---- places
    def places(self) -> list[dict]:
        return sorted(self._load()["places"].values(), key=lambda p: p.get("name", ""))

    def get(self, coords: bool = True) -> dict:
        """Places, subscriptions and who may know. coords=False (an agent asking): no lat / lon."""
        d = self._load()
        names = sorted(d["places"])
        pl = [d["places"][n] if coords else {k: d["places"][n].get(k) for k in ("name", "radius_m", "updated", "by")}
              for n in names]
        return {"places": pl, "subs": d["subs"], "allowed": d["allowed"],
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
            d["places"][name] = rec
            self._write(self.path, d)
            self._append(self.log_path, {"ts": round(self.now(), 3), "place": name, "action": "move" if old else "add",
                                         "old": old and {k: old.get(k) for k in ("lat", "lon", "radius_m")},
                                         "new": {k: rec[k] for k in ("lat", "lon", "radius_m")}, "by": rec["by"]})
            return rec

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
        """The allow list entry for this agent (a persona's name, a session's name or id), or None."""
        d = d or self._load()
        return next((e for e in d["allowed"] if agent_matches(e, ref, machine)), None)

    def require_allowed(self, ref: str) -> dict:
        e = self.allowed(ref)
        if e is None:
            raise PlaceError(403, "not_allowed", f"{ref or 'This agent'} is not allowed to know where "
                                                 f"{self.user_name()} is. {WHERE_TO_ALLOW}")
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
            return {"ok": True, "allowed": d["allowed"], "changed": changed}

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
        (this place and "*"), and for arrivals every allowed agent with none of its own."""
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
                                                 f"is, so it hears nothing until then. {WHERE_TO_ALLOW}")
            return out

    # ---- events
    def _state(self) -> dict:
        st = self._read(self.state_path)
        for k in ("here", "last"):
            if not isinstance(st.get(k), dict):
                st[k] = {}
        if not isinstance(st.get("seen"), list):
            st["seen"] = []
        return st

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
        text = message(name, kind, at, late, self.user_name())
        return self._done(rec, "delivering" if who else "no_subscribers", to=[s["session"] for s in who]), who, text

    def _done(self, rec: dict, outcome: str, **extra) -> dict:
        """One line in the event log (no coordinates: the phone sends none) and the answer."""
        self._append(self.events_path, {"ts": round(self.now(), 3), **rec, "outcome": outcome, **extra})
        log.info("place event %s %s from %s: %s", rec.get("kind"), rec.get("place"), rec.get("device"), outcome)
        return {"ok": True, "outcome": outcome, "place": rec.get("place"), "kind": rec.get("kind"), **extra}

    def _skip(self, rec: dict, outcome: str) -> tuple[dict, list, str]:
        return self._done(rec, outcome), [], ""

    def user_name(self) -> str:
        """The owner's name as agents' greetings say it (the userName setting)."""
        try:
            from .settings import SettingsStore
            return str(SettingsStore(self.dir / "settings.json").value("userName") or "The owner")
        except Exception:  # noqa: BLE001
            return "The owner"

    def delivered(self, place: str, kind: str, to: str, ok: bool, detail: str = "") -> None:
        self._append(self.events_path, {"ts": round(self.now(), 3), "place": place, "kind": kind,
                                        "delivery": to, "ok": ok, **({"detail": detail[:200]} if detail else {})})


def message(place: str, kind: str, at: float, late: float = 0.0, who: str = "The owner") -> str:
    verb = "arrived at" if kind == "enter" else "left"
    s = f"Places: {who} {verb} {place}, {ampm(at)}."
    if late > LATE_NOTE_S:
        s += f" (The phone reported it {int(late // 60)} minutes late.)"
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
        The owner's allow list; anyone else is refused."""
        dev = _device(request)
        if dev is not None:
            return True, (by if by and not by.startswith("agent:") else dev.get("name") or dev.get("id") or "device")[:80]
        who = str(by or "").strip()
        if who.startswith("agent:") and len(who) > 6:
            store.require_allowed(who[6:])
            return False, who[:80]
        raise PlaceError(401, "not_paired", "Places answer only the owner's paired app, or an agent the owner allowed "
                                            "(pass by = agent:<your name>). " + WHERE_TO_ALLOW)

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

    class AccessReq(BaseModel):
        agent: dict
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

    @router.post("/api/places/access")
    async def post_access(req: AccessReq, request: Request):
        """The owner's switch: may this agent know where the owner is? Only their paired app, never an agent."""
        dev = _device(request)
        if dev is None or str(req.by or "").startswith("agent:") or \
                (request.headers.get("authorization") or "")[:6].lower() == "agent ":
            log.warning("places access change refused (by %s)", (req.by or "?")[:80])
            return _err(PlaceError(403, "human_only", "Only the owner chooses who may know their location, in the app: "
                                                      "Settings > Places. Agents cannot change it."))
        try:
            who = str(dev.get("name") or dev.get("id") or "device") + (f" ({req.by})" if req.by else "")
            out = _store(request).set_access(req.agent, req.allow, who)
        except PlaceError as e:
            return _err(e)
        log.info("places access: %s %s", "allowed" if req.allow else "not allowed", str(req.agent.get("name"))[:80])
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
        if who:  # in the background: the phone has only seconds before iOS suspends it
            tasks = getattr(request.app.state, "places_tasks", None)
            if tasks is None:
                tasks = request.app.state.places_tasks = set()
            t = asyncio.create_task(deliver_all(request.app, store, ans["place"], ans["kind"], who, text))
            tasks.add(t)
            t.add_done_callback(tasks.discard)
        return ans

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
        waits = getattr(request.app.state, "places_here", None)
        if waits is None:
            waits = request.app.state.places_here = {}
        rid = secrets.token_hex(6)
        fut = asyncio.get_running_loop().create_future()
        waits[rid] = fut
        try:
            n = request.app.state.mgr.broadcast_all({"type": "places_here", "req": rid, "place": name})
            if not n:
                return _err(PlaceError(409, "no_app", "No app is open. Open Agent Operator on the iPhone (Places on in "
                                                      "Settings) and try again."))
            try:
                fix = await asyncio.wait_for(fut, getattr(request.app.state, "places_here_wait", HERE_WAIT_S))
            except asyncio.TimeoutError:
                return _err(PlaceError(504, "no_fix", "The iPhone gave no location in time. Is Agent Operator open in front "
                                                      "with Places on in Settings?"))
        finally:
            waits.pop(rid, None)
        if fix.get("error") or fix.get("lat") is None or fix.get("lon") is None:
            return _err(PlaceError(502, "no_fix", f"The iPhone could not get a location: {fix.get('error') or 'no fix'}."))
        acc = fix.get("accuracy_m")
        if isinstance(acc, (int, float)) and acc > HERE_MAX_ACCURACY_M:
            return _err(PlaceError(422, "rough_fix", f"The iPhone's location is only good to {int(acc)} m. Try again with "
                                                     "Wi-Fi on or outside."))
        try:
            rec = store.put(name, fix["lat"], fix["lon"], req.radius_m, who)
        except PlaceError as e:
            return _err(e)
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
