"""displaynames: the one map from any name an agent has ever had to the name the owner sees.

The owner reported that renamed agents still showed their old names, and asked for a fix at the
core so no line can use an old name. The red banner read "The Planner:
Waiting on you: PlanBot (12m): ..." on the day PlanBot became The Planner: the fleet wrote
the persona name (its identity, which stays "PlanBot" for routing) into a line meant for him.

What it holds (built from records, never guessed):
- every agent's identifiers: session id (whole and its 8-character form), persona name (the
  fleet name, its identity in messages, asks, loops and rules), its expected name ("title",
  agentnames.py), and every former name;
- former names: the registry entry's "former_names" (written by the fleet's rename pass when an
  expected name changes, fleet.py _agent_titles), the Mac's name map keys (fleet/config.json
  account.names {"PlanBot": "The Planner"}: the key is the name it had), and the system
  agent's earlier names.

Two uses, both at the point of output to the owner:
- display(ref): any identifier to the current shown name (composed lines: banners, alerts,
  cards, round lines). Unknown refs come back unchanged.
- scrub(text): free text an agent wrote, or a composed line that slipped through. Only recorded
  FORMER names are replaced, as whole words. Persona names that were never renamed (ProChat,
  whose title is AntiChat; ZestFX-Discord) are left in free text: they may name a product or
  a project folder, and nothing records them as an old name. Left alone too: code (fenced or
  inline), links, paths, emails and handles, quoted text ("...", block quotes: a draft meant
  for other people), and any sentence that also names the agent's current name or speaks of a
  rename ("PlanBot was renamed The Planner" stays readable). A former name made only of
  ordinary words ("OP TECH") is matched only in its exact case; one that is a single ordinary
  lowercase word is never matched. "the PlanBot agent" becomes "the Planner agent", never
  "the The Planner agent".

Routing is not touched: old names still address the agent (fleet.py _resolve, _persona_aliases).

Pure, stdlib only; loaded by path by the voice bridge (shownnames.py) as well as by fleet.py.
"""

from __future__ import annotations

import re

MIN_LEN = 3
# Renames recorded in code rather than in a name map: the system agent's earlier names
# (fleet.py SYSTEM_AGENT_OLD_NAMES -> SYSTEM_AGENT_NAME; a test keeps the two the same).
KNOWN_RENAMES = {"OP TECH": "OPERATOR SUPPORT", "OP HELPER": "OPERATOR SUPPORT"}
# Taken as ordinary words even with no system word list (refusing is the safe side).
COMMON = frozenset("""a an the and or but to of in on at for is it be i you he she we they me my
your his her our their this that what who how why when where yes no not ok okay hey hi hello bot
code help agent name new old one two set get go come make take say tell ask send call check open
close start stop run play note list file mac phone time day week today good right left operator
support helper tech op dev lab profit work main test""".split())

