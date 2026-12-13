"""The native shell's session lock is never re-entered (2026-12-12, the phone froze).

FleetVoiceShell.pauseOtherMedia read `wanted` while it held shapeLock; `wanted` reads `role`, whose
parts (muted, pttFallback) took shapeLock again. NSLock is not recursive, so the audio queue waited
on itself forever and the main thread then blocked on the same lock (front = true) when he came back
to the app. The owner: [the owner's words, omitted]

This lint keeps any locked section of shapeLock free of a property that locks or an audio
server call, and keeps muted, pttFallback and front off shapeLock.
"""
import pathlib
import re

SHELL = pathlib.Path(__file__).resolve().parents[2] / "ios/native/App/App/FleetVoiceShell.swift"
# Properties that lock (stateLock or shapeLock) or call the audio server: never inside shapeLock.
FORBIDDEN = re.compile(r"\b(wanted|role|muted|pttFallback|front|ledger|isOurs|wantsVoiceProcessing)\b|current\(\)")


def _sections(src):
    """Each shapeLock section: lock() to its unlock(), or a `defer` lock to the end of its line."""
    out = []
    for m in re.finditer(r"shapeLock\.lock\(\)", src):
        rest = src[m.end():]
        if rest.lstrip().startswith(";") and rest.lstrip()[1:].lstrip().startswith("defer"):
            out.append(rest.split("\n", 1)[0])
        else:
            out.append(rest[:rest.index("shapeLock.unlock()")])
    return out


def test_no_locked_section_reads_a_locking_property():
    secs = _sections(SHELL.read_text())
    assert len(secs) >= 6
    bad = [s.strip() for s in secs if FORBIDDEN.search(s)]
    assert not bad, f"shapeLock held while reading a property that locks or calls the audio server: {bad}"


def test_role_and_front_do_not_take_the_shape_lock():
    src = SHELL.read_text()
    for name in ("muted", "pttFallback", "front"):
        body = re.search(r"var %s: Bool \{(.*?)\n    \}" % name, src, re.S).group(1)
        assert "shapeLock" not in body and "stateLock" in body, name
