"""What the speech engines cannot read, spelled out before text reaches either one.

The owner, 2026-11-18: since 2:12 PM his iPhone makes speech itself (Kokoro-82M in Core ML via
FluidAudio), and that build has no number normalizer: "macOS 15.8.3" and "12:27" came out as
"ex, ex, ex", ESP32 as "esp-air", $20 lost "dollars", Owen was "seen". So our cleanup spells
these the way both engines read well (checked on each engine's phoneme output, the phone's
and the Mac's misaki): 15.8.3 "fifteen point eight point three", 12:27 PM "twelve twenty seven
P M", ESP32 "E S P thirty two", $599 "five hundred ninety nine dollars", 11/18/2026 "November
eighteenth, twenty twenty six". Names come from one dictionary (voice/pronounce.txt).

Since 2026-11-18 the phone speaks the Mac's own phonemes when it has them (phonemes.py: misaki
on the Mac, sent inside the sentence event), and misaki reads money, percentages, decimals and
letter-digit names right by itself. So there are two outputs: spell_for_speech (every rule, the
event's text: for the installed phone build and the phone's own fallback) and spell_for_g2p
(only what misaki also gets wrong, fed to misaki). _RULES marks which is which.

The page's half is web/spoken.js and says the same words; web/tests/spoken-cases.json holds
cases both test suites load, so the two cannot drift. Plain numbers, years, ordinals and
words not in the dictionary are left for the engines, which read them fine. Shown text never
changes; only what is spoken.
"""

from __future__ import annotations

import os
import re
from pathlib import Path

from .copyblock import unfence_copy

_A = re.ASCII  # \w and \b as JavaScript has them, so both halves match the same text

_ONES = ("zero one two three four five six seven eight nine ten eleven twelve thirteen "
         "fourteen fifteen sixteen seventeen eighteen nineteen").split()