_SID = re.compile(r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
_WORDISH = re.compile(r"[a-z0-9']+")
# Spans never changed: fenced and inline code, links (bare and markdown targets), emails and
# handles, paths, quoted text (straight and curly double quotes), block quote lines.
_PROTECT = re.compile(
    r"```[\s\S]*?```"
    r"|`[^`\n]*`"
    r"|\]\([^)\n]*\)"
    r"|\b\w+://\S+|\bwww\.\S+"
    r"|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|(?<![\w])@\w+"
    r"|(?:~|\.{1,2})?(?:/[\w.@+-]+){2,}/?|[\w.-]+/[\w./-]+"
    r'|"[^"\n]*"|“[^”\n]*”'
    r"|^[ \t]*>.*$",
    re.M)
_SENTENCE = re.compile(r"[^.!?\n]*(?:[.!?]+|\n|$)")
_RENAME_TALK = re.compile(r"\b(?:renam\w*|formerly|former name|old name|used to be|was called|now called|"
                          r"now named|new name)\b", re.I)


def fold(s) -> str:
    return " ".join(str(s or "").split()).casefold()


def _clean(s) -> str:
    return " ".join(str(s or "").split())


def ordinary(name: str, words=None) -> bool:
    """Every word of `name` is an ordinary word (COMMON, or the given word list)."""
    toks = _WORDISH.findall(fold(name))
    return bool(toks) and all(t in COMMON or (words is not None and t in words) for t in toks)


def shown_of(entry: dict) -> str:
    """The name the owner sees for one registry entry: its expected name (title), else its
    persona name."""
    t = _clean(entry.get("title")) if isinstance(entry.get("title"), str) else ""
    return t if t and "\n" not in t and len(t) <= 60 else _clean(entry.get("name"))


def build(entries, names_map=None, extra=None) -> dict:
    """The table. entries: [{"session_id"?, "name", "title"?, "former_names"?}] (any Mac's
    registry entries; the first entry wins a clash). names_map: {old name: new name} (the Mac's
    name map). extra: {old name: new name} (the system agent's earlier names).
    Returns {"ids": {fold(identifier): shown}, "former": [(former, shown)]}."""
    ids: dict = {}
    former: dict = {}  # fold(former) -> (former as written, shown)

    def add_former(old, shown):
        o = _clean(old)
        if o and shown and fold(o) != fold(shown) and fold(o) not in former:
            former[fold(o)] = (o, shown)

    for e in entries or []:
        if not isinstance(e, dict) or not e.get("name"):
            continue
        shown = shown_of(e)
        if not shown:
            continue
        sid = str(e.get("session_id") or "")
        keys = [e.get("name"), e.get("title"), *(e.get("former_names") or [])]
        if _SID.match(sid):
            keys += [sid, sid[:8]]
        for k in keys:
            if isinstance(k, str) and k.strip():
                ids.setdefault(fold(k), shown)
        for old in e.get("former_names") or []:
            add_former(old, shown)
    for old, new in list((names_map or {}).items()) + list((extra or {}).items()):
        new = _clean(new)
        if not new or not _clean(old):
            continue
        shown = ids.get(fold(new), new)  # the map's value is the expected name it gave
        ids.setdefault(fold(old), shown)
        add_former(old, shown)
    # A persona name that is a recorded former name (the map key is the persona name) is one.
    return {"ids": ids, "former": sorted(former.values(), key=lambda p: -len(p[0]))}


FORMER_MAX = 12


def with_former(entry: dict, want: str, names_map=None, garbled=None) -> list | None:
    """The registry entry's former_names once its expected name becomes `want`: the name it
    carried until now (its old title, unless garbled or the same name) and every name map key
    that names it and gave `want` (the key is the name it had: {"PlanBot": "The Planner"}),
    oldest first, at most FORMER_MAX. None when nothing is new."""
    want = _clean(want)
    had = [str(x) for x in (entry.get("former_names") or []) if isinstance(x, str) and x.strip()]
    have = [x for x in had if fold(x) != fold(want)]  # renamed back: its name again, not a former one
    folded = {fold(x) for x in have}
    add = []
    old = _clean(entry.get("title")) if isinstance(entry.get("title"), str) else ""
    if old and want and fold(old) != fold(want) and not (garbled and garbled(old)):
        add.append(old)
    ids = {fold(entry.get("name")), fold(entry.get("title"))} - {""}
    for k, v in (names_map or {}).items():
        if want and fold(v) == fold(want) and fold(k) != fold(want) and (fold(k) in ids or fold(v) in ids):
            add.append(_clean(k))
    new = [x for x in add if x and fold(x) not in folded and not folded.add(fold(x))]
    return (have + new)[-FORMER_MAX:] if new or have != had else None


def display(ref, table: dict) -> str:
    """The shown name for any identifier (persona name, fleet name, session id, former name,
    nickname-free); `ref` unchanged when it is not known."""
    r = _clean(ref)
    if not r:
        return str(ref or "")
    return (table or {}).get("ids", {}).get(fold(r), r)


def _bare(shown: str) -> str:
    return shown[4:] if shown.lower().startswith("the ") and len(shown) > 4 else shown


def matchers(table: dict, words=None) -> list:
    """[(compiled pattern, former, shown)] for the former names scrub may replace."""
    out = []
    for old, shown in (table or {}).get("former", []):
        if len(old) < MIN_LEN:
            continue
        exact = ordinary(old, words)
        if exact and old == old.lower():
            continue  # a plain lowercase word: never treated as a name in free text
        pat = r"(?<![\w@/.\-])" + re.escape(old).replace(r"\ ", r"\s+") + r"(?![\w/\-]|\.\w)"
        out.append((re.compile(pat, 0 if exact else re.I), old, shown))
    return out


def _protected(text: str) -> list:
    return [(m.start(), m.end()) for m in _PROTECT.finditer(text)]


def _sentence_spans(text: str) -> list:
    return [(m.start(), m.end()) for m in _SENTENCE.finditer(text) if m.end() > m.start()]


def scrub(text, table: dict, words=None) -> tuple:
    """(text with recorded former names replaced by the current shown name, [{"from", "to"}]).
    See the module note for what is never changed."""
    s = str(text or "")
    if not s or not (table or {}).get("former"):
        return s, []
    ms = matchers(table, words)
    if not ms:
        return s, []
    guard = _protected(s)
    sents = _sentence_spans(s)
    hits = []
    for pat, old, shown in ms:
        for m in pat.finditer(s):
            a, b = m.start(), m.end()
            if any(x <= a < y or x < b <= y for x, y in guard):
                continue
            sent = next((s[x:y] for x, y in sents if x <= a < y), s)
            low = sent.casefold()
            if fold(_bare(shown)) in low or _RENAME_TALK.search(sent):
                continue  # it talks about the rename itself
            hits.append((a, b, m.group(0), shown))
    if not hits:
        return s, []
    hits.sort()
    out, done, last = [], [], 0
    for a, b, was, shown in hits:
        if a < last:
            continue  # overlapped by a longer former name already taken
        new = shown
        before = s[max(0, a - 5):a]
        if re.search(r"(?i)(?:^|[^\w])the\s$", before) and shown.lower().startswith("the "):
            new = _bare(shown)  # "the PlanBot agent" -> "the Planner agent"
        out.append(s[last:a])
        out.append(new)
        last = b
        done.append({"from": was, "to": new})
    out.append(s[last:])
    return "".join(out), done
