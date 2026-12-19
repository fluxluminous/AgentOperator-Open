"""paneprompt: what a Claude Code tmux pane is asking, as data the app can show and answer.

Pure (stdlib only, no I/O), next to panesend.py and loaded the same way by the voice bridge.
`read(screen)` takes a captured pane (`tmux capture-pane -p -e`) and returns a plain view:
the box state (panesend.prompt_state), the question and its options when a selection menu
is up, the typed-but-unsent text when the box holds some, and always the last plain lines.

How a menu is found (no wording is special-cased):
- Claude Code's selection UI marks exactly one row with "❯". A prompt echoed in the
  conversation also starts with "❯", but it is drawn on a background colour, so it is skipped.
- Numbered menus ("❯ 1. Yes / 2. No"): rows are collected up and down from the marked row
  while the numbers run in sequence in the same column. Lines indented to the label column
  belong to the row above (a wrapped label, or a description). So a numbered plan or a file
  shown above the question is never taken for options.
- Unnumbered menus: the neighbouring rows whose
  label starts in the same column.
- Anything else: no options; the caller shows the last lines.

Limits: a menu longer than the pane (scrolled) lists only the rows on screen; an option
that opens a text field ("Type something") is listed like any other; a prompt drawn with
another marker than "❯" falls back to plain lines.

Side panels (2026-11-29): Claude Code can draw its own panel (the /diff file view) to the
right of the conversation, in the same pane, behind a "│" column. tmux captures the pane
as one screen, so every row carried the panel's text after the dialog's ("Do you want to
proceed? │ 5", "❯ 1. Yes │ 6 > Index stale? ..."). A "│" that sits in one column on many
rows is that divider: every row is cut there, and the dialog is read from the left part.
Box borders and quote bars ("│ q '...'") are stripped from labels and lines. A label that
still holds box characters is not trusted: it is shown as plain Yes / No by its number.
Since 2026-12-04 the panel has no divider: it is drawn on a background colour from a fixed
cell, found from the raw rows (_bg_panel_col). A permission prompt that still reads wrong (a
wide gap inside its question or an option) shows nothing read from the pane (_safe_gate).

describe(): the prompt in plain words (who wants what), built from the dialog's header and
command by fixed tables, never by a model: "wants to run a command: a database query (q
...)", "wants to edit app.py", "wants to fetch example.com", with a hint for a command that
looks like it deletes, overwrites, pushes, sends or spends, or that looks read-only.
"""

from __future__ import annotations

import hashlib
import re
import unicodedata
from collections import Counter

try:  # fleet.py and the tests import this next to panesend; the bridge loads both by path
    import panesend as ps
except ImportError:  # pragma: no cover - the bridge sets it with use_panesend()
    ps = None


def use_panesend(mod) -> None:
    global ps
    ps = mod


def _load_screens():
    """menuscreens.py next to this file (imported by name in fleet.py and the tests; by path
    when the bridge loads this file by path)."""
    try:
        import menuscreens as mod
        return mod
    except ImportError:  # pragma: no cover - the bridge's path load
        import importlib.util
        import sys
        from pathlib import Path
        name = "agentoperator_fleet_menuscreens"
        if name in sys.modules:
            return sys.modules[name]
        spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name("menuscreens.py"))
        mod = importlib.util.module_from_spec(spec)
        sys.modules[name] = mod
        spec.loader.exec_module(mod)
        return mod


screens = _load_screens()


MARK = "❯"
TAIL_LINES = 30
MAX_LINE = 400
MAX_OPTIONS = 30
_CTRL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f​-‏‪-‮⁦-⁩]")
_OSC = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")  # hyperlinks (OSC 8) and titles
_DASHED = re.compile(r"^\s*[╌┄┈╍▔▁─━═-]{10,}\s*$")
_OPT_NUM = re.compile(r"^(\s*)(❯\s*)?(?:[↑↓]\s*)?(\d{1,2})\.\s+(\S.*?)\s*$")
_OPT_PLAIN = re.compile(r"^(\s*)(❯\s+)?((?:[✔✓●○◯◉☐☑☒]\s+)?)(\S.*?)\s*$")
_CONV = ("⏺", "✻", "✶", "✳", "✢", "✽", "✺", "⎿")
# Words that make an option look risky or lasting (drawn apart on the card; never hidden).
_CAUTION = re.compile(
    r"don[’']?t ask|do not ask|\balways\b|\ball\b|auto mode|auto-approve|bypass|\bskip\b|\bdelete\b|\bremove\b|"
    r"\berase\b|overwrite|\bforce\b|\breset\b|discard|\bdrop\b|\bexit\b|\bquit\b|for this session|"
    r"accept edits", re.I)
# A prompt that wants a secret typed, or a sign-in: never answered from the app.
_SECRET = re.compile(
    r"pass(?:word|code|phrase)|\btokens?\b|\b2fa\b|two[- ]factor|verification code|"
    r"auth(?:entication|orization)? code|one[- ]time|\botp\b|api[ _-]?key|\bsecret\b|"
    r"paste (?:the |your )?code|sign[- ]?in|log[- ]?in|credential", re.I)
# A plain-text prompt (no menu) that wants a secret: only the active last line counts, it must
# read as a prompt (ends in ":", "?" or ">") and name the secret itself. Never words further up
# (a reply that mentions ssh or a password) and never Claude Code's own rows ("↓ 99.0k tokens"
# in the task rows under the box made a false "password or code" card, OperatorLab 2026-12-09).
_SECRET_ASK = re.compile(
    r"pass(?:word|code|phrase)|\b2fa\b|two[- ]factor|verification code|auth(?:entication|orization)? code|"
    r"one[- ]time|\botp\b|api[ _-]?key|\bsecret\b|paste (?:the |your )?code|\b(?:token|code|pin)\s*[:>]?\s*$",
    re.I)
_ASK_END = re.compile(r"[:?>]\s*$")
_CHROME = ("❯", "⏵", "◯", "⏺", "●", "↓", "·", "✔", "│", "─", "━", *_CONV)


def secret_ask(lines: list[str]) -> str:
    """The active last line of a plain-text prompt when it asks for a secret ("Password:",
    "Enter passphrase for key '...':", "Paste code here if prompted >"), else ""."""
    last = next((ln.strip() for ln in reversed(lines or []) if ln.strip()), "")
    if not last or len(last) > 200 or last.startswith(_CHROME) or not _ASK_END.search(last):
        return ""
    return last if _SECRET_ASK.search(last) else ""


# An option that opens a text field in the menu (AskUserQuestion's "Type something."): its
# digit highlights it, typed text replaces the label, Enter sends (2.1.322, live 2026-11-12).
_FREE_TEXT = re.compile(r"^(?:type something|type here|type your (?:own )?answer|other)\.?$", re.I)
# A menu's footer ("Enter to confirm · Esc to exit", "Enter to select · ↑/↓ to navigate").
_FOOTER = re.compile(r"\b(?:enter|esc|escape|tab)\b[^·]*\bto\b|↑/?↓ to\b", re.I)
_ESC_EXIT = re.compile(r"\besc(?:ape)?\s+to\s+exit\b", re.I)
_HIDDEN = re.compile(r"^\s*…\s*\+(\d+)\s+\S")
_SCROLL = re.compile(r"^\s*(?:❯\s*)?[↑↓]")
_ESC = re.compile(r"\besc(?:ape)?\s+to\s+(?:cancel|exit|go back|close|dismiss)\b", re.I)
# A permission, trust or plan gate: the owner's call only. The app shows it (he answers there);
# an agent through MCP never answers it (fleet/apptools.py answer_terminal_prompt).
_GATE_Q = re.compile(r"^(?:Do you want to (?:proceed|make this edit|create|edit|delete|overwrite|write|run|allow|"
                     r"fetch|use|execute)\b|Would you like to proceed\b)|trust this folder|\bpermission|"
                     r"loading development channels|Bypass Permissions mode", re.I)
# Two words more than a few spaces apart: text from beside the dialog (a side panel), never
# a permission prompt's own question or option.
_SIDE = re.compile(r"\S {6,}\S")
# the development channels warning a persona started
# with --dangerously-load-development-channels shows at every launch (fleet/devchannels.py,
# 2026-12-06). The owner's alone to answer, like the trust prompt.
_GATE_OPT = re.compile(r"don[’']?t ask again|trust this folder|tell Claude what to do differently|auto[- ]approve|"
                       r"switch to (?:auto mode|accept edits)|bypass permissions|"
                       r"I am using this for local development", re.I)

