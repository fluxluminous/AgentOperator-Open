"""A test's event loop closes within seconds (conftest.py LOOP_CLOSE_S), whatever it leaves running.

Dec 9, 2026: twice in one day the deploy's bridge test run sat idle at 0% CPU in a test's teardown
(asyncio.Runner.close -> _cancel_all_tasks, Python 3.11, no limit), until the deploy's 20 minute
limit stopped it, and every voice fix waited behind it. These drive the same Runner.close that
pytest-asyncio uses: a task that will not end on cancel, or a thread call that never returns, now
fails that one test in seconds, naming what was left, instead of holding the whole run."""
import asyncio
import threading
import time

import pytest

from conftest import LOOP_CLOSE_S


def test_a_task_that_ignores_its_cancel_fails_the_test_within_seconds():
    release = threading.Event()

    async def stubborn():
        while not release.is_set():
            try:
                await asyncio.sleep(3600)
            except asyncio.CancelledError:
                pass  # the bug: a cancel swallowed

    async def start():
        asyncio.get_running_loop().create_task(stubborn(), name="stubborn-probe")
        await asyncio.sleep(0)

    r = asyncio.Runner()
    r.run(start())
    t0 = time.monotonic()
    with pytest.raises(pytest.fail.Exception, match=r"1 task\(s\) still running .*stubborn-probe \(.*stubborn"):
        r.close()
    assert time.monotonic() - t0 < LOOP_CLOSE_S + 3


def test_a_thread_call_that_never_returns_fails_the_test_within_seconds():
    release = threading.Event()

    async def start():
        # a to_thread call left behind by a task that ended: the thread is still blocked
        t = asyncio.get_running_loop().create_task(asyncio.to_thread(release.wait))
        await asyncio.sleep(0.05)
        t.cancel()

    r = asyncio.Runner()
    r.run(start())
    t0 = time.monotonic()
    try:
        with pytest.raises(pytest.fail.Exception, match="still running .* a blocking call needs a timeout"):
            r.close()
        assert time.monotonic() - t0 < LOOP_CLOSE_S + 3
    finally:
        release.set()


def test_a_well_behaved_loop_closes_as_before():
    async def polite():
        await asyncio.sleep(3600)

    async def start():
        asyncio.get_running_loop().create_task(polite())
        await asyncio.to_thread(time.sleep, 0.01)

    r = asyncio.Runner()
    r.run(start())
    t0 = time.monotonic()
    r.close()
    assert time.monotonic() - t0 < 1
