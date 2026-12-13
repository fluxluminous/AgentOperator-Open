"""Attachments: upload, image normalising with sips, and paths in the delivered text."""

import struct
import subprocess
import zlib

import pytest
from fastapi.testclient import TestClient

from app import main, uploads
from app.sessions import SessionManager
from app.voices import VoiceStore


def png(w, h):
    raw = b"".join(b"\x00" + bytes([x % 256, y % 256, 128]) * w for y in range(h) for x in [0])  # 1 colour per row
    raw = b"".join(b"\x00" + bytes([(y * 7) % 256, 90, 160]) * w for y in range(h))
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    monkeypatch.setattr(uploads, "UPLOAD_ROOT", tmp_path / "uploads")

    async def agents():
        return []
    m = SessionManager(VoiceStore(tmp_path / "v.json"), tmp_path / "cfg", scratch_root=tmp_path / "scratch",
                       agents_fetcher=agents, sdk_lister=lambda: [])
    sent = []

    async def fake_send(sid, text, utterance_id=None):
        sent.append((sid, text))
        return "turn-1"
    m.send = fake_send
    main.app.state.mgr = m
    with TestClient(main.app) as c:
        yield c, sent, tmp_path
    del main.app.state.mgr


def test_large_png_is_downscaled_and_served(client):
    c, _, tmp = client
    r = c.post("/api/upload?session_id=sess-1", files={"file": ("board.png", png(3000, 1500), "image/png")})
    assert r.status_code == 200, r.text
    info = r.json()
    assert info["path"].startswith(str((tmp / "uploads" / "sess-1").resolve())) or "/sess-1/" in info["path"]
    assert info["image"] and max(info["width"], info["height"]) == 2048
    got = c.get(info["url"])
    assert got.status_code == 200 and got.content[:4] == b"\x89PNG"
    small = c.post("/api/upload?session_id=sess-1", files={"file": ("s.png", png(300, 200), "image/png")}).json()
    assert (small["width"], small["height"]) == (300, 200)  # never upscaled


def test_heic_becomes_jpeg(client, tmp_path):
    c, _, tmp = client
    src = tmp_path / "src.png"
    src.write_bytes(png(400, 300))
    heic = tmp_path / "photo.heic"
    rc = subprocess.run(["/usr/bin/sips", "-s", "format", "heic", str(src), "--out", str(heic)],
                        capture_output=True).returncode
    if rc != 0 or not heic.exists():
        pytest.skip("sips cannot write HEIC on this machine")
    r = c.post("/api/upload?session_id=s", files={"file": ("IMG_0001.HEIC", heic.read_bytes(), "image/heic")})
    assert r.status_code == 200, r.text
    assert r.json()["path"].endswith(".jpg") and r.json()["width"] == 400


def test_size_cap(client, monkeypatch):
    c, _, _ = client
    monkeypatch.setattr(uploads, "MAX_BYTES", 1000)
    r = c.post("/api/upload?session_id=s", files={"file": ("big.bin", b"x" * 5000, "application/octet-stream")})
    assert r.status_code == 413


def test_send_puts_absolute_paths_in_the_text(client):
    c, sent, _ = client
    a = c.post("/api/upload?session_id=s", files={"file": ("a.png", png(50, 50), "image/png")}).json()
    b = c.post("/api/upload?session_id=s", files={"file": ("notes.txt", b"hello", "text/plain")}).json()
    r = c.post("/api/sessions/s/send", json={"text": "what is on this board?", "attachments": [a["path"], b["path"]]})
    assert r.status_code == 202
    text = sent[-1][1]
    assert text.startswith("what is on this board?\n(Casey attached 2 files; read with the Read tool: ")
    assert a["path"] in text and b["path"] in text
    r = c.post("/api/sessions/s/send", json={"text": "", "attachments": [a["path"]]})  # photo only
    assert r.status_code == 202 and sent[-1][1].startswith("(Casey attached 1 file;")
    r = c.post("/api/sessions/s/send", json={"text": "x", "attachments": ["/etc/passwd"]})
    assert r.status_code == 400  # only files we stored


def test_send_records_which_session_each_upload_went_to(client, tmp_path, monkeypatch):
    """The fleet's consult tool lets an agent pass on only files the owner sent to it (Dec 8)."""
    import json
    import os
    import stat
    log = tmp_path / "fleet" / "upload-sends.jsonl"
    monkeypatch.setenv("FLEETVOICE_UPLOAD_SENDS", str(log))
    c, sent, _ = client
    a = c.post("/api/upload?session_id=other", files={"file": ("n.txt", b"hello", "text/plain")}).json()
    assert c.post("/api/sessions/s/send", json={"text": "look", "attachments": [a["path"]]}).status_code == 202
    rows = [json.loads(x) for x in log.read_text().splitlines()]
    assert rows == [{"at": rows[0]["at"], "session": "s", "path": os.path.realpath(a["path"]), "size": 5}]
    assert stat.S_IMODE(log.stat().st_mode) == 0o600
    c.post("/api/sessions/s/send", json={"text": "no files"})
    assert len(log.read_text().splitlines()) == 1  # a send without files writes nothing
