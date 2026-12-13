"""The state record of a feedback note (Dec 12, 2026; step 1 of
.agent/handoff/feedback-in-every-app-design-2026-12-12.md).

the owner, Dec 12: he wants apps built so [the owner's words, omitted]

His yes to the design: "That sounds perfect." (the state record is the main
evidence; the automatic screenshot, step 2, the backup).

The page (web/feedbackstate.js) sends it as `state` with the note: screen, view (items as refs,
never their words), round, voice, his last presses, errors, versions and its own log of the last
90 s. Here, before anything is stored:
  - scrub(): the page's filter again (the page is never trusted to have done it): keys that carry
    secrets or places are dropped, keys that carry words keep only their length, any string that
    looks like a token, key, email, phone number or pair of coordinates is replaced, and long free
    text becomes "[text N chars]".
  - the bridge adds `settings` (synced settings that differ from their defaults; a text value only
    as "(set)") and `versions.bridge` (the commit this bridge runs).
  - capped at MAX_BYTES (the log cut first).
Stored beside the note: config/feedback/<fid>/state.json (folder 700, file 600). The note to the
agent gets one line naming the file (feedback.py note_line); never the record's contents.

Never in the way of the note: save() returns None on any failure and the note goes as before.
"""

from __future__ import annotations

import json
import logging
import os
import re
from pathlib import Path

log = logging.getLogger("fleetvoice.feedback")

VERSION = 1
MAX_BYTES = 24_000
MAX_STR = 160
MAX_WORDS_IN_STR = 12
DIR = "feedback"
TOP_KEYS = ("v", "at", "screen", "view", "round", "voice", "doing", "errors", "versions", "log", "failed", "cut", "bytes")

SECRET_KEY_RE = re.compile(r"(token|secret|passw|pwd|passcode|api.?key|apikey|private.?key|auth|cookie|session.?key|credential|"
                           r"bearer|^otp$|pin.?code|pairing.?code|signature|^lat$|^lng$|^lon$|latitude|longitude|coord|geo|gps|"
                           r"location|^address$)", re.I)
TEXT_KEY_RE = re.compile(r"^(text|words|body|content|message|msg|reply|typed|value|transcript|preview|snippet|quote|said|heard|"
                         r"caption|draft|note|summary|question|answer|title|subject|line|utterance|speech|phrase|prompt)$", re.I)