# The parts of a screen that change by themselves while the same prompt waits (2026-12-04).
# Claude Code 2.1.33x draws, above an unattended session's permission options, a warning that
# counts down every second: "⚠ Claude Code will automatically block this request in 1:22, to
# avoid holding up an unattended session" ("in about 2 minutes" with reduced motion). It was read
# as part of the dialog, so the fingerprint changed every second: no answer was ever sent ("The
# terminal changed"), a closed card came back, the helper explained it again and again. Its rows
# are cut before the dialog is read and the time is given apart (view["countdown"]). Rows are cut
# only when all of these hold, so no part of a command can hide behind it: together they are
# exactly Claude Code's sentence (binary 2.1.337, `Alt`: "${⚠} Claude Code will automatically
# block this request in ${M:SS | about N minute(s) | about N second(s)}, to avoid holding up an
# unattended session"), drawn in a colour (a command is drawn without one), not behind a quote
# bar, and where Claude Code puts it: right above the options, with only a blank row (its bottom
# margin) and at most the question in between. Exactly one such block, else nothing is cut (the
# prompt then just keeps changing: answers are refused, never sent to the wrong prompt).
_COUNTDOWN = re.compile(
    r"^(?:⚠️? )?Claude Code will automatically block this request in "
    r"(?P<time>\d{1,4}:\d{2}|about (?P<n>\d{1,4}) (?P<unit>second|minute)s?), "
    r"to avoid holding up an unattended session$")
COUNTDOWN_ROWS = 4  # the sentence wrapped over at most this many rows
_BARS = "│┃║▕▏▎"


def clean(line: str) -> str:
    """One plain line: ANSI and control characters out, no trailing spaces, capped."""
    return _CTRL.sub("", ps.ANSI.sub("", _OSC.sub("", line or ""))).replace("\xa0", " ").rstrip()[:MAX_LINE]


# ---------------------------------------------------------------- side panels and borders
_VBAR = "│┃║▕▏"
_JUNCTION = "┤├┼┬┴╡╞╢╟┨┠"
_BOX_START = "│┃║├┌└╭╰┏┗╔╚▕▏▎"
_BOXCH = re.compile(r"[─-╿]")  # the box-drawing block (U+2500..U+257F)
_EDGE = re.compile(r"^[\s│┃║▕▏▎]+|[\s│┃║▕▏▎]+$")
PANEL_MIN_COL = 20   # a divider further left than this is a border, not a panel
PANEL_MIN_ROWS = 4


def _w(ch: str) -> int:
    if unicodedata.combining(ch):
        return 0
    return 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1


def _at_col(line: str, col: int) -> int | None:
    """The string index of the character drawn at cell `col`, else None."""
    c = 0
    for i, ch in enumerate(line):
        if c == col:
            return i
        c += _w(ch)
        if c > col:
            return None
    return None


def _panel_col(plain: list[str]) -> int | None:
    """The cell column of a side panel's divider: a "│" in one column on several rows,
    left of which is the conversation (text, or nothing). Rows that begin with a box
    character before that column (a table, a boxed dialog, a quote bar) are not counted."""
    counts: Counter = Counter()
    for ln in plain:
        s = ln.lstrip(" ")
        if not s:
            continue
        lead = len(ln) - len(s)
        boxed = s[0] in _BOX_START
        col = 0
        for ch in ln:
            if ch in _VBAR and col >= PANEL_MIN_COL and (not boxed or col == lead):
                counts[col] += 1
            col += _w(ch)
    if not counts:
        return None
    col, n = max(counts.items(), key=lambda kv: (kv[1], -kv[0]))
    return col if n >= PANEL_MIN_ROWS else None


def _sgr_bg(code: str, bg: bool) -> bool:
    """Is a background colour on after this SGR sequence ("\\x1b[...m"), given it was `bg`?"""
    params = code[2:-1].split(";")
    k = 0
    while k < len(params):
        p = params[k]
        if p == "48":
            bg = True
            k += 3 if params[k + 1:k + 2] == ["5"] else 5
            continue
        if p == "38" or p == "58":
            k += 3 if params[k + 1:k + 2] == ["5"] else 5
            continue
        if p in ("", "0", "49"):
            bg = False
        elif p.isdigit() and (40 <= int(p) <= 47 or 100 <= int(p) <= 107):
            bg = True
        k += 1
    return bg


def _bg_starts(raw: str) -> tuple[set, bool]:
    """(the cells where a background colour comes on in a raw line, is one on at its end).
    Cells are counted as clean() leaves the line, so they index the plain line."""
    line = _OSC.sub("", raw or "")
    cols: set = set()
    bg, col, i = False, 0, 0
    while i < len(line):
        m = ps.ANSI.match(line, i)
        if m:
            code = m.group(0)
            if code.startswith("\x1b[") and code.endswith("m"):
                was, bg = bg, _sgr_bg(code, bg)
                if bg and not was:
                    cols.add(col)
            i = m.end()
            continue
        ch = line[i]
        if not _CTRL.match(ch):
            col += _w(ch)
        i += 1
    return cols, bg


def _bg_panel_col(raw: list[str]) -> int | None:
    """The cell column of a side panel drawn on a background colour, with no divider character
    (the /diff panel, Claude Code 2.1.3xx, seen live 2026-12-04): on several rows a background
    comes on at the same column right of the conversation and is still on at the row's end."""
    counts: Counter = Counter()
    for ln in raw:
        cols, on_at_end = _bg_starts(ln)
        if on_at_end:
            for c in cols:
                if c >= PANEL_MIN_COL:
                    counts[c] += 1
    if not counts:
        return None
    col, n = max(counts.items(), key=lambda kv: (kv[1], -kv[0]))
    return col if n >= PANEL_MIN_ROWS else None


def cut_panel(plain: list[str], raw: list[str] | None = None) -> tuple[list[str], int | None]:
    """The rows with a side panel cut off (and the divider's column), or unchanged. `raw`: the
    same rows with their ANSI codes, to find a panel drawn on a background colour."""
    col = _panel_col(plain)
    if col is not None:
        out = []
        for ln in plain:
            i = _at_col(ln, col)
            out.append(ln[:i].rstrip() if i is not None and ln[i] in _VBAR + _JUNCTION else ln)
        return out, col
    col = _bg_panel_col(raw) if raw and len(raw) == len(plain) else None
    if col is None:
        return plain, None
    out = []
    for ln, r in zip(plain, raw):
        i = _at_col(ln, col)
        out.append(ln[:i].rstrip() if i is not None and col in _bg_starts(r)[0] else ln)
    return out, col


def tidy(s: str) -> str:
    """A label or line without box borders or a quote bar at either end."""
    return _EDGE.sub("", s or "")


def _unclear(s: str) -> bool:
    return bool(_BOXCH.search(s or ""))


def _indent(s: str) -> int:
    return len(s) - len(s.lstrip(" "))


def _sep(s: str) -> bool:
    return bool(ps.RULE.match(s) or _DASHED.match(s))


def _fg(code: str, fg: bool) -> bool:
    """Is a foreground colour on after this SGR sequence ("\\x1b[...m"), given it was `fg`?"""
    params = code[2:-1].split(";")
    k = 0
    while k < len(params):
        p = params[k]
        if p in ("38", "48", "58"):
            fg = fg or p == "38"
            k += 3 if params[k + 1:k + 2] == ["5"] else 5
            continue
        if p in ("", "0", "39"):
            fg = False
        elif p.isdigit() and (30 <= int(p) <= 37 or 90 <= int(p) <= 97):
            fg = True
        k += 1
    return fg


def _coloured_rows(raw: list[str]) -> list[bool]:
    """Per raw (ANSI) row: is its first visible character drawn in a foreground colour? The
    colour carries over from the rows above, as tmux writes it (capture-pane -e only says
    what changed)."""
    out, fg = [], False
    for row in raw:
        line, first, i = _OSC.sub("", row or ""), None, 0
        while i < len(line):
            m = ps.ANSI.match(line, i)
            if m:
                code = m.group(0)
                if code.startswith("\x1b[") and code.endswith("m"):
                    fg = _fg(code, fg)
                i = m.end()
                continue
            if first is None and not line[i].isspace() and not _CTRL.match(line[i]):
                first = fg
            i += 1
        out.append(bool(first))
    return out


def _seconds(m: re.Match) -> tuple[int, bool]:
    """(seconds left, exact) from a _COUNTDOWN match."""
    if m.group("n"):
        return int(m.group("n")) * {"second": 1, "minute": 60}[m.group("unit")], False
    mins, secs = m.group("time").split(":")
    return int(mins) * 60 + int(secs), True


def _option_row(s: str) -> bool:
    """Is this row a menu option (numbered, or the highlighted "❯" one)?"""
    t = tidy(s).strip()
    return bool(_OPT_NUM.match(t)) or t.startswith(MARK)


