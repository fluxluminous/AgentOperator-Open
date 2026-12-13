"""knowledge: the fleet's shared knowledge index, a catalog of every knowledge store (Dec 8, 2026).

Step 1 of the fleet's shared knowledge graph. Pointers only: an entry says which agent keeps
which kind of knowledge and where, never what it says. Nothing moves and no content is copied.

Decisions it follows (the owner, 2026-12-08): a fleet JSON ledger now, moved into another store
later ("That sounds like a good move."), so a record is one flat, exportable dict; a dedicated
keeper agent keeps it clean while every agent reads and proposes ("Yes, please."), so a keeper
is a configured name, never one written in code; privacy is open across the fleet by default
with walls first only around secrets and credentials and the raw text of private messages,
reads are logged so more walls can be drawn from evidence ([the owner's words, omitted]).

Who may do what:
  set      an entry you own (the owner is you); the operator and a keeper may set any entry,
           recorded as written by themselves on behalf of the owner. Unverified callers refused.
  confirm  the owner, the operator or a keeper: "still right", stamps confirmed_at.
  retire   the owner, the operator or a keeper, with a reason; kept with its history, never
           deleted.
  read     anyone (open by default); every answer that returns a store is logged (who, which
           stores, when, the query words; never content).

Walls: an entry is "open" or "walled" with a reason. An entry whose holds name a walled kind
(configured; by default secrets and credentials, and raw private message text) is walled
whatever the writer asked. A walled entry is still listed (its existence, owner, Mac and what
kind of knowledge it holds) but its entry point is shown only to its owner, the operator and a
keeper; everyone else is told to ask the owner.

Store (the operator's Mac, next to the ask ledger): ~/.agentoperator/fleet/knowledge-index.json
  {"v": 1, "entries": {id: entry}}; entry: {"id", "name", "owner", "mac", "entry_point",
  "section" (optional: the heading or anchor within the entry point), "copy_of" (optional: the
  id of the store that is the canonical home of what this one copies; each fact has one home),
  "holds" [..], "aliases" [..], "writers" [{"agent", "how"}], "cadence", "context", "wall"
  (open|walled), "wall_reason", "projects" [..], "agents" [..], "state" (active|retired),
  "written_by" {"name", "machine", "via"}, "on_behalf_of", "written_at", "confirmed_by",
  "confirmed_at", "retired" {"at", "by", "reason"} | None, "history" [{"at", "by", "action",
  "fields"?, "on_behalf_of"?, "reason"?}]}
Access log beside it: knowledge-access.jsonl, one line per answer that returned stores.
Pure: no I/O and no clock; fleet.py does the store, the log, identity and the routing.
"""

from __future__ import annotations

import re

CADENCES = ("live", "daily", "weekly", "ad hoc")
CONTEXTS = ("business", "personal", "both")
WALLS = ("open", "walled")
STATES = ("active", "retired")
HOLDS_MAX = 80          # characters per holds or alias item
LIST_MAX = 24           # items per list field
NAME_MAX = 80
POINT_MAX = 300
STALE_DAYS = 14
HISTORY_MAX = 200
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,62}$")

# The default walls (generic fact kinds, no store or agent names): any holds item that contains
# one of these phrases walls the entry. Config (knowledge-config.json "walls") replaces them.
DEFAULT_WALLS = (
    {"reason": "secrets and credentials",
     "match": ["secret", "credential", "password", "api key", "token", "private key", "keychain"]},
    {"reason": "raw text of private messages",
     "match": ["raw message", "message text", "message bodies", "message body", "verbatim message",
               "private message", "voice corpus"]},
)
_STOP = frozenset("the a an my our his her its their this that these those who what where which "
                  "about of to from at in on and or by with for is are was were be any all knows "
                  "know has have".split())
_FIELDS = ("name", "owner", "mac", "entry_point", "section", "copy_of", "holds", "aliases", "writers", "cadence",
           "context", "wall", "wall_reason", "projects", "agents")


def fold(s) -> str:
    return " ".join(re.findall(r"[a-z0-9]+", str(s or "").casefold()))


def _stem(w: str) -> str:
    for suf in ("ing", "ed", "es", "s", "e"):
        if w.endswith(suf) and len(w) - len(suf) >= 3:
            return w[:-len(suf)]
    return w


