"""Session names for the wake word: the real name plus optional nicknames.

The name is the session's real name as Claude Code has it when a human set it there
(/rename or --name), else the fleet persona name, else the app's default
(sessions.display_names; the row's "name_source" says which: claude, persona, default). It is
never stored or changed here: rename it in Claude and the app follows on the next list. Nicknames are optional extra
spoken addresses (up to 5) for "Hey" (and Quietly, Silently): another name he likes, or what
the recognizer hears instead. They are matched in addition to the real name, never instead.

Stored on the bridge (config/session_names.json), the hub every device talks to and the
one place that already sees every Mac's sessions. Key: the fleet persona and its machine
("persona:redmac:fitbot", survives /clear and revive), else the session id.
Entries: {"nicknames", "updated", "by", "label" (the real name when saved)}. Older entries
({"name", "alternates"}: a spoken name that replaced the shown one) migrate on load: the
custom name and the alternates become nicknames, nothing lost (`migrate`).

The similarity rule (`warnings`) is mirrored in web/names.js; both are tested against
tests/fixtures/name_pairs.json. Stdlib only (the dev mock server imports it too).
"""

from __future__ import annotations

import json
import os
import re
import tempfile
import time
from pathlib import Path

MAX_NICKNAMES = 5
MAX_LEN = 40
MIN_LETTERS = 3  # the wake matcher ignores names shorter than this

# Words the app itself listens for. One line of JSON each: test_names checks web/names.js has the same.
COMMAND_WORDS = ["hey", "hi", "hello", "okay", "quietly", "silently", "send it", "send", "over", "that's all", "end message", "cancel", "never mind", "scratch that", "forget it", "standby", "stand by", "hands free", "let's talk", "conversation mode", "stop", "tell", "ask", "message", "yes", "no", "done"]
COMMON_WORDS = ["about", "again", "also", "back", "call", "check", "code", "come", "could", "down", "find", "fine", "flow", "from", "good", "great", "help", "here", "home", "just", "know", "like", "look", "make", "more", "need", "next", "nice", "note", "open", "please", "read", "really", "right", "said", "same", "show", "some", "start", "sure", "talk", "test", "text", "thanks", "thank you", "that", "then", "there", "they", "thing", "think", "this", "time", "today", "update", "wait", "want", "well", "what", "when", "where", "which", "with", "work", "would", "write", "yeah", "your"]

SIMILAR = 0.75  # spelling or sound similarity at or above this between session names: warn
SIMILAR_WORD = 0.8  # against a command or everyday word


def norm(s: str) -> str:
    """Case and punctuation insensitive form: "Fit-Bot" == "fitbot"."""
    return re.sub(r"[^a-z0-9]", "", str(s or "").lower())


def _lev(a: str, b: str) -> int:
    if a == b:
        return 0
    if not a or not b:
        return len(a) + len(b)
    prev = list(range(len(b) + 1))
    for i in range(1, len(a) + 1):
        cur = [i]
        for j in range(1, len(b) + 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] != b[j - 1])))
        prev = cur
    return prev[-1]


_DIGRAPHS = [("ph", "f"), ("th", "t"), ("sh", "s"), ("ch", "k"), ("ck", "k"), ("gh", ""), ("wh", "w"),
             ("wr", "r"), ("qu", "kw"), ("x", "ks")]
_MAP = str.maketrans({"b": "p", "d": "t", "g": "k", "q": "k", "z": "s", "v": "f", "j": "k"})
_VOWELS = set("aeiouy")


def phon_key(s: str) -> str:
    """A metaphone-style sound key: digraphs folded, voiced and unvoiced pairs merged, c to
    s or k, vowels after the first letter dropped, h after a consonant and w not before a
    vowel dropped, doubles collapsed. "FitBot" -> "ftpt", "FixBot" -> "fkspt", "Flow"
    and "Flo" -> "fl"."""
    w = norm(s)
    if w.startswith("kn"):
        w = w[1:]
    for a, b in _DIGRAPHS:
        w = w.replace(a, b)
    w = re.sub(r"c(?=[eiy])", "s", w).replace("c", "k").translate(_MAP)
    out: list[str] = []
    for i, ch in enumerate(w):
        nxt = w[i + 1] if i + 1 < len(w) else ""
        if i and ch in _VOWELS:
            continue
        if i and ch == "h" and w[i - 1] not in _VOWELS:
            continue
        if i and ch == "w" and nxt not in _VOWELS:
            continue
        if out and out[-1] == ch:
            continue
        out.append(ch)
    return "".join(out)


def _ratio(a: str, b: str) -> float:
    if not a or not b:
        return 0.0
    return 1 - _lev(a, b) / max(len(a), len(b))


