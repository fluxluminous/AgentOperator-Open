"""Child processes that never outlive the wait for them, and a watch on open files.

The bridge once hit its 256 open-file limit after a night of load 30 to 40 on studiomac
(`OSError(24, 'Too many open files')`; /api/sessions and PUT /api/settings answered 500 until a
restart). Every `asyncio.wait_for(proc.communicate(), t)` that timed out or was cancelled left
the child to itself: the ssh paths killed it on a timeout but never reaped it or closed its
pipes, the local tmux and ps calls did not even kill it, and a cancel (a request that went
away, a relay that stopped) killed nothing. Its pipes (unix sockets under uvloop) stayed open
here for as long as the child, or anything it handed them to, lived; on an overloaded Mac
they pile up faster than they close. Once at the limit, uvloop itself leaks a /dev/null and
unix sockets on each spawn that fails (it does not close them when a spawn aborts), so the
bridge never recovers by itself.

`communicate` is the one way to wait for a child here: on a timeout or a cancel it kills the
child, reaps it, and closes our ends of its pipes before the error goes on. `watch_open_files`
warns in bridge.err.log well before the limit."""

from __future__ import annotations

import asyncio
import logging
import os
import resource

log = logging.getLogger("fleetvoice.procs")

REAP_WAIT = 5.0  # seconds to wait for a killed child to be reaped (SIGKILL: normally at once)


async def communicate(proc, timeout: float, input: bytes | None = None) -> tuple:
    """`proc.communicate(input)` bounded by `timeout`. Raises asyncio.TimeoutError on a timeout
    and passes a cancel on, as asyncio.wait_for does, but only after the child is killed,
    reaped and its pipes closed (reap)."""
    try:
        if input is None:
            return await asyncio.wait_for(proc.communicate(), timeout)
        return await asyncio.wait_for(proc.communicate(input), timeout)
    except BaseException:
        await reap(proc)
        raise


async def reap(proc, wait: float = REAP_WAIT) -> None:
    """Kill a child we stopped waiting for, wait (a little) until it is reaped, and close our
    ends of its pipes, even when something it started still holds the other ends (an ssh
    ControlMaster is handed the client's stdout and stderr). Never raises, except a cancel of
    the caller, and then only after the pipes are closed.

    The pipes are closed before the wait: on Python 3.11's own loop, wait() returns only once
    the pipes are closed, which a grandchild holding them can put off for as long as it lives."""
    alive = getattr(proc, "returncode", 0) is None
    if alive:
        try:
            proc.kill()
        except Exception:  # noqa: BLE001 - gone already, a test fake
            pass
    transport = getattr(proc, "_transport", None)
    for fd in (0, 1, 2):  # the pipes only: closing the whole transport makes 3.11's loop reap twice
        try:
            pipe = transport.get_pipe_transport(fd) if transport is not None else None
            if pipe is not None:
                pipe.close()
        except Exception:  # noqa: BLE001
            pass
    if alive:
        try:
            await asyncio.wait_for(proc.wait(), wait)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - not reaped in time: the loop reaps it when it exits
            pass


# ---------------------------------------------------------------- the open-file watch
WARN_SHARE = 0.7  # warn when open files pass this share of the soft limit
CHECK_EVERY = 60.0  # seconds


def open_files() -> int:
    """How many files this process has open (listing /dev/fd opens one more, not counted)."""
    return len(os.listdir("/dev/fd")) - 1


def soft_limit() -> int:
    return resource.getrlimit(resource.RLIMIT_NOFILE)[0]


def check_open_files(share: float = WARN_SHARE) -> tuple[int, int] | None:
    """(open, soft limit) when open files are at or past `share` of the limit (logged as a
    warning), else None."""
    try:
        n, limit = open_files(), soft_limit()
    except OSError as e:  # at the limit, /dev/fd itself cannot be listed
        log.warning("open files: cannot count them (%s)", e)
        return None
    if limit <= 0 or limit == resource.RLIM_INFINITY or n < share * limit:
        return None
    log.warning("open files: %d of a soft limit of %d (%.0f%%); a leak? lsof -p %d shows what they are",
                n, limit, 100.0 * n / limit, os.getpid())
    return n, limit


async def watch_open_files(every: float = CHECK_EVERY) -> None:
    """check_open_files once a minute, for the life of the bridge."""
    while True:
        await asyncio.sleep(every)
        check_open_files()
