"""/api/tts under a slow Mac (2026-11-12): a clip already made is answered from the cache, a
second ask for words being made joins that synthesis (no second job on the one-at-a-time voice
service), a failure is not kept, and every synthesis is timed with the load in logs/tts.log."""

import asyncio
import json

import pytest
from fastapi import HTTPException

from app import proxy


class Resp:
    def __init__(self, status=200, content=b"ID3clip"):
        self.status_code = status
        self.content = content
        self.text = ""


class SlowClient:
    """Each post waits for the test to release it, so overlap can be arranged."""

    def __init__(self):
        self.posts = []
        self.gate = asyncio.Event()
        self.status = 200

    async def post(self, url, json=None, **kw):
        self.posts.append(json)
        await self.gate.wait()
        return Resp(self.status, f"ID3{json['input']}".encode())


class Req:
    """Enough of a Request for synth(): plain voices never touch app.state."""


@pytest.fixture
def slow(monkeypatch):
    c = SlowClient()
    monkeypatch.setattr(proxy, "client", lambda: c)
    return c


def test_join_then_cache_then_log(slow, tmp_path):
    async def run():
        a = asyncio.create_task(proxy.synth("Hello there.", "af_heart", 1.0, Req()))
        await asyncio.sleep(0.01)
        b = asyncio.create_task(proxy.synth("Hello there.", "af_heart", 1.0, Req()))  # the retry
        await asyncio.sleep(0.01)
        assert len(slow.posts) == 1  # joined, not a second synthesis
        slow.gate.set()
        ra, rb = await a, await b
        assert ra.body == rb.body == b"ID3Hello there."
        assert ra.headers["x-tts-how"] == "made" and rb.headers["x-tts-how"] == "join"
        rc = await proxy.synth("Hello there.", "af_heart", 1.0, Req())  # a replay later
        assert rc.headers["x-tts-how"] == "hit" and len(slow.posts) == 1
        # a different speed is a different clip
        await proxy.synth("Hello there.", "af_heart", 1.5, Req())
        assert len(slow.posts) == 2

    asyncio.run(run())
    rows = [json.loads(ln) for ln in (tmp_path / "tts.log").read_text().splitlines()]
    assert [r["how"] for r in rows] == ["made", "join", "made"]
    assert all("ms" in r and "load1" in r and r["chars"] == 12 for r in rows)


def test_hung_up_caller_does_not_cancel_the_shared_synthesis(slow):
    async def run():
        a = asyncio.create_task(proxy.synth("One.", "af_heart", 1.0, Req()))
        await asyncio.sleep(0.01)
        a.cancel()  # the phone gave up
        await asyncio.sleep(0.01)
        slow.gate.set()
        await asyncio.sleep(0.01)
        r = await proxy.synth("One.", "af_heart", 1.0, Req())
        assert r.headers["x-tts-how"] == "hit" and len(slow.posts) == 1

    asyncio.run(run())


def test_failure_is_not_kept(slow):
    async def run():
        slow.status = 500
        slow.gate.set()
        with pytest.raises(HTTPException):
            await proxy.synth("Two.", "af_heart", 1.0, Req())
        slow.status = 200
        r = await proxy.synth("Two.", "af_heart", 1.0, Req())
        assert r.headers["x-tts-how"] == "made" and len(slow.posts) == 2

    asyncio.run(run())
