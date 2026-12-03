"""Wake phrases: "Hey operator", "Hey AtlasBot", "a atlas bot", "hey maple bought".

The page sends short standby utterances to /api/stt with purpose=wake and the list of
targets it can wake ([{id, names: [...], machine}], built from the roster). The bridge
transcribes, matches here, and answers only {wake: {id, name, rest}} or {wake: null}:
the transcript of a clip that matched nothing never leaves the bridge and no sample is
kept. Stdlib only, so the dev mock server can import it too.
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path

# Words a transcriber writes for "hey". Weak ones ("a", "eh") also start ordinary
# sentences, so the name after them has to match more closely.
STRONG_PREFIX = {"hey", "hay", "hi", "hello", "heya", "hiya", "ok", "okay", "yo", "oi"}
SOFT_HEY = {"ok", "okay"}
WEAK_PREFIX = {"a", "eh", "ay", "hm", "hmm"}
# Mishearings of "hey" ("he operator", "hate operator"): treated as strong, but only the
# name right after them can make a wake (a sentence starting "he said" matches no target).
MISHEAR_PREFIX = {"he", "hei", "hate", "a", "eh", "ay", "high", "k", "kay", "yale", "hail", "hang", "be", "bay"}
# Parakeet (the Mac's model, and the phone's) can write "Hey" as "A" ("A agent.", "A maple
# button.", "A operator A operator") or as "Hang" ("Hang operator."). "A" starts ordinary
# sentences ("a TideKit update is out"), so after these words the name must also END the wake:
# nothing after it but filler, a written break (",", "."), or the wake said again. A real wake
# passes that; "a TideKit update" stays text. "Be" and "Bay" ("Be atlus bod." for "Hey AtlasBot")
# start ordinary sentences too ("be sure to ..."), so they are guarded the same way.
GUARDED_HEY = {"a", "hang", "be", "bay"}
# Press-started talks (the page's meta.mode, or the phone's own Push to Talk): "hold" (the mic
# button or a Bluetooth button held), "cut" (a hold cut off before its release), "ptt" (the
# phone's native Push to Talk / Action Button). "Hey operator" at the very
# start of a press is the same as saying it to Waiting for Hey; later in it, it is just words.
PRESS_MODES = {"hold", "cut", "ptt"}


def wake_rule(mode: str | None) -> dict:
    """match_wake's keywords for a clip of this mode (the page's meta.mode; None: a standby
    wake check). Press: the strict start, no GUARDED_HEY check. A part of an open message
    ("dictation"): as before. Open listening (standby, hands-free): GUARDED_HEY checked."""
    press = mode in PRESS_MODES
    return {"press": press, "guard": not press and mode != "dictation"}


def _is_operator(s: dict) -> bool:
    if any(str(a).lower() == "operator" for a in s.get("aliases") or []):
        return True
    if str(s.get("name") or "").strip().lower() == "agent operator":
        return True
    return bool(re.search(r"/\.agentoperator/operator/?$", s.get("cwd") or ""))


def roster_targets(sessions: list[dict]) -> list[dict]:
    """The page's wakeTargets (web/wake.js) from the bridge's own roster, for a wake the phone's
    native Push to Talk did not check: reachable sessions, "operator" first, then the most recent."""
    from datetime import datetime

    def when(s: dict) -> float:
        v = s.get("last_active")
        if isinstance(v, (int, float)):
            return float(v)
        try:
            return datetime.fromisoformat(str(v).replace("Z", "+00:00")).timestamp() * 1000
        except ValueError:
            return 0.0

    usable = [s for s in sessions or [] if isinstance(s, dict) and s.get("attachable") is True
              and (s.get("live") or s.get("mode") == "relay") and not s.get("scratch")
              and not s.get("hidden_agent")]  # the fleet's hidden agents are never woken by name
    usable.sort(key=lambda s: (0 if _is_operator(s) else 1, -when(s)))
    out = []
    for s in usable:
        folder = [p for p in str(s.get("cwd") or "").split("/") if p][-1:]
        raw = [s.get("name"), *(s.get("nicknames") or s.get("alternates") or []), *(s.get("aliases") or []), *folder]
        names = list(dict.fromkeys(n for n in (str(x or "").strip() for x in raw) if len(n) >= 3))
        if _is_operator(s):
            names = list(dict.fromkeys(["operator", *names]))
        if not names or not s.get("session_id"):
            continue
        out.append({"id": s["session_id"], "names": names,
                    "label": "Operator" if _is_operator(s) else str(s.get("name") or "").strip() or names[0],
                    "machine": s.get("machine")})
    return out
# After a mishearing (not a real "hey") the name must be all there: "at last the build passed" is
# not "a AtlasBot" (no partial-name bonus), only a full name or a sound-alike of one.
# "hey there operator": "there" after a strong prefix is skipped.
BRIDGE_WORDS = {"there"}
# A bare name ("operator.", "atlas bot please") wakes when nothing else follows but filler.
# Needs a name of at least this many letters (so "code" alone is just text).
BARE_MIN_LETTERS = 5
BARE_MIN = 0.85
# A name first, then a break the transcriber wrote as punctuation, then the message ("Atlas bot.
# The spring issue is out.", "Operator, what's open?"): the "hey" was lost or never said. Only an
# almost exact name (no partial names, no sound-alikes below this) right at the start, and only
# with words after the break: "AtlasBot is down" (no break) stays ordinary text.
NAME_FIRST_MIN = 0.9
NAME_FIRST_BREAK = ",.!?;:"
TRAIL_FILLER = {"please", "um", "uh", "er", "now", "thanks", "thank", "you", "okay", "ok", "hello"}
STRONG_MIN = 0.75
MISHEAR_MIN = 0.82  # only a mishearing of "hey" ("a", "he", "high"): "a maple tart" is not MabelBot
WEAK_MIN = 0.85
MAX_NAME_WORDS = 4
# Spoken filler allowed before the wake phrase ("um, hey operator"). Anything else before it
# means the phrase is in the middle of a sentence: ordinary text.
LEAD_FILLER = {"um", "uh", "er", "erm", "uhm", "so", "well", "alright", "and"}

NUMBER_WORDS = {"zero": "0", "one": "1", "two": "2", "to": "2", "too": "2", "three": "3",
                "four": "4", "for": "4", "five": "5", "six": "6", "seven": "7", "eight": "8",
                "nine": "9", "ten": "10"}
# "bot" as Parakeet sometimes hears it ("mabel bought", "atlas bots")
BOT_WORDS = {"bought": "bot", "bots": "bot", "bot's": "bot", "butt": "bot", "boat": "bot",
             "button": "bot", "bott": "bot", "bots'": "bot", "but": "bot", "bud": "bot", "bod": "bot"}
# Sound folding on the squashed name ("operater" -> "operator"), applied to both what was heard
# and the target's names before comparing. Agent-specific mishearings belong in
# config/wake_aliases.json, not here.
PHON_SUBS = [
    (re.compile(r"operateher|operater|operata|opperator"), "operator"),
]

# Near misses: a short utterance (at most NEAR_MAX_WORDS words, filler aside) that is close to
# "<hey> <name>" but under the match bar is never sent as a message (the page asks or wakes).
NEAR_MAX_WORDS = 4
NEAR_MIN = 0.62  # after a "hey"-ish word
NEAR_MIN_BARE = 0.75  # the whole utterance is the name-ish words ("Good bot" is not WriterBot)
NEAR_BAND = 0.08  # candidates within this of the best are all plausible
# "hey" itself (or a mishearing of it) with at most this many words after it is never a
# message either, even when no name is close ("Hey, Robin."): dropped with a Send button.
HEY_ONLY = {"hey", "hay", "hei", "heya", "high"}
HEY_ONLY_MAX_REST = 2

# Wake words: the word a wake phrase starts with. "hey" is matched by the prefix sets above
# (its mishearings and fillers); any other word lists how a transcriber writes it ("heard",
# one or two words). quiet: the message is sent "confirm only" (the reply is shown, not
# spoken) and the agent says "Received." once it is delivered (the page does that). With no
# name after a word other than "hey" ("Quietly, check the logs") the match has id None: the
# page sends it to the session on screen. Another word is one more entry here, plus the same
# entry in the page's WAKE_WORDS (web/wake.js); test_wake_words_match_the_page fails if the two differ.
# Rule: a word here is a wake word only as the FIRST word of an utterance (after filler like
# "um"), so "Silently, run the tests" in hands-free is a quiet wake, not a sentence; mid-sentence
# ("he left silently") it is ordinary text. "heard" never lists a bare common word ("quiet",
# "silent", "silence"): those start ordinary sentences.
WAKE_WORDS = {
    "hey": {"quiet": False},
    "quietly": {"quiet": True, "heard": ["quietly", "quitely", "quietley", "quietlee", "quiet lee",
                                          "quite lee", "quiet ly", "quite ly", "quiet leigh", "quite leigh"]},
    "silently": {"quiet": True, "heard": ["silently", "silentley", "silentlee", "silentli", "silent lee",
                                           "silent ly", "silent leigh", "silence lee"]},
}

ALIAS_FILES = ("wake_aliases.example.json", "wake_aliases.json")
_alias_cache: dict = {"key": None, "map": {}}

_WORD = re.compile(r"[A-Za-z0-9']+")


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


def squash(s: str, numbers: bool = True) -> str:
    out = []
    for w in re.split(r"[^a-z0-9']+", str(s or "").lower()):
        w = w.replace("'", "")
        if not w:
            continue
        out.append(NUMBER_WORDS.get(w, w) if numbers else w)
    return "".join(out)


def similarity(q: str, name: str, partial: bool = True) -> float:
    """1 - edit distance over the longer length, with a bonus when what was said is a
    clear start of the name ("design" for DesignBot, only when partial) or "<start>bot"
    ("mabelbot" for MabelPantry)."""
    if not q or not name:
        return 0.0
    if q == name:
        return 1.0
    score = 1 - _lev(q, name) / max(len(q), len(name))
    if partial and len(q) >= 5 and name.startswith(q) and len(q) / len(name) >= 0.5:
        score = max(score, 0.85)
    if q.endswith("bot") and len(q) >= 7:
        stem = q[:-3]
        if len(stem) >= 4 and name.startswith(stem) and not name.endswith("bot"):
            score = max(score, 0.82)
    return score


_SOUND = str.maketrans({"p": "b", "d": "t", "z": "s", "c": "k", "q": "k", "g": "k", "v": "f"})


def skeleton(s: str) -> str:
    """A rough sound-alike key: voiced/unvoiced pairs merged, inner vowels and an h after a
    consonant dropped, doubles collapsed ("maple bought" ~ "MabelBot", "trial bot" ~ "TrailBot")."""
    w = squash(s, numbers=False).translate(_SOUND)
    out: list[str] = []
    for i, ch in enumerate(w):
        if i and ch in "aeiouy":
            continue
        if i and ch == "h" and w[i - 1] not in "aeiouy":
            continue
        if out and out[-1] == ch:
            continue
        out.append(ch)
    return "".join(out)


def fold(s: str) -> str:
    """The squashed spelling with sound folding ("atlas bought" -> "atlasbot", "operater" ->
    "operator")."""
    w = squash(" ".join(BOT_WORDS.get(x, x) for x in str(s or "").lower().split()), numbers=False)
    for rx, rep in PHON_SUBS:
        w = rx.sub(rep, w)
    return w


def phonetic_key(s: str) -> str:
    """Sound folding, then the consonant skeleton: "high maple bought" ~ "hi mabel bot"."""
    return skeleton(fold(s))


def _sound_alike(q: str, name: str) -> float:
    """Only lifts a name that is already half there in spelling ("order" is not "operator")."""
    a, b = phonetic_key(q), phonetic_key(name)
    fq, fn = fold(q), fold(name)
    if len(a) < 4 or len(b) < 4 or similarity(fq, fn, partial=False) < 0.5:
        return 0.0
    if abs(len(fq) - len(fn)) > 0.3 * max(len(fq), len(fn)):
        return 0.0  # extra words around a name are not a sound-alike of it ("tell AtlasBot hi")
    return 0.95 * (1 - _lev(a, b) / max(len(a), len(b)))


def _score(span_words: list[str], name: str, partial: bool = True) -> float:
    words = [BOT_WORDS.get(w.lower(), w) for w in span_words]
    q_lit = squash(" ".join(words), numbers=False)
    n_num = squash(name)
    # Number words ("design bot" -> "designbot") only for a name with a digit in it: "for
    # MabelBot" must not read as "4mabelbot".
    num = similarity(squash(" ".join(words)), n_num, partial) if any(c.isdigit() for c in n_num) else 0.0
    return max(num, similarity(q_lit, squash(name, False), partial),
               similarity(fold(" ".join(words)), fold(name), partial), _sound_alike(" ".join(words), name))


def _best(span_words: list[str], targets: list[dict], partial: bool = True) -> tuple[float, dict | None]:
    best: tuple[float, dict | None] = (0.0, None)
    for t in targets:
        for n in t.get("names") or []:
            if not n or len(squash(n, False)) < 3:
                continue
            sc = _score(span_words, n, partial)
            if sc > best[0]:  # ties keep the earlier target (the page lists local, recent first)
                best = (sc, t)
    return best


def _per_target(span_words: list[str], targets: list[dict], partial: bool = True) -> dict:
    """{target id: (best score over its names, target)}."""
    out: dict = {}
    for t in targets:
        for n in t.get("names") or []:
            if not n or len(squash(n, False)) < 3:
                continue
            sc = _score(span_words, n, partial)
            if sc > out.get(t.get("id"), (0.0, None))[0]:
                out[t.get("id")] = (sc, t)
    return out


def config_dir() -> Path:
    return Path(os.environ.get("FLEETVOICE_CONFIG_DIR") or Path(__file__).resolve().parent.parent / "config")


def load_aliases(cfg: Path | None = None) -> dict:
    """{squashed name: [extra names]} from wake_aliases.example.json (seed, committed) and
    wake_aliases.json (local tuning), merged; re-read when either file changes."""
    cfg = cfg or config_dir()
    files = [cfg / f for f in ALIAS_FILES]
    key = tuple((str(f), f.stat().st_mtime if f.exists() else 0) for f in files)
    if _alias_cache["key"] == key:
        return _alias_cache["map"]
    out: dict = {}
    for f in files:
        try:
            raw = json.loads(f.read_text()).get("aliases") or {}
        except (OSError, ValueError, AttributeError):
            continue
        for k, v in raw.items() if isinstance(raw, dict) else []:
            if isinstance(v, list):
                out.setdefault(squash(k, False), []).extend(str(x) for x in v if str(x).strip())
    _alias_cache.update(key=key, map=out)
    return out


def with_aliases(targets: list[dict], aliases: dict | None = None) -> list[dict]:
    """Targets with the configured extra names added (a target answers to every alias whose
    key is one of its names)."""
    amap = load_aliases() if aliases is None else aliases
    if not amap:
        return targets
    out = []
    for t in targets:
        names = list(t.get("names") or [])
        extra = [a for n in names for a in amap.get(squash(n, False), [])]
        out.append({**t, "names": names + [a for a in extra if a not in names]} if extra else t)
    return out


# Letter names, for a run of capitals said letter by letter ("HQ" said "aitch cue"): spoken_forms.
LETTER_NAMES = {"a": "ay", "b": "bee", "c": "see", "d": "dee", "e": "ee", "f": "ef", "g": "gee", "h": "aitch",
                "i": "eye", "j": "jay", "k": "kay", "l": "el", "m": "em", "n": "en", "o": "oh", "p": "pee",
                "q": "cue", "r": "ar", "s": "es", "t": "tee", "u": "you", "v": "vee", "w": "double you",
                "x": "ex", "y": "why", "z": "zee"}
_CAPS = re.compile(r"[A-Z]{2,4}")


def spoken_forms(name: str) -> list[str]:
    """How a name is said, when that differs from how it is spelled (generic, from the spelling
    alone): a run of 2 to 4 capitals spelled as letter names ("BakeHQ" -> "bake aitch cue")."""
    if not re.search(r"[a-z]", str(name or "")):
        return []  # all capitals ("TIDE KIT") is words, not letters
    parts = re.findall(r"[A-Z]{2,4}(?![A-Z])|[A-Z][a-z]+|[a-z]+|[0-9]+|[A-Z]", str(name or ""))
    if not any(_CAPS.fullmatch(p) for p in parts):
        return []
    said = " ".join(" ".join(LETTER_NAMES[c.lower()] for c in p) if _CAPS.fullmatch(p) else p.lower() for p in parts)
    return [said] if squash(said, False) != squash(name, False) else []


def with_spoken_forms(targets: list[dict]) -> list[dict]:
    """Targets with each name's spoken_forms added to its names."""
    out = []
    for t in targets:
        names = list(t.get("names") or [])
        extra = [f for n in names for f in spoken_forms(n) if f not in names]
        out.append({**t, "names": names + list(dict.fromkeys(extra))} if extra else t)
    return out


