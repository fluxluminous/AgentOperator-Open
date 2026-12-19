"""aepermission: may the program running this (its responsible app, for agents tmux) send
Apple Events to the app with this bundle id? Prints one number: 0 yes, -1743 no, -1744 not
decided yet, -600 that app is not running. It never asks the user: askUserIfNeeded is false,
so it cannot raise a dialog. fleet/macdialogs.py verify_automation runs it through
`tmux run-shell` after the owner's phone tap on an Automation dialog.

Usage: python3 -I aepermission.py com.apple.AddressBook
"""

import ctypes
import re
import sys


class AEDesc(ctypes.Structure):
    _fields_ = [("descriptorType", ctypes.c_uint32), ("dataHandle", ctypes.c_void_p)]


def _code(s: str) -> int:
    return int.from_bytes(s.encode(), "big")


def check(bundle_id: str) -> int:
    cs = ctypes.CDLL("/System/Library/Frameworks/CoreServices.framework/CoreServices")
    cs.AEDeterminePermissionToAutomateTarget.restype = ctypes.c_int32
    raw = bundle_id.encode()
    desc = AEDesc()
    err = cs.AECreateDesc(_code("bund"), raw, len(raw), ctypes.byref(desc))
    if err:
        return int(err)
    try:
        return int(cs.AEDeterminePermissionToAutomateTarget(ctypes.byref(desc), _code("****"), _code("****"),
                                                            ctypes.c_bool(False)))
    finally:
        cs.AEDisposeDesc(ctypes.byref(desc))


if __name__ == "__main__":
    bid = sys.argv[1] if len(sys.argv) > 1 else ""
    if not re.fullmatch(r"[A-Za-z0-9.\-]{3,120}", bid):
        sys.exit("usage: aepermission.py BUNDLE_ID")
    print(check(bid))
