"""Heard-as forms: put a name the transcriber always gets wrong back to its written form (Dec 8, 2026).

The phone's Parakeet ignores word lists, so some names come out the same wrong way every time
("Lena" for Mila, "BizBob" for DeskBot). The fleet's names list (fleet/namebook.py,
~/.agentoperator/fleet/names.json) keeps those forms as each entry's heard_as. The owner, Dec 8,
on using them to correct names after transcription: "Sounds good."

Rules: exact forms only (whole words, any case, a multi-word form with any spacing), never fuzzy.
A form is skipped when it is an ordinary word, another entry's name, or a form of two entries
(namebook.heard_problem, the same rule that refuses it at add time). "Lena's" becomes "Mila's";
"Lenas" is untouched unless stored. Runs in proxy._fix_names before namefix, on the words only
(the wake matcher has already seen the words as heard).

Cheap: the list is read once and again only when the file's mtime or size changes (one stat
per transcript), no network. Off with FLEETVOICE_HEARD_AS=0.
"""

from __future__ import annotations

import logging
import os
import re
import threading

from . import attention

log = logging.getLogger("fleetvoice.wake")

_lock = threading.Lock()
_cache: dict = {"key": None, "rx": None, "to": {}}


def enabled() -> bool:
    return os.environ.get("FLEETVOICE_HEARD_AS", "1") != "0"


def _words() -> frozenset:
    from . import namefix

    return namefix.dictionary()


def build(entries: dict, words=None) -> tuple:
    """(compiled pattern or None, {folded form: written name}) from the list's entries."""
    nb = attention._load("namebook")
    words = _words() if words is None else words
    ents = {k: e for k, e in (entries or {}).items() if isinstance(e, dict) and e.get("name")}
    to: dict = {}
    for e in ents.values():
        for h in e.get("heard_as") or []:
            h = nb.clean_name(h)
            if not h or nb.fold(h) == nb.fold(e["name"]) or nb.heard_problem(h, e["name"], ents, words):
                continue
            to[nb.fold(h)] = e["name"]
    if not to:
        return None, {}
    alts = sorted(to, key=len, reverse=True)  # the longest form wins ("biz bob jr" before "biz bob")
    body = "|".join(r"\s+".join(re.escape(w) for w in f.split()) for f in alts)
    return re.compile(rf"(?<!\w)({body})(?!\w)", re.IGNORECASE), to


def _current():
    path = attention.fleet_dir() / "names.json"
    try:
        st = path.stat()
        key = (str(path), st.st_mtime_ns, st.st_size)
    except OSError:
        key = (str(path), None, None)
    if key == _cache["key"]:
        return _cache["rx"], _cache["to"]
    with _lock:
        if key != _cache["key"]:
            d = attention._json(path) if key[1] is not None else {}
            ents = d.get("entries") if isinstance(d.get("entries"), dict) else {}
            try:
                rx, to = build(ents)
            except Exception:  # noqa: BLE001  a list in an odd shape: no corrections
                log.exception("heard-as: list unreadable")
                rx, to = None, {}
            _cache.update(key=key, rx=rx, to=to)
    return _cache["rx"], _cache["to"]


def correct(text: str, session: str = "", rx=None, to=None) -> tuple[str, list[dict]]:
    """(text with each stored heard_as form replaced by its name, [{heard, name}]). Each
    replacement is logged (form, name, session), never the text."""
    if not text or not enabled():
        return text, []
    if rx is None:
        rx, to = _current()
    if rx is None:
        return text, []
    nb = attention._load("namebook")
    changes: list[dict] = []

    def put(m):
        name = to.get(nb.fold(m.group(1)))
        if not name or m.group(1) == name:
            return m.group(0)
        changes.append({"heard": m.group(1), "name": name})
        return name

    out = rx.sub(put, text)
    for c in changes:
        log.info("heard-as fix: %s -> %s session=%s", c["heard"], c["name"], session or "-")
    return out, changes
