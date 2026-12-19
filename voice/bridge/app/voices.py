"""Per-session voice, and the one speaking speed, persisted in bridge/config/voices.json.

Each set also records the voice under "dir:<cwd>", so a bot whose session id changes
(restart, `claude -c` forking a new id) keeps its voice: lookup order is the session's
own entry, then its project dir's entry, then the defaults.

The speed is one for every agent (the owner, 2026-12-17)
It is defaults["speed"]; a
speed set for a session sets it. The per-agent speeds kept before were dropped once
(migrate_one_speed): the one speed started at the speed most of them had.
"""

from __future__ import annotations

import json
import os
import threading
from collections import Counter
from pathlib import Path

DEFAULT_VOICE = "af_heart"
DEFAULT_SPEED = 1.0
# The saved speed a reply is heard at (the owner, 2026-11-12). Kokoro synthesizes at
# most SYNTH_MAX (it blurs words above about 1.25); the clients play the clip faster on top,
# pitch kept: the page makes 4x at 1.25 and plays it at 3.2, the phone's AVAudioPlayer
# speakers at 2 and 2 (voice/web/voicespeed.js, NativeSpeakerPure.speedSplit).
SPEED_MIN, SPEED_MAX = 0.5, 4.0
SYNTH_MAX = 2.0


def clamp_speed(speed: float) -> float:
    """The saved speed (sessions, defaults): 0.5 to 4, three decimals."""
    try:
        s = float(speed)
    except (TypeError, ValueError):
        s = DEFAULT_SPEED
    return round(min(SPEED_MAX, max(SPEED_MIN, s)), 3)


def clamp_synth_speed(speed: float) -> float:
    """The speed a clip is synthesized at (/api/tts): 0.5 to 2. A client that sends a saved
    speed above 2 (a phone build from before 4x) gets a 2x clip, never a garbled one."""
    return min(SYNTH_MAX, clamp_speed(speed))


STYLES_PATH = Path(__file__).resolve().parent.parent / "config" / "voice_styles.json"


def load_styles() -> dict:
    try:
        return json.loads(STYLES_PATH.read_text())
    except (OSError, json.JSONDecodeError):
        return {}


def blend_style(parts, styles: dict | None = None) -> str:
    """"blend: 60% Heart, 40% Bella" from the components."""
    names = ", ".join(f"{round(float(w) * 100)}% {v.split('_', 1)[-1].title()}" for v, w in parts)
    return f"blend: {names}"


ONE_SPEED_SINCE = "2026-12-17"


def migrate_one_speed(data: dict) -> bool:
    """Once: drop every per-session, per-folder and per-agent speed; the one speed
    (defaults["speed"]) becomes the speed most of them had (ties: the faster), else stays.
    Returns whether data changed. Marked by data["one_speed_since"]."""
    if data.get("one_speed_since"):
        return False
    counts = Counter()
    for k, v in data.items():
        if k != "defaults" and isinstance(v, dict) and "speed" in v:
            counts[clamp_speed(v.pop("speed"))] += 1
    if counts:
        data["defaults"]["speed"] = max(counts, key=lambda s: (counts[s], s))
    data["one_speed_since"] = ONE_SPEED_SINCE
    return True