_PATTERNS = [
    (re.compile(r"eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{4,}"), "[jwt]"),
    (re.compile(r"\bBearer\s+[\w.~+/=-]{8,}", re.I), "[secret]"),
    (re.compile(r"\b(sk|pk|rk)-[\w-]{10,}"), "[secret]"),
    (re.compile(r"\b(ghp|gho|ghs|ghu|github_pat|xox[abprs]|AKIA|ASIA|AIza)[\w-]{10,}"), "[secret]"),
    (re.compile(r"\b[A-Fa-f0-9]{32,}\b"), "[secret]"),
    (re.compile(r"\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Z])(?=[A-Za-z0-9+/_-]*[a-z])[A-Za-z0-9+/_-]{32,}={0,2}"), "[secret]"),
    (re.compile(r"([?&#](?:[\w.-]*(?:token|key|secret|sig|auth|code|pass)[\w.-]*)=)[^&#\s]+", re.I), r"\1[secret]"),
    (re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+"), "[email]"),
    (re.compile(r"-?\d{1,3}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}"), "[place]"),
    (re.compile(r"(?<![\w.:-])\+?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?![\w.:-])"), "[phone]"),
]
_CTL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")


def scrub_string(s) -> str:
    raw = _CTL.sub("", str(s))
    v = raw
    for rx, to in _PATTERNS:
        v = rx.sub(to, v)
    if len(v) > MAX_STR or len(v.split()) > MAX_WORDS_IN_STR:
        return f"[text {len(raw)} chars]"
    return v


def scrub(x, depth: int = 0):
    """The record with nothing private left (the same rules as web/feedbackstate.js scrub)."""
    if depth > 8:
        return None
    if x is None or isinstance(x, bool):
        return x
    if isinstance(x, (int, float)):
        return x if x == x and x not in (float("inf"), float("-inf")) else None
    if isinstance(x, str):
        return scrub_string(x)
    if isinstance(x, list):
        return [scrub(v, depth + 1) for v in x[-60:]]  # the newest, as lists are oldest first
    if isinstance(x, dict):
        out = {}
        for k, v in list(x.items())[:60]:
            key = _CTL.sub("", str(k))[:40]
            if SECRET_KEY_RE.search(key):
                continue
            if TEXT_KEY_RE.match(key):
                if isinstance(v, str):
                    out[key] = f"[text {len(v)} chars]" if v else ""
                elif v is None or isinstance(v, (bool, int, float)):
                    out[key] = v
                else:
                    out[key] = "[text]"
                continue
            out[key] = scrub(v, depth + 1)
        return out
    return None


def size(o) -> int:
    return len(json.dumps(o, separators=(",", ":"), ensure_ascii=False).encode())


def cap(rec: dict, max_bytes: int = MAX_BYTES) -> dict:
    """Cut to max_bytes: the log first (oldest first), then the view's items, then his presses."""
    if size(rec) <= max_bytes:
        return rec
    r = dict(rec)
    cut = list(r.get("cut") or []) if isinstance(r.get("cut"), list) else []

    def trim(get, put, name):
        a = get()
        while isinstance(a, list) and a and size(r) > max_bytes:
            a = a[1:]
            put(a)
        cut.append(name)
        r["cut"] = cut

    if isinstance(r.get("log"), list):
        trim(lambda: r["log"], lambda a: r.__setitem__("log", a), "log")
    if size(r) > max_bytes and isinstance(r.get("view"), dict) and isinstance(r["view"].get("items"), list):
        r["view"] = dict(r["view"])
        trim(lambda: r["view"]["items"], lambda a: r["view"].__setitem__("items", a), "view.items")
    if size(r) > max_bytes and isinstance(r.get("doing"), dict) and isinstance(r["doing"].get("presses"), list):
        r["doing"] = dict(r["doing"])
        trim(lambda: r["doing"]["presses"], lambda a: r["doing"].__setitem__("presses", a), "doing.presses")
    if size(r) > max_bytes:
        return {"v": VERSION, "at": rec.get("at"), "cut": ["all"], "bytes": size(rec)}
    return r


def _bridge_commit() -> str:
    """The commit this bridge process runs (read once at import; a deploy restarts the bridge)."""
    try:
        root = Path(__file__).resolve().parents[3]
        g = root / ".git"
        if g.is_file():  # a worktree: "gitdir: <path>"
            g = Path(g.read_text().split(":", 1)[1].strip())
        head = (g / "HEAD").read_text().strip()
        if not head.startswith("ref:"):
            return head[:12]
        ref = head.split(":", 1)[1].strip()
        common = Path((g / "commondir").read_text().strip()) if (g / "commondir").is_file() else None
        for base in [g, *([(g / common).resolve()] if common else [])]:
            if (base / ref).is_file():
                return (base / ref).read_text().strip()[:12]
            pk = base / "packed-refs"
            if pk.is_file():
                for line in pk.read_text().splitlines():
                    if line.endswith(" " + ref):
                        return line.split()[0][:12]
    except Exception:  # noqa: BLE001
        pass
    return ""


BRIDGE_COMMIT = _bridge_commit()


def settings_changed(store) -> dict:
    """Synced settings that differ from their defaults: bools, numbers and choices as they are; a text
    or a list only as "(set)" (never its words)."""
    from . import settings as settings_mod
    out: dict = {}
    if store is None:
        return out
    scopes = (store.get() or {}).get("scopes") or {}
    for scope, keys in scopes.items():
        if not isinstance(keys, dict):
            continue
        sc = "global" if scope == "global" else scope.split(":", 1)[0]
        for k, row in keys.items():
            spec = settings_mod.SCHEMA.get(k)
            if not spec or not isinstance(row, dict) or row.get("value") is None:
                continue
            v = row["value"]
            if v == spec.get("default"):
                continue
            name = k if sc == "global" else f"{k}@{sc}"
            if SECRET_KEY_RE.search(k):
                out[name] = "(set)"
            elif isinstance(v, (bool, int, float)) or (spec.get("type") == "enum" and isinstance(v, str)):
                out[name] = v
            else:
                out[name] = "(set)"
            if len(out) >= 60:
                return out
    return out


def clean(state, *, settings: dict | None = None, now_ms: int | None = None) -> dict | None:
    """The page's record, scrubbed, with the bridge's facts added, capped. None when there is none."""
    if not isinstance(state, dict) or not state:
        return None
    rec = {k: state[k] for k in TOP_KEYS if k in state}
    rec = scrub(rec) or {}
    rec["v"] = rec.get("v") if isinstance(rec.get("v"), int) else VERSION
    vers = rec.get("versions") if isinstance(rec.get("versions"), dict) else {}
    rec["versions"] = {**vers, "bridge": BRIDGE_COMMIT or None}
    if settings is not None:
        rec["settings"] = settings
    if now_ms is not None:
        rec["stored"] = now_ms
    return cap(rec)


def folder(config_dir: Path, fid: str) -> Path:
    return Path(config_dir) / DIR / fid


def save(config_dir: Path, fid: str, rec: dict) -> Path | None:
    """config/feedback/<fid>/state.json, folder 700 and file 600. None on any failure (logged)."""
    try:
        d = folder(config_dir, fid)
        Path(config_dir, DIR).mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(Path(config_dir, DIR), 0o700)
        d.mkdir(mode=0o700, exist_ok=True)
        os.chmod(d, 0o700)
        p = d / "state.json"
        fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.fchmod(fd, 0o600)
            os.write(fd, json.dumps(rec, indent=1, ensure_ascii=False).encode())
        finally:
            os.close(fd)
        return p
    except Exception as e:  # noqa: BLE001
        log.warning("feedback: state record not saved: %r", e)
        return None


def summary(rec: dict) -> str:
    """A few words on what the record holds, for the agent's one line."""
    parts = []
    scr = rec.get("screen") if isinstance(rec.get("screen"), dict) else {}
    if scr.get("open"):
        parts.append("open: " + ", ".join(str(x) for x in scr["open"][:3]))
    errs = rec.get("errors") if isinstance(rec.get("errors"), list) else []
    if errs:
        parts.append(f"{len(errs)} error{'s' if len(errs) != 1 else ''}")
    if rec.get("cut"):
        parts.append("cut to size")
    return "; ".join(parts)
