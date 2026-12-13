"""A held talk goes on as long as he holds (Casey, 2026-12-10: [the owner's words, omitted]
), up to the 30 minute stuck hold cap. Its
clip must be transcribed whole: the voice service call's timeout grows with the clip
(proxy.stt_timeout_s), where it was a fixed 120 s for any clip."""

import asyncio

import httpx

from app import proxy

BYTES_PER_S = 32000  # 16 kHz, 16 bit mono


def test_short_clip_keeps_120_s():
    assert proxy.stt_timeout_s(0) == 120
    assert proxy.stt_timeout_s(-1) == 120
    assert proxy.stt_timeout_s(10 * BYTES_PER_S) == 122.5


def test_long_hold_gets_time_to_transcribe():
    assert proxy.stt_timeout_s(5 * 60 * BYTES_PER_S) == 120 + 75
    assert proxy.stt_timeout_s(30 * 60 * BYTES_PER_S) == 120 + 450


class _File:
    filename = "speech.wav"
    content_type = "audio/wav"


def test_the_call_passes_the_clip_s_timeout(monkeypatch):
    seen = {}

    class FakeClient:
        async def post(self, path, files=None, data=None, timeout=None):
            seen["timeout"] = timeout
            return httpx.Response(200, json={"text": "all of it"})

    monkeypatch.setattr(proxy, "client", lambda: FakeClient())
    data = b"\0" * (30 * 60 * BYTES_PER_S)
    text = asyncio.run(proxy._transcribe_now(data, _File()))
    assert text == "all of it"
    t = seen["timeout"]
    assert isinstance(t, httpx.Timeout)
    assert t.read == 570 and t.connect == 2.0
