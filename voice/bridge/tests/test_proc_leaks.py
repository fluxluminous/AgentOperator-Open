"""A child we stop waiting for (a timeout, a cancel) never leaves open files behind.

2026-11-26: the bridge ran out of open files (soft limit 256) after a night of timeouts on an
overloaded redmac; /api/sessions answered 500 until a restart. Each case here runs a slow
command 50 times with a short timeout (or a cancel) and counts this process's open files
before and after. Real processes, no ssh: the ssh and tmux paths run `sleep` in their place."""

import asyncio
import logging
import os
import stat
import subprocess

import pytest
import uvloop

from app import procs, relay
from app import remote as remote_mod

N = 50
SLACK = 2  # the loop may keep a file or two of its own (libuv's spare /dev/null)


def _fds() -> int:
    return len(os.listdir("/dev/fd"))


def _children() -> int:
    r = subprocess.run(["pgrep", "-P", str(os.getpid())], capture_output=True, text=True)
    return len(r.stdout.split())


LOOPS = [pytest.param(asyncio.new_event_loop, id="asyncio"), pytest.param(uvloop.new_event_loop, id="uvloop")]


def _run(factory, coro):
    with asyncio.Runner(loop_factory=factory) as r:
        return r.run(coro)


async def _cancel_after(coro, delay=0.05):
    t = asyncio.ensure_future(coro)
    await asyncio.sleep(delay)
    t.cancel()
    try:
        await t
    except asyncio.CancelledError:
        pass


@pytest.mark.parametrize("factory", LOOPS)
def test_ssh_timeout_and_cancel_leave_nothing_open(factory, monkeypatch):
    # The command ssh would run never answers; a grandchild holds its pipes, as an ssh
    # ControlMaster holds the stdout and stderr a client hands it.
    monkeypatch.setattr(remote_mod, "ssh_argv",
                        lambda target, script, deadline=None: ["/bin/sh", "-c", "sleep 3 & exec sleep 30"])

    async def main():
        before = _fds()
        for _ in range(N):
            assert await remote_mod.ssh("bluemac", "x", timeout=0.05) == (124, "ssh timeout")
        for _ in range(N):
            await _cancel_after(remote_mod.ssh("bluemac", "x", timeout=10))
        for _ in range(N):
            assert await remote_mod.ssh_bytes("bluemac", "x", timeout=0.05, tries=1) is None
        return _fds() - before
    assert _run(factory, main()) <= SLACK
    assert _children() == 0


@pytest.mark.parametrize("factory", LOOPS)
def test_tmux_timeout_and_cancel_leave_nothing_open(factory, tmp_path):
    slow = tmp_path / "tmux"
    slow.write_text("#!/bin/sh\nexec sleep 30\n")
    slow.chmod(slow.stat().st_mode | stat.S_IXUSR)
    t = relay.Tmux(str(slow))

    async def main():
        before = _fds()
        for _ in range(N):
            assert await t._run("list-panes", timeout=0.05) == (1, "")
        for _ in range(N):
            await _cancel_after(t._run("list-panes", timeout=10))
        return _fds() - before
    assert _run(factory, main()) <= SLACK
    assert _children() == 0


@pytest.mark.parametrize("factory", LOOPS)
def test_communicate_kills_reaps_and_closes(factory):
    async def spawn():
        return await asyncio.create_subprocess_exec(
            "/bin/sh", "-c", "sleep 3 & exec sleep 30", stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)

    async def main():
        before = _fds()
        for _ in range(N):
            p = await spawn()
            with pytest.raises(asyncio.TimeoutError):
                await procs.communicate(p, 0.05)
            assert p.returncode is not None  # reaped, not just killed

        async def cancelled():
            p = await spawn()
            await procs.communicate(p, 10)
        for _ in range(N):
            await _cancel_after(cancelled())
        p = await asyncio.create_subprocess_exec("/bin/cat", stdin=asyncio.subprocess.PIPE,
                                                 stdout=asyncio.subprocess.PIPE)
        assert await procs.communicate(p, 5, b"hi") == (b"hi", None)  # a normal answer is unchanged
        return _fds() - before
    assert _run(factory, main()) <= SLACK
    assert _children() == 0


def test_open_file_watch_warns_past_seventy_percent(monkeypatch, caplog):
    monkeypatch.setattr(procs, "soft_limit", lambda: 256)
    monkeypatch.setattr(procs, "open_files", lambda: 170)
    with caplog.at_level(logging.WARNING, logger="fleetvoice.procs"):
        assert procs.check_open_files() is None
    assert not caplog.records
    monkeypatch.setattr(procs, "open_files", lambda: 180)
    with caplog.at_level(logging.WARNING, logger="fleetvoice.procs"):
        assert procs.check_open_files() == (180, 256)
    assert "180 of a soft limit of 256" in caplog.text
    assert 0 < procs.open_files() < procs.soft_limit()  # the real counts read
