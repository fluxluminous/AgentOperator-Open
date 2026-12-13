"""After a bridge restart (Dec 12, 2026, 6:30 PM: the bolt fell from 21 to 1 for two minutes after
each deploy): with no read done the feed says pending (not loaded, never "no loops"); a kept copy of
the last good read is served at once, marked stale, until the fresh read is done; a request that did
not start the first read still waits for it; a read done but empty is empty at once."""
import asyncio
import json

from app import loopfeed as L

RES = {"items": [{"ref": "A@m/L-1", "id": "L-1", "agent": "A", "machine": "m", "line": "Q?",
                  "source": "question", "sig": "s1", "due": "", "since": ""}],
       "all": [{"ref": "A@m/L-1", "id": "L-1", "agent": "A", "machine": "m", "line": "Q?",
                "source": "question", "sig": "s1", "due": "", "since": "", "why": "ok"}],
       "excluded": {}, "by_agent": {}, "at": 0}


def _feed(tmp_path, runner, cache=True):
    return L.Feed(runner=runner, store=L.AnswerStore(tmp_path / "loop-answers.json"),
                  cache=(tmp_path / L.LAST_NAME) if cache else None)


def test_no_read_done_and_no_copy_is_pending_not_empty(tmp_path, monkeypatch):
    monkeypatch.setattr(L, "FIRST_WAIT_S", 0.05)
    gate = asyncio.Event()

    async def slow():
        await gate.wait()
        return RES

    async def run():
        f = _feed(tmp_path, slow)
        out = await f.get([])
        lst = await f.every([])
        gate.set()
        await f.task
        return out, lst, await f.get([])
    out, lst, after = asyncio.run(run())
    assert out.get("pending") is True and out["items"] == []
    assert lst.get("pending") is True
    assert not after.get("pending") and not after.get("stale") and len(after["items"]) == 1
    assert json.loads((tmp_path / L.LAST_NAME).read_text())["items"][0]["ref"] == "A@m/L-1"


def test_a_kept_copy_is_served_at_once_marked_stale_until_the_fresh_read(tmp_path, monkeypatch):
    monkeypatch.setattr(L, "FIRST_WAIT_S", 0.05)
    (tmp_path / L.LAST_NAME).write_text(json.dumps(RES))
    gate = asyncio.Event()

    async def slow():
        await gate.wait()
        return dict(RES, items=[], all=[])  # the fresh read: genuinely empty

    async def run():
        f = _feed(tmp_path, slow)
        f.start()  # the bridge's start (boot)
        first = await f.get([])
        lst = await f.every([])
        gate.set()
        await f.task
        return first, lst, await f.get([]), await f.every([])
    first, lst, fresh, fresh_list = asyncio.run(run())
    assert first.get("stale") is True and not first.get("pending") and len(first["items"]) == 1
    assert lst.get("stale") is True and len(lst["items"]) == 1
    # A read done and empty: empty at once, neither pending nor stale.
    assert fresh["items"] == [] and not fresh.get("pending") and not fresh.get("stale")
    assert fresh_list["items"] == [] and not fresh_list.get("stale")


def test_a_request_that_did_not_start_the_first_read_still_waits_for_it(tmp_path):
    async def quick():
        await asyncio.sleep(0.05)
        return RES

    async def run():
        f = _feed(tmp_path, quick, cache=False)
        f.start()  # someone else (the boot, another page) began the read
        return await f.get([])
    out = asyncio.run(run())
    assert not out.get("pending") and len(out["items"]) == 1


def test_no_copy_without_a_cache_path(tmp_path):
    f = _feed(tmp_path, None, cache=False)
    assert f.res is None and not f.stale
