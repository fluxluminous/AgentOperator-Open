"""sdklist.newest matches the SDK's list_sessions(limit=N) without reading every transcript."""

import json
import os
import uuid

from claude_agent_sdk import list_sessions

from app import sdklist

BASE = 1_700_000_000  # fixed mtimes: no wall clock


def _write(path, lines, mtime):
    path.write_text("".join(json.dumps(x) + "\n" for x in lines))
    os.utime(path, (mtime, mtime))


def _tree(root):
    """Two project folders: plain sessions, a sidechain, a metadata-only file, a duplicated id, a non-uuid name."""
    a, b = root / "-proj-a", root / "-proj-b"
    a.mkdir(parents=True)
    b.mkdir()
    ids = [str(uuid.UUID(int=i + 1)) for i in range(8)]
    for i, sid in enumerate(ids[:6]):
        d = a if i % 2 else b
        _write(d / f"{sid}.jsonl", [{"type": "user", "cwd": f"/p/{i}", "message": {"role": "user", "content": f"hello {i}"}}], BASE + i * 10)
    _write(a / f"{ids[6]}.jsonl", [{"isSidechain": True, "type": "user", "message": {"role": "user", "content": "side"}}], BASE + 100)
    _write(b / f"{ids[7]}.jsonl", [{"type": "system"}], BASE + 90)  # no prompt or title: left out
    # the same id in both folders: the newer copy wins
    _write(b / f"{ids[0]}.jsonl", [{"type": "user", "cwd": "/p/new", "message": {"role": "user", "content": "newer copy"}}], BASE + 80)
    _write(a / "notes.jsonl", [{"type": "user", "message": {"role": "user", "content": "x"}}], BASE + 200)
    return ids


def test_same_as_sdk(tmp_path, monkeypatch):
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path))
    _tree(tmp_path / "projects")
    for limit in (1, 3, 5, 40):
        want = list_sessions(limit=limit)
        got = sdklist.newest(limit)
        assert [s.session_id for s in got] == [s.session_id for s in want]
        assert got == want


def test_newest_first_and_skips(tmp_path):
    ids = _tree(tmp_path)
    got = sdklist.newest(40, root=tmp_path)
    sids = [s.session_id for s in got]
    assert sids[0] == ids[0]  # its newer copy (BASE + 80) is the newest that qualifies
    assert ids[6] not in sids and ids[7] not in sids  # sidechain, metadata only
    assert len(sids) == len(set(sids)) == 6
    assert got[0].summary == "newer copy"


def test_reads_only_what_it_needs(tmp_path):
    _tree(tmp_path)
    real = sdklist._sdk_internals()
    reads = []

    def read_lite(p):
        reads.append(p.name)
        return real[2](p)

    got = sdklist.newest(2, root=tmp_path, internals=(real[0], real[1], read_lite, real[3]))
    assert len(got) == 2
    assert len(reads) <= 4  # the sidechain and metadata-only files are newer; nothing older is opened


def test_missing_root(tmp_path):
    assert sdklist.newest(5, root=tmp_path / "nope") == []


def test_falls_back_when_internals_change(tmp_path, monkeypatch):
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path))
    _tree(tmp_path / "projects")

    def broken():
        raise AttributeError("gone")

    monkeypatch.setattr(sdklist, "_sdk_internals", broken)
    assert [s.session_id for s in sdklist.recent_sessions(3)] == [s.session_id for s in list_sessions(limit=3)]