def match_wake(text: str, targets: list[dict], aliases: dict | None = None, press: bool = False,
               guard: bool = True) -> dict | None:
    """{id, name, rest, score, via} when the utterance starts with a wake phrase, else None.

    press: the words of a press-started talk (a held button or the screen, Push to Talk; see
    PRESS_MODES). Only "<hey> <name>" (or a wake word) as the very first words: no filler before
    it, no bare name or "Name, ..." (those are what the owner says to the agent on screen), and no
    GUARDED_HEY check (a held talk is deliberate: "A operator check the logs" is a wake).
    guard: hold "A"/"Hang" + name to GUARDED_HEY (open listening: standby, hands-free). Off for
    a part of a message already opened by a wake (dictation).

    rest is what followed the name ("Hey operator, what's open" -> "what's open"). A wake word
    other than "hey" (WAKE_WORDS) adds {word, quiet} and may have id None (no name said).
    aliases: {squashed name: [extra names]}; None reads config/wake_aliases*.json."""
    if not text or not targets:
        return None
    targets = with_aliases(with_spoken_forms(targets), aliases)
    toks = list(_WORD.finditer(text))
    word, at = _wake_word(toks, filler=not press)
    if word:
        return _after_word(text, toks, at, targets, word)
    if len(toks) < 2:
        return None if press else _bare(text, toks, targets)
    lead = 0
    while not press and lead < 2 and lead < len(toks) - 2 and toks[lead].group(0).lower() in LEAD_FILLER:
        lead += 1
    toks = toks[lead:]
    i = 0
    strong = False
    real_hey = False  # a real "hey" (not only a mishearing of it): a partial name is enough
    strict = False  # an on-phone "I" or "Our" for "hey" (phone_hey): the name all but exact
    while i < len(toks) - 1 and i < 3:
        w = toks[i].group(0).lower().replace("'", "")
        if w == STRICT_MARK and i == 0:
            strong = strict = True
            i += 1
            break
        if w in STRONG_PREFIX:
            strong = True
            # "okay" starts many sentences ("Okay, for MabelBot, I think..."): strong, but the
            # name then has to be all there, as after a mishearing.
            real_hey = real_hey or w not in SOFT_HEY
        elif w in MISHEAR_PREFIX and i == 0:
            strong = True
        elif w in BRIDGE_WORDS and strong and i > 0:
            pass
        elif w not in WEAK_PREFIX:
            break
        i += 1
    if i == 0:
        return None if press else _name_first(text, toks, targets) or _bare(text, toks, targets)
    need = STRICT_MIN if strict else (STRONG_MIN if real_hey else MISHEAR_MIN) if strong else WEAK_MIN
    m = _name_at(text, toks, i, targets, need, partial=real_hey)
    if m is None:
        return None if press else _bare(text, toks, targets)
    sep = m.pop("_after", "")
    again = _said_again(m, targets, press, guard)
    first = toks[0].group(0).lower()
    if guard and not press and not real_hey and not strict and first in GUARDED_HEY and not (again or _ends_wake(m["rest"], sep)):
        return _bare(text, toks, targets)
    if again:
        m["rest"] = again["rest"]  # "Hey operator, hey operator": said twice is one wake
    return {**m, "via": "hey"}