def _above_options(plain: list[str], j: int) -> bool:
    """Do the rows from j on hold only what Claude Code draws between the countdown and the
    options: one or more blank rows (its bottom margin), at most the question (a short block
    ending in "?") and its blank rows, then an option?"""
    n = len(plain)
    blank = lambda x: not tidy(x).strip()  # noqa: E731
    if j >= n or not blank(plain[j]):
        return False
    while j < n and blank(plain[j]):
        j += 1
    q = j
    while j < n and j - q < 3 and not blank(plain[j]) and not _option_row(plain[j]) and not _sep(plain[j]):
        j += 1
    if j > q:
        if "?" not in plain[j - 1]:
            return False
        while j < n and blank(plain[j]):
            j += 1
    return j < n and _option_row(plain[j])


def cut_countdown(raw: list[str], plain: list[str], colour: bool = True) -> tuple[list[str], list[str], dict | None]:
    """The rows without the self-blocking countdown (see _COUNTDOWN), and the countdown
    {seconds, exact, text} or None. `colour`: the capture has colours (-e); the countdown's rows
    must be drawn in one, so a capture without colours never has anything cut."""
    n = len(plain)
    found: list[tuple[range, re.Match]] = []
    if not colour or len(raw) != n:
        return raw, plain, None  # no colours to go by: nothing is cut
    tinted = _coloured_rows(raw)
    for i in range(n):
        if "Claude Code will" not in plain[i]:
            continue
        parts: list[str] = []
        for k in range(i, min(n, i + COUNTDOWN_ROWS)):
            s = plain[k].strip()
            if s[:1] in _BARS and s[-1:] not in _BARS:
                break  # behind a quote bar: a command's or a quote's row, never the warning
            row = tidy(s).strip()
            if not row or _sep(plain[k]) or not tinted[k]:
                break
            parts.append(row)
            m = _COUNTDOWN.match(" ".join(" ".join(parts).split()))
            if m:
                if _above_options(plain, k + 1):
                    found.append((range(i, k + 1), m))
                break
    if len(found) != 1:
        return raw, plain, None
    rows, m = found[0]
    secs, exact = _seconds(m)
    keep = [j for j in range(n) if j not in rows]
    return [raw[j] for j in keep], [plain[j] for j in keep], {"seconds": secs, "exact": exact, "text": m.group("time")}


def _on_background(raw: str) -> bool:
    """Is the first "❯" of a raw (ANSI) line drawn on a background colour? Claude Code draws
    a submitted prompt that way; a menu's marker never is."""
    at = raw.find(MARK)
    if at < 0:
        return False
    bg = False
    for m in ps.ANSI.finditer(raw[:at]):
        code = m.group(0)
        if not code.endswith("m") or not code.startswith("\x1b["):
            continue
        bg = _sgr_bg(code, bg)
    return bg


def _marked_row(raw: list[str], plain: list[str]) -> int | None:
    """Index of the menu's highlighted row: the last line that starts with "❯" and is not a
    prompt echoed in the conversation."""
    for i in range(len(plain) - 1, -1, -1):
        s = plain[i].lstrip(" ")
        if s.startswith(MARK) and s[1:].strip() and not _on_background(raw[i]):
            return i
    return None


def _join(prev_line: str, label: str, cont: str, width: int) -> tuple[str, bool]:
    """A line under an option: the rest of a wrapped label (joined), or a description."""
    word = cont.split(" ", 1)[0]
    if len(prev_line) >= width and width > 0:
        return label + cont, True          # cut mid-word at the pane's edge
    if len(prev_line) + 1 + len(word) > width - 4:
        return label + " " + cont, True    # the next word did not fit
    return label, False


def _numbered(plain: list[str], h: int, width: int) -> list[dict]:
    m = _OPT_NUM.match(plain[h])
    numcol = m.start(3)  # the digits' column ("↑ 3." in a scrolled list lines up too)
    labelcol = plain[h].index(m.group(4), numcol)
    k = int(m.group(3))
    first, need, i = h, k - 1, h - 1
    while need >= 1 and i >= max(0, h - 60):
        ln = plain[i]
        mm = _OPT_NUM.match(ln)
        if mm and not mm.group(2) and mm.start(3) == numcol and int(mm.group(3)) == need:
            first, need = i, need - 1
        elif not ln.strip() or _sep(ln) or _indent(ln) >= labelcol:
            pass
        else:
            break
        i -= 1
    opts: list[dict] = []
    expect = int(_OPT_NUM.match(plain[first]).group(3))
    last_line = ""
    for i in range(first, len(plain)):
        ln = plain[i]
        mm = _OPT_NUM.match(ln)
        col = mm.start(3) if mm else -1
        if mm and col == numcol and int(mm.group(3)) == expect:
            opts.append({"n": expect, "label": mm.group(4), "detail": "", "selected": bool(mm.group(2)),
                         "line": i})
            expect += 1
            last_line = ln
            if len(opts) >= MAX_OPTIONS:
                break
        elif not ln.strip() or _sep(ln):
            # a blank line or a rule inside the list is fine only if the list goes on after it
            nxt = next((plain[j] for j in range(i + 1, min(len(plain), i + 3)) if plain[j].strip() and not _sep(plain[j])), "")
            nm = _OPT_NUM.match(nxt)
            if not (nm and nm.start(3) == numcol and int(nm.group(3)) == expect):
                break
        elif opts and _indent(ln) >= labelcol:
            o = opts[-1]
            if not o["detail"]:
                o["label"], wrapped = _join(last_line, o["label"], ln.strip(), width)
                if not wrapped:
                    o["detail"] = ln.strip()
            else:
                o["detail"] += " " + ln.strip()
            last_line = ln
        else:
            break
    return opts


# A row that ends like this goes on in the row below (2026-12-07, the account screen's
# "Continue, and don't ask again for a@x.com →" / "b@y.com"): a wrapped label, not two options.
_GOES_ON = re.compile("(?:[\u2192,:;(/&+\u2013\u2014-]|" r"\b(?:and|or|to|for|of|the|a|an|with|in|on|as|from|at|by|into))$", re.I)


def _wrapped(prev_line: str, label: str, width: int) -> str:
    """Is an unnumbered row the rest of the label above it? "no" (the first word would have
    fit on the row above, so the terminal did not wrap it), "yes" (it would not fit and the
    row above plainly goes on), or "unsure" (it would not fit, and nothing says which)."""
    word = label.split(" ", 1)[0]
    if width <= 0 or len(prev_line) + 1 + len(word) <= width - 4:
        return "no"
    if _GOES_ON.search(prev_line.rstrip()) or label[:1].islower():
        return "yes"
    return "unsure"


def _wordy(line: str) -> bool:
    """A line of words (a title), not art or a rule: two words of letters, mostly letters."""
    s = line.strip()
    letters = sum(ch.isalpha() for ch in s)
    return bool(re.search(r"[A-Za-z]{2,}\W+[A-Za-z]{2,}", s)) and letters >= 0.5 * len(s.replace(" ", ""))


def _title_body(region: list[str], width: int) -> tuple[str, list[str]]:
    """The dialog's own words above its options: (title, paragraphs). The title is its first
    line of words (art and rules skipped); each paragraph is a block between blank rows, its
    rows joined back where the terminal wrapped them (a real line break stays one)."""
    rows = ["" if (not tidy(x).strip() or _sep(x)) else tidy(x).rstrip() for x in region]
    at = next((i for i, r in enumerate(rows) if r and _wordy(r)), None)
    if at is None:
        return "", []
    paras: list[str] = []
    block: list[tuple[int, str]] = []
    for r in rows[at + 1:] + [""]:
        if r:
            block.append((len(r), r.strip()))
        elif block:
            paras.append(_join_wrapped(block, width))
            block = []
    return rows[at].strip(), paras[-12:]