def compare(a: str, b: str, prefix: bool = True) -> str | None:
    """Why two names could be confused: "same" (same letters), "sounds the same",
    "prefix" (one is the start of the other), "close", or None."""
    na, nb = norm(a), norm(b)
    if not na or not nb:
        return None
    if na == nb:
        return "same"
    ka, kb = phon_key(a), phon_key(b)
    if ka and ka == kb and len(ka) >= 2:
        return "sounds the same"
    short, long_ = sorted((na, nb), key=len)
    if prefix and len(short) >= MIN_LETTERS and long_.startswith(short):
        return "prefix"
    bar = SIMILAR if prefix else SIMILAR_WORD
    if _ratio(na, nb) >= bar or (min(len(ka), len(kb)) >= 3 and _ratio(ka, kb) >= bar):
        return "close"
    return None


def clean_name(s: str | None) -> str | None:
    s = re.sub(r"\s+", " ", str(s or "")).strip()[:MAX_LEN]
    return s or None


def clean_nicknames(nicks, name: str | None = None) -> list[str]:
    """Up to 5, trimmed, without repeats (case and punctuation insensitive) or the real name."""
    seen = {norm(name)} if name else set()
    out: list[str] = []
    for a in nicks or []:
        a = clean_name(a)
        if not a or norm(a) in seen or len(norm(a)) < MIN_LETTERS:
            continue
        seen.add(norm(a))
        out.append(a)
    return out[:MAX_NICKNAMES]



def migrate(entry: dict) -> dict:
    """An entry in the current shape. Old {"name", "alternates"}: the custom spoken name and
    the alternates become nicknames (a name equal to the real name drops out when applied)."""
    if "nicknames" in entry and "name" not in entry and "alternates" not in entry:
        return entry
    nicks = [*(entry.get("nicknames") or []), *([entry["name"]] if entry.get("name") else []),
             *(entry.get("alternates") or [])]
    out = {k: v for k, v in entry.items() if k not in ("name", "alternates")}
    out["nicknames"] = clean_nicknames(nicks)
    return out


def name_key(row: dict) -> str:
    persona = (row.get("persona") or "").strip().lower()
    if persona:
        return f"persona:{row.get('machine') or ''}:{persona}"
    return f"sid:{row.get('session_id')}"


class NamesStore:
    """{key: {"nicknames", "updated", "by", "label"}} in config/session_names.json. An old file
    is migrated (and rewritten) on the first load."""

    def __init__(self, path: Path):
        self.path = Path(path)

    def load(self) -> dict:
        try:
            d = json.loads(self.path.read_text())
            names = d.get("names") or {} if isinstance(d, dict) else {}
        except (OSError, ValueError):
            return {}
        new = {k: migrate(e) for k, e in names.items() if isinstance(e, dict)}
        new = {k: e for k, e in new.items() if e.get("nicknames")}
        if new != names:
            try:
                self.save(new)
            except OSError:
                pass
        return new

    def save(self, names: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.path.parent, prefix=".names-")
        with os.fdopen(fd, "w") as f:
            json.dump({"names": names}, f, indent=2, sort_keys=True)
            f.write("\n")
        os.replace(tmp, self.path)

    def put(self, key: str, nicknames: list[str], by: str = "", label: str = "") -> dict | None:
        names = self.load()
        if not nicknames:
            names.pop(key, None)
            entry = None
        else:
            entry = {"nicknames": nicknames, "updated": time.time(), "by": by, "label": label}
            names[key] = entry
        self.save(names)
        return entry


def apply(rows: list[dict], names: dict, old_ids: dict | None = None) -> list[dict]:
    """Put each row's nicknames on it ("nicknames", and "alternates" for older pages) and into
    its aliases, so the wake matcher answers to them. The name is never touched: it is the
    real name. old_ids: {old session id: new one}, so a nickname keyed by session id follows
    a /clear in the same pane."""
    by_new: dict[str, list[str]] = {}
    for old, new in (old_ids or {}).items():
        by_new.setdefault(new, []).append(old)
    for r in rows:
        key = name_key(r)
        e = names.get(key)
        persona = (r.get("persona") or "").strip().lower()
        if e is None and persona and r.get("moved_from"):
            # moved to another Mac (fleet.py move): nicknames set while it lived on the old one
            old = f"persona:{r['moved_from']}:{persona}"
            if old in names:
                key, e = old, names[old]
        if e is None and persona and r.get("moved_from") and f"sid:{r.get('session_id')}" in names:
            key = f"sid:{r.get('session_id')}"  # set on its old row while it was not running
            e = names[key]
        if e is None:
            for old in by_new.get(r.get("session_id"), []):
                if f"sid:{old}" in names:
                    key, e = f"sid:{old}", names[f"sid:{old}"]
                    break
        r["default_name"] = r.get("name")  # older pages: the name it had before nicknames
        r["name_key"] = key
        nicks = clean_nicknames(migrate(e)["nicknames"], r.get("name")) if e else []
        r["nicknames"] = nicks
        r["alternates"] = list(nicks)
        if nicks:
            r["aliases"] = list(dict.fromkeys([*(r.get("aliases") or []), *nicks]))
    return rows