def _ends_wake(rest: str, sep: str) -> bool:
    """The name ends the wake phrase: nothing but filler after it, or a written break."""
    return any(ch in NAME_FIRST_BREAK for ch in sep) or all(
        w.lower().replace("'", "") in TRAIL_FILLER for w in _WORD.findall(rest))


def _said_again(m: dict, targets: list[dict], press: bool = False, guard: bool = True) -> dict | None:
    """The words after a wake are the same wake again ("A operator A operator"): that match."""
    if not m.get("rest"):
        return None
    again = match_wake(m["rest"], targets, aliases={}, press=press, guard=guard)
    return again if again and again.get("id") == m.get("id") and again.get("via") == "hey" else None


def _wake_word(toks: list, filler: bool = True) -> tuple[dict | None, int]:
    """A wake word other than "hey" (WAKE_WORDS) first, after spoken filler: ({word, quiet},
    the index of the token after it), else (None, 0). Mid-sentence it is ordinary text."""
    words = [t.group(0).lower().replace("'", "") for t in toks]
    lead = 0
    while filler and lead < 2 and lead < len(words) - 1 and words[lead] in LEAD_FILLER:
        lead += 1
    for word, spec in WAKE_WORDS.items():
        for h in sorted(spec.get("heard") or (), key=lambda x: -len(x.split())):
            hw = h.split()
            if words[lead:lead + len(hw)] == hw:
                return {"word": word, "quiet": bool(spec.get("quiet"))}, lead + len(hw)
    return None, 0


