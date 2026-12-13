"""Login keychain reads that never ask anything on screen.

`security find-generic-password` has no switch that forbids UI. Run from a
background job (the statusline's `fleet.py quota`, the dashboard, launchd) while
the login keychain is locked, it makes macOS show "security wants to use the
login keychain" with a password field on whoever's screen (bluemac, 2026-11-18).
So every read asks first whether the login keychain is unlocked, using
SecKeychainGetStatus: a status query that never unlocks and never prompts
(`security show-keychain-info` is not used for this: it reads the keychain's
settings and can itself need the keychain open). Locked, or any doubt, means no
read and a plain reason instead.

Stricter rule since the dialog came back the same day: only a person at a
terminal may touch the keychain at all. A process with no terminal (launchd,
the statusline, a hook, the MCP server, an agent's Bash tool, ssh without -t)
never runs `security` and never even asks the lock state; it gets
"no terminal: keychain not read" and callers keep their last cached value.

Standard library only, so the voice bridge can load this file too
(voice/bridge/app/models.py). Every fleet and bridge keychain read goes through
here; tests replace `login_keychain_unlocked` and `_run`.
"""
import ctypes
import getpass
import json
import os
import subprocess
import sys
from pathlib import Path

SECURITY = "/usr/bin/security"
TIMEOUT = 5  # seconds; a read that takes longer is killed and counts as failed
LOCKED = "keychain is locked"
NO_TERMINAL = "no terminal: keychain not read"
CLAUDE_ITEM = "Claude Code-credentials"
_UNLOCK_STATE = 1  # kSecUnlockStateStatus
_FRAMEWORKS = ("/System/Library/Frameworks/Security.framework/Security",
               "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")


def _frameworks():
    """(Security, CoreFoundation) as ctypes libraries. Tests replace this."""
    sec = ctypes.CDLL(_FRAMEWORKS[0])
    cf = ctypes.CDLL(_FRAMEWORKS[1])
    sec.SecKeychainOpen.argtypes = [ctypes.c_char_p, ctypes.POINTER(ctypes.c_void_p)]
    sec.SecKeychainOpen.restype = ctypes.c_int32
    sec.SecKeychainGetStatus.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
    sec.SecKeychainGetStatus.restype = ctypes.c_int32
    cf.CFRelease.argtypes = [ctypes.c_void_p]
    cf.CFRelease.restype = None
    return sec, cf


def _run(cmd: list):
    """One `security` call, killed after TIMEOUT. Tests replace this."""
    return subprocess.run(cmd, capture_output=True, text=True, timeout=TIMEOUT,
                          stdin=subprocess.DEVNULL)


def interactive() -> bool:
    """True only for a person at a terminal: stdin and stderr are both terminals and
    FLEET_NO_KEYCHAIN is not set. launchd jobs, the statusline's background
    `fleet.py quota`, hooks, the MCP server and agents' tool calls all fail this."""
    if os.environ.get("FLEET_NO_KEYCHAIN"):
        return False
    try:
        return os.isatty(0) and os.isatty(2)
    except (OSError, ValueError):
        return False


def login_keychain_unlocked() -> bool:
    """True only when this user's login keychain is known to be unlocked right now.
    Not a Mac, no login keychain file, the framework missing or any error: False."""
    if sys.platform != "darwin":
        return False
    try:
        sec, cf = _frameworks()
        for name in ("login.keychain-db", "login.keychain"):
            path = Path.home() / "Library" / "Keychains" / name
            if not path.exists():
                continue
            ref = ctypes.c_void_p()
            if sec.SecKeychainOpen(str(path).encode(), ctypes.byref(ref)) != 0 or not ref.value:
                return False
            try:
                status = ctypes.c_uint32(0)
                rc = sec.SecKeychainGetStatus(ref, ctypes.byref(status))
            finally:
                cf.CFRelease(ref)
            return rc == 0 and bool(status.value & _UNLOCK_STATE)
    except (OSError, AttributeError, ValueError, TypeError):
        return False
    return False


def read(service: str, account: str = None, password: bool = True) -> tuple:
    """(value, why_not) for a generic password item. why_not is "" on success, else
    plain words ("keychain is locked", "no such item", ...). With password=False only
    the item's presence is checked and value is always "". Never raises, never prompts.
    Without a terminal (interactive() False) nothing runs at all: ("", NO_TERMINAL)."""
    if sys.platform != "darwin":
        return "", "not a Mac"
    if not interactive():  # before anything else: no lock check, no `security`
        return "", NO_TERMINAL
    if not login_keychain_unlocked():
        return "", LOCKED
    cmd = [SECURITY, "find-generic-password", "-s", service]
    if account:
        cmd += ["-a", account]
    if password:
        cmd.append("-w")
    try:
        r = _run(cmd)
    except subprocess.TimeoutExpired:
        return "", "keychain read timed out"
    except OSError:
        return "", "security tool not found"
    if r.returncode != 0:
        # Locked between the check and the read: macOS refuses with this when it can't ask.
        if "interaction is not allowed" in (r.stderr or "").lower():
            return "", LOCKED
        return "", "no such item"
    return (r.stdout.strip() if password else ""), ""


def claude_code_token() -> tuple:
    """(Claude Code's OAuth access token, why_not) from the login keychain. The login
    lives in the "Claude Code-credentials" item whose account is the macOS user; a
    second item under account "claude-code-user" holds only mcpOAuth, so the account
    is named first and the first match is only the fallback."""
    why = "no such item"
    for acct in (getpass.getuser(), None):
        raw, why = read(CLAUDE_ITEM, acct)
        if why in (LOCKED, NO_TERMINAL):
            return "", why
        if why:
            continue
        try:
            tok = (json.loads(raw).get("claudeAiOauth") or {}).get("accessToken")
        except (ValueError, AttributeError):
            why = "unreadable item"
            continue
        if tok:
            return tok, ""
        why = "no access token in the item"
    return "", why
