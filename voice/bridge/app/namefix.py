"""Agent names in dictated text: put a misheard name back to its real spelling.

The fleet knows every agent's name, so a transcriber's near miss of one ("atlas pot", "Atlus",
"bake headquarters") can be put right after the fact. Driven only by the wake targets the page sends
(the live roster: names, nicknames, aliases, plus the user's own config/wake_aliases*.json);
nothing here knows any particular name. Rules, all generic:

  - wake.spoken_forms: how a name is said, added to what it is matched against: "BakeHQ" is
    also "bake aitch cue" (a run of capitals spelled as letter names).
  - A span of one to three words is replaced only when one target is the clear best match
    (CORRECT_MIN, and every other target at least MARGIN below it).
  - A span made only of dictionary words ("shelf bot", "agent") is ordinary speech unless it
    ends in "bot" (or a mishearing of it) against a name that does, or follows an addressing
    word ("tell", "ask", "hey" ...). A name said right is never touched, nor is a word that is
    itself a target name ("code").
Stdlib only, like wake.py.
"""

from __future__ import annotations

import re
from functools import lru_cache
from pathlib import Path

from . import wake

CORRECT_MIN = 0.85
MARGIN = 0.1
MAX_SPAN = 3
MIN_LETTERS = 5
ADDRESS_WORDS = {"hey", "hi", "hello", "tell", "ask", "message", "ping", "dear", "thanks", "to", "from", "with"}
STOP_WORDS = {"the", "a", "an", "to", "of", "and", "or", "i", "is", "it"}
EDGE_WORDS = STOP_WORDS | ADDRESS_WORDS | wake.HEYISH
_BOTISH = {"bot", *(k for k, v in wake.BOT_WORDS.items() if v == "bot")}
_WORD = re.compile(r"[A-Za-z0-9']+")
DICT_FILES = ("/usr/share/dict/words",)
# Words always taken as ordinary speech (a fallback where no system dictionary exists).
BASIC_WORDS = {"a", "an", "the", "and", "or", "but", "to", "of", "in", "on", "at", "for", "is", "it", "be",
               "bot", "help", "agent", "code", "comes", "button", "hold", "held", "pause"}


@lru_cache(maxsize=1)
def dictionary() -> frozenset:
    words = set(BASIC_WORDS)
    for f in DICT_FILES:
        try:
            words.update(w.strip().lower() for w in Path(f).read_text(errors="ignore").split())
        except OSError:
            continue
    return frozenset(words)


def is_word(w: str) -> bool:
    w = w.lower().replace("'", "")
    d = dictionary()
    return w in d or (w.endswith("s") and w[:-1] in d) or (w.endswith("ed") and w[:-2] in d)


def _pretty(t: dict, name: str) -> str:
    """The spelling to write: the target's own name that sounds like what matched, written the
    way the roster writes it (a lowercase alias like "mabelbot" gets "MabelBot")."""
    real = [n for n in (t.get("names") or []) if n]
    sq = wake.squash(name, False)
    same = [n for n in real if wake.squash(n, False) == sq and n != n.lower()]
    if same:
        return same[0]
    if name == name.lower() and re.fullmatch(r"[a-z]+bot", name):
        return name[:-3].capitalize() + "Bot"
    return name if name != name.lower() else None  # a lowercase name (a folder): nothing to respell


def _per_name(span: list[str], targets: list[dict]) -> list[tuple[float, dict, str]]:
    """[(score, target, the name of it that scored)], best name per target, best first."""
    best: dict = {}
    q = wake.fold(" ".join(span))
    sq = wake.skeleton(q)[:1]
    for t in targets:
        for n in t.get("names") or []:
            if not n or len(wake.squash(n, False)) < 3:
                continue
            fn = _fold(n)
            # Quick reject (no score near CORRECT_MIN is possible): first sound or length far off.
            if sq != _skel1(fn) or abs(len(q) - len(fn)) > 0.4 * max(len(q), len(fn)):
                if not any(c.isdigit() for c in n):
                    continue
            sc = wake._score(span, n, partial=False)
            key = (t.get("label") or "").lower() or t.get("id")
            if sc > best.get(key, (0.0, None, ""))[0]:
                best[key] = (sc, t, n)
    return sorted(best.values(), key=lambda x: -x[0])


