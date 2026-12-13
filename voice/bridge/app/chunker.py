"""Streaming sentence chunker.

Feed raw text deltas; get back complete sentences ready to speak.

Rules (PLAN.md Contract B):
- A sentence ends at `.`, `!` or `?` (plus any closing quotes/brackets) that is
  followed by whitespace, or at a newline.
- If the pending text reaches LONG_CLAUSE chars with no sentence end, flush at
  the last clause break (`,` `;` `:` or a dash) so speech can start.
- `flush()` returns whatever is left (call at turn end or block end).

Extras for speech: common abbreviations ("e.g.", "Dr.", "vs.") do not split and
light markdown markers are stripped. Nothing is left out silently (the owner, 2026-11-12:
"it leaves out valuable information"): every list item is read, a table is said in one line
(TABLE_LINE, the owner 2026-12-05: [the owner's words, omitted]),
and what is unpleasant aloud is said short: a fenced code block becomes "A python code
block, 12 lines, is in the message." (a block tagged `copy` is read like any text, copyblock.py), a URL "link to example.com", a path its last part,
a long hex id its first four characters. What is only noise when heard (2026-11-18) gets a
short stand-in: a command in inline code, a git remote, a UUID, a run of 7+ digits. Last, what
the speech engines cannot read (versions, times, money, letter-digit names, dictionary names) is
spelled out (spoken.py).
"""

from __future__ import annotations

import logging
import re
from urllib.parse import urlsplit

from .copyblock import is_copy_fence
from .spoken import spell_for_speech

log = logging.getLogger("bridge.chunker")

# What is said in place of a markdown table, once per table; the table is still shown (the owner,
# 2026-12-05: [the owner's words, omitted]). The page's
# replay (web/replay.js TABLE_LINE) says the same.
TABLE_LINE = "There is a table in the chat."

class Spoken(str):
    """A sentence as spoken (spelled for the phone's own word-to-sound step), carrying `plain`:
    the same piece before spelling, what the Mac's word-to-sound step reads (phonemes.py).
    Compares and serializes as the plain string it is."""

    plain: str

    def __new__(cls, spoken: str, plain: str) -> "Spoken":
        s = super().__new__(cls, spoken)
        s.plain = plain
        return s

LONG_CLAUSE = 220
HARD_LIMIT = 400  # split at a space if no clause break by this length

_ABBREVIATIONS = {
    "e.g", "i.e", "etc", "vs", "mr", "mrs", "ms", "dr", "st", "jr", "sr",
    "prof", "inc", "ltd", "co", "approx", "no", "fig", "cf", "al", "u.s",
    "a.m", "p.m",
}

_CLOSERS = "\"')]}”’"
_END_RE = re.compile(r"[.!?]+[" + re.escape(_CLOSERS) + r"]*(?=\s)")
_CLAUSE_RE = re.compile(r"[,;:](?=\s)|\s[-–]\s")


def _is_abbreviation(text: str, dot_index: int) -> bool:
    """True if the '.' at dot_index ends a known abbreviation or an initial."""
    if text[dot_index] != ".":
        return False
    start = dot_index
    while start > 0 and (text[start - 1].isalpha() or text[start - 1] == "."):
        start -= 1
    word = text[start:dot_index].lower()
    if not word:
        return False
    if word in _ABBREVIATIONS:
        return True
    # Single capital initial like "J. Smith"
    if len(word) == 1 and text[start].isupper():
        return True
    return False


_MD_INLINE = re.compile(r"(\*\*|__|`|~~)")
_MD_PREFIX = re.compile(r"^\s*(#{1,6}\s+|[-*+]\s+|>\s+|\d+[.)]\s+(?=\S))")
_MD_LINK = re.compile(r"\[([^\]]+)\]\([^)]+\)")


# What is noise when heard (the owner, 2026-11-18: a reply's Asana link was read digit by digit,
# "it should not try to speak long numbers/links/terminal commands"). One rule set, kept the
# same as web/speechnoise.js (replay, read from here, a run): a URL says "link to <site>", a
# command in inline code "a command", a git remote "a git address", a path its file name (or
# "a file path" when that is noise too), a UUID "an id", a hex id its first four characters,
# a run of 7 or more digits "a long number". Repeats in a row are said once. The shown text
# never changes; only what is spoken.
_URL = re.compile(r"(?:https?://|www\.)[^\s<>()\[\]]*[^\s<>()\[\].,;:!?'\"]"
                  r"|(?<![\w@./-])(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|ai|co|gov|edu|xyz|us|uk)"
                  r"/[^\s<>()\[\]]*[^\s<>()\[\].,;:!?'\"]", re.I)
