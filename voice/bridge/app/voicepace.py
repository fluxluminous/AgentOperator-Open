"""One speed, the same pace in every voice (web/voicepace.js, the same rule).

Kokoro's voices differ in natural pace at the same speed (af_nicole 0.67 of the
median, zf_xiaoyi 1.22; config/voice_pace.json, made by voice-service/pace/measure_pace.py). A
voice's speed for the phone's own reply speakers is his speed / factor (clamped), with setting
voicePaceEven (global, on by default) off: his speed as is.
"""
from __future__ import annotations

import json
from pathlib import Path

PACE_FILE = Path(__file__).resolve().parent.parent / "config" / "voice_pace.json"
EVEN_MIN, EVEN_MAX = 0.67, 1.5
_table: dict | None = None


def table() -> dict:
    global _table
    if _table is None:
        try:
            _table = dict(json.loads(PACE_FILE.read_text()).get("factor") or {})
        except Exception:  # noqa: BLE001 - no table: every factor is 1
            _table = {}
    return _table


def pace_factor(voice: str | None, parts=None, tab: dict | None = None) -> float:
    """This voice's pace over the median; a blend (parts [[voice, weight]]): the weighted mean."""
    t = table() if tab is None else tab
    v = str(voice or "")
    if v in t:
        return float(t[v]) or 1.0
    ps = [(p[0], float(p[1])) for p in (parts or []) if isinstance(p, (list, tuple)) and len(p) == 2 and float(p[1]) > 0]
    if not ps:
        return 1.0
    w = sum(x for _, x in ps)
    return round(sum(x * float(t.get(p, 1.0) or 1.0) for p, x in ps) / w, 3)


def even_rate(voice: str | None, parts=None, on: bool = True, tab: dict | None = None) -> float:
    """1 / factor, clamped to EVEN_MIN..EVEN_MAX; 1 when off."""
    if not on:
        return 1.0
    f = pace_factor(voice, parts, tab)
    return round(min(EVEN_MAX, max(EVEN_MIN, 1.0 / (f if f > 0 else 1.0))), 3)


def even_speed(speed, voice: str | None, parts=None, on: bool = True, tab: dict | None = None):
    """His speed for this voice, evened (0.5 to 4, three decimals); None stays None."""
    if speed is None:
        return None
    return round(min(4.0, max(0.5, float(speed) * even_rate(voice, parts, on, tab))), 3)


def paced_speed(mgr, voice: str | None, speed):
    """even_speed with the owner's voicePaceEven setting and a saved blend's parts from mgr."""
    try:
        from .settings import SettingsStore  # stdlib only
        on = SettingsStore(Path(mgr.config_dir) / "settings.json").value("voicePaceEven") is not False
    except Exception:  # noqa: BLE001 - the default: on
        on = True
    parts = None
    v = str(voice or "")
    if v.startswith("my:"):
        try:
            parts = (mgr.voices.blend(v[3:]) or {}).get("parts")
        except Exception:  # noqa: BLE001
            parts = None
    return even_speed(speed, voice, parts, on)


# ---- the table from what the phone really speaks (voice-service/pace/pace_from_log.py) ----
# The Mac measure above reads one passage per voice. The phone logs every clip it makes
# (client.log, ev "tts-local": chars, sec, voice or blend), so a voice in daily use can take its
# factor from his own replies instead. Only voices with at least min_n clips of 40 or more
# characters; the rest keep the Mac value. The scale is set so that, over the logged plain
# voices, the median of (logged pace / Mac factor) is the new 1: a logged voice then sounds at
# that median after evening, and an unlogged voice stays on the same scale as before.
LOG_MIN_CHARS = 40
LOG_MIN_SEC = 0.5


def clip_samples(events) -> dict:
    """{voice: [characters per second, ...]} from tts-local events (a blend under its my: name)."""
    out: dict = {}
    for e in events:
        if not isinstance(e, dict) or e.get("ev") != "tts-local":
            continue
        try:
            chars, sec = float(e.get("chars") or 0), float(e.get("sec") or 0)
        except (TypeError, ValueError):
            continue
        if chars < LOG_MIN_CHARS or sec <= LOG_MIN_SEC:
            continue
        v = str(e.get("blend") or e.get("voice") or "")
        if v and v != "blend":
            out.setdefault(v, []).append(chars / sec)
    return out


def log_factors(samples: dict, mac: dict, min_n: int = 20) -> dict:
    """{voice: {"n", "cps", "factor"}} for the voices with min_n clips (see above)."""
    import statistics

    meds = {v: statistics.median(xs) for v, xs in samples.items() if len(xs) >= min_n}
    base = [m / float(mac[v]) for v, m in meds.items() if v in mac and float(mac[v] or 0) > 0]
    if not base:
        return {}
    one = statistics.median(base)
    return {v: {"n": len(samples[v]), "cps": round(m, 2), "factor": round(m / one, 3)} for v, m in sorted(meds.items())}