def _after_word(text: str, toks: list, at: int, targets: list[dict], word: dict) -> dict:
    """"Quietly AtlasBot, count the rye loaves": the name after the word (as after a real "hey"), or
    no name at all (id None: the page sends it to the session on screen)."""
    m = _name_at(text, toks, at, targets, STRONG_MIN, partial=True) if at < len(toks) else None
    if m is not None:
        m.pop("_after", None)
    if m is None:
        rest = text[toks[at - 1].end():].lstrip(" \t,.;:!?-").strip()
        m = {"id": None, "name": None, "rest": rest, "score": 0.0}
    return {**m, "via": "word", "word": word["word"], "quiet": word["quiet"]}


def _name_at(text: str, toks: list, i: int, targets: list[dict], need: float, partial: bool) -> dict | None:
    """The best target name starting at toks[i] (scoring `need` or more): {id, name, rest, score}."""
    best = (0.0, None, i, 0)
    # "Hey the operator": the article may or may not belong to the name ("TheReadingRoom").
    starts = [i, i + 1] if toks[i].group(0).lower() == "the" else [i]
    for st in starts:
        for k in range(1, MAX_NAME_WORDS + 1):
            if st + k > len(toks):
                break
            sc, t = _best([m.group(0) for m in toks[st:st + k]], targets, partial=partial)
            # A tie goes to the longer span ("Hey Planner bot": "Planner" and "Planner bot" are both names).
            if t is not None and (sc > best[0] + 1e-9 or (sc >= 1.0 - 1e-9 and best[0] >= 1.0 - 1e-9 and st == best[2])):
                best = (sc, t, st, k)
    sc, t, i, k = best
    if t is None or sc < need:
        return None
    if sc < WAKE_SURE and _runner_up(toks, i, k, targets, t, partial) > sc - WAKE_AMBIG_BAND:
        return None  # two agents about as close ("hey s bot"): the near-miss path asks which
    end = i + k
    # "Hey AtlasBot on kitchenmac": narrow by machine and rematch on that machine's targets.
    if end + 1 < len(toks) and toks[end].group(0).lower() == "on":
        mq = squash(toks[end + 1].group(0), False)
        on_machine = [x for x in targets if x.get("machine") and similarity(mq, squash(x["machine"], False)) >= 0.7]
        if on_machine:
            sc2, t2 = _best([m.group(0) for m in toks[i:i + k]], on_machine, partial=partial)
            if t2 is not None and sc2 >= need:
                sc, t, end = sc2, t2, end + 2
    after = text[toks[end - 1].end():] if end <= len(toks) else ""
    rest = after.lstrip(" \t,.;:!?-").strip()
    # _after: the raw text between the name and the rest (match_wake reads a break there).
    return {"id": t.get("id"), "name": t.get("label") or (t.get("names") or [""])[0],
            "rest": rest, "score": round(sc, 2), "_after": after[:len(after) - len(after.lstrip(" \t,.;:!?-"))]}


