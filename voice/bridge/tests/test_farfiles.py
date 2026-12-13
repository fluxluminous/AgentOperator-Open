"""Attachments for a session on another Mac (farfiles.py, Dec 10 2026: ProChat on goldmac got a
redmac path it could not Read). The ssh copy is injected: these tests never reach another Mac."""

import asyncio
import json
import os
import subprocess
import tarfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import farfiles, main, uploads, videos
from app.sessions import SessionManager
from app.voices import VoiceStore

FAR = "goldmac"


class FakeMgr:
    def __init__(self, tmp, remote_index=None, sessions=None, places=None, hosts=None):
        self.machine = "redmac"
        self.remote_index = remote_index or {}
        self.sessions = sessions or {}
        self.remote_places = places or {}
        self._hosts = hosts if hosts is not None else {FAR: "goldmac@goldmac"}
        self.config_dir = tmp / "cfg"
        self.sent = []
        self.rows_asked = 0

    def hosts_loader(self):
        return self._hosts

    def resolve(self, sid):
        return sid

    async def remote_rows(self):
        self.rows_asked += 1
        return []

    async def send(self, sid, text, *a, **k):
        self.sent.append((sid, text))
        return "t1"


class Far:
    """Stands in for ssh: unpacks the tar where the far Mac would, records each call."""

    def __init__(self, root: Path, ok=True, why="ssh: connect to host goldmac: Operation timed out"):
        self.root, self.ok, self.why, self.calls = root, ok, why, []

    async def __call__(self, target, tar_path, script, timeout):
        with tarfile.open(tar_path) as t:
            names = t.getnames()
            self.calls.append({"target": target, "names": names, "script": script, "timeout": timeout})
            if not self.ok:
                return False, self.why
            self.root.mkdir(parents=True, exist_ok=True)
            t.extractall(self.root)
        return True, str(self.root)


@pytest.fixture
def store(tmp_path, monkeypatch):
    root = tmp_path / "uploads"
    monkeypatch.setattr(uploads, "UPLOAD_ROOT", root)
    return root


def stored(root: Path, name: str, data: bytes, sid: str = "sess-1") -> str:
    d = root / sid / "2026-12-10"
    d.mkdir(parents=True, exist_ok=True)
    p = d / name
    p.write_bytes(data)
    return os.path.realpath(p)


def far_place(cwd="/Users/lee/code/ProChat", home="/Users/lee"):
    return {"s1": {"machine": FAR, "target": "goldmac@goldmac", "cwd": cwd, "home": home, "pane": "%1"}}


# ---------- where it goes -------------------------------------------------------------------------
def test_place_prefers_the_fresh_roster_and_knows_this_mac(tmp_path):
    m = FakeMgr(tmp_path, remote_index=far_place())
    assert farfiles.place(m, "s1") == {"machine": FAR, "target": "goldmac@goldmac",
                                       "cwd": "/Users/lee/code/ProChat", "home": "/Users/lee"}

    class Local:
        machine = None
        cwd = "/Users/sam/code/X"
    m2 = FakeMgr(tmp_path, sessions={"s2": Local()})
    assert farfiles.place(m2, "s2") is None  # this Mac: today's behaviour
    m3 = FakeMgr(tmp_path, places={"s3": {"machine": FAR, "cwd": "/Users/lee/code/Y"}})
    assert farfiles.place(m3, "s3")["target"] == "goldmac@goldmac"


def test_far_folder_is_the_agents_own_unless_macos_guards_it():
    assert farfiles.base_dir("/Users/lee/code/ProChat", "/Users/lee") == \
        "/Users/lee/code/ProChat/.agent/uploads"
    for guarded in ("/Users/lee/Documents/Notes", "/Users/lee/Desktop",
                    "/Users/lee/Library/Mobile Documents/x", "/Volumes/Ext/proj"):
        assert farfiles.base_dir(guarded, "/Users/lee") == "/Users/lee/.agentoperator/fleet/uploads"
    assert farfiles.base_dir("", "/Users/lee") == "/Users/lee/.agentoperator/fleet/uploads"
    assert farfiles.base_dir("/Users/lee", "/Users/lee") == "/Users/lee/.agentoperator/fleet/uploads"
    assert farfiles.base_dir("", "") == '"$HOME"/.agentoperator/fleet/uploads'