def _others(rows: list[dict], names: dict, key: str, sid: str | None) -> list[tuple[str, str, str]]:
    """[(spoken word, whose, "name" or "nickname")] for every other session: its real name and
    nicknames, from the current rows (every Mac the bridge reached) and from the store (a Mac
    that is offline: the real name it had when saved)."""
    out: list[tuple[str, str, str]] = []
    seen_keys = {key}
    for r in rows:
        k = r.get("name_key") or name_key(r)
        if k == key or r.get("session_id") == sid or not r.get("live"):
            continue
        seen_keys.add(k)
        who = r.get("name") or ""
        if who:
            out.append((who, who, "name"))
        for w in r.get("nicknames") or []:
            out.append((w, who, "nickname"))
    for k, e in names.items():
        if k in seen_keys:
            continue
        who = e.get("label") or k
        if e.get("label"):
            out.append((e["label"], who, "name"))
        for w in migrate(e).get("nicknames") or []:
            out.append((w, who, "nickname"))
    return out


def conflicts(name: str | None, nicknames: list[str], rows: list[dict], names: dict,
              key: str, sid: str | None = None) -> list[dict]:
    """Nicknames another session already answers to by nickname (same letters, ignoring case
    and punctuation): refused. Another session's real name is only a warning (Claude allows
    two sessions the same name, and the app cannot rename either)."""
    taken = {}
    for w, who, kind in _others(rows, names, key, sid):
        if kind == "nickname":
            taken.setdefault(norm(w), who)
    return [{"word": w, "session": taken[norm(w)]} for w in nicknames if w and norm(w) in taken]


def warnings(name: str | None, nicknames: list[str], rows: list[dict], names: dict,
             key: str, sid: str | None = None) -> list[dict]:
    """Close calls that do not block a save: [{word, against, session, kind, why}], for the
    real name and each nickname. kind: "session" (another session's name or nickname; why
    "same" when a nickname is another session's real name), "command" (a word the app listens
    for), "common" (an everyday word)."""
    out: list[dict] = []
    others = _others(rows, names, key, sid)
    for w in [x for x in [name, *nicknames] if x]:
        for o, who, kind in others:
            why = compare(w, o)
            if why and (why != "same" or (kind == "name" and w != name)):
                out.append({"word": w, "against": o, "session": who, "kind": "session", "why": why})
        for kind, words in (("command", COMMAND_WORDS), ("common", COMMON_WORDS)):
            for c in words:
                why = compare(w, c, prefix=False)
                if why:
                    out.append({"word": w, "against": c, "session": None, "kind": kind, "why": why})
    return out


class NameRefused(ValueError):
    status = 400

    def __init__(self, message: str, conflicts: list | None = None):
        super().__init__(message)
        self.message = message
        self.conflicts = conflicts or []


class NameTaken(NameRefused):
    status = 409


def wanted_nicknames(nicknames, name: str | None = None, alternates=None, real: str | None = None) -> list:
    """The nicknames a request asks for. New pages send "nicknames"; an older page sends its
    spoken "name" and "alternates": a name other than the real one becomes a nickname."""
    if nicknames is not None:
        return list(nicknames)
    extra = [name] if name and norm(name) != norm(real) else []
    return [*extra, *(alternates or [])]


def set_nicknames(store: NamesStore, rows: list[dict], row: dict, nicknames, by: str = "") -> tuple[dict, dict]:
    """Validate and save; returns (result, old entry). Raises NameRefused (400) for a
    nickname too short, NameTaken (409) for a nickname another session answers to."""
    sid = row.get("session_id")
    key = row.get("name_key") or name_key(row)
    real = row.get("name") or ""
    for n in nicknames or []:
        c = clean_name(n)
        if c and len(norm(c)) < MIN_LETTERS:
            raise NameRefused(f"A nickname needs at least {MIN_LETTERS} letters or digits.")
    nicks = clean_nicknames(nicknames, real)
    names = store.load()
    taken = conflicts(real, nicks, rows, names, key, sid)
    if taken:
        t = taken[0]
        raise NameTaken(f'{t["session"]} already answers to "{t["word"]}".', taken)
    old = names.get(key) or {}
    store.put(key, nicks, by=by, label=real)
    warns = warnings(real, nicks, rows, store.load(), key, sid)
    for r in rows:  # the cached rows match the store until the next list
        if (r.get("name_key") or "") == key:
            r["nicknames"] = list(nicks)
            r["alternates"] = list(nicks)
    return ({"session_id": sid, "name": real, "nicknames": nicks, "alternates": nicks,
             "default_name": real, "name_key": key, "name_source": row.get("name_source") or "default",
             "warnings": warns}, old)


def check(store: NamesStore, rows: list[dict], row: dict, nicknames) -> dict:
    """What a save would say, without saving: {conflicts, warnings}."""
    sid = row.get("session_id")
    key = row.get("name_key") or name_key(row)
    real = row.get("name") or ""
    nicks = clean_nicknames(nicknames, real)
    names = store.load()
    return {"conflicts": conflicts(real, nicks, rows, names, key, sid),
            "warnings": warnings(real, nicks, rows, names, key, sid)}