# A fuzzy name match must also be clearly better than every other agent's: a runner-up under a
# different label within WAKE_AMBIG_BAND (the near-miss band) means "Which one?", not a guess.
# Not for a sure match (WAKE_SURE or more: the name all but exactly said).
WAKE_SURE = 0.95
WAKE_AMBIG_BAND = NEAR_BAND


def _label(t: dict) -> str:
    return squash(t.get("label") or (t.get("names") or [""])[0], False)


def _runner_up(toks: list, i: int, k: int, targets: list[dict], t: dict, partial: bool) -> float:
    """The best score over the same words of any target not named like t (the same name on
    two Macs is one agent here: the earlier one wins, as before)."""
    others = [x for x in targets if _label(x) != _label(t)]
    return _best([m.group(0) for m in toks[i:i + k]], others, partial=partial)[0] if others else 0.0


def _name_first(text: str, toks: list, targets: list[dict]) -> dict | None:
    """"Atlas bot. The spring issue is out.": an exact name opens the utterance, a written break
    follows it, and more words follow the break. via="name" (the page ignores it mid-message)."""
    best = (0.0, None, 0)
    for k in range(1, min(MAX_NAME_WORDS, len(toks) - 1) + 1):
        after = text[toks[k - 1].end():toks[k].start()]
        if not any(ch in NAME_FIRST_BREAK for ch in after):
            continue
        span = [m.group(0) for m in toks[:k]]
        if span[0].lower() == "the" or len(squash(" ".join(span), False)) < BARE_MIN_LETTERS:
            continue
        sc, t = _best(span, targets, partial=False)
        if t is not None and sc > best[0] + 1e-9:
            best = (sc, t, k)
    sc, t, k = best
    if t is None or sc < NAME_FIRST_MIN:
        return None
    rest = text[toks[k - 1].end():].lstrip(" \t,.;:!?-").strip()
    return {"id": t.get("id"), "name": t.get("label") or (t.get("names") or [""])[0],
            "rest": rest, "score": round(sc, 2), "via": "name"}