def test_copy_script_unpacks_ignores_in_git_and_prints_the_folder(tmp_path):
    """The script the far Mac runs, run here with zsh and /usr/bin/tar on a tar from stdin."""
    src = tmp_path / "src"
    (src / "sess-1" / "2026-12-10").mkdir(parents=True)
    (src / "sess-1" / "2026-12-10" / "a.png").write_bytes(b"png")
    tar = tmp_path / "x.tar"
    farfiles.build_tar([(str(src / "sess-1" / "2026-12-10" / "a.png"), "sess-1/2026-12-10/a.png")], tar)
    dest = tmp_path / "proj with space"
    script = farfiles.copy_script(farfiles.base_dir(str(dest), ""))
    with open(tar, "rb") as f:
        r = subprocess.run(["/bin/zsh", "-c", script], stdin=f, capture_output=True, text=True, timeout=20)
    assert r.returncode == 0, r.stderr
    base = dest / ".agent" / "uploads"
    assert (base / "sess-1" / "2026-12-10" / "a.png").read_bytes() == b"png"
    assert (base / ".gitignore").read_text() == "*\n"
    assert r.stdout.strip() == f"@@AT {os.path.realpath(base)}"


# ---------- the message ---------------------------------------------------------------------------
def test_two_attachments_land_in_one_copy_and_the_text_names_the_far_paths(tmp_path, store):
    a = stored(store, "a.png", b"x" * 1500)
    b = stored(store, "notes.txt", b"hello")
    far = Far(tmp_path / "far" / ".agent" / "uploads")
    m = FakeMgr(tmp_path, remote_index=far_place())
    d = asyncio.run(farfiles.deliver(m, "s1", [a, b], copier=far))
    assert len(far.calls) == 1 and far.calls[0]["target"] == "goldmac@goldmac"
    assert sorted(far.calls[0]["names"]) == ["sess-1/2026-12-10/a.png", "sess-1/2026-12-10/notes.txt"]
    assert "/Users/lee/code/ProChat/.agent/uploads" in far.calls[0]["script"]
    assert far.calls[0]["timeout"] == farfiles.INLINE_TIMEOUT_MIN + 1505 / (2 * 1024 * 1024)
    text = d.apply("look\n" + uploads.attachment_line([a, b]))
    fa, fb = f"{far.root}/sess-1/2026-12-10/a.png", f"{far.root}/sess-1/2026-12-10/notes.txt"
    assert text == f"look\n(Casey attached 2 files; read with the Read tool: {fa} {fb})"
    assert Path(fa).read_bytes() == b"x" * 1500 and Path(fb).read_bytes() == b"hello"
    assert "/uploads/sess-1/2026-12-10/a.png" in fa  # the page's thumbnail (attach.js uploadUrl) still finds it
    assert not list((store / ".outbox").glob("*.tar"))  # the tar is gone


def test_a_session_on_this_mac_keeps_todays_paths(tmp_path, store):
    a = stored(store, "a.png", b"x")
    far = Far(tmp_path / "far")

    class Local:
        machine = None
    m = FakeMgr(tmp_path, sessions={"s9": Local()})
    d = asyncio.run(farfiles.deliver(m, "s9", [a], copier=far))
    assert far.calls == [] and m.rows_asked == 0
    assert d.apply("hi\n" + uploads.attachment_line([a])) == "hi\n" + uploads.attachment_line([a])


def test_an_unknown_session_asks_the_other_macs_once(tmp_path, store):
    a = stored(store, "a.png", b"x")
    far = Far(tmp_path / "far")
    m = FakeMgr(tmp_path)

    async def rows():
        m.rows_asked += 1
        m.remote_index = far_place()
    m.remote_rows = rows
    d = asyncio.run(farfiles.deliver(m, "s1", [a], copier=far))
    assert m.rows_asked == 1 and len(far.calls) == 1 and d.swaps


def test_a_failed_copy_still_sends_says_so_and_is_tried_again(tmp_path, store):
    a = stored(store, "a.png", b"x" * 10)
    m = FakeMgr(tmp_path, remote_index=far_place())
    bad = Far(tmp_path / "far", ok=False)

    async def run():
        d = await farfiles.deliver(m, "s1", [a], copier=bad)
        for t in list(farfiles._tasks):  # the background retry; this test drives it by hand
            t.cancel()
        return d
    d = asyncio.run(run())
    text = d.apply("look\n" + uploads.attachment_line([a]))
    lines = text.split("\n")
    assert lines[0] == "look"
    assert lines[1].startswith("(Note from the bridge: the attached file could not be copied to goldmac "
                               "(ssh: connect to host goldmac: Operation timed out), so it is still only on redmac")
    assert lines[2] == uploads.attachment_line([a])  # last, so the page still finds his attachments
    pend = farfiles.load_pending(m.config_dir / farfiles.PENDING_NAME)
    assert len(pend) == 1 and pend[0]["paths"] == [a] and pend[0]["announce"] is True

    good = Far(tmp_path / "far2")
    assert asyncio.run(farfiles.retry_one(m, pend[0]["id"], m.config_dir / farfiles.PENDING_NAME, good)) is True
    assert farfiles.load_pending(m.config_dir / farfiles.PENDING_NAME) == []
    sid, note = m.sent[-1]
    assert sid == "s1" and note.endswith(f"read with the Read tool: {good.root}/sess-1/2026-12-10/a.png)")
    assert (good.root / "sess-1" / "2026-12-10" / "a.png").exists()