_TENS = ("", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety")
_SCALES = ((10**12, "trillion"), (10**9, "billion"), (10**6, "million"), (1000, "thousand"))
_MONTHS = ("January February March April May June July August September October November "
           "December").split()
_ORD = {"one": "first", "two": "second", "three": "third", "five": "fifth", "eight": "eighth",
        "nine": "ninth", "twelve": "twelfth"}
_FRACTION = {2: ("half", "halves"), 3: ("third", "thirds"), 4: ("quarter", "quarters"),
             5: ("fifth", "fifths"), 6: ("sixth", "sixths"), 7: ("seventh", "sevenths"),
             8: ("eighth", "eighths"), 9: ("ninth", "ninths")}
_CURRENCY = {"$": ("dollar", "dollars", "cent", "cents"), "€": ("euro", "euros", "cent", "cents"),
             "£": ("pound", "pounds", "penny", "pence")}
_SCALE_WORD = {"k": "thousand", "K": "thousand", "M": "million", "B": "billion", "bn": "billion"}
_UNITS = {"ms": ("millisecond", "milliseconds"), "s": ("second", "seconds"),
          "min": ("minute", "minutes"), "h": ("hour", "hours"), "hr": ("hour", "hours"),
          "hrs": ("hour", "hours"), "px": ("pixel", "pixels"), "Hz": ("hertz", "hertz"),
          "kHz": ("kilohertz", "kilohertz"), "MHz": ("megahertz", "megahertz"),
          "GHz": ("gigahertz", "gigahertz"), "mAh": ("milliamp hour", "milliamp hours"),
          "mm": ("millimeter", "millimeters"), "cm": ("centimeter", "centimeters"),
          "km": ("kilometer", "kilometers"), "kg": ("kilogram", "kilograms")}


def number_words(n: int) -> str:
    """42 is "forty two" (no hyphens, no "and": both engines read these cleanly)."""
    if n < 0:
        return "minus " + number_words(-n)
    if n < 20:
        return _ONES[n]
    if n < 100:
        return _TENS[n // 10] + ("" if n % 10 == 0 else " " + _ONES[n % 10])
    if n < 1000:
        return _ONES[n // 100] + " hundred" + ("" if n % 100 == 0 else " " + number_words(n % 100))
    for v, name in _SCALES:
        if n >= v:
            return number_words(n // v) + " " + name + ("" if n % v == 0 else " " + number_words(n % v))
    return str(n)


def digit_words(s: str) -> str:
    """"125" is "one two five" (digits after a point)."""
    return " ".join(_ONES[int(c)] for c in s)


def year_words(y: int) -> str:
    """2026 "twenty twenty six", 2005 "two thousand five", 1905 "nineteen oh five"."""
    if y < 1000 or y > 9999:
        return number_words(y)
    if 2000 <= y <= 2009 or y % 1000 == 0:
        return number_words(y)
    hi, lo = divmod(y, 100)
    if lo == 0:
        return number_words(hi) + " hundred"
    return number_words(hi) + " " + ("oh " + _ONES[lo] if lo < 10 else number_words(lo))


def ordinal_words(n: int) -> str:
    """18 "eighteenth", 21 "twenty first", 30 "thirtieth"."""
    words = number_words(n).split(" ")
    last = words[-1]
    if last in _ORD:
        last = _ORD[last]
    elif last.endswith("y"):
        last = last[:-1] + "ieth"
    else:
        last += "th"
    return " ".join(words[:-1] + [last])


def _int_words(s: str) -> str:
    """A whole number as written ("1,299", "07"): a leading zero is said digit by digit."""
    s = s.replace(",", "")
    return digit_words(s) if len(s) > 1 and s[0] == "0" else number_words(int(s))


def _amount(whole: str, dec: str | None) -> str:
    return _int_words(whole) + (" point " + digit_words(dec) if dec else "")


def _date(month: int, day: int, year: str | None) -> str | None:
    if not (1 <= month <= 12 and 1 <= day <= 31):
        return None
    out = f"{_MONTHS[month - 1]} {ordinal_words(day)}"
    return out + (f", {year_words(int(year))}" if year else "")


# -- the rules, in order ----------------------------------------------------------------------
_ISO_DATE = re.compile(r"(?<![\w/.-])(\d{4})-(\d{2})-(\d{2})(?![\w/-]|[.,]\d)", _A)
_US_DATE = re.compile(r"(?<![\w/.-])(\d{1,2})/(\d{1,2})/(\d{4}|\d{2})(?![\w/]|[.,]\d)", _A)
_MONTH_ABBR = re.compile(r"\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?(?= \d{1,2}\b)", _A)
_MONTH_FULL = {m[:3]: m for m in _MONTHS}
_SLASH_PAIR = re.compile(r"(?<![\w/.-])(\d{1,2})/(\d{1,2})(?![\w/]|[.,]\d)", _A)
_NEGATIVE = re.compile(r"(?<![^\s(])-(?=\d)", _A)
_ABOUT = re.compile(r"(?<![^\s(])~(?=\d)", _A)
_RANGE = re.compile(r"(?<![\w.,/:-])(\d{1,3})-(\d{1,3})(?![\w/:-]|[.,]\d)", _A)
_MONEY = re.compile(r"(?<![\w$€£])([$€£])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?!\d)"
                    r"(?:(k|K|M|B|bn)(?![\w])| (thousand|million|billion|trillion)\b)?", _A)
_TIME = re.compile(r"(?<![\w:.,])([01]?\d|2[0-3]):([0-5]\d)(?![\d:]|[.,]\d)"
                   r"(?: ?([AaPp])\.?[Mm](?![A-Za-z]))?", _A)
_HOUR_AMPM = re.compile(r"(?<![\w:.,])(1[0-2]|0?[1-9]) ?([AaPp])\.?[Mm](?![A-Za-z])", _A)
_VERSION = re.compile(r"(?<![\w.])([vV]?)(\d+(?:\.\d+){2,})(?![\w]|\.\d)", _A)
_V_DECIMAL = re.compile(r"(?<![\w.])[vV](\d+)\.(\d+)(?![\w]|\.\d)", _A)
_SPEED = re.compile(r"(?<![\w.,])(\d+)(?:\.(\d+))?[x×](?!\w)", _A)
_PERCENT = re.compile(r"(?<![\w.,])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))? ?%", _A)
_UNIT = re.compile(r"(?<![\w.,])(\d+)(?:\.(\d+))?(" + "|".join(sorted(_UNITS, key=len, reverse=True))
                   + r")(?![\w])", _A)
_COMMA_NUMBER = re.compile(r"(?<![\w.,])(\d{1,3}(?:,\d{3})+)(?:\.(\d+))?(?![\w%]|[.,]\d)", _A)
_DECIMAL = re.compile(r"(?<![\w.,])(\d+)\.(\d+)(?![\w%]|[.,]\d)", _A)
# Present-tense "read" said "reed" (the owner, 2026-12-05: [the owner's words, omitted]
# ). Only clear patterns: after to, please, let me / let's, a modal or
# do/does/did (with "not" and a pronoun between: "can you read", "didn't read"), "I'll read";
# "read it out", "read aloud" unless a past or passive word comes just before ("was read
# aloud", "he read it out"); read-only and read-write. Anything else ("I read it", "Read the
# file") is left to the engine, so a past "read" stays "red". web/spoken.js has the same three.
_READ_SUBJ = r"(?:you|i|we|they|he|she|it|someone|anyone|everyone|somebody|anybody|everybody)"
_READ_PRE = re.compile(
    r"\b((?:to|please|let(?:['’]s|\s+(?:me|us|him|her|them))|[a-z]+['’]ll"
    r"|(?:will|would|can|could|should|shall|may|might|must|cannot|can['’]t|won['’]t"
    r"|wouldn['’]t|couldn['’]t|shouldn['’]t|do|does|did|don['’]t|doesn['’]t"
    r"|didn['’]t)(?:\s+not)?(?:\s+" + _READ_SUBJ + r")?)\s+)(read)(?![\w'’])", re.I | _A)
_READ_PAST_BEFORE = "".join(rf"(?<!\b{w} )" for w in (
    "was", "were", "been", "being", "has", "had", "have", "is", "are", "be", "he", "she", "it",
    "who", "just", "already")) + r"(?<!['’]ve )(?<!['’]d )"
_READ_ALOUD = re.compile(
    _READ_PAST_BEFORE + r"\b(read)(?=\s+(?:(?:it|them|this|that|these|those)\s+)?(?:aloud|out\s+loud)\b"
    r"|\s+(?:it|them|this|that|these|those)\s+out\b)", re.I | _A)
_READ_ONLY = re.compile(r"\b(read)(?=-(?:only|write)\b)", re.I | _A)


def _reed(word: str) -> str:
    """read -> reed, Read -> Reed, READ -> REED."""
    return "REED" if word.isupper() else word[0] + "eed"


# A whole word with its hyphens, never part of one (V3-results-2026-11-18.md is a file name: kept).
_TOKEN = re.compile(r"(?<![\w.@'-])[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*(?![\w@]|[.-]\w)", _A)
_MIXED = re.compile(r"[A-Za-z]\d|\d[A-Za-z]", _A)
_KEEP_PART = re.compile(r"\d+(?:st|nd|rd|th)|\d+0s|\d+", _A)  # 18th, 1990s, plain digits
# A hash said by its first characters (chunker.py _spoken_hex: "7b8e") is kept as it is.
_HEX_ID = re.compile(r"0x[0-9a-fA-F]+|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{4,}", _A)


def _iso_date(m: re.Match) -> str:
    return _date(int(m.group(2)), int(m.group(3)), m.group(1)) or m.group(0)


def _us_date(m: re.Match) -> str:
    return _date(int(m.group(1)), int(m.group(2)), m.group(3)) or m.group(0)


def _slash_pair(m: re.Match) -> str:
    """1/2 "one half", 3/4 "three quarters", 8/10 "eight out of ten", 11/18 "November
    eighteenth". Anything else (24/7, 50/50) is left: both engines read it as two numbers."""
    a, b = int(m.group(1)), int(m.group(2))
    if 0 < a < b <= 9:
        one, many = _FRACTION[b]
        return f"{number_words(a)} {one if a == 1 else many}"
    if b == 10 and 0 <= a <= 10:
        return f"{number_words(a)} out of ten"
    if 1 <= a <= 12 and 11 <= b <= 31:
        return _date(a, b, None) or m.group(0)
    return m.group(0)


def _range(m: re.Match) -> str:
    a, b = m.group(1), m.group(2)
    return f"{a} to {b}" if int(a) < int(b) else m.group(0)


def _money(m: re.Match) -> str:
    sym, whole, cents, short, long = m.groups()
    one, many, cent, cents_word = _CURRENCY[sym]
    scale = _SCALE_WORD.get(short or "") or long
    if scale:
        return f"{_amount(whole, cents)} {scale} {many}"
    n = int(whole.replace(",", ""))
    c = int(cents.ljust(2, "0")) if cents else 0
    parts = []
    if n or not c:
        parts.append(f"{_int_words(whole)} {one if n == 1 else many}")
    if c:
        parts.append(f"{number_words(c)} {cent if c == 1 else cents_word}")
    return " and ".join(parts)


def _ampm(x: str | None) -> str:
    """" A em" and " P M": the phone reads "AM" as the word "am", and the Mac reads "A M." at a
    sentence end as "uh M"; "A em" is "ay em" on both."""
    if not x:
        return ""
    return " A em" if x in "Aa" else " P M"


def _time(m: re.Match) -> str:
    """12:27 PM "twelve twenty seven P M", 9:05 "nine oh five", 3:00 PM "three P M"."""
    h, mins, ap = int(m.group(1)), int(m.group(2)), m.group(3)
    if mins == 0:
        said = number_words(h) + ("" if ap else (" o'clock" if h <= 12 else " hundred"))
    elif mins < 10:
        said = f"{number_words(h)} oh {_ONES[mins]}"
    else:
        said = f"{number_words(h)} {number_words(mins)}"
    return said + _ampm(ap)


def _hour_ampm(m: re.Match) -> str:
    return number_words(int(m.group(1))) + _ampm(m.group(2))


def _version(m: re.Match) -> str:
    """15.8.3 "fifteen point eight point three"; four parts or more (an address) use "dot"."""
    parts = m.group(2).split(".")
    joint = " dot " if len(parts) >= 4 else " point "
    said = joint.join(_int_words(p) for p in parts)
    return ("version " if m.group(1) else "") + said


def _v_decimal(m: re.Match) -> str:
    return f"version {_int_words(m.group(1))} point {_int_words(m.group(2))}"


def _speed(m: re.Match) -> str:
    return _amount(m.group(1), m.group(2)) + " times"


def _percent(m: re.Match) -> str:
    return _amount(m.group(1), m.group(2)) + " percent"


def _unit(m: re.Match) -> str:
    whole, dec, unit = m.groups()
    if unit == "s" and not dec and len(whole) >= 2 and whole.endswith("0"):
        return m.group(0)  # the 1990s, the 80s
    one, many = _UNITS[unit]
    return f"{_amount(whole, dec)} {one if whole == '1' and not dec else many}"


def _comma_number(m: re.Match) -> str:
    return _amount(m.group(1), m.group(2))


def _decimal(m: re.Match) -> str:
    return _amount(m.group(1), m.group(2))


def _letters(run: str) -> str:
    """ESP "E S P", nRF "N R F", x "X"; a word (Kokoro, Pixel, arm) is kept."""
    if (re.fullmatch(r"[A-Z]+", run) or len(run) <= 2
            or (len(run) <= 3 and not re.fullmatch(r"[a-z]+|[A-Z][a-z]+", run))):
        return " ".join(run.upper())
    return run


def _digits(run: str) -> str:
    if len(run) > 1 and run[0] == "0":
        return digit_words(run)
    if len(run) == 4:
        return year_words(int(run))  # RP2040 "twenty forty"
    return number_words(int(run)) if len(run) < 4 else digit_words(run)


def _token(m: re.Match) -> str:
    """Letters next to digits: ESP32-H2 "E S P thirty two H two", V3 "V three", nRF54L15
    "N R F fifty four L fifteen". 18th, the 1990s and claude-opus-5-5 are left as they are."""
    tok = m.group(0)
    if not _MIXED.search(tok) or _HEX_ID.fullmatch(tok):
        return tok
    out = []
    for part in tok.split("-"):
        if not _MIXED.search(part) or _KEEP_PART.fullmatch(part):
            out.append(part)
            continue
        out.extend(_digits(r) if r[0].isdigit() else _letters(r)
                   for r in re.findall(r"[A-Za-z]+|\d+", part, _A))
    return " ".join(out)


# -- the dictionary ---------------------------------------------------------------------------
PRONOUNCE_FILE = Path(os.environ.get("FLEETVOICE_PRONOUNCE",
                                     Path(__file__).resolve().parents[2] / "pronounce.txt"))


def parse_lexicon(text: str) -> list[tuple[str, str]]:
    """Lines "Word = spoken form"; "#" starts a comment (web/spoken.js parseLexicon too)."""
    return [(w, s) for w, s, _ in parse_lexicon_sections(text)]


def parse_lexicon_sections(text: str) -> list[tuple[str, str, bool]]:
    """(word, spoken form, the Mac's G2P needs it). A line "[old phone]" starts the entries the
    Mac's G2P already says right: they are only for the installed phone build's text (pages
    and older parsers skip the header line, having no "=")."""
    out = []
    mac = True
    for line in text.splitlines():
        line = line.split("#", 1)[0].strip()
        if line.startswith("[") and line.endswith("]"):
            mac = "old phone" not in line.lower()
            continue
        if "=" not in line:
            continue
        word, say = (p.strip() for p in line.split("=", 1))
        if word and say and word != say:
            out.append((word, say, mac))
    return out


def _variants(word: str) -> list[str]:
    """How a word may be written: all caps (OS, ID) only as is; any other also all lowercase and
    with a capital first letter (github, Tmux at a sentence start)."""
    if re.fullmatch(r"[^a-z]+", word, _A):
        return [word]
    return list(dict.fromkeys([word, word.lower(), word[0].upper() + word[1:]]))


_lex: dict[str, str] = {}
_lex_re: re.Pattern | None = None
# The Mac's G2P: variant -> the entry's word, the entry's spoken form, and its phonemes once
# known (set_g2p_phonemes); until then the spoken form is said, as in the text.
_g2p_lex: dict[str, str] = {}
_g2p_say: dict[str, str] = {}
_g2p_ipa: dict[str, str] = {}
_g2p_re: re.Pattern | None = None


def _word_re(words) -> re.Pattern | None:
    alts = "|".join(re.escape(v) for v in sorted(words, key=len, reverse=True))
    return re.compile(r"(?<![\w.@\[])(?:" + alts + r")(?![\w@\]]|\.\w)", _A) if alts else None


def set_lexicon(text: str) -> None:
    global _file_lex, _g2p_lex, _g2p_say
    lex: dict[str, str] = {}
    g2p: dict[str, str] = {}
    say: dict[str, str] = {}
    for word, spoken, mac in parse_lexicon_sections(text):
        for v in _variants(word):
            lex.setdefault(v, spoken)
            if mac:
                g2p.setdefault(v, word)
        if mac:
            say.setdefault(word, spoken)
    _file_lex, _g2p_lex, _g2p_say = lex, g2p, say
    _rebuild(_name_map(_name_list))  # a name's parts may be file entries (tideos-greenmac)


def _rebuild(names: dict[str, str]) -> None:
    """Both outputs' matchers: the file's entries first, then the known names (set_names)."""
    global _names, _lex, _lex_re, _g2p_re
    lex = dict(_file_lex)
    for v, said in names.items():
        lex.setdefault(v, said)
    _names, _lex = names, lex
    alts = "|".join(re.escape(v) for v in sorted(lex, key=len, reverse=True))
    _lex_re = re.compile(r"(?<![\w.@])(?:" + alts + r")(?![\w@]|\.\w)", _A) if lex else None
    _g2p_re = _word_re(set(_g2p_lex) | set(names))


# -- session and machine names ----------------------------------------------------------------
# The owner, 2026-11-22: [the owner's words, omitted]
# Every name the bridge knows (sessions
# on every Mac, machines; sessions.roster calls set_names) is said as its words: split on - _ and
# spaces, on camelCase, and before a known last word (greenmac "green Mac", FitBot "Health
# Bot"); a short all-capitals word is spelled (CNC "C N C"). Only known names, so ordinary words
# (robot, photos, stomach) are never split. A dictionary entry for a name, or for one of its
# parts, wins (graymac is "gray mac": the owner's own answer). "os" is split off only as written "OS".
_SUFFIXES = ("mac", "bot", "dev")
_NAME = re.compile(r"[A-Za-z]+(?:[-_ ]+[A-Za-z]+)*", _A)
_name_list: tuple[str, ...] = ()
_names: dict[str, str] = {}  # variant of a known name -> how it is said
_file_lex: dict[str, str] = {}


def _file_say(word: str) -> str | None:
    return _file_lex.get(word) or _file_lex.get(word.lower())


def _camel(part: str) -> list[str]:
    """FitBot ["Fit", "Bot"], OKRbot ["OKR", "bot"], XMLParser ["XML", "Parser"]."""
    runs = re.findall(r"[A-Z]+|[a-z]+", part, _A)
    out: list[str] = []
    i = 0
    while i < len(runs):
        r, nxt = runs[i], runs[i + 1] if i + 1 < len(runs) else ""
        if r.isupper() and nxt.islower():
            if len(r) == 1:
                out.append(r + nxt)
            elif nxt in _SUFFIXES:
                out += [r, nxt]
            else:
                out += [r[:-1], r[-1] + nxt]
            i += 2
        else:
            out.append(r)
            i += 1
    return out


def _word_said(w: str) -> str:
    said = _file_say(w)
    if said:
        return said
    if w.isupper() and len(w) > 1:
        if w.lower() in _SUFFIXES:
            return w.lower()
        if len(w) <= 4:
            return " ".join(w)  # CNC "C N C", OKR "O K R"
        w = w.capitalize()  # OTTERS "OTTERS"
    for suf in _SUFFIXES:
        if w.lower().endswith(suf) and len(w) - len(suf) >= 3:
            return f"{w[:-len(suf)]} {'Mac' if suf == 'mac' else w[-len(suf):]}"
    return w


def name_spoken(name: str) -> str:
    """How a session or machine name is said (the section above). A name with digits or other
    characters is left to the rules above it."""
    name = name.strip()
    if not _NAME.fullmatch(name):
        return name
    return " ".join(_file_say(part) or " ".join(_word_said(w) for w in _camel(part))
                    for part in re.split(r"[-_ ]+", name))


def _name_map(names) -> dict[str, str]:
    out: dict[str, str] = {}
    for n in names:
        said = name_spoken(n)
        if said != n:
            for v in (n, n.lower(), n.upper(), n[0].upper() + n[1:]):
                out.setdefault(v, said)
    return out


def set_names(names) -> None:
    """The session and machine names the bridge knows now; cheap when nothing changed."""
    global _name_list
    keep = tuple(sorted({n.strip() for n in names if isinstance(n, str) and len(n.strip()) >= 3}))
    if keep != _name_list:
        _name_list = keep
        _rebuild(_name_map(keep))


def lexicon_text() -> str:
    """The dictionary as the page gets it (/api/pronounce): the file, then the known names."""
    lines = [f"{v} = {said}" for v, said in _names.items() if v not in _file_lex]
    if not lines:
        return LEXICON_TEXT
    return (LEXICON_TEXT.rstrip("\n") + "\n\n# Session and machine names the bridge knows now "
            "(spoken.py set_names)\n" + "\n".join(lines) + "\n")


def g2p_entries() -> dict[str, str]:
    """The entries the Mac's G2P needs: word -> spoken form (phonemes.py asks misaki for the
    phonemes of each spoken form once, then set_g2p_phonemes)."""
    return dict(_g2p_say)


def set_g2p_phonemes(ipa: dict[str, str]) -> None:
    """word -> phonemes of its spoken form: from now on said through misaki's own override."""
    global _g2p_ipa
    _g2p_ipa = {w: p for w, p in ipa.items() if p and "/" not in p and "]" not in p and ")" not in p}


def _g2p_word(m: re.Match) -> str:
    word = _g2p_lex.get(m.group(0))
    if word is None:
        return _names.get(m.group(0), m.group(0))  # a known name: its words, as in the text
    ipa = _g2p_ipa.get(word)
    return f"[{m.group(0)}](/{ipa}/)" if ipa else _g2p_say[word]


def load_lexicon(path: Path = PRONOUNCE_FILE) -> str:
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        text = ""
    set_lexicon(text)
    return text


LEXICON_TEXT = load_lexicon()  # read once: a new word is heard after the next bridge restart


def _say_word(m: re.Match) -> str:
    return _lex.get(m.group(0), m.group(0))


# (pattern, what it says, the Mac's G2P needs it too). The third field is True when misaki reads
# the raw form wrongly as well, checked 2026-11-18 on the Mac's own G2P (phoneme strings, no
# audio): 15.8.3 lost "point", 9:05 was "nine zero five", 7am "seven am", 1.25x "ex",
# ~200 "tilde", 5-10 "fiveten", 100ms "M S", 1/2 "one two", Nov "nahv", 2026-11-18 garbled,
# "The offset is -5." lost the number, "$20, 50%" was "fifty dollars percent", $1.5M "one
# dollar and five cents M". False: the Mac's G2P already says it (50%, 12.5%, 1,299, 3.14,
# 0.95, ESP32-H2, V3, nRF54L15, RP2040, M1), so the rule is there only for the phone's own
# simpler step: the installed build, and what it speaks without phonemes (spell_for_speech).
_RULES = (
    (_READ_PRE, lambda m: m.group(1) + _reed(m.group(2)), True),
    (_READ_ALOUD, lambda m: _reed(m.group(1)), True),
    (_READ_ONLY, lambda m: _reed(m.group(1)), True),
    (_ISO_DATE, _iso_date, True), (_US_DATE, _us_date, True),
    (_MONTH_ABBR, lambda m: _MONTH_FULL[m.group(1)[:3]], True),
    (_SLASH_PAIR, _slash_pair, True), (_NEGATIVE, lambda m: "minus ", True),
    (_ABOUT, lambda m: "about ", True),
    (_RANGE, _range, True), (_MONEY, _money, True), (_TIME, _time, True),
    (_HOUR_AMPM, _hour_ampm, True),
    (_VERSION, _version, True), (_V_DECIMAL, _v_decimal, True), (_SPEED, _speed, True),
    (_PERCENT, _percent, False),
    (_UNIT, _unit, True), (_COMMA_NUMBER, _comma_number, False), (_DECIMAL, _decimal, False),
    (_TOKEN, _token, False),
)


def spell_for_speech(text: str) -> str:
    """Dates, times, money, percentages, versions, speeds, letter-digit names and dictionary
    names said in words (the module docstring). Running it twice changes nothing more.

    This full set is the `text` of a sentence event: what the installed phone build
    (2611181450, no phonemes) and the phone's own word-to-sound step read. Once the phone build
    that speaks phonemes is the installed one AND replays carry phonemes too, the rules marked
    False in _RULES and the dictionary's [old phone] entries can go (spell_for_g2p is the rest).

    A copy block's fence lines in a raw line (an agent's opening) are not said; its words are
    (copyblock.py unfence_copy)."""
    s = unfence_copy(text)
    for rx, fn, _mac in _RULES:
        s = rx.sub(fn, s)
    if _lex_re is not None:
        s = _lex_re.sub(_say_word, s)
    return s


def spell_for_g2p(text: str) -> str:
    """What goes into the Mac's word-to-sound step (misaki, voice-service/g2p_worker.py) for the
    phonemes the phone speaks: only the rules misaki needs (True in _RULES), then the
    dictionary entries misaki says wrongly, as misaki's own override "[Genki](/ɡˈɛŋki/)"."""
    s = text
    for rx, fn, mac in _RULES:
        if mac:
            s = rx.sub(fn, s)
    if _g2p_re is not None:
        s = _g2p_re.sub(_g2p_word, s)
    return s
