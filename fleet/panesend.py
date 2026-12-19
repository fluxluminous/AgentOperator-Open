"""panesend: type a message into a Claude Code tmux pane, and know whether it was submitted.

Shared by the two senders that type into the owner's agent terminals: fleet.py (`_wake`, the
inbox nudge, persona create; sync) and the voice bridge (voice/bridge/app/relay.py, async,
which imports this file from the repo's fleet/ folder). stdlib only, no I/O: it reads a
captured pane and decides; each sender does its own tmux and transcript I/O and drives
`Submit` with what it sees.

Learned 2026-11-11 (docs/wiki/LESSONS.md):
- Text typed with `tmux send-keys -l` past about 1 KB loses its first 1022 bytes: Claude
  Code takes that first read as a paste, shows "[Pasted text #N]" and drops it on submit.
  Text now goes in as ONE bracketed paste (`set-buffer` + `paste-buffer -p`), which keeps
  every byte (long ones arrive as <pasted_content> in the prompt) and makes the Enter after
  it a plain keypress.
- Enter did not always submit (a load spike, load average near 285). The relay counted
  as delivered, but the slow terminal had not
  drawn them yet; they then sat unsent for 12 minutes and held every later message.
  Delivered now needs positive evidence: the prompt in the transcript, our words echoed
  above the box, or the box seen holding our words and then letting go.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import time
from dataclasses import dataclass
from pathlib import Path

ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[()][A-Za-z0-9]|\x1b[=>]")
# The input box's top rule can carry a title ("──── Agent Operator ─"), so only the
# start of the line has to be rule characters.
RULE = re.compile(r"^\s*[─━]{10,}")
# The box's top rule with a long session title on it keeps only one rule character before the
# title: "─ [fleet] You have 1 unread ... (Branch) ─" (OperatorLab, 2026-12-09). Read as no box,
# the idle pane was "a menu is open": wakes were held for hours and "tokens" in the task rows
# under the box made a false "password or code" card.
# Any title of any length: cut short ("…", no closing rule) or wrapped onto a second row that
# ends in rule characters.
TOP_RULE = re.compile(r"^\s*(?:[─━]{10,}|[─━]{1,9} \S.*$)")
_RULE_TAIL = re.compile(r"\S [─━]+\s*$")
PROMPT_CHARS = ("❯", ">")
PLACEHOLDER = re.compile(r"\[Pasted text #\d+[^\]]*\]")
_PASTE_WRAP = re.compile(r"^\s*<pasted_content[^>]*>\s*(.*?)\s*</pasted_content[^>]*>\s*$", re.S)
# Text the fleet types into a pane starts with a lowercase tag: "[fleet] You have 1 unread fleet
# inbox message ...", "[live handoff] ...", "[clock] ...". Claude Code may title a session from
# its first prompt (a copy made after an account change: "<first prompt> (Branch)"), so such a
# title is never a session's name (OperatorLab, 2026-12-09).
_FLEET_TAG = re.compile(r"^\s*\[[a-z][a-z0-9 _:.-]{0,40}\]")
_BRANCH = re.compile(r"\s*\(Branch\)\s*$")


def fleet_typed(text: str | None) -> bool:
    """Is this the start of a message the fleet types into panes (a nudge), not a name?"""
    return bool(_FLEET_TAG.match(str(text or "")))


def branch_title(text: str | None) -> bool:
    """Claude Code's automatic title for a copied session: "<first prompt> (Branch)"."""
    return bool(_BRANCH.search(str(text or "")))