def test_redeliver_counts_and_keeps_what_still_fails(tmp_path, store):
    a = stored(store, "a.png", b"x")
    m = FakeMgr(tmp_path, remote_index=far_place())
    path = m.config_dir / farfiles.PENDING_NAME
    farfiles._save_pending(path, [{"id": "r1", "sid": "s1", "machine": FAR, "where": far_place()["s1"],
                                   "paths": [a], "announce": True, "tries": 0}])
    out = asyncio.run(farfiles.redeliver(m, copier=Far(tmp_path / "far", ok=False)))
    assert out == {"landed": 0, "failed": 1, "left": 1}
    assert farfiles.load_pending(path)[0]["tries"] == 1
    out = asyncio.run(farfiles.redeliver(m, copier=Far(tmp_path / "far")))
    assert out == {"landed": 1, "failed": 0, "left": 0}


def test_a_long_video_sends_its_frames_now_and_the_file_after(tmp_path, store, monkeypatch):
    v = stored(store, "clip.mov", b"v" * 200)
    fd = videos.frames_dir(Path(v))
    fd.mkdir()
    (fd / "frame-001.jpg").write_bytes(b"j")
    (fd / videos.MANIFEST).write_text(json.dumps({"status": "ok", "frames": 1, "interval": 1.0, "duration": 1.0}))
    monkeypatch.setattr(farfiles, "INLINE_MAX", 100)
    far = Far(tmp_path / "far")
    m = FakeMgr(tmp_path, remote_index=far_place())

    async def run():
        d = await farfiles.deliver(m, "s1", [v], copier=far)
        for t in list(farfiles._tasks):
            t.cancel()
        return d
    d = asyncio.run(run())
    assert sorted(far.calls[0]["names"]) == ["sess-1/2026-12-10/clip.frames/frame-001.jpg",
                                             "sess-1/2026-12-10/clip.frames/video.json"]
    text = d.apply(uploads.attachment_line([v]))
    farv = f"{far.root}/sess-1/2026-12-10/clip.mov"
    assert text.startswith("(Note from the bridge: the video frames are on this Mac; the video file itself is still copying")
    assert f"read with the Read tool: {farv})" in text
    assert f"JPEG in {far.root}/sess-1/2026-12-10/clip.frames/" in text and str(store) not in text
    pend = farfiles.load_pending(m.config_dir / farfiles.PENDING_NAME)
    assert pend[0]["paths"] == [v] and pend[0]["announce"] is False


# ---------- through the send endpoint -------------------------------------------------------------
def test_send_to_a_session_on_another_mac_names_paths_there(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    monkeypatch.setattr(uploads, "UPLOAD_ROOT", tmp_path / "uploads")

    async def agents():
        return []
    m = SessionManager(VoiceStore(tmp_path / "v.json"), tmp_path / "cfg", scratch_root=tmp_path / "scratch",
                       agents_fetcher=agents, sdk_lister=lambda: [])
    m.hosts_loader = lambda: {FAR: "goldmac@goldmac"}
    m.machine = "redmac"
    m.remote_index = far_place()
    sent = []

    async def fake_send(sid, text, utterance_id=None, **k):
        sent.append((sid, text))
        return "turn-1"
    m.send = fake_send
    far = Far(tmp_path / "far")
    monkeypatch.setattr(farfiles, "ssh_copy", far)
    main.app.state.mgr = m
    try:
        with TestClient(main.app) as c:
            a = c.post("/api/upload?session_id=s1", files={"file": ("n.txt", b"hello", "text/plain")}).json()
            r = c.post("/api/sessions/s1/send", json={"text": "look", "attachments": [a["path"]]})
            assert r.status_code == 202, r.text
    finally:
        del main.app.state.mgr
    text = sent[-1][1]
    name = Path(a["path"]).name
    assert text.startswith("look\n(Casey attached 1 file; read with the Read tool: " + str(far.root))
    assert text.endswith(f"/s1/{Path(a['path']).parent.name}/{name})")
    assert len(far.calls) == 1