_GIT_REMOTE = re.compile(r"(?<![\w.-])[\w.-]+@[\w-]+(?:\.[\w-]+)+:[\w./~-]+")
_UUID = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.I)
# A dotted build number (261118.1023) is a long number too, not "two hundred sixty one thousand...".
_LONG_NUMBER = re.compile(r"(?<![\w$€£¥+.,/])(?:\d{7,}|\d{5,}\.\d{3,})(?![\w%]|[.,]\d)")
_INLINE_CODE = re.compile(r"`([^`\n]+)`")
_COMMANDS = {
    "git", "ssh", "scp", "rsync", "cd", "ls", "cat", "rm", "mv", "cp", "mkdir", "touch", "ln",
    "npm", "npx", "node", "yarn", "pnpm", "pip", "pip3", "python", "python3", "pytest", "uv",
    "brew", "curl", "wget", "sudo", "chmod", "chown", "grep", "rg", "find", "sed", "awk",
    "launchctl", "tail", "head", "open", "kill", "pkill", "ps", "docker", "make", "swift",
    "xcodebuild", "xcrun", "defaults", "echo", "export", "source", "bash", "sh", "zsh",
    "tailscale", "gh", "cargo", "go", "osascript", "security", "plutil", "codesign", "claude",
}
STAND_INS = ("a link", "a long number", "an id", "a command", "a file path", "a git address", "an image")
_STAND_IN_ONLY = re.compile(r"(?:link to [\w.-]+|" + "|".join(STAND_INS) + r")[.,;:!?]?", re.I)
_PATH = re.compile(
    r"(?<![\w/.:~-])(?:(?:~|\.{1,2})?/[\w.@+-]+(?:/[\w.@+-]+)*/?"      # /a/b, ~/a, ./a
    r"|[\w.@+-]+(?:/[\w.@+-]+){2,}/?"                                   # a/b/c
    r"|[\w@+-]+/[\w@+-]+\.[A-Za-z]\w{0,7})"                              # a/b.py
    r"(?![\w/])"
)
# Images in a reply show as thumbnails (images.py): a markdown image is not read, and an image
# file's name or path is said "an image" (it used to vanish, leaving "Edit and please").
_MD_IMAGE = re.compile(r"!\[[^\]\n]*\]\([^)\n]*\)")
_IMAGE_FILE = re.compile(r"`[^`\n]*\.(?:png|jpe?g|gif|webp|heic|heif|bmp|tiff?)`"
                         r"|(?<![\w/.~-])[~./\w@%+-]*[\w-]\.(?:png|jpe?g|gif|webp|heic|heif|bmp|tiff?)\b", re.I)
_HEX = re.compile(r"\b(?:0x[0-9a-fA-F]{7,}|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,})\b")


def site_name(host: str) -> str:
    """The site a host belongs to: "app.asana.com" is "asana.com", "news.bbc.co.uk" is
    "bbc.co.uk" (web/speechnoise.js siteName says the same)."""
    parts = [p for p in host.lower().rstrip(".").split(".") if p]
    if len(parts) <= 2:
        return ".".join(parts)
    keep = 3 if len(parts[-1]) == 2 and len(parts[-2]) <= 3 else 2
    return ".".join(parts[-keep:])


def _spoken_url(m: re.Match) -> str:
    """ "link to asana.com": the site only, never the path (web/links.js spokenLink)."""
    raw = m.group(0)
    try:
        host = urlsplit(raw if "://" in raw else "http://" + raw).hostname or ""
    except ValueError:
        host = ""
    host = site_name(host)
    return f"link to {host}" if host else "a link"


