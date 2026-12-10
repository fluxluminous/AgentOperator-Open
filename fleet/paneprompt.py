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
- Unnumbered menus ("❯ No, exit / Yes, I trust this folder"): the neighbouring rows whose
  label starts in the same column.
- Anything else: no options; the caller shows the last lines.

Limits: a menu longer than the pane (scrolled) lists only the rows on screen; an option
that opens a text field ("Type something") is listed like any other; a prompt drawn with
another marker than "❯" falls back to plain lines.

Side panels: Claude Code can draw its own panel (the /diff file view) to the
right of the conversation, in the same pane, behind a "│" column. tmux captures the pane
as one screen, so every row carried the panel's text after the dialog's ("Do you want to
proceed? │ 5", "❯ 1. Yes │ 6 > Index stale? ..."). A "│" that sits in one column on many
rows is that divider: every row is cut there, and the dialog is read from the left part.
Box borders and quote bars ("│ q '...'") are stripped from labels and lines. A label that
still holds box characters is not trusted: it is shown as plain Yes / No by its number.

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


# An option that opens a text field in the menu (AskUserQuestion's "Type something."): its
# digit highlights it, typed text replaces the label, Enter sends (seen live on 2.1.322).
_FREE_TEXT = re.compile(r"^(?:type something|type here|type your (?:own )?answer|other)\.?$", re.I)
_HIDDEN = re.compile(r"^\s*…\s*\+(\d+)\s+\S")
_SCROLL = re.compile(r"^\s*(?:❯\s*)?[↑↓]")
_ESC = re.compile(r"\besc(?:ape)?\s+to\s+(?:cancel|exit|go back|close|dismiss)\b", re.I)
# A permission, trust or plan gate: the owner's call only. The app shows it (answered there);
# an agent through MCP never answers it (fleet/apptools.py answer_terminal_prompt).
_GATE_Q = re.compile(r"^(?:Do you want to (?:proceed|make this edit|create|edit|delete|overwrite|write|run|allow|"
                     r"fetch|use|execute)\b|Would you like to proceed\b)|trust this folder|\bpermission|Bypass Permissions mode", re.I)
_GATE_OPT = re.compile(r"don[’']?t ask again|trust this folder|tell Claude what to do differently|auto[- ]approve|"
                       r"switch to (?:auto mode|accept edits)|bypass permissions", re.I)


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


def cut_panel(plain: list[str]) -> tuple[list[str], int | None]:
    """The rows with a side panel cut off (and the divider's column), or unchanged."""
    col = _panel_col(plain)
    if col is None:
        return plain, None
    out = []
    for ln in plain:
        i = _at_col(ln, col)
        out.append(ln[:i].rstrip() if i is not None and ln[i] in _VBAR + _JUNCTION else ln)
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


def _plain_menu(plain: list[str], h: int) -> list[dict]:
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
                continue
            break
        opts.append({"n": None, "label": label, "detail": "", "selected": i == h, "line": i})
        if len(opts) >= MAX_OPTIONS:
            break
    return opts


def _dialog(raw: list[str], plain: list[str], first_opt: int, width: int) -> tuple[str, list[str], int]:
    """(question, context lines, first row of the dialog) above the options."""
    top = None
    stop = max(0, first_opt - 60)
    i = first_opt - 1
    while i >= stop:
        ln = plain[i]
        s = ln.lstrip(" ")
        if s.startswith(MARK) and _on_background(raw[i]):
            break
        if s.startswith(_CONV):
            break
        if ps.RULE.match(ln):
            top = i
        i -= 1
    if top is None:
        top = max(i + 1, first_opt - 12)
    region = plain[top:first_opt]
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


def read(screen: str, tail: int = TAIL_LINES) -> dict:
    """The pane as data. Keys: state (empty | typed | none | unknown), busy, kind (box |
    choice | text), question, context, options [{n, index, label, detail, selected, caution}],
    numbered, secret, typed, lines, fingerprint."""
    if not screen or not screen.strip():
        return {"state": "unknown", "busy": False, "kind": "text", "question": "", "context": [],
                "options": [], "numbered": False, "secret": False, "typed": "", "lines": [],
                "fingerprint": "", "hidden": 0, "scrolled": False, "cancel": False, "gate": False,
                "unclear": False, "about": None}
    raw = screen.splitlines()
    plain, panel = cut_panel([clean(ln) for ln in raw])
    state = ps.prompt_state(screen)
    out = {"state": state, "busy": ps.session_busy(screen), "kind": "box", "question": "", "context": [],
           "options": [], "numbered": False, "secret": False, "typed": "",
           "lines": tail_lines(plain, tail), "fingerprint": "", "hidden": 0, "scrolled": False,
           "cancel": False, "gate": False, "unclear": False, "about": None}
    if state == "typed":
        out["typed"] = _CTRL.sub("", ps.box_text(screen)).replace("\xa0", " ")
        out["fingerprint"] = fingerprint("typed", out["typed"])
        return out
    if state == "empty":
        out["fingerprint"] = fingerprint("empty")
        return out
    h = _marked_row(raw, plain)
    opts: list[dict] = []
    width = panel or max((len(x) for x in plain), default=0)
    if h is not None:
        opts = _numbered(plain, h, width) if _OPT_NUM.match(plain[h]) else _plain_menu(plain, h)
        if sum(1 for o in opts if o["selected"]) != 1:
            opts = []
    if not opts:
        out["kind"] = "text"
        out["secret"] = bool(_SECRET.search("\n".join(out["lines"][-12:])))
        out["fingerprint"] = fingerprint("text", *out["lines"][-12:])
        return out
    question, context, top = _dialog(raw, plain, opts[0]["line"], width)
    for o in opts:
        o["label"], o["detail"] = tidy(o["label"]), tidy(o["detail"])
    # Not confident (box characters left in a label or the question: text from beside the
    # dialog): plain Yes / No by number, and the card says the details could not be read.
    unclear = _unclear(question) or any(_unclear(o["label"]) or _unclear(o["detail"]) for o in opts)
    if unclear:
        for o in opts:
            first = re.match(r"^(yes|no)\b", o["label"], re.I)
            o["label"] = first.group(1).capitalize() if first else (f"Option {o['n']}" if o["n"] is not None else o["label"])
            o["detail"] = ""
        seen: Counter = Counter(o["label"] for o in opts)
        for o in opts:
            if seen[o["label"]] > 1 and o["n"] is not None:
                o["label"] = f"{o['label']} (option {o['n']})"
        if _unclear(question):
            question = ""
    out.update(kind="choice", question=question, context=context[-40:],
               numbered=opts[0]["n"] is not None, unclear=unclear)
    out["options"] = [{"n": o["n"], "index": i, "label": o["label"], "detail": o["detail"],
                       "selected": o["selected"], "caution": bool(_CAUTION.search(o["label"])),
                       "free_text": bool(_FREE_TEXT.match(o["label"]))}
                      for i, o in enumerate(opts)]
    out["secret"] = bool(_SECRET.search(question) or any(_SECRET.search(o["label"]) for o in opts))
    below = plain[opts[-1]["line"] + 1:]
    hid = next((int(m.group(1)) for ln in below[:4] if (m := _HIDDEN.search(ln))), 0)
    out["hidden"] = hid  # options not on screen ("… +3 models" in a short pane)
    out["scrolled"] = bool(hid) or any(_SCROLL.match(plain[o["line"]]) for o in opts)
    out["cancel"] = any(_ESC.search(ln) for ln in [x for x in below if x.strip()][:4])  # its footer says Esc cancels
    out["gate"] = bool(_GATE_Q.search(question) or any(_GATE_OPT.search(o["label"]) for o in opts)
                       or (unclear and any(re.search(r"Do you want|Would you like", c) for c in context)))
    about = describe(plain[top:opts[0]["line"]], question, width, out["gate"])
    out["about"] = about if about["what"] else None
    out["fingerprint"] = fingerprint("choice", *context, *(f"{o['n']}|{o['label']}" for o in opts))
    return out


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
