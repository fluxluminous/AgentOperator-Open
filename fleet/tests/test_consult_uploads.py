"""Consult with a file Casey sent in the voice app (F-081, Dec 8, 2026).

Casey, Dec 8: [the owner's words, omitted]
An agent may pass on, besides its own repo's files, exactly the uploads the voice
bridge recorded sending to its own session (upload-sends.jsonl, voice/bridge/app/uploads.py
record_sent). A fake `agy` stands in; generated fixtures only."""
import json
import os
import stat

import pytest

import consult
import fleet

FAKE_AGY = r"""#!/bin/sh
printf '%s\0' "$@" > "$FAKE_DIR/agy.args"
echo '{"status":"SUCCESS","response":"Seen.","usage":{"input_tokens":5,"output_tokens":2}}'
"""


@pytest.fixture
def env(tmp_path, monkeypatch):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "agy").write_text(FAKE_AGY)
    (bin_dir / "agy").chmod(0o755)
    fdir = tmp_path / "fleet"
    fdir.mkdir()
    monkeypatch.setattr(fleet, "FLEET_DIR", fdir)
    monkeypatch.setattr(fleet, "_find_bin",
                        lambda name: str(bin_dir / name) if (bin_dir / name).exists() else "")
    monkeypatch.setattr(fleet, "_this_machine", lambda: "testmac")
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"consult": {"antigravity": True}})
    monkeypatch.setenv("FAKE_DIR", str(tmp_path))
    proj = tmp_path / "proj"
    proj.mkdir()
    (proj / ".git").mkdir()
    up = tmp_path / "AgentOperator" / "voice" / "uploads"
    mine = up / "sess-1" / "2026-12-08" / "aa11.mp4"
    theirs = up / "sess-2" / "2026-12-08" / "bb22.mp4"
    for f in (mine, theirs):
        f.parent.mkdir(parents=True)
        f.write_bytes(b"\0\0\0\x18ftypmp42" + b"\0" * 1000)
    frames = mine.with_name("aa11.frames")
    frames.mkdir()
    (frames / "frame-001.jpg").write_bytes(b"\xff\xd8\xff" + b"\0" * 100)
    rows = [{"at": "2026-12-08T13:00:00-08:00", "session": "sess-1", "path": str(mine), "size": 1012},
            {"at": "2026-12-08T13:01:00-08:00", "session": "sess-2", "path": str(theirs), "size": 1012}]
    (fdir / consult.SENDS_NAME).write_text("".join(json.dumps(r) + "\n" for r in rows))
    caller = {"caller": "reviewbot", "session": "sess-1", "project": str(proj)}
    return {"dir": tmp_path, "fdir": fdir, "proj": proj, "mine": mine, "theirs": theirs,
            "frames": frames, "caller": caller}


def _call(e, paths, **kw):
    return fleet._consult("antigravity", "Review this video.", context_paths=paths,
                          caller=e["caller"], **kw)


def _args(e):
    return (e["dir"] / "agy.args").read_text().split("\0")[:-1]


def _log(e):
    return [json.loads(x) for x in (e["fdir"] / "consults.jsonl").read_text().splitlines()]


def test_own_session_upload_is_passed_with_its_folder_added(env):
    r = _call(env, [str(env["mine"])])
    assert r.get("answer") == "Seen.", r
    a = _args(env)
    assert a[:2] == ["--add-dir", str(env["mine"].parent)]
    assert str(env["mine"]) in a[-1]  # the prompt names it by absolute path


def test_a_frame_of_own_video_is_allowed(env):
    assert "answer" in _call(env, [str(env["frames"] / "frame-001.jpg")])


def test_another_sessions_upload_is_refused(env):
    r = _call(env, [str(env["theirs"])])
    assert r["code"] == "not_yours"
    assert not (env["dir"] / "agy.args").exists()


def test_no_caller_session_means_no_uploads(env):
    env["caller"]["session"] = ""
    assert _call(env, [str(env["mine"])])["code"] == "not_yours"


def test_path_tricks_are_refused(env):
    proj, mine, theirs = env["proj"], env["mine"], env["theirs"]
    # A symlink inside the caller's repo to another session's upload resolves outside it.
    (proj / "link.mp4").symlink_to(theirs)
    assert _call(env, ["link.mp4"])["code"] == "not_yours"
    # A dot-dot path from the own folder to the other session's file.
    sneaky = str(mine.parent) + "/../../sess-2/2026-12-08/bb22.mp4"
    assert _call(env, [sneaky])["code"] == "not_yours"
    # A copy beside the own upload that the bridge never sent.
    copy = mine.with_name("cc33.mp4")
    copy.write_bytes(theirs.read_bytes())
    assert _call(env, [str(copy)])["code"] == "not_yours"
    # The frames folder itself, and a folder named like a frames folder of the own video's dir.
    assert _call(env, [str(env["frames"])])["code"] == "not_yours"
    # Secret-looking names, inside the repo or not.
    (proj / ".env").write_text("X=1\n")
    assert _call(env, [".env"])["code"] == "secret"
    assert _call(env, ["~/.ssh/id_ed25519"])["code"] == "secret"
    # Write mode never carries an upload (it is refused before that, while write is off).
    assert "error" in _call(env, [str(mine)], mode="write")


def test_upload_in_write_mode_refused_even_when_write_is_on(env, monkeypatch):
    monkeypatch.setattr(fleet, "_fleet_config",
                        lambda: {"consult": {"antigravity": True, "write": True}})
    assert _call(env, [str(env["mine"])], mode="write")["code"] == "upload_write"


def test_oversize_is_refused(env, monkeypatch):
    monkeypatch.setattr(consult, "FILE_MAX_BYTES", 500)
    r = _call(env, [str(env["mine"])])
    assert r["code"] == "too_big"
    assert not (env["dir"] / "agy.args").exists()


def test_the_cap_is_the_voice_apps_video_cap():
    assert consult.FILE_MAX_BYTES == 500 * 1024 * 1024


def test_an_upload_from_another_mac_gets_a_clear_refusal(env):
    gone = "/Users/sam/code/AgentOperator/voice/uploads/sess-1/2026-12-08/zz99-not-here.mov"
    r = _call(env, [gone])
    assert r["code"] == "remote_upload"
    assert "testmac" in r["error"] and "No call was made" in r["error"]


def test_log_line_has_who_provider_kind_and_size_never_the_name(env):
    _call(env, [str(env["mine"])])
    _call(env, [str(env["theirs"])])
    ok, refused = _log(env)[-2:]
    assert ok["caller"] == "reviewbot" and ok["provider"] == "antigravity" and ok["result"] == "ok"
    assert ok["files"] == [{"kind": "video", "bytes": 1012, "from": "upload"}]
    assert refused["result"] == "not_yours"
    raw = (env["fdir"] / "consults.jsonl").read_text()
    assert "aa11" not in raw and "bb22" not in raw and "Review this video" not in raw


def test_project_files_still_work_and_are_logged(env):
    (env["proj"] / "notes.md").write_text("hi\n")
    r = _call(env, ["notes.md"])
    assert "answer" in r
    assert "--add-dir" not in _args(env)
    assert _log(env)[-1]["files"] == [{"kind": "document", "bytes": 3, "from": "project"}]
