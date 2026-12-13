"""devchannels: a persona's development channels, and the warning screen they bring.

Why (the owner, 2026-12-06): TideOS talks to Tidebot on a client's computer over its own Discord
channel plugin (plugin:discord@discord-link). A plugin that is not on Claude Code's approved
channels list loads only with --dangerously-load-development-channels, and that flag shows a
warning screen at every launch that waits for one keypress. Until now a fleet restart or a
revive brought TideOS back without the flag, so without its link.

personas.json "dev_channels": ["plugin:<name>@<marketplace>" | "server:<name>", ...] is passed
on every fleet launch of that persona (create's builder `_claude_launch`, so revive, restart and
move) as `--dangerously-load-development-channels <value> <value>` (the CLI's flag takes several
space-separated values, like --channels; it is hidden from `claude --help` in 2.1.337). Anything
not in those two forms never reaches the shell.

The warning screen (Claude Code 2.1.337, DevChannelsDialog): title "WARNING: Loading development
channels", a numbered menu [the owner's words, omitted] (highlighted) / "2. Exit",
Esc exits. One Enter accepts it. The fleet NEVER answers it (the owner's rule: never answer a
permission or trust prompt for him): after a launch it only looks for the screen, and when it is
up the persona is marked waiting (personas.json "dev_channels_wait") and the owner is told. He
answers it himself, in the pane or from the phone's Needs you card (fleet/paneprompt.py marks it
a gate, so an agent's answer_terminal_prompt is refused). While it waits, revive starts no second
copy and does not retry.

Pure: no I/O of its own. The callers pass capture/sleep/now.
"""

from __future__ import annotations

import re

try:  # loaded next to panesend by fleet.py, restart.py and the tests
    import panesend as ps
except ImportError:  # pragma: no cover
    ps = None
try:  # the owner's name from settings (ownername.py, next to this file)
    import ownername
    _OWNER = ownername.called("the owner")
except ImportError:  # pragma: no cover
    _OWNER = "the owner"

FLAG = "--dangerously-load-development-channels"
FORM = re.compile(r"plugin:[\w.-]+@[\w.-]+|server:[\w.-]+")  # the same rule as --channels
KEY = "dev_channels"
WAIT_KEY = "dev_channels_wait"
WAIT_STATUS = f"waiting at the development channels warning for {_OWNER}"
WAIT_STATE = "waiting_dev_channels"   # restart.py's state for a launch that stopped at it
DECLINED_STATUS = ("kept down (Exit was chosen at the development channels warning; "
                   "`fleet.py restart {name}` starts it again)")
WATCH_S = 20.0   # how long after a launch the fleet looks for the warning screen
TITLE = "loading development channels"
CONFIRM = "i am using this for local development"
_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")


def parse(value) -> tuple[list[str], list]:
    """(valid values in order, invalid ones) from a list or one string split on commas and
    spaces. "none" or "" clears."""
    if value is None:
        return [], []
    if isinstance(value, str):
        if value.strip().lower() in ("", "none", "off", "-"):
            return [], []
        value = value.replace(",", " ").split()
    if not isinstance(value, (list, tuple)):
        return [], [value]
    ok, bad = [], []
    for v in value:
        if isinstance(v, str) and FORM.fullmatch(v):
            if v not in ok:
                ok.append(v)
        else:
            bad.append(v)
    return ok, bad


def values(entry) -> list[str]:
    """The persona's valid development channels (anything else is left off)."""
    return parse((entry or {}).get(KEY) if isinstance(entry, dict) else None)[0]


def flag(entry) -> str:
    """' --dangerously-load-development-channels a b' for the launch line, or ''."""
    ok = values(entry)
    return f" {FLAG} {' '.join(ok)}" if ok else ""


def in_line(line: str) -> list[str]:
    """The development channels a launch line asks for (only the valid forms)."""
    out: list[str] = []
    on = False
    for w in (line or "").split():
        if w.startswith(FLAG):
            on = True
            if "=" not in w:
                continue
            w = w.split("=", 1)[1]
        elif w.startswith("-"):
            on = False
        if on:
            out += [p for p in w.split(",") if FORM.fullmatch(p) and p not in out]
    return out


def warning_up(screen: str) -> bool:
    """The development channels warning is what the pane shows now: its confirm option and its
    title (or the flag's name, in case the title wrapped) are on screen, and no input box is
    (a conversation that quotes the words still has its box)."""
    if not screen or not screen.strip():
        return False
    plain = [" ".join(_ANSI.sub("", ln).split()).lower() for ln in screen.splitlines()]
    flat = " ".join(x for x in plain if x)
    if CONFIRM not in flat or (TITLE not in flat and FLAG not in flat):
        return False
    if ps is not None and ps.prompt_state(screen) != "none":
        return False
    return True


def watch(capture, sleep, now, timeout: float = WATCH_S, step: float = 1.0) -> str:
    """After a launch with development channels: "warning" as soon as the warning screen shows,
    "ready" when the input box shows first (nothing to wait for), "unknown" at the timeout.
    Reads only; never sends a key."""
    deadline = now() + timeout
    while True:
        screen = capture() or ""
        if warning_up(screen):
            return "warning"
        if ps is not None and screen and ps.prompt_state(screen) in ("empty", "typed"):
            return "ready"
        if now() >= deadline:
            return "unknown"
        sleep(step)
