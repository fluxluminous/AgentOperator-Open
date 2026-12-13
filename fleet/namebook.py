"""namebook: the fleet's list of unique names, for dictation (Dec 8, 2026).

The owner, Dec 8: [the owner's words, omitted]

. A transcriber that is told the names to expect spells them
right more often, so the fleet keeps one list of names spelled exactly as they are written.

An entry is a name and a kind only: never contact details (no email, no phone number, no
address). Any agent may add a name it knows is spelled right (from its own records, never
guessed from a transcript). Names are unique case-insensitively: adding one already there
merges into it and keeps the first spelling; only its adder, a keeper or the operator may
correct or remove it.

Store (the operator's Mac): ~/.agentoperator/fleet/names.json
  {"v": 1, "entries": {folded name: entry}}; entry: {"name" (exact spelling), "kind",
  "added_by" {"name", "machine", "via"}, "added_at", "note", "heard_as" [how dictation has
  mis-transcribed it; the voice bridge puts each exact form back to the name after transcription
  (voice/bridge/app/heardas.py)], "updated_at", "history" [{"at", "by", "action", "fields"?}]}
A heard_as form is refused when it is an ordinary word (every word of it in the word list, or
in COMMON where there is none), another entry's name, or another entry's heard_as form: putting
it back would change ordinary speech or pick between two names (heard_problem).
Change log beside it: names.jsonl. Pure: no I/O and no clock; fleet.py does the store, the
log, identity and the routing.
"""

from __future__ import annotations

import re

KINDS = ("person", "project", "agent", "place", "product", "other")
NAME_MAX = 60
NOTE_MAX = 120
HEARD_MAX = 8           # heard_as forms per entry
HISTORY_MAX = 50
DICTATION_CAP = 100     # the phone transcriber keeps the first 100 context words

# Contact details are refused: an @, a link, or a run of digits like a phone number.
_CONTACT = re.compile(r"@|://|www\.|\d[\d\s().+-]{5,}\d")


def fold(s) -> str:
    return " ".join(str(s or "").split()).casefold()


def clean_name(s) -> str:
    """The written form with spacing tidied, or "" when it is empty, too long or looks like a
    contact detail."""
    n = " ".join(str(s or "").split())
    if not n or len(n) > NAME_MAX or _CONTACT.search(n):
        return ""
    return n


# Taken as ordinary words even with no system word list (refusing is the safe side).
COMMON = frozenset("""a an the and or but to of in on at for is it be i you he she we they me my
your his her our their this that what who how why when where yes no not ok okay hey hi hello bot
bob code help agent name new old one two set get go come make take say tell ask send call check
open close start stop run play note list file mac phone time day week today good right left""".split())
_WORD = re.compile(r"[a-z0-9']+")


def ordinary(form, words=frozenset()) -> bool:
    """True when every word of the form is an ordinary word (in words or COMMON, also with a
    plural s), or the form has no letters: such a form is never used to correct speech."""
    toks = [t.strip("'") for t in _WORD.findall(fold(form))]
    toks = [t for t in toks if t]
    if not toks or not any(c.isalpha() for t in toks for c in t):
        return True

    def word(t):
        t = t[:-2] if t.endswith("'s") else t
        return t in COMMON or t in words or (t.endswith("s") and (t[:-1] in COMMON or t[:-1] in words))
    return all(word(t) for t in toks)


def heard_problem(form, own: str, entries: dict, words=frozenset()) -> str:
    """Why a heard_as form of the entry named own cannot be used ("" when it can)."""
    f = fold(form)
    if ordinary(form, words):
        return (f"heard_as '{form}' is an ordinary word, so putting it back to a name would change "
                "ordinary speech; give only a misspelling that is not a word")
    for k, e in entries.items():
        if k == fold(own) or not isinstance(e, dict):
            continue
        if f == k:
            return f"heard_as '{form}' is the name '{e.get('name')}' in the list; it cannot also be a mishearing"
        if f in {fold(x) for x in e.get("heard_as") or []}:
            return f"heard_as '{form}' is already a mishearing of '{e.get('name')}'; one form, one name"
    return ""


def _heard_refusal(heard: list, own: str, entries: dict, words) -> dict | None:
    for h in heard:
        why = heard_problem(h, own, entries, words)
        if why:
            return {"refused": "bad_heard_as", "why": why + " (nothing was changed)"}
    return None