# Submit policy (seconds after the first Enter).
RETRY_AT = (1.5, 4.0, 8.0, 15.0)  # Enter again, only while our words are visibly in the box
NOT_SUBMITTED_AT = 4.0  # still ours this long: say "typed, not submitted yet"
STUCK_AFTER = 20.0      # still not taken after the retries: stuck, say so plainly
# A patient sender (the voice bridge; the owner waits on the bubble, not on a blocking call) keeps
# pressing Enter while the box holds exactly its own words, then gives up and says so. Never
# a question for words it typed itself (the owner, 2026-11-19)
# OperatorLab, 2026-11-19 2:21 AM: Claude Code took
# 50 s to take an Enter; the old policy stopped at 15 s and asked him.
PATIENT_RETRY_AT = (25.0, 40.0, 60.0, 90.0, 120.0, 180.0)
GIVE_UP_AFTER = 240.0   # still exactly ours this long: not sent (GAVE_UP), his words kept
LET_GO = 1.0            # box held our words, then empty this long while the session works: taken
QUIET_LET_GO = 8.0      # ... empty this long with no sign at all: taken (or, once stuck, cleared)
NOT_SEEN_AFTER = 60.0   # never saw our words nor any sign the terminal took them: not sent

# Submit.step results
WAIT, ENTER, NOT_SUBMITTED, STUCK, DELIVERED, CLEARED, NOT_SEEN, GAVE_UP = (
    "wait", "enter", "not_submitted", "stuck", "delivered", "cleared", "not_seen", "gave_up")
FINAL = (DELIVERED, CLEARED, NOT_SEEN, GAVE_UP)

WHY = {  # plain words, for a stuck message (the senders' reason lines)
    "ours": "typed in the terminal, but Enter did not send it",
    "other": "other text is in the terminal's box with it",
    "menu": "the terminal is showing a menu or a question",
}


# --------------------------------------------------------------------------
# Reading a captured pane (pure)
# --------------------------------------------------------------------------
def plain_lines(screen: str) -> list[str]:
    return [ANSI.sub("", ln) for ln in (screen or "").splitlines()]


def box_index(plain: list[str]) -> int | None:
    """Line index of the input box's prompt row (a prompt char under a rule), else None."""
    for i in range(len(plain) - 1, 0, -1):
        if not plain[i].lstrip().startswith(PROMPT_CHARS):
            continue
        if TOP_RULE.match(plain[i - 1]):
            return i
        if (i >= 2 and _RULE_TAIL.search(plain[i - 1]) and not RULE.match(plain[i - 2])
                and TOP_RULE.match(plain[i - 2])):
            return i  # a title wrapped onto a second row
        if _RULE_TAIL.search(plain[i - 1]) and not plain[i - 1].lstrip().startswith(PROMPT_CHARS) \
                and any(RULE.match(ln) for ln in plain[i + 1:i + 1 + BOX_ROWS_MAX]):
            # A title as wide as the pane leaves no rule character before it, only one after:
            # " [fleet] You have 1 unread ... prompt.… ─" over "❯ <his text>" and the box's full
            # bottom rule (Sketch2CNC on goldmac, 2026-12-09, 4 AM: read as a one-option menu).
            return i
    return None


BOX_ROWS_MAX = 20  # the most rows of typed text looked through for the box's bottom rule


def _cells(seg: str) -> list[tuple[str, bool, bool]]:
    """(char, dim, reverse) for every visible character of seg, from its SGR codes."""
    dim = rev = False
    out = []
    i = 0
    while i < len(seg):
        m = ANSI.match(seg, i)
        if not m:
            out.append((seg[i], dim, rev))
            i += 1
            continue
        code = m.group(0)
        if code.startswith("\x1b[") and code.endswith("m"):
            params = code[2:-1].split(";")
            k = 0
            while k < len(params):
                p = params[k]
                if p in ("38", "48", "58"):  # extended colour: skip its arguments
                    k += 3 if params[k + 1:k + 2] == ["5"] else 5
                    continue
                if p == "2":
                    dim = True
                elif p == "22":
                    dim = False
                elif p == "7":
                    rev = True
                elif p == "27":
                    rev = False
                elif p in ("", "0"):
                    dim = rev = False
                k += 1
        i = m.end()
    return out


