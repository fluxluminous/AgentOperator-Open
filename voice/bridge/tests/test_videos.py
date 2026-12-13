"""Videos from the phone (2026-12-07): stored, cut into still frames, and named in the message."""

import json
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import main, uploads, videos
from app.sessions import SessionManager
from app.voices import VoiceStore

HAVE_FFMPEG = bool(videos.tool("ffmpeg") and videos.tool("ffprobe"))
needs_ffmpeg = pytest.mark.skipif(not HAVE_FFMPEG, reason="ffmpeg is not installed on this Mac")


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


def make_video(out: Path, seconds=3, hevc=False, rotate=None, sound=True) -> bytes:
    """A tiny phone-like clip (320x240, 10 fps), HEVC .mov with rotation if asked."""
    args = ["nice", "-n", "19", videos.tool("ffmpeg"), "-y", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", f"testsrc=size=320x240:rate=10:duration={seconds}"]
    if sound:
        args += ["-f", "lavfi", "-i", f"sine=duration={seconds}", "-c:a", "aac", "-shortest"]
    args += (["-c:v", "libx265", "-x265-params", "log-level=none", "-tag:v", "hvc1"] if hevc
             else ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"])
    base = out.with_name("base-" + out.name)
    subprocess.run(args + [str(base)], check=True, capture_output=True)
    if rotate is None:
        base.rename(out)
    else:
        subprocess.run(["nice", "-n", "19", videos.tool("ffmpeg"), "-y", "-hide_banner", "-loglevel", "error",
                        "-display_rotation", str(rotate), "-i", str(base), "-c", "copy", str(out)],
                       check=True, capture_output=True)
    return out.read_bytes()


def test_plan_one_a_second_then_spread_over_sixty():
    assert videos.plan(3.0) == (1.0, 3)
    assert videos.plan(0.4) == (1.0, 1)
    assert videos.plan(60.0) == (1.0, 60)
    interval, most = videos.plan(130.0)
    assert interval == 2.2 and most <= videos.MAX_FRAMES
    assert videos.plan(None) == (1.0, videos.MAX_FRAMES)  # unknown length: capped by count


def test_video_types_and_caps():
    assert videos.is_video(".mov", None) and videos.is_video(".bin", "video/quicktime")
    assert not videos.is_video(".jpg", "image/jpeg")
    assert uploads.safe_ext(None, "video/quicktime") == ".mov"
    assert uploads.max_bytes("IMG_0001.MOV", "video/quicktime") == videos.MAX_BYTES
    assert uploads.max_bytes("a.png", "image/png") == uploads.MAX_BYTES
    assert uploads.too_large(videos.MAX_BYTES) == "file is larger than 500 MB"
    assert uploads.too_large(uploads.MAX_BYTES) == "file is larger than 25 MB"  # unchanged wording


@needs_ffmpeg
def test_phone_video_is_stored_cut_into_upright_frames_and_named_in_the_message(client, tmp_path):
    c, sent, tmp = client
    data = make_video(tmp_path / "IMG_0042.MOV", seconds=3, hevc=True, rotate=90)
    r = c.post("/api/upload?session_id=s", files={"file": ("IMG_0042.MOV", data, "video/quicktime")})
    assert r.status_code == 200, r.text
    info = r.json()
    assert info["video"] is True and info["frames"] == 3 and info["image"] is False
    video = Path(info["path"])
    assert video.suffix == ".mov" and video.read_bytes() == data  # the original is kept as sent
    frames = sorted(videos.frames_dir(video).glob("frame-*.jpg"))
    assert [f.name for f in frames] == ["frame-001.jpg", "frame-002.jpg", "frame-003.jpg"]
    w, h = subprocess.run(["/usr/bin/sips", "-g", "pixelWidth", "-g", "pixelHeight", str(frames[0])],
                          capture_output=True, text=True).stdout.split()[-3::2]
    assert (int(w), int(h)) == (240, 320)  # turned upright by the rotation metadata
    m = json.loads((videos.frames_dir(video) / "video.json").read_text())
    assert m["status"] == "ok" and m["has_audio"] is True and abs(m["duration"] - 3) < 0.2

    r = c.post("/api/sessions/s/send", json={"text": "what happens here?", "attachments": [info["path"]]})
    assert r.status_code == 202
    text = sent[-1][1]
    lines = text.split("\n")
    assert lines[0] == "what happens here?"
    assert lines[1] == f"(Casey attached 1 file; read with the Read tool: {info['path']})"
    assert lines[2].startswith(f"(Video {info['path']}: 3 s, has sound, not transcribed. 3 frames as JPEG in ")
    assert f"{videos.frames_dir(Path(info['path']))}/, frame-001.jpg to frame-003.jpg, one every 1 s" in lines[2]
    assert lines[2].endswith(")") and lines[2].count("(") == 1 and lines[2].count(")") == 1


@needs_ffmpeg
def test_frames_are_served_like_other_uploads(client, tmp_path):
    c, _, _ = client
    data = make_video(tmp_path / "clip.mp4", seconds=2, sound=False)
    info = c.post("/api/upload?session_id=s", files={"file": ("clip.mp4", data, "video/mp4")}).json()
    rel = info["url"].replace(".mp4", ".frames/frame-001.jpg")
    got = c.get(rel)
    assert got.status_code == 200 and got.content[:2] == b"\xff\xd8"
    assert "no sound" in uploads.attachment_line([info["path"]])


def test_no_ffmpeg_keeps_the_video_and_says_no_frames(client, monkeypatch):
    c, sent, _ = client
    monkeypatch.setattr(videos, "tool", lambda name: None)
    r = c.post("/api/upload?session_id=s", files={"file": ("IMG_0001.MOV", b"\x00" * 4000, "video/quicktime")})
    assert r.status_code == 200, r.text
    info = r.json()
    assert info["video"] is True and info["frames"] == 0 and Path(info["path"]).exists()
    c.post("/api/sessions/s/send", json={"text": "", "attachments": [info["path"]]})
    note = sent[-1][1].split("\n")[1]
    assert note == (f"(Video {info['path']}: No frames could be made: ffmpeg is not installed on this Mac. "
                    "The video file is kept.)")


@needs_ffmpeg
def test_a_broken_video_still_uploads_with_a_failed_note(client):
    c, sent, _ = client
    info = c.post("/api/upload?session_id=s", files={"file": ("bad.mov", b"not a video" * 50, "video/quicktime")}).json()
    assert info["video"] is True and info["frames"] == 0
    line = uploads.attachment_line([info["path"]]).split("\n")[1]
    assert line.startswith(f"(Video {info['path']}: No frames could be made: ") and line.endswith("The video file is kept.)")
    assert line.count("(") == 1 and line.count(")") == 1


def test_video_has_its_own_size_cap(client, monkeypatch):
    c, _, _ = client
    monkeypatch.setattr(videos, "tool", lambda name: None)
    monkeypatch.setattr(uploads, "MAX_BYTES", 1000)
    ok = c.post("/api/upload?session_id=s", files={"file": ("a.mov", b"\x00" * 5000, "video/quicktime")})
    assert ok.status_code == 200  # over the 25 MB-style cap of other files, under the video cap
    monkeypatch.setattr(videos, "MAX_BYTES", 2000)
    big = c.post("/api/upload?session_id=s", files={"file": ("a.mov", b"\x00" * 5000, "video/quicktime")})
    assert big.status_code == 413
    left = list((uploads.UPLOAD_ROOT / "s").rglob("*.mov")) + list((uploads.UPLOAD_ROOT / "s").rglob("*.frames"))
    assert len(left) == 2  # the first video and its frames folder; the refused one left nothing


def test_images_and_files_get_no_video_line(client):
    assert uploads.attachment_line(["/x/uploads/a.png"]) == "(Casey attached 1 file; read with the Read tool: /x/uploads/a.png)"