def _heard(v) -> list:
    items = v if isinstance(v, list) else re.split(r"[,;\n]", str(v or ""))
    out, seen = [], set()
    for x in items:
        n = clean_name(x)
        if n and fold(n) not in seen:
            seen.add(fold(n))
            out.append(n)
    return out[:HEARD_MAX]


def _hist(e: dict, rec: dict) -> None:
    e.setdefault("history", []).append(rec)
    del e["history"][:-HISTORY_MAX]


def can_change(e: dict, me: str, privileged: bool) -> bool:
    """Correct and remove: the entry's adder, a keeper or the operator."""
    return privileged or (bool(me) and fold(me) == fold((e.get("added_by") or {}).get("name")))


def add(doc: dict, name, kind, who: dict, now: float, heard_as="", note="", words=frozenset()) -> dict:
    """Add a name, or merge into the one already there (case-insensitive): its spelling, kind
    and note stay; new heard_as forms are added. {"entry", "created"} or {"refused", "why"}."""
    n = clean_name(name)
    if not n:
        return {"refused": "bad_name", "why": "name: the exact spelling, 60 characters at most, "
                                              "never an email, link or phone number"}
    k = str(kind or "").strip().lower()
    if k not in KINDS:
        return {"refused": "bad_kind", "why": "kind: one of " + ", ".join(KINDS)}
    note = " ".join(str(note or "").split())[:NOTE_MAX]
    if _CONTACT.search(note):
        return {"refused": "bad_note", "why": "note: a short description, never contact details"}
    heard = [h for h in _heard(heard_as) if fold(h) != fold(n)]
    ents = doc.setdefault("entries", {})
    key = fold(n)
    bad = _heard_refusal(heard, n, ents, words)
    if bad:
        return bad
    e = ents.get(key)
    if e is None:
        e = {"name": n, "kind": k, "added_by": dict(who), "added_at": now, "note": note,
             "heard_as": heard, "updated_at": now, "history": []}
        _hist(e, {"at": now, "by": who.get("name", ""), "action": "added"})
        ents[key] = e
        return {"entry": e, "created": True}
    new = [h for h in heard if fold(h) not in {fold(x) for x in e.get("heard_as") or []}]
    if new:
        e["heard_as"] = (list(e.get("heard_as") or []) + new)[:HEARD_MAX]
        e["updated_at"] = now
        _hist(e, {"at": now, "by": who.get("name", ""), "action": "merged", "fields": ["heard_as"]})
    return {"entry": e, "created": False, "same": not new}


def correct(doc: dict, name, me: str, now: float, privileged: bool, spelling="", kind="",
            note=None, heard_as=None, words=frozenset()) -> dict:
    """Change an entry's spelling (same name, other capitals or spacing, or a new spelling not
    already listed), kind, note or heard_as forms (replaced). The adder, a keeper or the
    operator."""
    ents = doc.setdefault("entries", {})
    e = ents.get(fold(name))
    if e is None:
        return {"refused": "not_found", "why": f"no name '{name}' in the list"}
    if not can_change(e, me, privileged):
        return {"refused": "not_yours", "why": "only who added it, a keeper or the operator may "
                                               "change it; tell one of them"}
    if heard_as is not None:
        bad = _heard_refusal([x for x in _heard(heard_as) if fold(x) != fold(e["name"])], e["name"], ents, words)
        if bad:
            return bad
    changed = []
    if spelling:
        s = clean_name(spelling)
        if not s:
            return {"refused": "bad_name", "why": "spelling: 60 characters at most, never contact details"}
        if fold(s) != fold(e["name"]) and fold(s) in ents:
            return {"refused": "taken", "why": f"'{s}' is already in the list"}
        if s != e["name"]:
            ents.pop(fold(e["name"]), None)
            e["name"] = s
            ents[fold(s)] = e
            changed.append("name")
    if kind:
        k = str(kind).strip().lower()
        if k not in KINDS:
            return {"refused": "bad_kind", "why": "kind: one of " + ", ".join(KINDS)}
        if k != e["kind"]:
            e["kind"] = k
            changed.append("kind")
    if note is not None:
        t = " ".join(str(note).split())[:NOTE_MAX]
        if _CONTACT.search(t):
            return {"refused": "bad_note", "why": "note: a short description, never contact details"}
        if t != e.get("note", ""):
            e["note"] = t
            changed.append("note")
    if heard_as is not None:
        h = [x for x in _heard(heard_as) if fold(x) != fold(e["name"])]
        if h != list(e.get("heard_as") or []):
            e["heard_as"] = h
            changed.append("heard_as")
    if changed:
        e["updated_at"] = now
        _hist(e, {"at": now, "by": me, "action": "corrected", "fields": changed})
    return {"entry": e, "same": not changed}


