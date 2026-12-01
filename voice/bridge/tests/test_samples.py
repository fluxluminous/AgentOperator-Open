"""Utterance samples: stored with a sidecar, listed, marked, pruned by age and size."""

import asyncio
import datetime as dt
import io
import json
import math
import os
import struct
import wave

import httpx
import pytest
from fastapi.testclient import TestClient

from app import main, proxy, samples, uploads


def wav(seconds=1.0, amp=0.1, rate=16000) -> bytes:
    n = int(seconds * rate)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(struct.pack(f"<{n}h", *(int(amp * 32767 * math.sin(2 * math.pi * 440 * i / rate)) for i in range(n))))
    return buf.getvalue()


def test_level_stats():
    s = samples.level_stats(wav(0.5, 0.1))
    assert s["duration_s"] == 0.5
    assert -24 < s["rms_dbfs"] < -22  # sine at 0.1: peak -20 dBFS, rms -23
    assert -20.5 < s["peak_dbfs"] < -19.5
    assert samples.level_stats(b"not a wav") == {}


def test_store_list_mark(tmp_path):
    meta = {"uid": "u-abc123", "session_id": "s1", "mode": "hands-free", "route": {"headphones": False},
            "stats": {"speechMs": 832, "meanProb": 0.77, "nearPlayback": True}}
    asyncio.run(samples.store(wav(), meta, "I'm looking for the screen open.", tmp_path))
    items = samples.listing(base=tmp_path)
    assert len(items) == 1
    it = items[0]
    assert it["transcript"] == "I'm looking for the screen open." and it["mode"] == "hands-free"
    assert it["stats"]["meanProb"] == 0.77 and it["duration_s"] == 1.0
    assert it["audio"].endswith("/u-abc123.wav") and os.path.exists(it["path"])
    assert samples.mark("u-abc123", "ignored-noise", {"why": "fast"}, base=tmp_path)
    assert samples.listing(base=tmp_path)[0]["outcome"] == "ignored-noise"
    assert not samples.mark("../etc", "x", base=tmp_path)
    # unsafe ids are never stored
    asyncio.run(samples.store(wav(), {"uid": "../../evil"}, "x", tmp_path))
    assert len(samples.listing(base=tmp_path)) == 1


def test_prune_age_and_size(tmp_path):
    old = tmp_path / (dt.date.today() - dt.timedelta(days=8)).isoformat()
    old.mkdir()
    (old / "a.wav").write_bytes(b"x" * 10)
    today = tmp_path / dt.date.today().isoformat()
    today.mkdir()
    for i in range(5):
        f = today / f"f{i}.wav"
        f.write_bytes(b"x" * 100)
        os.utime(f, (1000 + i, 1000 + i))
    r = samples.prune(tmp_path, max_bytes=250)
    assert r["days_removed"] == 1 and not old.exists()
    left = sorted(p.name for p in today.iterdir())
    assert left == ["f3.wav", "f4.wav"]  # oldest went first


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    monkeypatch.setattr(uploads, "UPLOAD_ROOT", tmp_path / "uploads")

    class FakeVoice:
        async def post(self, path, files=None, data=None, **kw):
            return httpx.Response(200, json={"text": "Music something"})

    monkeypatch.setattr(proxy, "client", lambda: FakeVoice())
    with TestClient(main.app) as c:
        yield c


def test_stt_keeps_final_utterances_only(client, tmp_path):
    clip = wav(0.8, 0.02)
    r = client.post("/api/stt", files={"file": ("speech.wav", clip, "audio/wav")})  # a live partial
    assert r.json() == {"text": "Music something"}
    meta = {"uid": "u-final1", "session_id": "s1", "mode": "hands-free", "stats": {"speechMs": 600, "meanProb": 0.7}}
    r = client.post("/api/stt", files={"file": ("speech.wav", clip, "audio/wav")}, data={"meta": json.dumps(meta)})
    assert r.json()["text"] == "Music something"
    items = []
    for _ in range(50):
        items = client.get("/api/samples").json()["samples"]
        if items:
            break
        asyncio.run(asyncio.sleep(0.02))
    assert [s["id"] for s in items] == ["u-final1"]
    assert items[0]["transcript"] == "Music something" and items[0]["rms_dbfs"] < -30
    a = client.get("/" + items[0]["audio"])
    assert a.status_code == 200 and a.content == clip
    assert client.post("/api/samples/outcome", json={"uid": "u-final1", "outcome": "ignored-noise"}).json()["ok"]
    assert client.get("/api/samples?outcome=ignored-noise").json()["samples"][0]["id"] == "u-final1"
    assert client.get("/api/samples/2026-01-01/..%2Fx.wav").status_code == 404