class VoiceStore:
    def __init__(self, path: Path):
        self.path = Path(path)
        self._lock = threading.Lock()
        self._data = self._load()

    def _load(self) -> dict:
        try:
            data = json.loads(self.path.read_text())
            if not isinstance(data, dict):
                data = {}
        except (FileNotFoundError, json.JSONDecodeError):
            data = {}
        d = data.get("defaults") or {}
        data["defaults"] = {
            "voice": d.get("voice") or DEFAULT_VOICE,
            "speed": clamp_speed(d.get("speed", DEFAULT_SPEED)),
        }
        if d.get("system_voice"):
            data["defaults"]["system_voice"] = str(d["system_voice"])  # the app's own lines (web sysvoice.js)
        if migrate_one_speed(data):
            self._data = data
            self._save()
        return data

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self._data, indent=2, sort_keys=True))
        os.replace(tmp, self.path)

    @property
    def defaults(self) -> dict:
        return dict(self._data["defaults"])

    def set_defaults(self, voice: str | None, speed: float | None, system_voice: str | None = None) -> dict:
        """The voice for sessions that have none of their own, the one speed every agent speaks
        at, and the system voice (the app's own spoken lines; unset means the web client's default)."""
        with self._lock:
            d = self._data["defaults"]
            if voice:
                d["voice"] = str(voice)
            if speed is not None:
                d["speed"] = clamp_speed(speed)
            if system_voice:
                d["system_voice"] = str(system_voice)
            self._save()
            return dict(d)

    @staticmethod
    def dir_key(cwd: str | None) -> str | None:
        return f"dir:{cwd.rstrip('/')}" if cwd else None

    def get(self, session_id: str, cwd: str | None = None) -> dict:
        with self._lock:
            out = dict(self._data["defaults"])
            dk = self.dir_key(cwd)
            if dk:
                out.update(self._data.get(dk) or {})
            out.update(self._data.get(session_id) or {})
            res = {"voice": out["voice"], "speed": clamp_speed(self._data["defaults"]["speed"])}  # the one speed
            if out.get("greeting"):
                res["greeting"] = str(out["greeting"])  # what the session says when woken with nothing after its name
            return res

    def set(self, session_id: str, voice: str | None, speed: float | None,
            cwd: str | None = None, greeting: str | None = None) -> dict:
        with self._lock:
            if speed is not None:
                self._data["defaults"]["speed"] = clamp_speed(speed)  # one speed for every agent
            for key in filter(None, (session_id, self.dir_key(cwd))):
                cur = dict(self._data.get(key) or {})
                if voice:
                    cur["voice"] = str(voice)
                if greeting is not None:
                    if greeting.strip():
                        cur["greeting"] = greeting.strip()[:200]
                    else:
                        cur.pop("greeting", None)  # empty: back to the default
                self._data[key] = cur
            self._save()
        return self.get(session_id, cwd)

    # ---- the agent's own record: its voice follows it to a new session id (namecheck.py)
    # "agent:<machine>:<persona>": {voice, greeting, ids: [newest session id first]}. The
    # old ids' entries stay as history; a carried entry names the id it came from. The speed is
    # not the agent's (one for all), so it is not carried.
    CARRIED = ("voice", "greeting")

    @staticmethod
    def agent_key(machine: str | None, persona: str | None) -> str | None:
        p = str(persona or "").strip().casefold()
        return f"agent:{str(machine or '').strip().lower()}:{p}" if p else None

    def follow(self, session_id: str, cwd: str | None, machine: str | None, persona: str | None,
               moved_from: str | None = None, replaces: str | None = None, old_cwd: str | None = None,
               taken=()) -> dict | None:
        """Keep a fleet agent's voice with it across session ids and Macs. A session that has a
        voice (its own entry or its folder's) refreshes the agent's record. One that has none (a
        copy to another account, a move to another Mac: Dec 9, 2026, 2DBot and CoinBot came back
        on the default voice) gets the agent's record, else the record on the Mac it moved from,
        else the id it replaced, else the folder it left. Returns what was carried ({from,
        source_key, voice?, greeting?, conflict?}) or None. A voice in `taken` (another
        agent's) is never given: no two agents share a voice; the caller reports the conflict."""
        akey = self.agent_key(machine, persona)
        if not session_id or not akey:
            return None
        with self._lock:
            own = self._data.get(session_id) or {}
            dk = self.dir_key(cwd)
            here = own if own.get("voice") else (self._data.get(dk) or {}) if dk else {}
            rec = self._data.get(akey) or {}
            if here.get("voice"):
                new = {**{k: here[k] for k in self.CARRIED if k in here},
                       "ids": [session_id] + [i for i in rec.get("ids") or [] if i != session_id][:9]}
                if rec != new:
                    self._data[akey] = new
                    self._save()
                return None
            sources = [(akey, rec)]
            mk = self.agent_key(moved_from, persona) if moved_from else None
            if mk:
                sources.append((mk, self._data.get(mk) or {}))
            if replaces:
                sources.append((replaces, self._data.get(replaces) or {}))
            ok = self.dir_key(old_cwd)
            if ok:
                sources.append((ok, self._data.get(ok) or {}))
            key, src = next(((k, s) for k, s in sources if isinstance(s, dict) and s.get("voice")), (None, None))
            if not src:
                return None
            carried = {k: src[k] for k in self.CARRIED if k in src}
            ids = src.get("ids") or rec.get("ids") or []
            out = {"from": ids[0] if ids else key, "source_key": key, **carried}
            if carried.get("voice") in set(taken or ()):
                out["conflict"] = carried.pop("voice")
                out.pop("voice", None)
            entry = dict(carried, carried_from=out["from"])
            if self._data.get(session_id) == entry:
                return None  # carried before (a voice another agent holds stays out): nothing new
            self._data[session_id] = entry
            if dk and not self._data.get(dk) and carried.get("voice"):
                self._data[dk] = {k: v for k, v in carried.items()}
            if carried.get("voice"):
                self._data[akey] = dict(carried, ids=[session_id] + [i for i in ids if i != session_id][:9])
            self._save()
            return out

    def agent_voices(self) -> dict:
        """{agent key: voice} for every agent record (who holds which voice)."""
        with self._lock:
            return {k: v.get("voice") for k, v in self._data.items()
                    if k.startswith("agent:") and isinstance(v, dict) and v.get("voice")}

    # ---- saved blends ("My voices"): {"blends": {slug: {"name": str, "parts": [[voice, weight]]}}}

    def blends(self) -> list[dict]:
        with self._lock:
            return [{"id": f"my:{k}", "slug": k, "name": b["name"], "parts": b["parts"],
                     "style": b.get("style") or blend_style(b["parts"])}
                    for k, b in sorted((self._data.get("blends") or {}).items())]

    def blend(self, slug: str) -> dict | None:
        with self._lock:
            b = (self._data.get("blends") or {}).get(slug)
            return dict(b) if b else None

    def save_blend(self, name: str, parts: list) -> dict:
        from .blend import slugify

        slug = slugify(name)
        with self._lock:
            self._data.setdefault("blends", {})[slug] = {
                "name": name.strip()[:40], "parts": [[v, w] for v, w in parts]}
            self._save()
        return {"id": f"my:{slug}", "slug": slug, "name": name.strip()[:40], "parts": parts}

    def delete_blend(self, slug: str) -> bool:
        with self._lock:
            gone = (self._data.get("blends") or {}).pop(slug, None) is not None
            if gone:
                self._save()
            return gone