def remove(doc: dict, name, me: str, privileged: bool) -> dict:
    ents = doc.setdefault("entries", {})
    e = ents.get(fold(name))
    if e is None:
        return {"refused": "not_found", "why": f"no name '{name}' in the list"}
    if not can_change(e, me, privileged):
        return {"refused": "not_yours", "why": "only who added it, a keeper or the operator may "
                                               "remove it; tell one of them"}
    ents.pop(fold(name))
    return {"entry": e, "removed": True}


def public(e: dict) -> dict:
    return {"name": e["name"], "kind": e["kind"], "note": e.get("note", ""),
            "heard_as": list(e.get("heard_as") or []), "added_by": (e.get("added_by") or {}).get("name", ""),
            "added_at": e.get("added_at")}


def listing(entries: list, kind: str = "") -> list:
    k = str(kind or "").strip().lower()
    rows = [e for e in entries if not k or e.get("kind") == k]
    return sorted(rows, key=lambda e: fold(e.get("name")))


def dictation(entries: list, cap: int = DICTATION_CAP) -> list:
    """The names for a transcriber, best first, at most cap: agents first, then the rest, each
    group newest first (added or changed). A name is spelled once."""
    def when(e):
        return -float(e.get("updated_at") or e.get("added_at") or 0)
    rows = sorted(entries, key=lambda e: (0 if e.get("kind") == "agent" else 1, when(e), fold(e.get("name"))))
    out, seen = [], set()
    for e in rows:
        n = clean_name(e.get("name"))
        if n and fold(n) not in seen:
            seen.add(fold(n))
            out.append(n)
        if len(out) >= cap:
            break
    return out


_SUFFIX = re.compile(r"\s*\([^)]*\)\s*$")


def seed_rows(sessions: list, places: list) -> list:
    """The names the fleet already knows, as [{"name", "kind", "note"}]: each agent session's
    own name (set in Claude or the persona's, never a default one) with a trailing "(Mac)" or
    Mac name taken off, its nicknames, and the saved place names. Nothing else."""
    rows, seen = [], set()

    def put(n, kind, note=""):
        c = clean_name(n)
        if c and fold(c) not in seen:
            seen.add(fold(c))
            rows.append({"name": c, "kind": kind, "note": note})
    for s in sessions or []:
        if not isinstance(s, dict) or s.get("scratch") or s.get("internal"):
            continue
        if s.get("name_source") not in ("claude", "persona"):
            continue
        n = _SUFFIX.sub("", str(s.get("name") or "")).strip()
        mac = str(s.get("machine") or "").strip()
        if mac and fold(n).endswith(" " + fold(mac)):
            n = n[: len(n) - len(mac)].strip()
        put(n, "agent")
        for nick in s.get("nicknames") or []:
            put(nick, "agent", f"nickname for {n}"[:NOTE_MAX] if n else "")
    for p in places or []:
        if isinstance(p, dict):
            put(p.get("name"), "place")
    return rows


def seed(doc: dict, rows: list, who: dict, now: float) -> dict:
    """Add each row not already listed (case-insensitive); a listed name is left exactly as it
    is, so running it again changes nothing. {"added": [names], "kept": [names]}."""
    added, kept = [], []
    for r in rows or []:
        if not isinstance(r, dict):
            continue
        n = clean_name(r.get("name"))
        if not n:
            continue
        if fold(n) in doc.setdefault("entries", {}):
            kept.append(n)
            continue
        out = add(doc, n, r.get("kind") or "other", who, now, note=r.get("note", ""))
        if out.get("created"):
            out["entry"]["history"][-1]["action"] = "seeded"
            added.append(n)
    return {"added": added, "kept": kept}