def _plain_menu(plain: list[str], h: int, width: int = 0, notes: dict | None = None) -> list[dict]:
    """The options of an unnumbered menu around the marked row h. notes["wrap"] is set to
    "unsure" when a row may be a wrapped label or an option and nothing says which."""
    notes = notes if notes is not None else {}
    m = _OPT_PLAIN.match(plain[h])
    col = plain[h].index(m.group(4), len(m.group(1)) + len(m.group(2) or "") + len(m.group(3)))

    def row(i: int):
        ln = plain[i]
        if not ln.strip() or _sep(ln):
            return None
        mm = _OPT_PLAIN.match(ln)
        if not mm or (mm.group(2) and i != h):
            return None
        c = ln.index(mm.group(4), len(mm.group(1)) + len(mm.group(2) or "") + len(mm.group(3)))
        return mm.group(4) if c == col else None

    first = h
    while first - 1 >= 0 and row(first - 1) is not None:
        first -= 1
    opts = []
    for i in range(first, len(plain)):
        label = row(i)
        if label is None:
            if opts and plain[i].strip() and not _sep(plain[i]) and _indent(plain[i]) > col:
                opts[-1]["detail"] = (opts[-1]["detail"] + " " + plain[i].strip()).strip()
                opts[-1]["end"] = i
                continue
            break
        marked = i == h or bool(_OPT_PLAIN.match(plain[i]).group(3))  # the cursor or a check mark: an option
        if opts and not marked and not opts[-1]["detail"] and opts[-1]["end"] == i - 1:
            w = _wrapped(plain[i - 1], label, width)
            if w == "yes":
                opts[-1]["label"] += " " + label
                opts[-1]["end"] = i
                continue
            if w == "unsure":
                notes["wrap"] = "unsure"
        opts.append({"n": None, "label": label, "detail": "", "selected": i == h, "line": i, "end": i})
        if len(opts) >= MAX_OPTIONS:
            break
    return opts


# Claude Code draws its full-screen dialogs (the account menu, "Teach auto mode ...") under a row
# of "▔": the dialog's own top edge. Nothing above it is the dialog (Dec 9, 2026: a notice and the
# fleet's wake nudge above it were read as the card's title and body).
_TOP_EDGE = re.compile(r"^\s*▔{10,}\s*$")
# Claude Code's notices ("∷ Remote Control disconnected ...", ":: Compacted while idle ...") and an
# echoed prompt ("❯ [fleet] You have 1 unread ...") are never part of a dialog.
_NOTICE = re.compile(r"^\s*(?:∷|::|※)\s")
_NUDGE = re.compile(r"^\s*(?:❯\s*)?\[(?:fleet|clock|live handoff)[^\]]*\]|^\s*Please read and act on them\.\s*$", re.I)


def _drop_noise(region: list[str]) -> list[str]:
    """The region above a menu without notices and echoed prompts: each such line and the lines
    that carry it on (indented, up to a blank row or a rule) become blank rows."""
    out = list(region)
    i = 0
    while i < len(out):
        s = out[i].lstrip(" ")
        if _NOTICE.match(out[i]) or _NUDGE.match(out[i]) or (s.startswith(MARK) and s[1:].strip()):
            out[i] = ""
            j = i + 1
            while j < len(out) and out[j].strip() and not _sep(out[j]) and _indent(out[j]) >= 1 \
                    and not _wordy_title(out[j]):
                out[j] = ""
                j += 1
            i = j
            continue
        i += 1
    return out


def _wordy_title(line: str) -> bool:
    """A dialog's own first line right under a notice with no blank row between (rare): one space
    of indent and a capital. Notices and nudges carry on with two spaces."""
    return _indent(line) == 1 and line[1:2].isupper()


# A dialog of settings switched with Space (Claude Code's "Teach auto mode about your environment?",
# Dec 9: "How you use Claude here  Mixed", "Also scan shell history  on", a blank row, "Continue").
_TOGGLE_FOOT = re.compile(r"\bspace to toggle\b", re.I)
_TOGGLE_ROW = re.compile(r"^(\S.*?\S)\s{2,}(\S.{0,24})$")


def _toggle_menu(plain: list[str], opts: list[dict]) -> tuple[list[dict], bool]:
    """(options, is a toggle dialog). Under a "Space to toggle" footer, every row at the options'
    column between the dialog's text and the footer is one stop of the cursor, blank rows between
    them included (the cursor moves from the last switch to Continue); a row with a value in a
    second column ("Also scan shell history  on") is a switch: {"toggle": {"name", "value"}}."""
    end = opts[-1].get("end", opts[-1]["line"])
    foot = next((i for i in range(end + 1, min(len(plain), end + 12)) if _TOGGLE_FOOT.search(plain[i])), None)
    if foot is None:
        return opts, False
    first = plain[opts[0]["line"]]
    try:
        col = first.index(opts[0]["label"].strip())
    except ValueError:
        return opts, False

    def at_col(i: int) -> str | None:
        ln = plain[i]
        if not ln.strip() or _sep(ln):
            return None
        mm = _OPT_PLAIN.match(ln)
        if not mm:
            return None
        c = ln.index(mm.group(4), len(mm.group(1)) + len(mm.group(2) or "") + len(mm.group(3)))
        return mm.group(4) if c == col else None

    rows: dict[int, str] = {o["line"]: o["label"] for o in opts}
    i = opts[0]["line"] - 1
    while i >= 0 and (not plain[i].strip() or at_col(i) is not None):
        if plain[i].strip():
            rows[i] = at_col(i)
        i -= 1
    for j in range(end + 1, foot):
        lab = at_col(j)
        if lab is not None:
            rows[j] = lab
        elif plain[j].strip():
            break
    marked = {o["line"] for o in opts if o["selected"]}
    out = []
    for ln_no in sorted(rows):
        lab = rows[ln_no]
        m = _TOGGLE_ROW.match(lab.strip())
        out.append({"n": None, "label": lab, "detail": "", "selected": ln_no in marked, "line": ln_no, "end": ln_no,
                    "toggle": {"name": m.group(1).strip(), "value": m.group(2).strip()} if m else None})
    if not any(not o["toggle"] for o in out):
        return opts, False  # no answer row at all: not read as a toggle dialog
    return out, True


def _join_known(screen_id: str | None, opts: list[dict]) -> list[dict] | None:
    """A known screen's options with rows that are no option of it joined back to the label above
    them (a wrapped label), or None when the rows still do not all name its options."""
    pats = [rx for rx, _ in (screens.HELP.get(screen_id or "") or {}).get("options") or ()]
    if not pats:
        return None
    named = lambda s: any(rx.search(s) for rx in pats)  # noqa: E731
    out: list[dict] = []
    for o in opts:
        # Only a row that reads as the rest of a label: the row above goes on ("for", "→", "and") or
        # this one starts in lower case. Never an option the table does not know joined onto another.
        goes_on = out and (_GOES_ON.search(out[-1]["label"].rstrip()) or o["label"][:1].islower()
                           or not o["label"][:1].isalpha())
        if out and goes_on and not o["selected"] and not named(o["label"]):
            prev = out[-1]
            out[-1] = dict(prev, label=f"{prev['label']} {o['label']}".strip(), end=o.get("end", o["line"]))
            continue
        out.append(dict(o))
    return out if all(named(o["label"]) for o in out) else None


def _dialog(raw: list[str], plain: list[str], first_opt: int, width: int) -> tuple[str, list[str], int]:
    """(question, context lines, first row of the dialog) above the options."""
    top = None
    stop = max(0, first_opt - 60)
    i = first_opt - 1
    while i >= stop:
        ln = plain[i]
        s = ln.lstrip(" ")
        if _TOP_EDGE.match(ln):
            top = i  # the dialog's own top edge: nothing above it is the dialog
            break
        if s.startswith(MARK) and _on_background(raw[i]):
            break
        if s.startswith(_CONV):
            break
        if ps.RULE.match(ln):
            top = i
        i -= 1
    if top is None:
        top = max(i + 1, first_opt - 12)
    region = _drop_noise(plain[top:first_opt])
    context = [tidy(ln) for ln in region if tidy(ln) and not _sep(ln)]
    # The question: the last block of text lines with a "?" in it (else the last block).
    blocks: list[list[str]] = [[]]
    for ln in region:
        if not tidy(ln) or _sep(ln):
            if blocks[-1]:
                blocks.append([])
        else:
            blocks[-1].append(ln)
    blocks = [b for b in blocks if b]
    if not blocks:
        return "", context, top
    block = next((b for b in reversed(blocks) if any("?" in x for x in b)), blocks[-1])
    start = len(block) - 1
    hit = next((j for j in range(len(block) - 1, -1, -1) if "?" in block[j]), None)
    if hit is not None:
        start = hit
        while start > 0 and len(block[start - 1]) + 1 + len(block[start].split()[0]) > width - 4:
            start -= 1  # the line above ran to the pane's edge: same sentence
    else:
        start = 0 if len(block) <= 3 else len(block) - 1
    return " ".join(tidy(x) for x in block[start:]), context, top