def words(s) -> list:
    """Content words, stemmed, in order, once each ("people notes" -> ["peopl", "not"])."""
    out = []
    for w in fold(s).split():
        if w in _STOP:
            continue
        st = _stem(w)
        if st not in out:
            out.append(st)
    return out


def slug(s) -> str:
    return "-".join(fold(s).split())[:63].strip("-")


def _one(v, n: int) -> str:
    return " ".join(str(v or "").split())[:n]


def _strs(v, n: int = HOLDS_MAX) -> list:
    if isinstance(v, str):
        v = [x for x in v.split(",")]
    out = []
    for x in v or []:
        t = " ".join(str(x or "").split())
        if t and t not in out:
            out.append(t)
    return out[:LIST_MAX]


def _writers(v) -> list:
    out = []
    for x in v or []:
        if isinstance(x, dict):
            a, h = _one(x.get("agent"), 60), _one(x.get("how"), HOLDS_MAX)
        else:
            a, h = _one(x, 60), ""
        if a:
            out.append({"agent": a, "how": h})
    return out[:LIST_MAX]


def scrub_hits(texts, scrub: list) -> list:
    """The scrub words found in texts (whole words, case folded). scrub: lowercase terms."""
    hay = " " + fold(" ".join(str(t) for t in texts or [])) + " "
    return [w for w in scrub or [] if w and f" {fold(w)} " in hay]


def walled_by(holds: list, walls=None) -> str:
    """The reason a wall applies to these holds, or ''."""
    for rule in walls if walls is not None else DEFAULT_WALLS:
        for item in holds or []:
            f = " " + fold(item) + " "
            for m in rule.get("match") or []:
                m = fold(m)
                if m and (f" {m} " in f or f" {m}s " in f):
                    return str(rule.get("reason") or "walled")
    return ""


def clean(fields: dict, walls=None, scrub: list = None) -> dict:
    """The writable fields of an entry, validated. Raises ValueError with a plain reason."""
    f = dict(fields or {})
    out = {}
    if "name" in f:
        out["name"] = _one(f["name"], NAME_MAX)
    for k in ("owner", "mac"):
        if k in f:
            out[k] = _one(f[k], 60)
    if "entry_point" in f:
        out["entry_point"] = _one(f["entry_point"], POINT_MAX)
    for k in ("holds", "aliases", "projects", "agents"):
        if k in f:
            raw = f[k]
            items = _strs(raw)
            long = [x for x in items if len(x) > HOLDS_MAX]
            if long:
                raise ValueError(f"{k}: each item at most {HOLDS_MAX} characters (a kind of fact, "
                                 f"never the fact itself): '{long[0][:40]}...'")
            out[k] = items
    if "writers" in f:
        out["writers"] = _writers(f["writers"])
    if "cadence" in f:
        c = _one(f["cadence"], 20).lower().replace("-", " ").replace("_", " ")
        if c and c not in CADENCES:
            raise ValueError(f"cadence is one of: {', '.join(CADENCES)}")
        out["cadence"] = c or "ad hoc"
    if "context" in f:
        c = _one(f["context"], 20).lower()
        if c and c not in CONTEXTS:
            raise ValueError(f"context is one of: {', '.join(CONTEXTS)}")
        out["context"] = c
    if "wall" in f:
        w = _one(f["wall"], 20).lower()
        if w and w not in WALLS:
            raise ValueError("wall is open or walled (walled with a wall_reason)")
        out["wall"] = w or "open"
    if "wall_reason" in f:
        out["wall_reason"] = _one(f["wall_reason"], 120)
    if "section" in f:
        out["section"] = _one(f["section"], 120)
    if "copy_of" in f:
        c = _one(f["copy_of"], 63).lower()
        if c and not ID_RE.match(c):
            raise ValueError("copy_of: the id of the store that is the canonical home")
        out["copy_of"] = c
    if scrub:
        hits = scrub_hits([out.get("name", "")] + out.get("holds", []) + out.get("aliases", []),
                          scrub)
        if hits:
            raise ValueError("name, holds and aliases describe kinds of knowledge and may not "
                             "carry personal terms (the fleet's scrub-word list matched)")
    return out


