"""The phone-transcription check store: owner-only files, the newest 20 kept, a kill switch."""

import json
import os
import stat
import time

import pytest
from fastapi.testclient import TestClient

from app import main, sttdebug, uploads
from test_samples import wav


def mode(p):
    return stat.S_IMODE(os.stat(p).st_mode)


def test_store_private_and_rotated(tmp_path):
    base = tmp_path / "stt-debug"
    for i in range(23):
        sttdebug.store(f"u-{i:04d}", wav(0.1), {"engine": "parakeet", "phone_text": f"t{i}", "clip_sec": 0.1}, base)
        p = base / f"u-{i:04d}.json"
        os.utime(p, (1000 + i, 1000 + i))
        os.utime(base / f"u-{i:04d}.wav", (1000 + i, 1000 + i))
    sttdebug.prune(base)
    items = sttdebug.listing(base)
    assert len(items) == 20
    assert {it["uid"] for it in items} == {f"u-{i:04d}" for i in range(3, 23)}  # oldest went
    assert mode(base) == 0o700
    for f in base.iterdir():
        assert mode(f) == 0o600, f
    assert sttdebug.store("../evil", wav(0.1), {}, base) is None


def test_clean_meta_keeps_known_fields_only():
    m = sttdebug.clean_meta({"engine": "parakeet", "phone_text": "x" * 5000, "clip_sec": 2.7, "voiced_sec": True,
                             "words": "go", "trim_ms": "9"})
    assert m == {"engine": "parakeet", "phone_text": "x" * 2000, "clip_sec": 2.7}


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    monkeypatch.setattr(uploads, "UPLOAD_ROOT", tmp_path / "uploads")
    with TestClient(main.app) as c:
        yield c


def test_upload_then_mac_words(client, tmp_path):
    clip = wav(0.5)
    meta = {"engine": "parakeet", "phone_text": "We don't want to go ahead.", "clip_sec": 2.7, "voiced_sec": 0.4}
    r = client.post("/api/stt-debug", data={"uid": "u-go1", "meta": json.dumps(meta)}, files={"file": ("c.wav", clip, "audio/wav")})
    assert r.json() == {"ok": True}
    d = tmp_path / "uploads" / "stt-debug"
    assert (d / "u-go1.wav").read_bytes() == clip
    r = client.post("/api/stt-debug", data={"uid": "u-go1", "meta": json.dumps({"mac_text": "Go ahead.", "guard": "implausible"})})
    assert r.json() == {"ok": True}
    side = json.loads((d / "u-go1.json").read_text())
    assert side["phone_text"] == "We don't want to go ahead." and side["mac_text"] == "Go ahead." and side["guard"] == "implausible"
    assert mode(d / "u-go1.json") == 0o600
    assert client.get("/api/stt-debug").json() == {"enabled": True, "keep": 20, "count": 1}
    assert client.post("/api/stt-debug", data={"uid": "../x"}).status_code == 400
    assert client.post("/api/stt-debug", data={"uid": "u-none", "meta": "{}"}).json()["ok"] is False


def test_kill_switch(client, monkeypatch, tmp_path):
    monkeypatch.setenv("FLEETVOICE_STT_DEBUG", "0")
    r = client.post("/api/stt-debug", data={"uid": "u-off1"}, files={"file": ("c.wav", wav(0.1), "audio/wav")})
    assert r.json()["ok"] is False
    assert not (tmp_path / "uploads" / "stt-debug").exists()