def _is_ghost(seg: str, cursor_ok: bool) -> bool | None:
    """Is the text drawn in seg Claude Code's dim ghost text (a placeholder hint or a suggested
    next prompt), not typed? None when seg shows nothing. Ghost: every visible character is dim,
    except the cursor cell (reverse video) on its FIRST character when cursor_ok: an empty box
    draws the cursor at its start, over the suggestion's first letter (bluemac RETRO_CORE,
    2026-12-17: "\\x1b[7mL\\x1b[0;2met's do the bench test tomorrow."). Typed text is drawn
    normal; its cursor sits at its end or inside it, never before dim text."""
    vis = [c for c in _cells(seg) if c[0] not in " \xa0"]
    if not vis:
        return None
    if cursor_ok and vis[0][2] and not vis[0][1]:
        vis = vis[1:]
        if not vis:
            return False  # one character under the cursor and nothing else: read as typed
    return all(d for _, d, _ in vis)


def read_box(screen: str) -> dict:
    """THE reader of Claude Code's input box (every fleet and bridge path goes through it, by
    prompt_state and box_text). screen must be captured WITH colours (tmux capture-pane -e):
    without them a suggested next prompt looks exactly like typed text (L-299, L-300).

    {"state": "empty" | "typed" | "none", "text": what someone typed (plain, '' unless typed),
     "suggestion": the dim ghost text Claude Code shows in an EMPTY box ('' if none)}."""
    raw = (screen or "").splitlines()
    plain = [ANSI.sub("", ln) for ln in raw]
    box = box_index(plain)
    if box is None:
        return {"state": "none", "text": "", "suggestion": ""}
    rest_raw = raw[box].split(PROMPT_CHARS[0], 1)[-1] if PROMPT_CHARS[0] in raw[box] else raw[box]
    rows = [(rest_raw, plain[box].lstrip()[1:])]
    for j in range(box + 1, len(plain)):
        if RULE.match(plain[j]):
            break
        rows.append((raw[j], plain[j]))
    ghost, typed = [], []
    for n, (r, p) in enumerate(rows):
        g = _is_ghost(r, cursor_ok=n == 0)
        if g is None:
            continue
        (ghost if g else typed).append(" ".join(p.replace("\xa0", " ").split()))
    if typed:
        return {"state": "typed", "text": " ".join(x for x in (p.strip() for _, p in rows) if x),
                "suggestion": ""}
    return {"state": "empty", "text": "", "suggestion": " ".join(x for x in ghost if x)}


def prompt_state(screen: str) -> str:
    """Classify the Claude Code input box on a captured pane (with ANSI codes).

    "empty": the input box is visible and has no typed text (a dim placeholder
             hint or suggested next prompt counts as empty).
    "typed": someone has text in the input box.
    "none":  no input box (a menu, dialog or permission prompt is showing).
    """
    return read_box(screen)["state"]


def box_text(screen: str) -> str:
    """Plain text currently in the input box ('' when empty or none)."""
    return read_box(screen)["text"]


def suggestion(screen: str) -> str:
    """The suggested next prompt (dim ghost text) an empty box shows, else ''."""
    return read_box(screen)["suggestion"]


def session_busy(screen: str) -> bool:
    """True if a spinner line ("✻ Pondering…", "✻ Waiting for 2 background agents…")
    sits directly above the input box. Everything below the prompt (status line,
    background agent rows) is ignored."""
    plain = plain_lines(screen)
    box = box_index(plain)
    if box is None:
        return False
    for j in range(box - 2, max(-1, box - 7), -1):
        raw = plain[j]
        line = raw.strip()
        # Skipped: blank lines, a right-aligned notice ("You've used 79% of your weekly
        # limit", drawn far right) and a "⎿ Tip: ..." line under the spinner.
        if not line or len(raw) - len(raw.lstrip()) > 20 or line.startswith("⎿"):
            continue
        return line[:1] in "✻✶✳✢✽✺·*" and "…" in line
    return False