def _spoken_path(m: re.Match) -> str:
    """A path says its file name ("~/garden/plans/spring.md" is "spring.md"), or "a file path"
    when the name is noise too (a long number, an id, a jumble). Two or three plain words or
    numbers with slashes are not a path (2026-11-18, "bluemac/redmac/greenmac" was said
    "greenmac", "11/18/2026" "2026"): a word list says each word, a date is left for
    spoken.py. A path starts with / ~ or ., or has a dot or _ in a part, or 4+ parts."""
    raw = m.group(0)
    bare = raw.rstrip(".")  # a sentence's full stop is not part of a word list
    parts = bare.split("/")
    if (raw[0] not in "/~." and not bare.endswith("/") and len(parts) <= 3
            and all(re.fullmatch(r"[A-Za-z0-9@+-]+", p) for p in parts)):
        return raw if all(p.isdigit() for p in parts) else ", ".join(parts) + raw[len(bare):]
    name = raw.rstrip("/").rsplit("/", 1)[-1]
    if (not re.fullmatch(r"\w[\w.+-]{0,39}", name) or re.search(r"\d{5,}", name)
            or _HEX.search(name) or _UUID.search(name)):
        return "a file path"
    return name


def _spoken_hex(m: re.Match) -> str:
    """A long hex id or hash says its first four characters, as people say a commit."""
    h = m.group(0)
    return h[:6] if h.lower().startswith("0x") else h[:4]


def is_command(code: str) -> bool:
    """Inline code that is a terminal command (`ssh -T git@github.com`, `npm test`,
    `./run.sh --now`): said "a command". A word or a name (`main`, `lockCueMode`) is not."""
    c = code.strip()
    words = c.split()
    if len(words) < 2:
        return False
    first = words[0].lstrip("$").strip() or (words[1] if len(words) > 1 else "")
    if c.startswith("$ ") or first in _COMMANDS or re.search(r"\.(?:sh|py|js|mjs|rb)$", first):
        return True
    # A bare ">" (`count > 0`, `a -> b`) or a slash in the first word (a path with a space, `TideOS
    # Sim.app`) is not a command (2026-11-18 audit).
    return any(re.match(r"--?[A-Za-z]", w) for w in words[1:]) or bool(re.search(r"\||&&|~/", c))


def _spoken_code(m: re.Match) -> str:
    return "a command" if is_command(m.group(1)) else m.group(0)


# The same link said twice in a row is said once; nothing else merges, never across "and" (the
# audit: "Use `a > b` and `c > d`" lost its "and").
_REPEAT = re.compile(r"\b(link to [\w.-]+)(?:[\s,;]+\1\b)+", re.I)


def _strip_noise(s: str) -> str:
    """URLs, git remotes, paths, ids and long numbers said short (see _URL above). Applies to
    a piece that is only the URL too: a link on a line of its own was read whole, digit by
    digit (2026-11-18)."""
    s = _URL.sub(_spoken_url, s)
    s = _GIT_REMOTE.sub("a git address", s)
    s = _IMAGE_FILE.sub("an image", s)
    s = _PATH.sub(_spoken_path, s)
    s = _UUID.sub("an id", s)
    s = _HEX.sub(_spoken_hex, s)
    s = _LONG_NUMBER.sub("a long number", s)
    s = _REPEAT.sub(r"\1", s)
    return re.sub(r"\s+([.,;:!?])", r"\1", s)


def shown_field(s) -> dict:
    """{"shown": written form} for a sentence event when the spoken form differs from it (a chunker
    Spoken: "11:13 AM" said "eleven thirteen A em"), else {}. The receipts keep it so the pile's
    bubble shows what was written (pilesum.py row_text)."""
    plain = getattr(s, "plain", None)
    return {"shown": str(plain)} if plain and str(plain) != str(s) else {}


def stand_in_only(s: str) -> bool:
    """A spoken piece that is nothing but a stand-in ("link to asana.com.", "a long number")."""
    return bool(_STAND_IN_ONLY.fullmatch(s.strip()))


def clean_for_speech(s: str) -> str:
    """What is spoken for a piece of reply text: markdown and noise said short (clean_noise),
    then numbers, times, versions and names spelled out (spoken.py)."""
    return spell_for_speech(clean_noise(s))


def spoken_piece(s: str) -> Spoken:
    """clean_for_speech, keeping the unspelled form for the Mac's word-to-sound step."""
    plain = clean_noise(s)
    return Spoken(spell_for_speech(plain), plain)


def clean_noise(s: str) -> str:
    s = _MD_IMAGE.sub("", s)
    s = _INLINE_CODE.sub(_spoken_code, s)
    s = _MD_LINK.sub(r"\1", s)
    s = _strip_noise(s)
    s = _MD_PREFIX.sub("", s)
    s = _MD_INLINE.sub("", s)
    s = re.sub(r"(?<!\w)\*(?!\s)|(?<!\s)\*(?!\w)", "", s)  # single-* emphasis
    s = re.sub(r"\s+", " ", s)
    return s.strip()