def _bare(text: str, toks: list, targets: list[dict]) -> dict | None:
    """The whole utterance is just a name (a clipped "Hey" lost): "operator.", "atlas bot"."""
    n = len(toks)
    if not n:
        return None
    words = [m.group(0).lower() for m in toks]
    best = (0.0, None, 0)
    for st in ([0, 1] if words[0] == "the" and n > 1 else [0]):
        for k in range(1, MAX_NAME_WORDS + 1):
            if st + k > n:
                break
            if any(w not in TRAIL_FILLER for w in words[st + k:]):
                continue
            span = [m.group(0) for m in toks[st:st + k]]
            if len(squash(" ".join(span), False)) < BARE_MIN_LETTERS:
                continue
            sc, t = _best(span, targets, partial=False)
            if t is not None and sc > best[0] + 1e-9:
                best = (sc, t, k)
    sc, t, _ = best
    if t is None or sc < BARE_MIN:
        return None
    return {"id": t.get("id"), "name": t.get("label") or (t.get("names") or [""])[0],
            "rest": "", "score": round(sc, 2), "via": "bare"}


# Not "hang": "Hang on operator" is no near miss of a wake ("Hang" for "hey" is rare).
HEYISH = (STRONG_PREFIX | WEAK_PREFIX | MISHEAR_PREFIX | HEY_ONLY) - {"hang"}

# Text transcribed on the phone by Apple's recognizer (engine "apple"): it writes "Hey" as "K",
# "Pay", "Play" or "They" ("K" is already a mishearing above). For that engine a first word
# "Pay", "Play", "They" or "Kay" counts as a misheard
# "hey": the name right after it must be all there (MISHEAR_MIN), so "Play the news" and
# "They said so" stay ordinary text. Parakeet on the phone is the Mac's model: no change.
PHONE_HEY = {"apple": {"pay", "play", "they", "kay"}}
# Apple can also write "Hey AtlasBot" as "Our AtlasBot just ..." or "I atlas but just ..."
# ("atlas but" is AtlasBot by the bot words). "I" and "Our" start many sentences, so after them
# the name must be all but exact (STRICT_MIN): "I operate the build" (0.88 for Operator) stays
# text.
PHONE_HEY_STRICT = {"apple": {"i", "our"}}
STRICT_MIN = 0.95
STRICT_MARK = "heyish"  # what the matcher sees in place of a strict word (never a real word)
HEYISH = HEYISH | {STRICT_MARK}  # near misses after it, as after the one-letter "I" before
_FIRST_WORD = re.compile(r"\s*([A-Za-z']+)(?=[\s,.!?;:])")


def phone_hey(text: str, engine: str | None) -> str:
    """The text the wake matcher should see for an on-phone engine (see PHONE_HEY and
    PHONE_HEY_STRICT)."""
    words = PHONE_HEY.get(engine or "", set())
    strict = PHONE_HEY_STRICT.get(engine or "", set())
    if not (words or strict) or not text:
        return text
    m = _FIRST_WORD.match(text)
    w = m.group(1).lower() if m else ""
    if w in words:
        return text[:m.start(1)] + "he" + text[m.end(1):]
    if w in strict:
        return text[:m.start(1)] + STRICT_MARK + text[m.end(1):]
    return text


def near_wake(text: str, targets: list[dict], aliases: dict | None = None) -> dict | None:
    """A short utterance that looks like a failed wake: {text, words, prefix, candidates:
    [{id, name, score}], best}, else None. Call it only when match_wake found nothing.

    The whole utterance, filler aside, must be at most NEAR_MAX_WORDS words and be
    "<garble?> <name-ish>" with nothing after the name (a sentence that merely contains a name
    is never a near miss). candidates are the targets scoring NEAR_MIN or more, within
    NEAR_BAND of the best. prefix is true when it starts with "hey" (or a mishearing of it)
    and at most HEY_ONLY_MAX_REST words follow: never a message, even with no candidate."""
    if not text or not targets:
        return None
    targets = with_aliases(with_spoken_forms(targets), aliases)
    words = [m.group(0) for m in _WORD.finditer(text)]
    low = [w.lower().replace("'", "") for w in words]
    a = 0
    while a < len(low) - 1 and low[a] in LEAD_FILLER:
        a += 1
    b = len(low)
    while b > a + 1 and low[b - 1] in TRAIL_FILLER:
        b -= 1
    words, low = words[a:b], low[a:b]
    if not words or len(words) > NEAR_MAX_WORDS:
        return None
    # Where the name may start: at once, after one garbled or "hey"-ish word ("K operator",
    # "Yale AtlasBot"), or after two "hey"-ish words ("hey there").
    starts = [0]
    if len(words) > 1 and (low[0] in HEYISH or len(low[0]) <= 2):
        starts.append(1)
    if len(words) > 2 and low[0] in HEYISH and (low[1] in HEYISH or low[1] in BRIDGE_WORDS):
        starts.append(2)
    per: dict = {}
    for st in starts:
        span = words[st:]
        if len(squash(" ".join(span), False)) < (4 if st else BARE_MIN_LETTERS):
            continue
        floor = NEAR_MIN if st else NEAR_MIN_BARE
        for tid, (sc, t) in _per_target(span, targets, partial=False).items():
            if sc < floor:
                continue
            if sc > per.get(tid, (0.0, None))[0]:
                per[tid] = (sc, t)
    ranked = sorted(per.values(), key=lambda x: -x[0])
    # One agent named the same on two Macs is one candidate (the earlier, as match_wake picks).
    seen: set = set()
    ranked = [x for x in ranked if not (_label(x[1]) in seen or seen.add(_label(x[1])))]
    top = ranked[0][0] if ranked else 0.0
    cands = [{"id": t.get("id"), "name": t.get("label") or (t.get("names") or [""])[0], "score": round(sc, 2)}
             for sc, t in ranked if sc >= NEAR_MIN and sc >= top - NEAR_BAND][:3]
    hey = low[0] in HEY_ONLY and 1 <= len(words) - 1 <= HEY_ONLY_MAX_REST
    if not cands and not hey:
        return None
    best = cands[0] if cands else ({"id": ranked[0][1].get("id"), "name": ranked[0][1].get("label") or "",
                                    "score": round(top, 2)} if ranked else None)
    return {"text": text, "words": len(words), "prefix": hey, "candidates": cands, "best": best}