def new_entry(eid: str, fields: dict, who: dict, now: float, on_behalf_of: str = "") -> dict:
    e = {"id": eid, "name": "", "owner": "", "mac": "", "entry_point": "", "section": "", "copy_of": "", "holds": [],
         "aliases": [], "writers": [], "cadence": "ad hoc", "context": "", "wall": "open",
         "wall_reason": "", "projects": [], "agents": [], "state": "active",
         "written_by": dict(who or {}), "on_behalf_of": on_behalf_of, "written_at": float(now),
         "confirmed_by": "", "confirmed_at": None, "retired": None, "history": []}
    e.update(fields)
    return e


def apply_wall(e: dict, walls=None) -> None:
    """A walled kind walls the entry whatever was asked; an explicit wall needs a reason."""
    forced = walled_by(e.get("holds"), walls)
    if forced:
        e["wall"] = "walled"
        if not e.get("wall_reason"):
            e["wall_reason"] = forced
    elif e.get("wall") == "walled" and not e.get("wall_reason"):
        e["wall_reason"] = "walled by its owner"
    if e.get("wall") != "walled":
        e["wall_reason"] = ""


def _hist(e: dict, rec: dict) -> None:
    h = e.setdefault("history", [])
    h.append({k: v for k, v in rec.items() if v not in (None, "", [], {})})
    del h[:-HISTORY_MAX]


def can_write(e: dict, me: str, privileged: bool) -> bool:
    return privileged or str((e or {}).get("owner") or "").casefold() == str(me or "").casefold()


def set_entry(doc: dict, fields: dict, who: dict, now: float, privileged: bool,
              walls=None, scrub: list = None) -> dict:
    """Create or update one entry in doc. who: {"name", "machine", "via"}. privileged: the
    operator or a keeper. Returns {"entry", "created"|"updated"|"same"} or {"refused", "why"}."""
    me = str((who or {}).get("name") or "")
    if not me:
        return {"refused": "no_session", "why": "the fleet could not establish which session you are"}
    try:
        f = clean(fields, walls, scrub)
    except ValueError as e:
        return {"refused": "bad_field", "why": str(e)}
    entries = doc.setdefault("entries", {})
    eid = str((fields or {}).get("id") or "").strip().lower() or slug(f.get("name") or "")
    if not ID_RE.match(eid):
        return {"refused": "bad_id", "why": "id: a short slug of letters, digits and hyphens "
                                            "(or give a name and it is made from it)"}
    cur = entries.get(eid)
    if cur is None:
        if not f.get("name"):
            return {"refused": "no_name", "why": "name: what the store is called"}
        if not f.get("holds"):
            return {"refused": "no_holds", "why": "holds: a short list of the kinds of fact it keeps"}
        owner = f.get("owner") or me
        if owner.casefold() != me.casefold() and not privileged:
            return {"refused": "not_yours",
                    "why": f"only {owner}, the operator or a keeper may add {owner}'s store; "
                           "add your own stores, and tell the owner or a keeper about theirs"}
        f["owner"] = owner
        if f.get("copy_of") == eid:
            return {"refused": "bad_field", "why": "copy_of names another store, not this one"}
        obo = owner if owner.casefold() != me.casefold() else ""
        e = new_entry(eid, f, who, now, obo)
        apply_wall(e, walls)
        _hist(e, {"at": now, "by": me, "action": "created", "on_behalf_of": obo})
        entries[eid] = e
        return {"entry": e, "created": True}
    if not can_write(cur, me, privileged):
        return {"refused": "not_yours",
                "why": f"'{eid}' is {cur.get('owner')}'s; only its owner, the operator or a keeper "
                       "may change it. Tell the owner what is wrong."}
    if "owner" in f and f["owner"].casefold() != str(cur.get("owner") or "").casefold() and not privileged:
        return {"refused": "not_yours", "why": "only the operator or a keeper hands a store to another owner"}
    before = {k: cur.get(k) for k in _FIELDS}
    new = dict(cur)
    new.update(f)
    apply_wall(new, walls)
    changed = [k for k in _FIELDS if new.get(k) != before.get(k)]
    revived = cur.get("state") == "retired"
    if not changed and not revived:
        return {"entry": cur, "same": True}
    obo = cur.get("owner") if str(cur.get("owner") or "").casefold() != me.casefold() else ""
    new.update(written_by=dict(who), written_at=float(now), on_behalf_of=obo)
    if revived:
        new.update(state="active", retired=None)
    _hist(new, {"at": now, "by": me, "action": "revived" if revived else "updated",
                "fields": changed, "on_behalf_of": obo})
    entries[eid] = new
    return {"entry": new, "updated": True}