# ---------------------------------------------------------------- the prompt in plain words
# Fixed tables only (no model): what Claude Code's permission dialog names, and what a shell
# command most likely does. Every hint says "looks"; none is a guarantee.
_HEADERS = (
    (re.compile(r"^Bash command\b", re.I), "command"),
    (re.compile(r"^(?:Edit|Update) (?:file|notebook)\b", re.I), "edit"),
    (re.compile(r"^Create file\b", re.I), "create"),
    (re.compile(r"^(?:Write|Overwrite) file\b", re.I), "write"),
    (re.compile(r"^Read (?:file|files)\b", re.I), "read"),
    (re.compile(r"^(?:Fetch|Web fetch)\b", re.I), "fetch"),
    (re.compile(r"^Web ?search\b", re.I), "search"),
    (re.compile(r"^Tool use\b", re.I), "tool"),
)
_TIP = re.compile(r"^(?:Tip|Note|Hint):", re.I)
_QBAR = re.compile(r"^(\s*)[│┃║▎▏]\s?")
_URL = re.compile(r"https?://([^/\s'\"<>)]+)[^\s'\"<>]*", re.I)
_MCP = re.compile(r"^(.+?) - ([\w.-]+)\s*\((.*)\)\s*\(MCP\)\s*$")
_FILE_Q = re.compile(r"(?:make this edit to|create|write to|overwrite|edit|read)\s+(.+?)\?\s*$", re.I)

# program -> (what it does, read-only when no risk word shows). Said after "wants to".
_PROGRAMS = {
    "rm": ("delete files", False), "rmdir": ("delete a folder", False), "unlink": ("delete a file", False),
    "mv": ("move or rename files", False), "cp": ("copy files", False), "mkdir": ("make a folder", False),
    "touch": ("create or touch a file", False), "ln": ("link a file", False),
    "chmod": ("change file permissions", False), "chown": ("change file owners", False),
    "ls": ("list files", True), "find": ("find files", True), "tree": ("list files", True),
    "cat": ("read a file", True), "head": ("read a file", True), "tail": ("read a file", True),
    "less": ("read a file", True), "bat": ("read a file", True), "wc": ("count lines", True),
    "grep": ("search text", True), "rg": ("search text", True), "ag": ("search text", True),
    "jq": ("read JSON", True), "stat": ("check a file", True), "file": ("check a file", True),
    "du": ("check disk use", True), "df": ("check disk space", True), "ps": ("list processes", True),
    "pwd": ("show the folder", True), "which": ("look up a program", True), "echo": ("print text", True),
    "printf": ("print text", True), "date": ("check the date", True), "diff": ("compare files", True),
    "sed": ("edit text", False), "awk": ("transform text", False), "tee": ("write a file", False),
    "curl": ("make a web request", False), "wget": ("download a file", False), "http": ("make a web request", False),
    "ssh": ("log in to another machine", False), "scp": ("copy files to or from another machine", False),
    "rsync": ("sync files", False), "sftp": ("copy files to or from another machine", False),
    "python": ("run a Python script", False), "python3": ("run a Python script", False),
    "node": ("run a Node script", False), "deno": ("run a script", False), "bun": ("run a script", False),
    "ruby": ("run a Ruby script", False), "perl": ("run a Perl script", False),
    "bash": ("run a shell script", False), "sh": ("run a shell script", False), "zsh": ("run a shell script", False),
    "osascript": ("run an AppleScript", False),
    "npm": ("run npm", False), "pnpm": ("run pnpm", False), "yarn": ("run yarn", False),
    "npx": ("run a package tool", False), "pip": ("manage Python packages", False),
    "pip3": ("manage Python packages", False), "uv": ("run uv (Python)", False),
    "brew": ("run Homebrew", False), "cargo": ("build Rust code", False), "go": ("run Go", False),
    "make": ("run a build", False), "swift": ("build Swift code", False), "xcodebuild": ("run an Xcode build", False),
    "tsc": ("check TypeScript", True), "pytest": ("run tests", False), "jest": ("run tests", False),
    "vitest": ("run tests", False), "docker": ("run Docker", False), "kubectl": ("run Kubernetes", False),
    "kill": ("stop a program", False), "pkill": ("stop programs", False), "killall": ("stop programs", False),
    "launchctl": ("control a service", False), "systemctl": ("control a service", False),
    "gh": ("use GitHub", False), "open": ("open an app or file", False), "tmux": ("control tmux", False),
    "psql": ("query a database", False), "sqlite3": ("query a database", False), "mysql": ("query a database", False),
    "q": ("query a database", False), "aws": ("use AWS", False), "gcloud": ("use Google Cloud", False),
    "vercel": ("use Vercel", False), "stripe": ("use Stripe", False),
}
_GIT = {
    "push": "push code to a remote", "commit": "make a git commit", "status": "check git status",
    "log": "look at git history", "show": "look at a commit", "diff": "look at changes", "pull": "pull changes",
    "fetch": "fetch from a remote", "checkout": "switch branches or files", "switch": "switch branches",
    "reset": "reset files", "merge": "merge branches", "rebase": "rebase a branch", "add": "stage files",
    "clone": "clone a repository", "stash": "stash changes", "tag": "tag a commit", "branch": "manage branches",
    "restore": "restore files", "rm": "remove files from git", "clean": "delete untracked files",
    "worktree": "manage worktrees", "cherry-pick": "copy a commit", "revert": "revert a commit",
}
_DB = {"psql", "sqlite3", "mysql", "q", "duckdb", "bq", "clickhouse-client", "mongosh", "pgcli", "litecli"}
_PKG = {"test": "run tests", "install": "install packages", "i": "install packages", "add": "add a package",
        "ci": "install packages", "run": "run a project script", "build": "run a build", "publish": "publish a package",
        "uninstall": "remove a package", "remove": "remove a package", "start": "start the project", "exec": "run a package tool"}
_SUBBED = {"git", "npm", "pnpm", "yarn", "bun", "docker", "gh", "kubectl", "brew", "cargo", "go", "uv", "pip", "pip3",
           "launchctl", "tmux", "vercel", "aws", "gcloud", "stripe"}
_GIT_READ = {"status", "log", "diff", "show", "blame", "remote", "fetch", "ls-files", "rev-parse", "describe",
             "shortlog", "grep", "config"}
_SQL = re.compile(r"\b(?:select\b[\s\S]*?\bfrom|insert\s+into|update\s+[\w.\"]+\s+set|delete\s+from|drop\s+"
                  r"(?:table|database|schema|index|view|function)|truncate\b|alter\s+table|create\s+"
                  r"(?:or\s+replace\s+)?(?:table|index|view|function|schema)|with\s+\w+\s+as\s*\()", re.I)
_SQL_DELETE = re.compile(r"\b(?:drop\s+(?:table|database|schema|index|view|function)|truncate\b|delete\s+from)", re.I)
_SQL_WRITE = re.compile(r"\b(?:insert\s+into|update\s+[\w.\"]+\s+set|alter\s+table|create\s+(?:or\s+replace\s+)?"
                        r"(?:table|index|view|function|schema)|grant\b|revoke\b|copy\s+\w+\s+from)", re.I)
# (pattern, what it looks like it does, the word shown in brackets)
_RISKS = (
    (re.compile(r"(?:^|[;&|(]\s*|\s)(?:sudo\s+)?(rm|rmdir|unlink|shred|trash)\s"), "delete files", None),
    (re.compile(r"\bfind\b.*\s(-delete)\b"), "delete files", None),
    (re.compile(r"\bgit\s+(clean|reset\s+--hard|branch\s+-D|stash\s+drop|push\s+\S*\s*--delete)"), "throw away work", None),
    (re.compile(r"\b(docker\s+(?:rm|rmi|system\s+prune)|kubectl\s+delete)\b"), "delete things", None),
    (re.compile(r"\b(git\s+push)\b"), "push code", None),
    (re.compile(r"\b((?:npm|pnpm|yarn|cargo)\s+publish|twine\s+upload|gh\s+(?:pr|issue|release)\s+(?:create|merge|comment|close)"
                r"|gh\s+api\b.*-X\s*(?:POST|PUT|PATCH|DELETE)|vercel\b.*--prod|deploy)"), "publish or deploy", None),
    (re.compile(r"(--force(?:-with-lease)?\b|\brm\s+-\w*f\w*|\bgit\s+push\b.*\s-f\b)"), "use force", None),
    (re.compile(r"\bcurl\b.*?(-X\s*(?:POST|PUT|PATCH|DELETE)|--request\s+(?:POST|PUT|PATCH|DELETE)|\s-d\s|\s--data(?:-\w+)?\b|"
                r"\s-F\s|\s--form\b|\s-T\s|--upload-file)"), "send data out", "curl"),
    (re.compile(r"(?:^|[;&|(]\s*|\s)(ssh|scp|rsync|sftp)\s"), "connect to another machine", None),
    (re.compile(r"(?:^|[;&|(]\s*|\s)(sendmail|mail|mailx)\s"), "send mail", None),
    (re.compile(r"\b(sed\s+-i|tee\b|dd\s|truncate\s)"), "overwrite files", None),
    (re.compile(r"(?:^|\s)(mv|cp)\s"), "overwrite files", None),
    (re.compile(r"(?<![<>&0-9-])(>)(?!>|&|\s*/dev/null)\s*[^\s|&;]"), "overwrite a file", "> redirect"),
    (re.compile(r"\b(aws|gcloud|az|stripe|terraform\s+apply|fly\s+deploy|heroku)\b"), "may cost money", None),
    (re.compile(r"(?:^|[;&|(]\s*)(sudo)\b"), "run as admin", None),
    (re.compile(r"\b(kill|pkill|killall)\b"), "stop programs", None),
)
_QUOTED = re.compile(r"'[^']*'|\"(?:\\.|[^\"\\])*\"")
_SEGMENT = re.compile(r"\s*(?:&&|\|\||;|\|)\s*")
_ENV_ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=\S*$")
_WRAPPERS = {"sudo", "env", "time", "nice", "nohup", "command", "exec", "caffeinate", "timeout"}


