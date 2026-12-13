"""accountpane: every piece of Claude Code pane text the account switch reads, in one place.

All patterns `fleet.py account` (account.py) matches on a captured tmux pane live here, so
a Claude Code release that changes a wording is one edit. Pure functions, no I/O.

Fail closed: every reader returns None (or "unknown") when its pattern does not match, and
account.py then stops and says what to do by hand. Nothing here guesses.

Verified live (Dec 6, 2026, redmac, Claude Code 2.1.x; see the account-switch skill):
- "Remote Control disconnected" (account change notice, and after Disconnect).
- "/remote-control is active" after `/remote-control <Name>`.
- The `/remote-control` dialog on a connected session: "Disconnect this session",
  "Show QR code", "Continue", cursor "❯" on Continue; Up twice reaches Disconnect.
- "esc to interrupt" below the box while a turn runs.

NOT yet verified (the /login screens on a remote Mac; first live run must confirm, see
.agent/handoff/account-switch-command-2026-12-06.md):
- LOGIN_METHOD_*: the "Select login method" menu and its subscription option.
- LOGIN_LINK: the sign-in URL line (host and path).
- LOGIN_CODE_PROMPT: the "Paste code here if prompted" prompt.
- LOGIN_OK / LOGIN_FAILED: the result lines.
"""

from __future__ import annotations

import re

import panesend as ps

# ---------------------------------------------------------------- patterns (verified)
RUNNING_HINT = "esc to interrupt"
# The notices as Claude Code prints them, never the same words quoted in a message or a
# skill shown in the pane (a quote, backtick or apostrophe right before them).
RC_ACTIVE = re.compile(r"(?<![\"'`])/remote-control is active")
RC_DISCONNECTED = re.compile(r"(?<![\"'`])Remote Control disconnected")
RC_DIALOG_MARKS = ("Disconnect this session", "Continue")  # both must show for the dialog
RC_DISCONNECT_OPTION = "Disconnect this session"
SELECTED = "❯"
# The last /remote-control command echoed in the conversation, with the whole name given:
# words joined by single spaces, any punctuation ("The Surveyor", "TideOS (Blue Mac)",
# "1999_CORE"). A pane may show a side panel to the right (padding, then "│"), so the name
# ends at the line end, at two or more spaces, or at a "│".
RC_COMMAND = re.compile(r"❯ /remote-control(?: ([^\s│]+(?: [^\s│]+)*))?(?=[ \t]{2,}|[ \t]*│|[ \t]*$)",
                        re.M)

# ---------------------------------------------------------------- patterns (UNVERIFIED)
LOGIN_METHOD_MENU = "Select login method"
LOGIN_METHOD_SUBSCRIPTION = "Claude account with subscription"
LOGIN_LINK = re.compile(r"https://(?:claude\.ai|claude\.com|console\.anthropic\.com)/\S*oauth/authorize\?\S+")
LOGIN_CODE_PROMPT = re.compile(r"Paste code here", re.I)
LOGIN_OK = re.compile(r"Login successful", re.I)
LOGIN_FAILED = re.compile(r"(?:OAuth error|Login failed|Invalid code)", re.I)
LOGIN_CONTINUE = re.compile(r"Press Enter to continue", re.I)


def plain(screen: str) -> list[str]:
    return ps.plain_lines(screen)


def busy(screen: str) -> bool:
    """A turn is drawn: "esc to interrupt" near the bottom, or the spinner above the box."""
    tail = plain(screen)[-15:]
    return any(RUNNING_HINT in ln for ln in tail) or ps.session_busy(screen)


def box(screen: str) -> str:
    """"empty" | "typed" | "none" (no input box: a menu or dialog shows)."""
    return ps.prompt_state(screen) if screen else "none"


def box_holds_exactly(screen: str, text: str) -> bool:
    """The input box shows exactly `text` (typed by us), compared without spacing changes."""
    if box(screen) != "typed":
        return False
    return " ".join(ps.box_text(screen).split()) == " ".join(text.split())


def count(screen: str, pattern: re.Pattern) -> int:
    return sum(len(pattern.findall(ln)) for ln in plain(screen))


def _last(pattern: re.Pattern, text: str) -> int:
    pos = -1
    for m in pattern.finditer(text):
        pos = m.start()
    return pos


def rc_state(scrollback: str) -> str:
    """"active" | "disconnected" | "unknown", from the last Remote Control notice in the pane."""
    text = "\n".join(plain(scrollback))
    on, off = _last(RC_ACTIVE, text), _last(RC_DISCONNECTED, text)
    if on < 0 and off < 0:
        return "unknown"
    return "active" if on > off else "disconnected"


def last_rc_command(scrollback: str) -> str | None:
    """None: no /remote-control typed in view. "": a bare one. Else the name given."""
    found = RC_COMMAND.findall(ps.ANSI.sub("", scrollback or "").replace("\r", ""))
    return found[-1] if found else None


DIALOG_ROWS = 15  # a dialog is drawn at the bottom of the pane, where the input box was


def rc_dialog(screen: str) -> bool:
    """The /remote-control dialog shows: no input box, and its options near the bottom."""
    if not screen or box(screen) != "none":
        return False
    text = "\n".join(plain(screen)[-DIALOG_ROWS:])
    return all(m in text for m in RC_DIALOG_MARKS)


def selected_line(screen: str) -> str | None:
    """The menu line the cursor is on: the LAST line starting with ❯ that is not the input
    box (earlier ❯ lines are prompts echoed in the conversation), else None."""
    lines = plain(screen)
    boxed = ps.box_index(lines)
    for i in range(len(lines) - 1, -1, -1):
        ln = lines[i]
        if i == boxed:
            continue
        s = ln.strip()
        if s.startswith(SELECTED) and len(s) > 1:
            return s[1:].strip()
    return None


def disconnect_selected(screen: str) -> bool:
    if not rc_dialog(screen):
        return False
    sel = selected_line(screen)
    return bool(sel) and RC_DISCONNECT_OPTION in sel


# ---------------------------------------------------------------- /login (unverified)
def login_menu(screen: str) -> bool:
    return LOGIN_METHOD_MENU in "\n".join(plain(screen))


def subscription_selected(screen: str) -> bool:
    sel = selected_line(screen)
    return bool(sel) and LOGIN_METHOD_SUBSCRIPTION in sel


def login_link(joined: str) -> str | None:
    """The sign-in URL from a pane captured with -J (wrapped lines joined), else None."""
    found = LOGIN_LINK.findall(ps.ANSI.sub("", joined or ""))
    return found[-1] if found else None


def code_prompt(screen: str) -> bool:
    return bool(LOGIN_CODE_PROMPT.search("\n".join(plain(screen))))


def login_marks(screen: str) -> tuple[int, int]:
    """(how many "Login successful", how many failure lines) the pane shows. Compared with
    the counts from before the code was typed, so an old line never counts."""
    text = "\n".join(plain(screen))
    return len(LOGIN_OK.findall(text)), len(LOGIN_FAILED.findall(text))


def login_continue(screen: str) -> bool:
    return bool(LOGIN_CONTINUE.search("\n".join(plain(screen))))