def confirm(doc: dict, eid: str, me: str, now: float, privileged: bool) -> dict:
    e = (doc.get("entries") or {}).get(str(eid or "").strip().lower())
    if not e:
        return {"refused": "unknown", "why": f"no store '{eid}' in the index"}
    if e.get("state") == "retired":
        return {"refused": "retired", "why": f"'{e['id']}' is retired; set it again to bring it back"}
    if not can_write(e, me, privileged):
        return {"refused": "not_yours", "why": f"only {e.get('owner')}, the operator or a keeper confirms '{e['id']}'"}
    e.update(confirmed_by=me, confirmed_at=float(now))
    _hist(e, {"at": now, "by": me, "action": "confirmed"})
    return {"entry": e}


def retire(doc: dict, eid: str, me: str, reason: str, now: float, privileged: bool) -> dict:
    e = (doc.get("entries") or {}).get(str(eid or "").strip().lower())
    if not e:
        return {"refused": "unknown", "why": f"no store '{eid}' in the index"}
    if not can_write(e, me, privileged):
        return {"refused": "not_yours", "why": f"only {e.get('owner')}, the operator or a keeper retires '{e['id']}'"}
    why = _one(reason, 200)
    if not why:
        return {"refused": "no_reason", "why": "reason: one line on why the store is gone"}
    if e.get("state") == "retired":
        return {"entry": e, "same": True}
    e.update(state="retired", retired={"at": float(now), "by": me, "reason": why})
    _hist(e, {"at": now, "by": me, "action": "retired", "reason": why})
    return {"entry": e}


def stale(e: dict, now: float, days: int = STALE_DAYS) -> bool:
    t = e.get("confirmed_at") or e.get("written_at") or 0
    return float(now) - float(t) > days * 86400


def how_to_ask(e: dict, shown: bool) -> str:
    if e.get("state") == "retired":
        return "retired: the store is gone"
    if e.get("wall") == "walled" and not shown:
        return (f"walled ({e.get('wall_reason')}): ask {e.get('owner')} through the fleet; its "
                "contents are not shared")
    return f"read it at the entry point, or ask {e.get('owner')} through the fleet"


def public(e: dict, me: str, privileged: bool, now: float, days: int = STALE_DAYS,
           full: bool = False) -> dict:
    """The entry as the read tools show it to me. A walled entry hides its entry point from all
    but its owner, the operator and a keeper."""
    shown = e.get("wall") != "walled" or can_write(e, me, privileged)
    out = {"id": e.get("id"), "name": e.get("name"), "owner": e.get("owner"), "mac": e.get("mac"),
           "holds": list(e.get("holds") or []), "context": e.get("context"),
           "cadence": e.get("cadence"), "wall": e.get("wall")}
    if e.get("wall") == "walled":
        out["wall_reason"] = e.get("wall_reason")
    if shown:
        out["entry_point"] = e.get("entry_point")
        if e.get("section"):
            out["section"] = e["section"]
    if e.get("copy_of"):
        out["copy_of"] = e["copy_of"]
    for k in ("projects", "agents", "aliases"):
        if e.get(k):
            out[k] = list(e[k])
    if e.get("writers"):
        out["writers"] = [dict(w) for w in e["writers"]]
    out["written_by"] = (e.get("written_by") or {}).get("name")
    if e.get("on_behalf_of"):
        out["on_behalf_of"] = e["on_behalf_of"]
    if e.get("confirmed_by"):
        out["confirmed_by"] = e["confirmed_by"]
    if e.get("state") == "retired":
        out["state"] = "retired"
        out["retired"] = dict(e.get("retired") or {})
    elif stale(e, now, days):
        out["stale"] = True
    out["how_to_ask"] = how_to_ask(e, shown)
    if full:
        out["written_at"] = e.get("written_at")
        out["confirmed_at"] = e.get("confirmed_at")
        out["history"] = list(e.get("history") or [])
    return out


def _bag(e: dict) -> dict:
    """field -> list of word lists (one per item), for scoring."""
    return {"name": [words(e.get("name"))],
            "aliases": [words(a) for a in e.get("aliases") or []],
            "holds": [words(h) for h in e.get("holds") or []],
            "projects": [words(p) for p in e.get("projects") or []],
            "agents": [words(a) for a in (e.get("agents") or []) + [e.get("owner") or ""]],
            "entry": [words(e.get("entry_point"))]}