def norm(s: str) -> str:
    """Lowercase, punctuation dropped, whitespace collapsed (for matching prompts)."""
    return " ".join(re.sub(r"[^\w\s]", " ", s or "").split()).lower()


def unwrap_paste(text: str) -> str:
    """A long pasted prompt reaches the transcript as <pasted_content id=..>text</..>."""
    m = _PASTE_WRAP.match(text or "")
    return m.group(1) if m else text


def is_ours(box: str, text: str) -> bool:
    """Is what the box shows (plain) our message, or part of it? A paste placeholder
    counts (we only type into an empty box, so a placeholder that appears is ours)."""
    if not box:
        return False
    if PLACEHOLDER.search(box):
        return True
    b, t = norm(box), norm(text)
    if not b or not t:
        return False
    head = t[:24]
    if head in b:
        return True
    # A slow terminal mid-draw, or a long text scrolled so the box shows only its end.
    return len(b) >= min(12, len(t)) and b in t


def is_exactly(box: str, text: str) -> bool:
    """Is what the box shows (plain) exactly our message and nothing else? Compared without
    case, punctuation or any whitespace (the box wraps long lines, and the senders type a
    multi-line message as one line). A box holding only paste placeholders counts: it shows
    no words to compare, and we only paste into an empty box. Enter is pressed again only on
    this, so words someone added to ours are never sent for them."""
    if not box:
        return False
    if PLACEHOLDER.search(box):
        return not PLACEHOLDER.sub("", box).strip()
    squash = lambda x: "".join(norm(x).split())  # noqa: E731
    return bool(squash(text)) and squash(box) == squash(text)


# Leftover text in the input box (the owner, Dec 15, about 10:20 PM: never one case where text left in
# Claude's box was worth keeping over his new message). The sender no longer waits on it: our own
# unsent message there is sent first (Enter), anything else is cleared, then the new one goes in.
# A menu, a question or a permission dialog is never touched (prompt_state "none" is not "typed").
LEFTOVER_ACTS_MAX = 3   # leftovers handled per delivery before it falls back to waiting
CLEAR_KEYS_MAX = 12     # line-kill keys per clear


def leftover_ours(box: str, digests=(), digest=None) -> bool:
    """Is the leftover in the box our own unsent message? A fleet-typed message ("[fleet ..."), a
    box of paste placeholders only (we paste; nothing to compare), or words whose digest (digest(),
    the owner-quote digest) is one of ours: a message this sender typed there before."""
    box = str(box or "").strip()
    if not box:
        return False
    if fleet_typed(box) or (PLACEHOLDER.search(box) and not PLACEHOLDER.sub("", box).strip()):
        return True
    return bool(digest) and digest(box) in set(digests or ())


# What to do with text left in an idle box (Dec 17, L-299). One rule
# for the delivery paths and the fleet's unsent-text pass:
#   submit     our own text (a message the fleet or the bridge typed for delivery) that never became
#              a turn: sending it was already decided.
#   clear      a copy of something already delivered (the transcript has it as a turn).
#   set_aside  anything else (unknown origin, e.g. typed at the keyboard): never sent, never lost;
#              saved under the fleet's state folder, then cleared, and he is told once.
# A fleet inbox nudge is the same words every time, so it is never "already delivered": a nudge in
# the box is always submitted (harmless when the inbox is empty).
NUDGE_LINE = re.compile(r"^\s*\[fleet\] You have \d+ unread fleet inbox message")


def leftover_rule(box: str, ours: bool, delivered: bool) -> str:
    """'submit' | 'clear' | 'set_aside' for the text in an idle box (see above)."""
    if NUDGE_LINE.match(str(box or "")):
        return "submit"
    if delivered:
        return "clear"
    return "submit" if ours else "set_aside"


