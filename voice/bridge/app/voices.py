"""Per-session voice and speed, persisted in bridge/config/voices.json.

Each set also records the choice under "dir:<cwd>", so a bot whose session id changes
(restart, `claude -c` forking a new id) keeps its voice: lookup order is the session's
own entry, then its project dir's entry, then the defaults.
"""

from __future__ import annotations

import json
import os
import threading
from pathlib import Path

DEFAULT_VOICE = "af_heart"
DEFAULT_SPEED = 1.0
# The saved speed a reply is heard at, up to 4x. Kokoro synthesizes at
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
        """Voice and speed for sessions that have none of their own, and the system voice
        (the app's own spoken lines; unset means the web client's default)."""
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
            res = {"voice": out["voice"], "speed": clamp_speed(out["speed"])}
            if out.get("greeting"):
                res["greeting"] = str(out["greeting"])  # what the session says when woken with nothing after its name
            return res

    def set(self, session_id: str, voice: str | None, speed: float | None,
            cwd: str | None = None, greeting: str | None = None) -> dict:
        with self._lock:
            for key in filter(None, (session_id, self.dir_key(cwd))):
                cur = dict(self._data.get(key) or {})
                if voice:
                    cur["voice"] = str(voice)
                if speed is not None:
                    cur["speed"] = clamp_speed(speed)
                if greeting is not None:
                    if greeting.strip():
                        cur["greeting"] = greeting.strip()[:200]
                    else:
                        cur.pop("greeting", None)  # empty: back to the default
                self._data[key] = cur
            self._save()
        return self.get(session_id, cwd)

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