def _program(seg: str) -> tuple[str, str]:
    """(program, its subcommand) of one shell segment, past env assignments and wrappers."""
    words = seg.split()
    i = 0
    while i < len(words):
        w = words[i]
        if _ENV_ASSIGN.match(w):
            i += 1
        elif w in _WRAPPERS:
            i += 1
            while i < len(words) and (words[i].startswith("-") or words[i].isdigit()):
                i += 1  # nice -n 19, timeout 30
        else:
            break
    if i >= len(words):
        return "", ""
    prog = words[i].strip("'\"()").rsplit("/", 1)[-1]
    sub = next((w for w in words[i + 1:] if not w.startswith("-")), "")
    return prog, sub.strip("'\"")


def describe_command(cmd: str) -> dict:
    """A shell command in plain words: {phrase, program, shown, risks [(does, word)], read_only}."""
    one = " ".join(cmd.split())
    segs = [s for s in _SEGMENT.split(one) if s.strip()]
    main_prog, main_sub = "", ""
    progs = []
    for s in segs:
        p, sub = _program(s)
        if not p:
            continue
        progs.append((p, sub))
        if not main_prog and p not in ("cd", "export", "source", ".", "set", "pushd"):
            main_prog, main_sub = p, sub
    if not main_prog and progs:
        main_prog, main_sub = progs[0]
    # SQL counts only for a database client, or a program the tables do not know (a "q" wrapper):
    # "git commit -m 'DELETE FROM ...'" is a commit, not a query.
    sql = bool(_SQL.search(one)) and (main_prog in _DB or main_prog not in _PROGRAMS and main_prog != "git")
    shell = _QUOTED.sub("''", one)  # the shell's own words: quoted text (SQL, messages) is not a command
    risks: list[tuple[str, str]] = []

    def add(does, word):
        if does not in [d for d, _ in risks]:
            risks.append((does, word))
    if sql and _SQL_DELETE.search(one):
        add("delete data", _SQL_DELETE.search(one).group(0).split()[0].upper())
    if sql and _SQL_WRITE.search(one):
        add("change the database", _SQL_WRITE.search(one).group(0).split()[0].upper())
    for rx, does, word in _RISKS:
        m = rx.search(shell)
        if m:
            add(does, word or " ".join(m.group(1).split()))
    if sql:
        phrase = "query a database"
    elif main_prog == "git":
        phrase = _GIT.get(main_sub) or (f"run git {main_sub}" if re.match(r"^[a-z][a-z-]*$", main_sub) else "run git")
    elif main_prog in ("npm", "pnpm", "yarn", "bun") and main_sub in _PKG:
        phrase = _PKG[main_sub]
    elif main_prog in _PROGRAMS:
        phrase = _PROGRAMS[main_prog][0]
    elif main_prog.endswith((".sh", ".py", ".js", ".mjs", ".rb")):
        phrase = "run a script"
    else:
        phrase = ""
    subbed = main_prog in _SUBBED and re.match(r"^[a-z][a-z-]*$", main_sub or "")
    shown = main_prog + (f" {main_sub}" if subbed else "")
    shown = shown + (" ..." if len(one) > len(shown) + 1 else "")
    # read-only looks: SQL that only reads, or every program a reader (git: a read subcommand)
    def reader(p, sub):
        if p == "git":
            return sub in _GIT_READ
        if p == "find":
            return not re.search(r"\s-(?:delete|exec|execdir|ok)\b", one)
        return _PROGRAMS.get(p, ("", False))[1] or p in ("cd", "export")
    read_only = not risks and (sql or (bool(progs) and all(reader(p, s) for p, s in progs)))
    return {"phrase": phrase, "program": main_prog, "shown": shown, "risks": risks, "read_only": read_only}


def _join_wrapped(rows: list[tuple[int, str]], width: int) -> str:
    """Rows of one block (their cell length on screen, their text) joined back where the
    terminal wrapped them; a real line break stays a line break."""
    if not rows:
        return ""
    edge = max(n for n, _ in rows)
    room = max(len(t) for _, t in rows)
    out = rows[0][1]
    for (n, prev), (_n2, cur) in zip(rows, rows[1:]):
        word = cur.split(" ", 1)[0]
        # The terminal cuts inside a word only when the word is longer than a whole row.
        if n >= edge and edge >= width - 8 and len(prev.rsplit(" ", 1)[-1]) + len(word) > room:
            out += cur                       # cut mid-word at the edge
        elif n + 1 + len(word) > width - 6:
            out += " " + cur                 # the next word did not fit
        else:
            out += "\n" + cur
    return out


def _proseish(s: str) -> bool:
    """A description line ("Find functions that call X"), not shell."""
    return bool(re.match(r"^[A-Z][\w'’,-]*(?: [\w'’,./()-]+)*\.?$", s)) and not re.search(r"[|;&$<>=`{}\\]|\s--?\w", s)


def _bash_block(region: list[str], header_at: int, width: int) -> tuple[str, str]:
    """(command, description) of a Bash dialog: the quote-barred rows, else the rows between
    the dashed rules, else the rows under the header (a prose last row is the description)."""
    body = []
    for ln in region[header_at + 1:]:
        if "?" in ln and re.match(r"^\s*(?:Do you|Would you)\b", ln):
            break
        body.append(ln)
    barred = [(len(ln), _QBAR.sub(r"\1", ln).strip()) for ln in body if _QBAR.match(ln)]
    plain_rows = [ln for ln in body if ln.strip() and not _sep(ln) and not _TIP.match(ln.strip()) and not _QBAR.match(ln)]
    if barred:
        return _join_wrapped(barred, width), " ".join(x.strip() for x in plain_rows)
    dashed = [i for i, ln in enumerate(body) if _DASHED.match(ln)]
    if len(dashed) >= 2:
        rows = [(len(ln), ln.strip()) for ln in body[dashed[0] + 1:dashed[1]] if ln.strip()]
        desc = [ln.strip() for ln in body[:dashed[0]] if ln.strip() and not _TIP.match(ln.strip())]
        return _join_wrapped(rows, width), " ".join(desc)
    rows = [(len(ln), ln.strip()) for ln in plain_rows]
    text = _join_wrapped(rows, width)
    parts = text.split("\n")
    if len(parts) > 1 and _proseish(parts[-1]):
        return "\n".join(parts[:-1]), parts[-1]
    return text, ""


def _hint(info: dict) -> tuple[str, str]:
    """(risk, hint): change / read / "" and one plain sentence."""
    if info["risks"]:
        does = [d for d, _ in info["risks"]][:3]
        words = [w for _, w in info["risks"] if w][:3]
        said = does[0] if len(does) == 1 else ", ".join(does[:-1]) + " and " + does[-1]
        return "change", f"Heads up: it looks like this may {said} ({', '.join(words)})."
    if info["read_only"]:
        if info["phrase"] == "query a database":
            return "read", "Looks read-only: the query only reads (SELECT)."
        return "read", "Looks read-only."
    return "", ""