_WEIGHT = {"name": 3.0, "aliases": 3.0, "holds": 2.0, "projects": 2.0, "agents": 1.5, "entry": 0.5}


def score(e: dict, q: list) -> float:
    """How well an entry answers query words q (stemmed). Every word counts once per field (its
    best field); an item that holds all the query words gets a bonus."""
    if not q:
        return 0.0
    bag = _bag(e)
    total, hit = 0.0, 0
    for w in q:
        best = 0.0
        for field, items in bag.items():
            for ws in items:
                if w in ws:
                    best = max(best, _WEIGHT[field])
                elif len(w) >= 4 and any(x.startswith(w) or (len(x) >= 4 and w.startswith(x)) for x in ws):
                    best = max(best, _WEIGHT[field] * 0.5)
        if best:
            hit += 1
        total += best
    if not hit:
        return 0.0
    if len(q) > 1 and any(set(q) <= set(ws) for items in bag.values() for ws in items):
        total += 2.0
    return total * hit / len(q)


def where(entries: list, topic: str, limit: int = 5, include_retired: bool = False) -> list:
    """Entries ranked for "which agent knows about <topic>": [(score, entry)], best first."""
    q = words(topic)
    pool = [e for e in entries or [] if include_retired or e.get("state") != "retired"]
    ranked = [(score(e, q), e) for e in pool]
    ranked = [x for x in ranked if x[0] > 0]
    ranked.sort(key=lambda x: (-x[0], str(x[1].get("id"))))
    return ranked[:max(1, min(int(limit or 5), 20))]


def filt(entries: list, owner: str = "", mac: str = "", wall: str = "", project: str = "",
         context: str = "", state: str = "active") -> list:
    def eq(a, b):
        return not b or str(a or "").casefold() == str(b).casefold()
    out = []
    for e in entries or []:
        if state != "all" and e.get("state", "active") != state:
            continue
        if not (eq(e.get("owner"), owner) and eq(e.get("mac"), mac) and eq(e.get("wall"), wall)):
            continue
        if context and e.get("context") not in (context, "both"):
            continue
        if project and not any(fold(project) in fold(p) for p in e.get("projects") or []):
            continue
        out.append(e)
    return sorted(out, key=lambda e: (str(e.get("owner") or "").casefold(), str(e.get("id"))))


def seed(doc: dict, rows: list, who: dict, now: float, walls=None, scrub: list = None) -> dict:
    """Add each seed row whose id is not yet in the index (written by who, the seed). Existing
    entries are never touched, so seeding twice changes nothing. Returns {"added", "kept",
    "refused": [{"id", "why"}]}."""
    added, kept, refused = [], [], []
    entries = doc.setdefault("entries", {})
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        eid = str(row.get("id") or "").strip().lower() or slug(row.get("name") or "")
        if eid in entries:
            kept.append(eid)
            continue
        r = set_entry(doc, dict(row, id=eid), who, now, True, walls, scrub)
        if r.get("refused"):
            refused.append({"id": eid, "why": r["why"]})
            continue
        e = r["entry"]
        e["on_behalf_of"] = ""          # a seed speaks for nobody; the owner confirms it later
        e["history"][-1] = {"at": now, "by": who.get("name"), "action": "seeded"}
        added.append(eid)
    return {"added": added, "kept": kept, "refused": refused}


def read_line(who: str, trust: str, machine: str, tool: str, query: str, ids: list, now: float) -> dict:
    """One access-log line: who asked, through which tool, the query words, which stores came
    back. Never content."""
    return {"at": float(now), "who": who or "", "trust": trust or "", "machine": machine or "",
            "tool": tool, "query": _one(query, 200), "stores": list(ids)}


def reads_summary(lines: list, since: float = 0.0, agent: str = "") -> dict:
    """{agent: {store: count}} over access-log lines at or after since."""
    out = {}
    for ln in lines or []:
        if not isinstance(ln, dict) or float(ln.get("at") or 0) < since:
            continue
        who = ln.get("who") or "(unverified)"
        if agent and who.casefold() != agent.casefold():
            continue
        row = out.setdefault(who, {})
        for s in ln.get("stores") or []:
            row[s] = row.get(s, 0) + 1
    return out