@lru_cache(maxsize=4096)
def _skel1(folded: str) -> str:
    return wake.skeleton(folded)[:1]


@lru_cache(maxsize=4096)
def _fold(name: str) -> str:
    return wake.fold(name)


def _display_names(targets: list[dict]) -> set:
    return {wake.squash(n, False) for t in targets for n in (t.get("names") or []) if n}


def correct_names(text: str, targets: list[dict], aliases: dict | None = None) -> tuple[str, list[dict]]:
    """(text with misheard agent names spelled right, [{heard, name, score}] of each change)."""
    if not text or not targets:
        return text, []
    base = wake.with_spoken_forms(targets)
    full = wake.with_aliases(base, aliases)
    alias_only = _display_names(full) - _display_names(base)
    exact = _display_names(base)
    toks = list(_WORD.finditer(text))
    out, changes, pos, i = [], [], 0, 0
    while i < len(toks):
        hit = None
        for k in range(1, min(MAX_SPAN, len(toks) - i) + 1):
            span = [m.group(0) for m in toks[i:i + k]]
            low = [w.lower() for w in span]
            q = wake.squash(" ".join(span), False)
            if len(q) < MIN_LETTERS:
                continue
            gap = text[toks[i].end():toks[i + k - 1].start()] if k > 1 else ""
            if re.search(r"[^\s\-]", _WORD.sub("", gap)):
                continue  # a written break inside the span: not one name
            if q in exact and k == 1 and (is_word(span[0]) or span[0] != span[0].lower()):
                continue  # said right ("AtlasBot"), or a word that is a name ("code"): kept as is
            if k > 1 and (low[0] in EDGE_WORDS or low[-1] in EDGE_WORDS
                          or any(w in STOP_WORDS and w != "to" for w in low[1:-1])):
                continue  # "Hey AtlasBot", "AtlasBot the": a name never takes in a word around it
            # Cheap gate first (most spans are ordinary words): dictionary words only are
            # scored when they end in "bot" or follow an addressing word.
            words_only = all(is_word(w) for w in low)
            prev = toks[i - 1].group(0).lower() if i else ""
            if words_only and not (k > 1 and low[-1] in _BOTISH) and prev not in ADDRESS_WORDS:
                continue
            ranked = _per_name(span, full)
            if not ranked or ranked[0][0] < CORRECT_MIN:
                continue
            sc, t, n = ranked[0]
            if len(ranked) > 1 and ranked[1][0] > sc - MARGIN and wake.squash(ranked[1][2]) != wake.squash(n):
                continue  # two agents are about as close: leave it as heard
            botish = k > 1 and low[-1] in _BOTISH and wake.squash(n, False).endswith("bot")
            if words_only and not botish and prev not in ADDRESS_WORDS:
                continue
            name = n
            if wake.squash(n, False) in alias_only:
                # An alias variant: write the target's own name it belongs to.
                own = [x for x in (t.get("names") or []) if wake.squash(x, False) in exact]
                name = own[0] if own else (t.get("label") or n)
            new = _pretty(t, name)
            if new is None or (wake.squash(new, False) == q and " ".join(span) == new):
                continue
            if words_only and (wake.squash(n, False) in alias_only or set(low) & STOP_WORDS
                               or wake.similarity(wake.fold(" ".join(span)), _fold(n), partial=False) < CORRECT_MIN):
                continue  # ordinary words: only a near spelling of a roster name, never a sound-alike
            if hit is None or hit[1] is None or sc > hit[1][1] + 1e-9:
                hit = (k, (new, sc))  # the best span wins; a tie keeps the shorter one
        if hit and hit[1]:
            k, (new, sc) = hit
            start, end = toks[i].start(), toks[i + k - 1].end()
            heard = text[start:end]
            if re.search(r"'s$", heard, re.I) and not new.endswith("'s"):
                new += "'s"  # "mabel bot's" -> "MabelBot's"
            elif heard.lower().endswith("s") and not new.lower().endswith("s") and wake.squash(heard[:-1], False) == wake.squash(new, False):
                new += "s"
            if heard != new:
                out.append(text[pos:start])
                out.append(new)
                pos = end
                changes.append({"heard": heard, "name": new, "score": round(sc, 2)})
            i += k
        else:
            i += hit[0] if hit else 1
    out.append(text[pos:])
    return "".join(out), changes