def describe(region: list[str], question: str, width: int, gate: bool) -> dict:
    """What the dialog asks, in plain words (subject left out: the caller puts the session's
    name first). {kind, what, say, hint, risk, command, target}; what is "" when unknown."""
    rows = [tidy(x) for x in region]
    header_at, hk = next(((i, k) for i, r in enumerate(rows) for rx, k in _HEADERS if rx.match(r)), (None, ""))
    out = {"kind": hk or "", "what": "", "say": "", "hint": "", "risk": "", "command": "", "target": ""}
    q = question or ""
    if not hk:
        if re.search(r"trust this folder|safety check", " ".join(rows) + " " + q, re.I):
            out.update(kind="trust", what="asks if you trust this folder", say="asks if you trust this folder")
        elif re.search(r"loading development channels|dangerously-load-development-channels", " ".join(rows) + " " + q, re.I):
            out.update(kind="dev_channels", what="is waiting for you to confirm loading its development channels",
                       say="is waiting for you to confirm its development channels")
        elif re.search(r"running in Bypass Permissions mode", " ".join(rows) + " " + q, re.I):
            # Claude's one-time warning before the first agent on a Mac works without asking
            # (fleet permission-default bypass). The person's own answer, once; never an agent's.
            out.update(kind="bypass_mode",
                       what="is waiting for you to accept bypass permissions mode (asked once on this Mac)",
                       say="is waiting for you to accept working without asking, once on this Mac")
        elif re.search(r"make this edit to", q, re.I):
            hk = "edit"
        elif re.match(r"Do you want to create\b", q, re.I):
            hk = "create"
        elif re.search(r"\bfetch\b", q, re.I):
            hk = "fetch"
        elif re.search(r"Would you like to proceed", q, re.I):
            out.update(kind="plan", what="wants you to approve its plan", say="wants you to approve its plan")
        out["kind"] = out["kind"] or hk
    if hk == "command" and header_at is not None:
        cmd, desc = _bash_block(region, header_at, width)
        info = describe_command(cmd)
        if info["phrase"].startswith("run "):
            out["what"] = f"wants to {info['phrase']} ({info['shown']})"
            out["say"] = f"wants to {info['phrase']}"
        elif info["phrase"]:
            out["what"] = f"wants to run a command to {info['phrase']} ({info['shown']})"
            out["say"] = f"wants to {info['phrase']}"
        else:
            out["what"] = f"wants to run a command ({info['shown'] or 'shell'})"
            out["say"] = f"wants to run {info['program']}" if re.match(r"^[\w.-]{1,20}$", info["program"]) else "wants to run a command"
        out["risk"], out["hint"] = _hint(info)
        out["command"], out["target"] = cmd, desc
    elif hk in ("edit", "create", "write", "read"):
        m = _FILE_Q.search(q)
        name = m.group(1).strip() if m else ""
        if not name and header_at is not None:
            name = next((r for r in rows[header_at + 1:] if r and not _sep(r) and not _TIP.match(r)), "")
        name = name.rsplit("/", 1)[-1] if len(name) > 60 else name
        verb = {"edit": "edit", "create": "create", "write": "write to", "read": "read"}[hk]
        out["what"] = f"wants to {verb} {name}".rstrip() if name else f"wants to {verb} a file"
        out["say"] = out["what"]
        out["target"] = name
        if hk == "read":
            out["risk"], out["hint"] = "read", "Looks read-only."
    elif hk == "fetch":
        m = next((m for r in rows for m in [_URL.search(r)] if m), None)
        dom = m.group(1).lower() if m else ""
        dom = dom[4:] if dom.startswith("www.") else dom
        out["what"] = f"wants to fetch {dom}" if dom else "wants to fetch a web page"
        out["say"], out["target"] = out["what"], (m.group(0) if m else "")
    elif hk == "search":
        out["what"] = out["say"] = "wants to search the web"
    elif hk == "tool":
        m = next((m for r in rows for m in [_MCP.match(r)] if m), None)
        if m:
            server, tool = m.group(1).strip(), m.group(2)
            out["what"] = f"wants to use the tool {tool} ({server})"
            out["say"] = f"wants to use the tool {tool.replace('_', ' ')}"
            out["target"] = f"{server} - {tool}({m.group(3)})"
        else:
            out["what"] = out["say"] = "wants to use a tool"
    if not out["what"] and gate:
        out["what"] = "is asking for permission"
        out["say"] = "is asking for permission"
    return out


def fingerprint(*parts: str) -> str:
    h = hashlib.sha256()
    for p in parts:
        h.update((" ".join(str(p).split()) + "\x1f").encode("utf-8", "replace"))
    return h.hexdigest()[:20]


def tail_lines(plain: list[str], n: int = TAIL_LINES) -> list[str]:
    out = list(plain)
    while out and not out[-1].strip():
        out.pop()
    out = out[-n:]
    while out and not out[0].strip():
        out.pop(0)
    return out