def delivered_recently(path, box: str, window: int = 512 * 1024) -> bool:
    """Is the box's text already a turn in the transcript's last `window` bytes?"""
    if not path or not str(box or "").strip():
        return False
    try:
        size = os.path.getsize(path)
    except OSError:
        return False
    return transcript_has(path, max(0, size - window), box)


SET_ASIDE_LOG = Path.home() / ".agentoperator" / "fleet" / "set-aside.jsonl"


def _set_aside_file(path=None) -> Path:
    return Path(path or os.environ.get("AO_SET_ASIDE_LOG") or SET_ASIDE_LOG)


def set_aside_void_file(path=None) -> Path:
    """The void list beside the set-aside log (set-aside-void.jsonl): one row {id, reason, ts} per
    line that must never be sent (Dec 17, L-301: Claude Code's suggested prompts were set aside as
    his text). Rows are never deleted; a void row is only marked."""
    p = _set_aside_file(path)
    return p.with_name(p.stem + "-void.jsonl")


def _words(text) -> str:
    return " ".join(str(text or "").split())


def set_aside(sid: str, pane: str, text: str, by: str, machine: str = "",
              path: Path | None = None) -> str:
    """Save a line of unknown origin before it is cleared from a box. Returns its id ('' if it
    could not be saved: the caller must then leave the text where it is). The same words for the
    same session are saved once (L-301: one misread suggestion was saved 168 times, one notice
    each): a repeat returns the first row's id, so it is never told again."""
    p = _set_aside_file(path)
    words = _words(text)
    rows = set_aside_rows(p)
    for r in rows:
        if str(r.get("sid") or "") == str(sid or "") and _words(r.get("text")) == words:
            return str(r["id"])
    # Unique per row: two lines saved in one millisecond by one process must never share an id
    # (a void mark or a send names exactly one line).
    taken, ms = {str(r.get("id")) for r in rows}, int(time.time() * 1000)
    rid = f"sa-{ms:x}-{os.getpid() % 1000}"
    while rid in taken:
        ms += 1
        rid = f"sa-{ms:x}-{os.getpid() % 1000}"
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        with p.open("a") as f:
            f.write(json.dumps({"id": rid, "ts": round(time.time(), 3), "sid": str(sid or ""),
                                "pane": str(pane or ""), "machine": machine, "by": by,
                                "text": str(text)}) + "\n")
            f.flush()
            os.fsync(f.fileno())
    except OSError:
        return ""
    return rid


def set_aside_voids(path: Path | None = None) -> dict:
    """{id: {"reason", "ts"}} from the void list (the first mark of an id stands)."""
    out = {}
    try:
        lines = set_aside_void_file(path).read_text().splitlines()
    except OSError:
        return out
    for ln in lines:
        with contextlib.suppress(ValueError):
            r = json.loads(ln)
            if isinstance(r, dict) and r.get("id") and r["id"] not in out:
                out[str(r["id"])] = {"reason": str(r.get("reason") or ""), "ts": r.get("ts")}
    return out


def set_aside_void(ids, reason: str, path: Path | None = None) -> list:
    """Mark set-aside rows void (never sent, never told). Returns the ids newly marked."""
    have = set_aside_voids(path)
    new = [str(i) for i in dict.fromkeys(ids or ()) if i and str(i) not in have]
    if not new:
        return []
    vp = set_aside_void_file(path)
    vp.parent.mkdir(parents=True, exist_ok=True)
    now = round(time.time(), 3)
    with vp.open("a") as f:
        for i in new:
            f.write(json.dumps({"id": i, "reason": str(reason or "void"), "ts": now}) + "\n")
        f.flush()
        os.fsync(f.fileno())
    return new