# ---------- the command wake word: "Hey Command, ..." ----------
# Only an utterance that starts with it is a command (tell X, switch, voice, driving mode ...);
# everything else is a message, word for word. The phrase is the global setting commandWake
# (settings.py); the page has the same matcher (web/commands.js commandWakeRest). Only the
# words of the phrase itself are tolerated; nothing else is fuzzy-matched.
DEFAULT_COMMAND_WAKE = "Hey Command"
COMMAND_WORD_VARIANTS = {
    "hey": ("hey", "hay", "hei", "hi"),  # not "a": "a command to run X" is ordinary speech
    "command": ("command", "commands", "comand"),
}
_SEP = r"[\s,.!?;:-]"


def command_wake_rest(text: str, wake: str | None = DEFAULT_COMMAND_WAKE) -> str | None:
    """The words after the command wake word, or None when the text does not start with it.
    "Hey Command, mute" -> "mute"; "Hey, command." -> ""; "hey commander" -> None."""
    words = [w for w in re.split(r"[^a-z0-9']+", str(wake or "").strip().lower()) if w]
    words = words or DEFAULT_COMMAND_WAKE.lower().split()
    alt = ["(?:" + "|".join(re.escape(v) for v in COMMAND_WORD_VARIANTS.get(w, (w,))) + ")" for w in words]
    m = re.match(rf"{_SEP}*" + f"{_SEP}+".join(alt) + rf"(?=$|{_SEP})", str(text or ""), re.I)
    if not m:
        return None
    return re.sub(rf"^{_SEP}+", "", str(text)[m.end():]).strip()


# ---------- relay: "tell AtlasBot the build failed" (a note to another session, no switch) ----------
RELAY_OPENERS = {"tell": "tell", "tells": "tell", "send": "send", "message": "relay", "msg": "relay",
                 "ask": "ask", "let": "let", "pass": "pass"}
RELAY_NAME_MIN = 0.8
RELAY_NAME_MIN_LETTERS = 4
RELAY_AMBIG_BAND = 0.08
RELAY_AMBIG_MIN = 0.7
PASS_FILLER = {"it", "this", "that", "a", "note", "message", "along", "on"}


def match_relay(text: str, targets: list[dict], aliases: dict | None = None) -> dict | None:
    """{id, name, note, opener, score, ambiguous: [{id, name, score}], need_note} when the
    utterance starts with a relay opener and a target name ("tell atlas bot the build
    failed", "let MabelBot know ...", "ask operator whether ..."), else None. The note is the
    rest, verbatim. A name that is not close enough (or is a plain word: "tell me", "send it")
    is not a relay. Two plausible targets: `ambiguous` lists them and `id` is None."""
    if not text or not targets:
        return None
    targets = with_aliases(with_spoken_forms(targets), aliases)
    toks = list(_WORD.finditer(text))
    lead = 0
    while lead < 2 and lead < len(toks) - 2 and toks[lead].group(0).lower() in LEAD_FILLER | {"ok", "okay", "please", "hey"}:
        lead += 1
    toks = toks[lead:]
    if len(toks) < 2:
        return None
    op = RELAY_OPENERS.get(toks[0].group(0).lower().replace("'", ""))
    if not op:
        return None
    i = 1
    if op == "pass":
        while i < len(toks) - 1 and toks[i].group(0).lower() in PASS_FILLER:
            i += 1
        if toks[i].group(0).lower() != "to":
            return None
        i += 1
    elif op == "send":
        while i < len(toks) - 1 and toks[i].group(0).lower() in {"a", "note", "message"}:
            i += 1
        if i > 1:
            if toks[i].group(0).lower() != "to":
                return None
            i += 1
    elif op == "ask" and toks[i].group(0).lower() == "the":
        pass
    starts = [i, i + 1] if i < len(toks) and toks[i].group(0).lower() == "the" else [i]
    best = (0.0, None, 0, 0)  # score, per-target map, start, k
    for st in starts:
        for k in range(1, MAX_NAME_WORDS + 1):
            if st + k > len(toks) or (op == "let" and st + k >= len(toks)):
                break
            if op == "let" and toks[st + k].group(0).lower() not in ("know", "no"):
                continue
            span = [m.group(0) for m in toks[st:st + k]]
            if len(squash(" ".join(span), False)) < RELAY_NAME_MIN_LETTERS:
                continue
            per = _per_target(span, targets, partial=False)
            top = max((sc for sc, _ in per.values()), default=0.0)
            if top > best[0] + 1e-9:
                best = (top, per, st, k)
    top, per, st, k = best
    if per is None or top < RELAY_NAME_MIN:
        return None
    end = st + k + (1 if op == "let" else 0)
    rest = text[toks[end - 1].end():] if end <= len(toks) else ""
    rest = rest.lstrip(" \t,.;:!?-").strip()
    ranked = sorted(per.values(), key=lambda x: -x[0])
    close = [(sc, t) for sc, t in ranked if sc >= RELAY_AMBIG_MIN and sc >= top - RELAY_AMBIG_BAND]
    out = {"opener": op, "note": rest, "need_note": not re.search(r"[A-Za-z0-9]", rest),
           "score": round(top, 2), "ambiguous": []}
    if len(close) > 1:
        out.update(id=None, name=None,
                   ambiguous=[{"id": t.get("id"), "name": t.get("label") or (t.get("names") or [""])[0], "score": round(sc, 2)}
                              for sc, t in close[:3]])
        return out
    t = close[0][1]
    out.update(id=t.get("id"), name=t.get("label") or (t.get("names") or [""])[0])
    return out