_LIST_ITEM = re.compile(r"^([-*+]|\d+[.)])\s")
_LIST_PREFIX = re.compile(r"^([-*+]|\d+[.)]?)$")
_TABLE_SEP = re.compile(r"\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*")
_CODE_LANG = re.compile(r"[A-Za-z][\w+#-]{0,15}")


def _cells(row: str) -> list[str]:
    r = row.strip()
    if r.startswith("|"):
        r = r[1:]
    if r.endswith("|"):
        r = r[:-1]
    return [c.strip() for c in r.split("|")]


def table_rows(rows: list[str]) -> list[str]:
    """A markdown table as spoken rows: with a header, each row pairs it with its cells
    ("Plant: Tomato, Water: Daily."); a header with no rows says its cells. Every cell is read."""
    rows = [r for r in rows if r.strip()]
    header: list[str] = []
    if len(rows) >= 2 and _TABLE_SEP.fullmatch(rows[1]) and not _TABLE_SEP.fullmatch(rows[0]):
        header, rows = _cells(rows[0]), rows[2:]
        if not rows:
            return [", ".join(h for h in header if h) + "."] if any(header) else []
    out = []
    for r in rows:
        if _TABLE_SEP.fullmatch(r):
            continue
        parts = []
        for i, c in enumerate(_cells(r)):
            if not c:
                continue
            h = header[i] if i < len(header) else ""
            parts.append(f"{h}: {c}" if h else c)
        if parts:
            out.append(", ".join(parts) + ".")
    return out


def code_marker(lang: str, lines: int) -> str:
    """What is said for a fenced code block: its language and size, never its text."""
    kind = f"{lang} code block" if lang else "code block"
    article = "An" if kind[0].lower() in "aeiou" else "A"
    if lines <= 0:
        return f"{article} {kind} is in the message."
    return f"{article} {kind}, {lines} line{'s' if lines != 1 else ''}, is in the message."


def _line_kind(line: str) -> str | None:
    """table | item | text, or None while the line start is still ambiguous."""
    t = line.lstrip()
    if not t:
        return None
    if t[0] == "|":
        return "table"
    if t[0] in "-*+" or t[0].isdigit():
        if _LIST_ITEM.match(t):
            return "item"
        if _LIST_PREFIX.match(t):
            return None
    return "text"