def set_aside_rows(path: Path | None = None) -> list:
    """Every set-aside row, oldest first; a void one carries "void": {reason, ts}."""
    try:
        lines = _set_aside_file(path).read_text().splitlines()
    except OSError:
        return []
    voids = set_aside_voids(path)
    out = []
    for ln in lines:
        with contextlib.suppress(ValueError):
            r = json.loads(ln)
            if isinstance(r, dict) and r.get("id"):
                if r["id"] in voids:
                    r["void"] = voids[r["id"]]
                out.append(r)
    return out


def clear_key(key: str, before: str, after: str) -> str:
    """The next line-kill key: Ctrl+U kills to the line start; when it changed nothing, the text is
    after the cursor, so Ctrl+K (and back)."""
    if after != before:
        return "C-u"
    return "C-k" if key == "C-u" else "C-u"


def echo_count(screen: str, text: str) -> int:
    """How many prompt rows above the input box show our words (a submitted or queued
    prompt is drawn as "❯ words" in the conversation)."""
    plain = plain_lines(screen)
    box = box_index(plain)
    if box is None:
        return 0
    head = norm(text)[:24]
    if len(head) < 6:
        return 0  # too short to tell apart from anything else
    n = 0
    for ln in plain[:box - 1]:
        s = ln.lstrip()
        if s.startswith(PROMPT_CHARS) and head in norm(s[1:])[:len(head) + 40]:
            n += 1
    return n


@dataclass
class PaneView:
    box: str          # "ours" | "empty" | "other" | "none" | "unknown"
    busy: bool = False
    echo: bool = False  # more rows above the box show our words than before we typed
    exact: bool = True  # "ours": the box holds exactly our words (not partly drawn, nothing added)


def view(screen: str | None, text: str, echo_before: int = 0) -> PaneView:
    if not screen:
        return PaneView("unknown")  # the capture failed: never read as "the box let go"
    st = prompt_state(screen)
    if st == "none":
        return PaneView("none")
    busy = session_busy(screen)
    echo = echo_count(screen, text) > echo_before
    if st == "empty":
        return PaneView("empty", busy, echo)
    box = box_text(screen)
    if not is_ours(box, text):
        return PaneView("other", busy, echo)
    return PaneView("ours", busy, echo, is_exactly(box, text))


# --------------------------------------------------------------------------
# The transcript side (pure; the senders read the bytes)
# --------------------------------------------------------------------------
def record_prompt(rec: dict) -> str | None:
    """The prompt text a transcript record carries: a user prompt, a prompt absorbed into a
    running turn (queued_command attachment) or one queued while busy (queue-operation)."""
    if not isinstance(rec, dict):
        return None
    t = rec.get("type")
    if t == "user" and not rec.get("isSidechain") and not rec.get("isMeta"):
        c = (rec.get("message") or {}).get("content")
        if isinstance(c, str):
            return c
        if isinstance(c, list):
            if any(isinstance(b, dict) and b.get("type") == "tool_result" for b in c):
                return None
            return "\n".join(b.get("text") or "" for b in c if isinstance(b, dict) and b.get("type") == "text")
        return None
    if t == "attachment":
        a = rec.get("attachment") or {}
        if a.get("type") == "queued_command" and isinstance(a.get("prompt"), str):
            return a["prompt"]
    if t == "queue-operation" and rec.get("operation") == "enqueue" and isinstance(rec.get("content"), str):
        return rec["content"]
    return None


def prompt_matches(prompt: str | None, text: str) -> bool:
    if not prompt:
        return False
    want = norm(text)[:60]
    got = norm(unwrap_paste(prompt))
    return bool(want) and (got.startswith(want) or want in got[:600])


def transcript_has(path, offset: int, text: str, cap: int = 4 << 20) -> bool:
    """Did the transcript gain a record with our prompt after byte `offset`? (sync; fleet)"""
    if not path:
        return False
    try:
        with open(path, "rb") as f:
            f.seek(offset)
            data = f.read(cap)
    except OSError:
        return False
    for ln in data.split(b"\n"):
        if not ln.strip():
            continue
        try:
            rec = json.loads(ln)
        except (ValueError, UnicodeDecodeError):
            continue
        if prompt_matches(record_prompt(rec), text):
            return True
    return False