# ---------- wake trace: why a "Hey <agent>" did not wake, without keeping speech ----------
# A standby wake check that matched nothing says only "no match": the words are (rightly) never
# kept, so a failed "Hey X" could not be told from ordinary talk. The
# trace is the first TRACE_WORDS heard words and nothing else of the sentence, whether they start
# "hey"-like, the stage that decided, and the two best agents for the words after the "hey" with
# their scores. The page logs it only for a "hey"-like clip, or for a miss followed at once by a
# switch by hand (web/wake.js wakeTraceDue); the bridge keeps the last ones (wakelog.py).
TRACE_WORDS = 3


def wake_trace(heard: str, targets: list[dict], m: dict | None = None, near: dict | None = None,
               for_wake: str | None = None, aliases: dict | None = None) -> dict:
    """{w3, n, heyish, stage, top: [{name, score}] (two best)} for one wake check. heard: the
    words as transcribed (only the first TRACE_WORDS are returned); for_wake: what the matcher
    saw (phone_hey), for the scores. stage: "match" | "match-<via>" | "no-hey" (does not start
    "hey"-like) | "hey-only" (nothing after it) | "name-low" (no agent close enough) |
    "ambiguous" (two agents about as close) | "rejected" (a name close enough, refused by a rule:
    the "A"/"Be" guard, the press rule). nt: how many agents the page offered (a missing agent
    shows as a low top score with nt known)."""
    words = [t.group(0) for t in _WORD.finditer(heard or "")]
    out: dict = {"w3": " ".join(words[:TRACE_WORDS]), "n": len(words), "heyish": False, "top": [],
                 "nt": len(targets or [])}
    toks = [t.group(0) for t in _WORD.finditer(for_wake if for_wake is not None else heard or "")]
    low = [w.lower().replace("'", "") for w in toks]
    a = 0
    while a < 2 and a < len(low) - 1 and low[a] in LEAD_FILLER:
        a += 1
    first = low[a] if a < len(low) else ""
    word, at = _wake_word([t for t in _WORD.finditer(for_wake if for_wake is not None else heard or "")])
    heyish = bool(word) or first in HEYISH or first in STRONG_PREFIX or first in MISHEAR_PREFIX
    out["heyish"] = heyish
    start = at if word else a + 1
    span_from = toks[start:] if heyish else toks[a:]
    per: dict = {}
    if targets and span_from:
        tg = with_aliases(with_spoken_forms(targets), aliases)
        for k in range(1, min(MAX_NAME_WORDS, len(span_from)) + 1):
            for tid, (sc, t) in _per_target(span_from[:k], tg).items():
                if sc > per.get(tid, (0.0, None))[0]:
                    per[tid] = (sc, t)
    ranked = sorted(per.values(), key=lambda x: -x[0])
    seen: set = set()
    ranked = [x for x in ranked if not (_label(x[1]) in seen or seen.add(_label(x[1])))]
    out["top"] = [{"name": t.get("label") or (t.get("names") or [""])[0], "score": round(sc, 2)} for sc, t in ranked[:2]]
    if m:
        out["stage"] = "match" if m.get("via") in ("hey", "word") else f"match-{m.get('via')}"
    elif not heyish:
        out["stage"] = "no-hey"
    elif not span_from:
        out["stage"] = "hey-only"
    else:
        s1 = ranked[0][0] if ranked else 0.0
        s2 = ranked[1][0] if len(ranked) > 1 else 0.0
        need = STRONG_MIN if first in STRONG_PREFIX - SOFT_HEY or word else MISHEAR_MIN
        if s1 < need:
            out["stage"] = "name-low"
        elif s1 < WAKE_SURE and s2 > s1 - WAKE_AMBIG_BAND:
            out["stage"] = "ambiguous"
        else:
            out["stage"] = "rejected"
    if near:
        out["near"] = True
    return out