def read(screen: str, tail: int = TAIL_LINES, pane_width: int = 0) -> dict:
    """The pane as data. Keys: state (empty | typed | none | unknown), busy, kind (box |
    choice | text), question, context, options [{n, index, label, detail, selected, caution}],
    numbered, secret, typed, lines, fingerprint, countdown ({seconds, exact, text} while Claude
    Code counts down to blocking the prompt by itself, else None; never part of the fingerprint).
    Since 2026-12-07 also: options carry at_mac (signs in or wants a secret: shown, never
    answered from the app); title and body (the screen's own words, for the plain menu card);
    footer; screen_id and help (menuscreens.py: a known Claude Code screen, and its approved plain
    words or None); owner_only (never answered by an agent); unsure ("" or wrap | off_screen |
    partial: an unnumbered menu the parser is not sure of, kept at the Mac); mac_say (the
    approved line for why the prompt, or an at_mac option, stays at the Mac, else ""). pane_width: the
    pane's real width when the caller knows it (tmux #{pane_width}); it decides whether a row of
    an unnumbered menu is a wrapped label, else the widest line on screen stands in for it."""
    if not screen or not screen.strip():
        return {"state": "unknown", "busy": False, "kind": "text", "question": "", "context": [],
                "options": [], "numbered": False, "secret": False, "typed": "", "lines": [],
                "fingerprint": "", "hidden": 0, "scrolled": False, "cancel": False, "gate": False,
                "unclear": False, "about": None, "countdown": None, "footer": "", "title": "",
                "body": [], "screen_id": None, "help": None, "owner_only": False, "unsure": "", "mac_say": "", "ask": "", "screen_say": ""}
    raw = screen.splitlines()
    plain, panel = cut_panel([clean(ln) for ln in raw], raw)
    # The self-blocking countdown changes every second: cut before anything is read from the rows.
    raw, plain, countdown = cut_countdown(raw, plain, colour="\x1b[" in screen)
    state = ps.prompt_state(screen)
    out = {"state": state, "busy": ps.session_busy(screen), "kind": "box", "question": "", "context": [],
           "options": [], "numbered": False, "secret": False, "typed": "",
           "lines": tail_lines(plain, tail), "fingerprint": "", "hidden": 0, "scrolled": False,
           "cancel": False, "gate": False, "unclear": False, "about": None, "countdown": None, "footer": "", "title": "",
                "body": [], "screen_id": None, "help": None, "owner_only": False, "unsure": "", "mac_say": "", "ask": "", "screen_say": ""}
    if state == "typed":
        out["typed"] = _CTRL.sub("", ps.box_text(screen)).replace("\xa0", " ")
        out["fingerprint"] = fingerprint("typed", out["typed"])
        return out
    if state == "empty":
        out["fingerprint"] = fingerprint("empty")
        # Claude Code's suggested next prompt (dim ghost text): nobody typed it (L-300).
        out["suggestion"] = _CTRL.sub("", ps.suggestion(screen)).replace("\xa0", " ")
        return out
    h = _marked_row(raw, plain)
    opts: list[dict] = []
    notes: dict = {}
    width = panel or max((len(x) for x in plain), default=0)
    if h is not None:
        opts = _numbered(plain, h, width) if _OPT_NUM.match(plain[h]) else _plain_menu(plain, h, panel or pane_width or width, notes)
        if sum(1 for o in opts if o["selected"]) != 1:
            opts = []
    if not opts:
        out["kind"] = "text"
        ask = secret_ask(out["lines"])
        out["secret"] = bool(ask)
        out["ask"] = ask  # the terminal's own words for what it asks (the card shows them)
        out["mac_say"] = screens.mac_say("secret", "\n".join(out["lines"][-12:])) if out["secret"] else ""
        out["fingerprint"] = fingerprint("text", *out["lines"][-12:])
        return out
    toggles = False
    if opts[0]["n"] is None:
        opts, toggles = _toggle_menu(plain, opts)
    question, context, top = _dialog(raw, plain, opts[0]["line"], width)
    for o in opts:
        o["label"], o["detail"] = tidy(o["label"]), tidy(o["detail"])
    if opts[0]["n"] is None and not toggles:
        # A known screen's own option names decide what a row is: an option, or the rest of the label
        # above it (Dec 9: the account menu's "Continue, and don't ask again for a →" / "b", at any
        # width, for any accounts, also when the pane's width is unknown or guessed wrong).
        t0, _b0 = _title_body(_drop_noise(plain[top:opts[0]["line"]]), width)
        merged = _join_known(screens.recognise(t0, context + [question], [o["label"] for o in opts]), opts)
        if merged:
            opts = merged
            notes.pop("wrap", None)
    # Not confident (box characters left in a label or the question: text from beside the
    # dialog): plain Yes / No by number, and the card says the details could not be read.
    unclear = _unclear(question) or any(_unclear(o["label"]) or _unclear(o["detail"]) for o in opts)
    # A permission prompt's own question and options never hold a wide gap: one means text
    # from beside the dialog that no divider marked (2026-12-04, "Yes n's independent ...").
    gate0 = bool(_GATE_Q.search(question) or any(_GATE_OPT.search(o["label"]) for o in opts))
    if gate0 and (_SIDE.search(question) or any(_SIDE.search(o["label"]) or _SIDE.search(o["detail"]) for o in opts)):
        unclear = True
    first_words = [(re.match(r"^(yes|no)\b", o["label"], re.I) or [None, ""])[1].lower() for o in opts]
    if unclear:
        for o in opts:
            first = re.match(r"^(yes|no)\b", o["label"], re.I)
            o["label"] = first.group(1).capitalize() if first else (f"Option {o['n']}" if o["n"] is not None else o["label"])
            o["detail"] = ""
        seen: Counter = Counter(o["label"] for o in opts)
        for o in opts:
            if seen[o["label"]] > 1 and o["n"] is not None:
                o["label"] = f"{o['label']} (option {o['n']})"
        if _unclear(question) or (gate0 and _SIDE.search(question)):
            question = ""
    out.update(kind="choice", question=question, context=context[-40:],
               numbered=opts[0]["n"] is not None, unclear=unclear, countdown=countdown)
    out["options"] = [{"n": o["n"], "index": i, "label": o["label"], "detail": o["detail"],
                       "selected": o["selected"], "caution": bool(_CAUTION.search(o["label"])),
                       "free_text": bool(_FREE_TEXT.match(o["label"])),
                       # An option that signs in or asks for a secret: shown, never answered from the
                       # app (2026-12-07: "Change login" no longer sends the whole menu to the Mac).
                       "at_mac": bool(_SECRET.search(o["label"])),
                       # A setting switched with Space ("Also scan shell history  on"), not an answer:
                       # {name, value}; the card shows it as a switch, never as a button (Dec 9).
                       "toggle": o.get("toggle")}
                      for i, o in enumerate(opts)]
    for o in out["options"]:
        if o["toggle"]:
            o["caution"] = o["at_mac"] = False
    # The question itself wants a secret or a sign-in: the whole prompt stays at the Mac.
    out["secret"] = bool(_SECRET.search(question))
    below = plain[opts[-1].get("end", opts[-1]["line"]) + 1:]
    shown_below = [x for x in below if x.strip()]
    hid = next((int(m.group(1)) for ln in below[:4] if (m := _HIDDEN.search(ln))), 0)
    out["hidden"] = hid  # options not on screen ("… +3 models" in a short pane)
    out["scrolled"] = bool(hid) or any(_SCROLL.match(plain[o["line"]]) for o in opts)
    out["footer"] = next((tidy(x).strip() for x in shown_below[:4] if _FOOTER.search(x)), "")
    out["cancel"] = any(_ESC.search(ln) for ln in shown_below[:4])  # its footer says Esc cancels
    if out["cancel"] and _ESC_EXIT.search(out["footer"]) and any(re.match(r"^exit\b", o["label"], re.I) for o in opts):
        # "Esc to exit" beside an "Exit ..." option: Escape does what that option does (quits),
        # which is already its own button; never offered again as a harmless-looking Cancel.
        out["cancel"] = False
    out["gate"] = bool(gate0 or _GATE_Q.search(question) or any(_GATE_OPT.search(o["label"]) for o in opts)
                       or (unclear and any(re.search(r"Do you want|Would you like", c) for c in context)))
    # The screen's own words, for the plain menu card (title, then the body lines), and which
    # known Claude Code screen it is (menuscreens.py), with its approved plain words if any.
    out["title"], out["body"] = _title_body(_drop_noise(plain[top:opts[0]["line"]]), width)
    out["screen_id"] = screens.recognise(out["title"], context + [question], [o["label"] for o in opts])
    if screens.is_permission(out["screen_id"]) is False:
        out["gate"] = False  # a known screen that is no permission ("don't ask again" on the account menu)
    out["help"] = screens.help_for(out["screen_id"], [o["label"] for o in out["options"]], lines=context)
    # A known screen's spoken words after "<name> needs you: it ..." (never "asking for permission"
    # for a screen that is none).
    out["screen_say"] = (out["help"] or {}).get("say") or ""
    # Why an option or the whole prompt stays at the Mac, in the approved words (2026-12-07).
    for o in out["options"]:
        o["mac_say"] = screens.mac_say("secret", o["label"]) if o["at_mac"] else ""
    out["mac_say"] = screens.mac_say("secret", question) if out["secret"] else ""
    out["owner_only"] = bool(out["gate"] or screens.owner_only(out["screen_id"])
                             or any(o["at_mac"] for o in out["options"]))
    # Not sure what the menu is (never guessed at): a row that may be a wrapped label or an
    # option, options off screen, or nothing drawn under the options yet (a half-drawn frame).
    # Only for unnumbered menus, where the answer is arrow keys onto a row's text.
    if not out["numbered"] and not unclear:
        out["unsure"] = ("wrap" if notes.get("wrap") else "off_screen" if out["scrolled"]
                         else "partial" if not shown_below else "")
    about = describe(_drop_noise(plain[top:opts[0]["line"]]), question, width, out["gate"])
    if screens.is_permission(out["screen_id"]) is False and not about.get("kind"):
        about = dict(about, what="", say="")  # a known screen that is no permission is never called one
    out["about"] = about if about["what"] else None
    out["fingerprint"] = fingerprint("choice", *context, *(f"{o['n']}|{o['label']}" for o in opts))
    if unclear and out["gate"]:
        _safe_gate(out, about, first_words)
    return out


# A permission dialog whose kind is known: its option 1 is always plain "Yes" (allow once) and
# its last one "No"; anything between ("Yes, and don't ask again ...") is never guessed at.
_PERMISSION_KINDS = ("command", "edit", "create", "write", "read", "fetch", "search", "tool")
_PLAIN_ASK = {"command": "run a command", "edit": "edit a file", "create": "create a file",
              "write": "write to a file", "read": "read a file", "fetch": "fetch a web page",
              "search": "search the web", "tool": "use a tool"}


def _safe_gate(out: dict, about: dict, first_words: list[str]) -> None:
    """A permission, trust or plan prompt that was not read cleanly: nothing read from the
    pane is shown (no command, no description, no context, no risk line guessed from it), the
    card says only what kind of permission it is, and the only answers are the ones whose keys
    are certain: option 1 "Yes" and the one "No", in a numbered permission dialog. Otherwise
    none: he answers in the session."""
    kind = about.get("kind") or ""
    if kind in _PLAIN_ASK:
        what = f"is asking permission to {_PLAIN_ASK[kind]}"
    elif about.get("what") and kind in ("trust", "plan", "dev_channels", "bypass_mode"):
        what = about["what"]
    else:
        what = "is asking for permission"
    out["about"] = {"kind": kind, "what": what, "say": what, "hint": "", "risk": "", "command": "", "target": ""}
    out["question"], out["context"] = "", []
    opts = out["options"]
    nos = [i for i, w in enumerate(first_words) if w == "no"]
    keep = []
    if (kind in _PERMISSION_KINDS and out["numbered"] and opts and opts[0]["n"] == 1
            and first_words[0] == "yes" and len(nos) == 1 and nos[0] == len(opts) - 1 and len(opts) >= 2):
        keep = [dict(opts[0], label="Yes", detail="", caution=False),
                dict(opts[-1], label="No", detail="", caution=False)]
    out["more_at_mac"] = len(opts) - len(keep)  # options left to the terminal
    out["options"] = keep


def selected_index(view: dict) -> int | None:
    return next((o["index"] for o in view.get("options") or [] if o.get("selected")), None)


def option_for(view: dict, choice) -> dict | None:
    """The option a `choice` names: its number in a numbered menu, else its position (1-based)."""
    try:
        c = int(choice)
    except (TypeError, ValueError):
        return None
    for o in view.get("options") or []:
        if (o["n"] if view.get("numbered") else o["index"] + 1) == c:
            return o
    return None


def first_key(view: dict, opt: dict) -> str:
    """The first key towards picking `opt`: its digit in a numbered menu (Claude Code takes
    a digit as the pick), else one arrow step towards it, or Enter when it is highlighted."""
    if view.get("numbered") and opt["n"] is not None and 1 <= opt["n"] <= 9:
        return str(opt["n"])
    at = selected_index(view)
    if at is None or at == opt["index"]:
        return "Enter"
    return "Down" if opt["index"] > at else "Up"