# --------------------------------------------------------------------------
# Submit policy (pure, unit tested; both senders drive it)
# --------------------------------------------------------------------------
class Submit:
    """After the first Enter: what to do on each look at the pane.

    Delivered needs evidence: the transcript has our prompt, our words show above the box
    (submitted or queued), or the box held our words and let go (while the session works,
    or for QUIET_LET_GO with no sign at all). Enter is pressed again on RETRY_AT only while
    our words are visibly in the box, never on someone else's text, never on an empty box,
    and the words are never typed again. Still not taken at STUCK_AFTER: STUCK (once); the
    caller keeps looking (bridge) or reports it (fleet). Once stuck, a box that empties
    without evidence was cleared by hand: CLEARED. Our words never seen and no evidence
    for NOT_SEEN_AFTER: NOT_SEEN (the terminal never showed them).

    Enter is pressed again only while the box holds exactly our words (`PaneView.exact`); a
    box with our words and more, held that long, is STUCK as "other". `patient` (the bridge):
    while the box holds exactly our words it is never STUCK; Enter goes on at
    PATIENT_RETRY_AT, and still there at GIVE_UP_AFTER is GAVE_UP (not sent; the caller says
    so and keeps his words). A busy Mac that looks late loses no retry: each overdue one is one
    press on its own look, and GAVE_UP needs every retry pressed and the same quiet wait after
    the last one as on time (a loaded bridge, load 500, must not give up after two presses)."""

    def __init__(self, text: str, t0: float, retry_at=None, stuck_after: float | None = None,
                 seen: bool = False, patient: bool = False):
        self.text = text
        self.t0 = t0
        self.patient = patient
        # Timings are read from the module when a submit starts (tests shorten them).
        self.retry_at = list(RETRY_AT if retry_at is None else retry_at)
        self.base = len(self.retry_at)  # presses past these are the patient tail
        if patient:
            self.retry_at += [t for t in PATIENT_RETRY_AT if not self.retry_at or t > self.retry_at[-1]]
        self.give_up_after = GIVE_UP_AFTER
        # The wait after the last retry before giving up, kept however late that retry went.
        self.give_up_grace = max(0.0, GIVE_UP_AFTER - (self.retry_at[-1] if self.retry_at else 0.0))
        self.last_press = 0.0
        self.stuck_after = STUCK_AFTER if stuck_after is None else stuck_after
        self.t_said, self.t_let_go, self.t_quiet, self.t_not_seen = (
            NOT_SUBMITTED_AT, LET_GO, QUIET_LET_GO, NOT_SEEN_AFTER)
        self.seen = seen          # our words were seen in the box (before Enter, or since)
        self.empty_since = None   # when the box went empty after holding our words
        self.empty_looks = 0
        self.presses = 0          # Enter pressed again
        self.said = False         # NOT_SUBMITTED returned
        self.stuck = False
        self.long = False         # into the patient tail: a box that empties needs evidence
        self.why = None           # "ours" | "other" | "menu" while not taken
        self.result = None

    def step(self, now: float, v: PaneView | None, in_transcript: bool = False) -> str:
        r = self._step(now - self.t0, now, v or PaneView("unknown"), in_transcript)
        if r in FINAL:
            self.result = r
        return r

    def _step(self, el: float, now: float, v: PaneView, tx: bool) -> str:
        if tx:
            return DELIVERED
        if v.box == "ours":
            self.seen, self.why = True, ("ours" if v.exact else "other")
            self.empty_since, self.empty_looks = None, 0
            if not v.exact:
                return self._late(el)  # partly drawn, or someone added to it: never Enter on that
            if self.retry_at and el >= self.retry_at[0]:
                self.retry_at.pop(0)  # overdue ones go one per look, never skipped
                self.presses += 1
                self.last_press = el
                self.long = self.presses > self.base
                return ENTER
            if self.patient:
                if not self.retry_at and el >= self.give_up_after and el - self.last_press >= self.give_up_grace:
                    return GAVE_UP
                return self._said(el)
            return self._late(el)
        if v.box == "empty":
            if v.echo:
                return DELIVERED
            if not self.seen:
                return NOT_SEEN if el >= self.t_not_seen else WAIT
            if self.empty_since is None:
                self.empty_since = now
            self.empty_looks += 1
            gone = now - self.empty_since
            if self.empty_looks >= 2 and gone >= self.t_let_go and v.busy and not self.stuck:
                return DELIVERED
            if gone >= self.t_quiet:
                # After many swallowed Enters, words that vanish with no sign the terminal
                # took them were cleared by hand, as once stuck.
                return CLEARED if self.stuck or self.long else DELIVERED
            return WAIT
        self.empty_since, self.empty_looks = None, 0
        if v.box == "other":
            self.why = "other"
            return self._late(el)
        if v.box == "none":
            self.why = "menu"
            return self._late(el)
        return WAIT  # unknown: a failed capture tells us nothing

    def _late(self, el: float) -> str:
        if not self.stuck and el >= self.stuck_after:
            self.stuck = True
            return STUCK
        return self._said(el)

    def _said(self, el: float) -> str:
        if not self.said and not self.stuck and self.why == "ours" and el >= self.t_said:
            self.said = True
            return NOT_SUBMITTED
        return WAIT

    def poll(self) -> float:
        """Seconds to the next look."""
        return 1.0 if self.stuck or self.long else 0.3