class SentenceChunker:
    def __init__(self, long_clause: int = LONG_CLAUSE, hard_limit: int = HARD_LIMIT):
        self.long_clause = long_clause
        self.hard_limit = hard_limit
        self._buf = ""
        self._line = ""  # current partial line (for code fence detection)
        self._in_fence = False
        self._in_copy = False  # inside a fenced block tagged `copy`: its words are read (copyblock.py)
        self._kind: str | None = None  # kind of the current line once known
        self._rows: list[str] = []  # lines of the table being read
        self._code_lang = ""  # language of the open code block
        self._code_lines = 0  # lines in the open code block
        self._last = ""  # the last piece said (a stand-in said again right after is skipped)

    # -- public -------------------------------------------------------------
    def feed(self, delta: str) -> list[str]:
        out: list[str] = []
        for ch in delta:
            if ch == "\n":
                line = self._line
                self._line = ""
                kind, self._kind = self._kind, None
                if not self._in_fence and not line.strip().startswith("```"):
                    if kind is None and line.strip():
                        kind = "text"  # a lone "-" or "12"
                        out.extend(self._enter_line(kind))
                        self._buf += line
                    elif kind == "table":
                        self._rows.append(line)
                    elif not line.strip():
                        out.extend(self._end_table())
                if line.strip().startswith("```") and (self._in_copy or (not self._in_fence and is_copy_fence(line))):
                    # A copy block (text to hear and copy, the owner 2026-12-09): its fences are not
                    # read, its lines are read as they come like any other line, each once.
                    self._drop_tail(line)
                    out.extend(self._emit_all())
                    self._in_copy = not self._in_copy
                    continue
                if line.strip().startswith("```"):
                    # Fence toggles. The fence line is not read; the block is said as a marker.
                    if not self._in_fence:
                        # Remove the fence text already buffered on this line.
                        self._buf = self._buf[: len(self._buf) - len(line)]
                        out.extend(self._emit_all())
                        m = _CODE_LANG.match(line.strip()[3:].strip())
                        self._code_lang, self._code_lines = (m.group(0) if m else ""), 0
                    else:
                        out.append(code_marker(self._code_lang, self._code_lines))
                    self._in_fence = not self._in_fence
                    continue
                if self._in_fence:
                    self._code_lines += 1
                    continue
                # Newline ends a sentence.
                out.extend(self._emit_all())
                continue
            self._line += ch
            if self._in_fence:
                continue
            if self._kind is None:
                self._kind = _line_kind(self._line)
                if self._kind is None:
                    continue  # still ambiguous ("-", "12"): hold the characters
                out.extend(self._enter_line(self._kind))
                if self._kind == "table":
                    continue
                self._buf += self._line
                out.extend(self._scan())
                continue
            if self._kind == "table":
                continue
            self._buf += ch
            if ch.isspace():
                out.extend(self._scan())
        if not self._in_fence and len(self._buf) >= self.long_clause:
            out.extend(self._long_flush())
        return out

    def flush(self) -> list[str]:
        out: list[str] = []
        if self._in_fence:
            # The text ended inside a code block: still say it was there.
            out.append(code_marker(self._code_lang, self._code_lines + bool(self._line.strip())))
        elif not self._line.strip().startswith("```"):
            if self._kind == "table" and self._line.strip():
                self._rows.append(self._line)
            out.extend(self._emit_all())
            out.extend(self._end_table())
        self._kind = None
        self._rows = []
        self._buf = ""
        self._line = ""
        self._in_fence = False
        self._in_copy = False
        return out

    # -- internals ----------------------------------------------------------
    def _drop_tail(self, line: str) -> None:
        """A fence line's characters went into the buffer as it came: take them out again."""
        t, b = line.strip(), self._buf.rstrip()
        if t and b.endswith(t):
            self._buf = b[: len(b) - len(t)]

    def _end_table(self) -> list[str]:
        """A table ended: one line says it is there (TABLE_LINE), its rows are not read."""
        rows, self._rows = self._rows, []
        if not table_rows(rows):
            return []
        log.info("table-said-as-line rows=%d", sum(1 for r in rows if r.strip()))
        return self._emit(TABLE_LINE)

    def _enter_line(self, kind: str) -> list[str]:
        """A new line of `kind` has started: a line that is not a table row ends a table.
        Every list item is read (the owner, 2026-11-12), so lists need no bookkeeping."""
        return self._end_table() if kind != "table" else []

    def _emit(self, piece: str) -> list[str]:
        s = spoken_piece(piece)
        if not s or not re.search(r"\w", s):
            return []
        # Three links on lines of their own say "link to asana.com" once, not three times.
        if stand_in_only(s) and s.rstrip(".,;:!?").lower() == self._last.rstrip(".,;:!?").lower():
            return []
        self._last = s
        return [s]

    def _emit_all(self) -> list[str]:
        piece, self._buf = self._buf, ""
        return self._emit(piece)

    def _scan(self) -> list[str]:
        """Emit every complete sentence currently in the buffer."""
        out: list[str] = []
        search_from = 0
        while True:
            m = _END_RE.search(self._buf, search_from)
            if not m:
                break
            # Index of the last terminal punctuation char in the match.
            punct_end = m.start() + len(m.group(0).rstrip(_CLOSERS)) - 1
            if _is_abbreviation(self._buf, punct_end) or re.fullmatch(r"\s*\d+\.", self._buf[:punct_end + 1]):
                search_from = m.end()
                continue
            out.extend(self._emit(self._buf[: m.end()]))
            self._buf = self._buf[m.end():]
            search_from = 0
        return out

    def _long_flush(self) -> list[str]:
        out: list[str] = []
        while len(self._buf) >= self.long_clause:
            # Prefer the last clause break before long_clause, else the first after.
            breaks = [m.start() + 1 for m in _CLAUSE_RE.finditer(self._buf) if m.start() >= 40]
            before = [b for b in breaks if b <= self.long_clause]
            cut = before[-1] if before else (breaks[0] if breaks else -1)
            if cut > self.hard_limit:
                cut = -1
            if cut <= 0 and len(self._buf) >= self.hard_limit:
                cut = self._buf.rfind(" ", 0, self.hard_limit)
            if cut <= 0:
                break
            out.extend(self._emit(self._buf[:cut]))
            self._buf = self._buf[cut:]
        return out
