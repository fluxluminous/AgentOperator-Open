"""Run a command with a hard time limit: time_limit.py SECONDS CMD [ARGS...]

deploy.sh runs the bridge tests through this (Dec 9, 2026: a pytest run sat idle for 49 minutes
at 0 percent CPU and every later voice deploy waited behind it, with the status saying "tests"
the whole time). Past SECONDS the command's whole process group gets SIGTERM, and SIGKILL ten
seconds later, so neither it nor any child it started can keep the caller's output pipe open.
Exit: the command's own code, or 124 when the limit stopped it. The stacks of a hung test come
from pytest's own faulthandler_timeout (deploy.sh sets it well below this limit), not from a
crash signal here: SIGABRT could raise a crash report dialog on the Mac.

The command reads /dev/null as stdin (a test that reads stdin gets EOF instead of waiting) and
runs in its own process group; SIGTERM or SIGINT to this script is passed on to that group.
"""
import os
import signal
import subprocess
import sys

GRACE_S = 10  # after SIGTERM, time to exit before SIGKILL


def _killpg(pid: int, sig: int) -> None:
    try:
        os.killpg(pid, sig)
    except (ProcessLookupError, PermissionError):
        pass


def _stop(p: subprocess.Popen) -> None:
    _killpg(p.pid, signal.SIGTERM)
    try:
        p.wait(timeout=GRACE_S)
    except subprocess.TimeoutExpired:
        pass
    _killpg(p.pid, signal.SIGKILL)
    p.wait()


def main(argv: list) -> int:
    if len(argv) < 2:
        print("usage: time_limit.py SECONDS CMD [ARGS...]", file=sys.stderr)
        return 2
    limit = float(argv[0])
    cmd = argv[1:]
    p = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, start_new_session=True)

    def forward(sig, _frame):
        _stop(p)
        sys.exit(128 + sig)

    signal.signal(signal.SIGTERM, forward)
    signal.signal(signal.SIGINT, forward)
    try:
        rc = p.wait(timeout=limit)
    except subprocess.TimeoutExpired:
        print(f"FAILED: {' '.join(cmd)} ran over the {limit:g} s limit and was stopped (a hang)",
              file=sys.stderr, flush=True)
        _stop(p)
        return 124
    # A child the command left behind in its group would hold the caller's pipe open.
    _killpg(p.pid, signal.SIGKILL)
    return 128 - rc if rc < 0 else rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