# --------------------------------------------------------------------------
# How text goes in, and one sender at a time per pane
# --------------------------------------------------------------------------
def paste_args(pane: str, text: str, buffer: str) -> list[list[str]]:
    """tmux argument lists that put `text` into the pane as ONE bracketed paste (never
    send-keys -l: past ~1 KB Claude Code drops the start). -d deletes the buffer after."""
    return [["set-buffer", "-b", buffer, "--", text],
            ["paste-buffer", "-p", "-d", "-b", buffer, "-t", pane]]


LOCK_DIR = Path(os.environ.get("AO_PANE_LOCK_DIR") or Path.home() / ".agentoperator" / "fleet" / "locks")


def lock_acquire(pane: str, timeout: float = 30.0, lock_dir: Path | None = None):
    """Only one sender types into a pane at a time (two launchd jobs' fleet wakes at the
    same minute were merged into one prompt; the bridge and fleet type into the same panes).
    Returns the held lock (pass it to lock_release), or None after `timeout`."""
    import fcntl
    d = Path(lock_dir or LOCK_DIR)
    try:
        d.mkdir(parents=True, exist_ok=True)
        f = open(d / ("pane-" + re.sub(r"[^\w.-]", "_", pane) + ".lock"), "w")
    except OSError:
        return contextlib.nullcontext()  # no lock dir: type unlocked rather than not at all
    deadline = time.monotonic() + timeout
    while True:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return f
        except OSError:
            if time.monotonic() >= deadline:
                f.close()
                return None
            time.sleep(0.2)


def lock_release(lock) -> None:
    if lock is None or isinstance(lock, contextlib.nullcontext):
        return
    try:
        lock.close()  # closing the file drops the flock
    except OSError:
        pass


@contextlib.contextmanager
def pane_lock(pane: str, timeout: float = 30.0, lock_dir: Path | None = None):
    """with pane_lock(pane) as held: ... (held is False when it timed out)."""
    lock = lock_acquire(pane, timeout, lock_dir)
    try:
        yield lock is not None
    finally:
        lock_release(lock)


def file_size(path) -> int:
    try:
        return os.path.getsize(path) if path else 0
    except OSError:
        return 0
