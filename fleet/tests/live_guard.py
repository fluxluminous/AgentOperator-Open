"""Tests can never touch live fleet state (2026-11-25).

A bridge test (voice/bridge/tests/test_priority.py) wrote 686 synthetic rows ("bot", "sid1")
into the live ~/.agentoperator/fleet/messages.jsonl over two weeks: it moved INBOX_DIR to a
temp folder but not MESSAGES_LOG, and fleet's path constants are computed from Path.home()
once, at import. Patching one constant per test cannot keep up with new ones, so the whole
test session is fenced instead:

1. install() runs when a conftest is imported, before any test module imports fleet. It
   points HOME at a fresh temp folder, so every constant derived from Path.home() (and every
   child process, which inherits HOME) lands there.
2. A Python audit hook refuses (PermissionError) any write, create, rename, delete or chmod
   under the REAL ~/.agentoperator, ~/.claude or ~/.claude.json, and records it. check()
   fails the test that did it, even when the code under test swallowed the error.

Both conftests (fleet/tests, voice/bridge/tests) load this file by path as one module,
"ao_live_guard", so a process that runs both suites has one hook and one temp HOME.
"""
import os
import shutil
import sys
import tempfile

REAL_HOME = os.path.realpath(os.path.expanduser("~"))
PROTECTED = tuple(os.path.join(REAL_HOME, p) for p in (".agentoperator", ".claude", ".claude.json"))
_WRITE_FLAGS = os.O_WRONLY | os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_TRUNC
_PATH_EVENTS = {  # audit event -> positions of the path arguments that it changes
    "os.rename": (0, 1), "os.remove": (0,), "os.rmdir": (0,), "os.mkdir": (0,),
    "os.chmod": (0,), "os.chown": (0,), "os.utime": (0,), "os.truncate": (0,),
    "os.symlink": (1,), "os.link": (1,), "os.chflags": (0,), "os.setxattr": (0,),
    "os.removexattr": (0,), "shutil.rmtree": (0,), "shutil.move": (0, 1),
    "shutil.copyfile": (1,), "shutil.copytree": (1,),
}
violations: list = []
test_home = ""
_installed = False


def _live(path) -> str:
    """The path if it is under the real live state, else ""."""
    if isinstance(path, int) or path is None:
        return ""
    try:
        p = os.path.abspath(os.fsdecode(path))
    except (TypeError, ValueError):
        return ""
    for root in PROTECTED:
        if p == root or p.startswith(root + os.sep):
            return p
    if ".agentoperator" in p or ".claude" in p:  # a symlink into the real home
        rp = os.path.realpath(p)
        for root in PROTECTED:
            if rp == root or rp.startswith(root + os.sep):
                return rp
    return ""


def _hook(event: str, args: tuple) -> None:
    if event == "open":
        path, mode, flags = (tuple(args) + (None, None, None))[:3]
        writing = (isinstance(mode, str) and any(c in mode for c in "wax+")) or (
            isinstance(flags, int) and bool(flags & _WRITE_FLAGS))
        hits = [_live(path)] if writing else []
    elif event in _PATH_EVENTS:
        hits = [_live(args[i]) for i in _PATH_EVENTS[event] if i < len(args)]
    else:
        return
    for p in hits:
        if p:
            violations.append(f"{event} {p}")
            raise PermissionError(f"a test tried to change live fleet state: {event} {p}")


def install() -> None:
    """Points HOME at a temp folder for the whole session and arms the audit hook. Idempotent."""
    global _installed, test_home
    if _installed:
        return
    test_home = tempfile.mkdtemp(prefix="ao-test-home-")
    os.environ["HOME"] = test_home
    os.environ["AO_TEST_REAL_HOME"] = REAL_HOME
    for name in ("fleet", "panesend", "outputs_sync", "restart", "holds", "channels"):
        assert name not in sys.modules, (
            f"{name} was imported before the live-state guard: its paths point at the real home")
    sys.addaudithook(_hook)
    _installed = True
    import atexit
    atexit.register(shutil.rmtree, test_home, True)


def check() -> None:
    """Raises if anything in this process tried to change live state since the last check."""
    if violations:
        seen = list(violations)
        violations.clear()
        raise AssertionError("tests must never touch live fleet state:\n  " + "\n  ".join(seen))
