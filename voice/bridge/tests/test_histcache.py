"""The history cache of sessions on other Macs (histcache.py). The remote scripts run for real,
in a local zsh, against files in tmp_path (stat -f and tail -c + as on the other Macs)."""

import asyncio
import json
import subprocess

from app import histcache


async def local_run(target, script):
    p = await asyncio.to_thread(subprocess.run, ["/bin/zsh", "-c", script], capture_output=True)
    return p.returncode, p.stdout


def rec(i, role="user"):
    return json.dumps({"type": role, "timestamp": f"2026-11-19T09:{i // 60:02d}:{i % 60:02d}.000Z",
                       "message": {"role": role, "content": f"message number {i}"}}) + "\n"


def read(c, sid, path, run=local_run):
    return asyncio.run(c.read(sid, "workmac", str(path), run))


def test_full_then_only_the_new_bytes(tmp_path):
    f = tmp_path / "s.jsonl"
    f.write_text("".join(rec(i) for i in range(10)))
    c = histcache.HistoryCache(tmp_path / "cache")
    e = read(c, "s1", f)
    assert e.buf == f.read_bytes() and e.end == f.stat().st_size and c.stats == {"full": 1, "delta": 0, "same": 0}
    with open(f, "a") as fh:
        fh.write(rec(10) + rec(11))
    e = read(c, "s1", f)
    assert e.buf == f.read_bytes() and c.stats["delta"] == 1 and c.stats["full"] == 1
    e = read(c, "s1", f)
    assert c.stats["same"] == 1 and e.end == f.stat().st_size


def test_kept_on_disk_across_a_restart(tmp_path):
    f = tmp_path / "s.jsonl"
    f.write_text("".join(rec(i) for i in range(5)))
    read(histcache.HistoryCache(tmp_path / "cache"), "s1", f)
    with open(f, "a") as fh:
        fh.write(rec(5))
    c2 = histcache.HistoryCache(tmp_path / "cache")
    e = read(c2, "s1", f)
    assert e.buf == f.read_bytes() and c2.stats == {"full": 0, "delta": 1, "same": 0}
    files = list((tmp_path / "cache").iterdir())
    assert all((p.stat().st_mode & 0o777) == 0o600 for p in files)


def test_a_rewritten_or_shrunk_file_is_read_again(tmp_path):
    f = tmp_path / "s.jsonl"
    f.write_text("".join(rec(i) for i in range(6)))
    c = histcache.HistoryCache(tmp_path / "cache")
    read(c, "s1", f)
    f.write_text("".join(rec(i + 100) for i in range(8)))  # same id, other content (an edit, a rewind)
    e = read(c, "s1", f)
    assert e.buf == f.read_bytes() and c.stats["full"] == 2
    f.write_text(rec(1))  # shorter
    e = read(c, "s1", f)
    assert e.buf == f.read_bytes() and c.stats["full"] == 3


def test_only_the_end_is_kept_from_a_whole_line(tmp_path):
    f = tmp_path / "s.jsonl"
    f.write_text("".join(rec(i) for i in range(400)))
    c = histcache.HistoryCache(tmp_path / "cache", max_bytes=5000)
    e = read(c, "s1", f)
    assert len(e.buf) <= 5000 and f.read_bytes().endswith(e.buf) and e.buf.startswith(b"{") and e.end == f.stat().st_size
    with open(f, "a") as fh:
        fh.write(rec(400))
    e = read(c, "s1", f)
    assert len(e.buf) <= 5000 and f.read_bytes().endswith(e.buf) and e.buf.startswith(b"{") and c.stats["delta"] == 1


def test_no_file_and_no_answer(tmp_path):
    c = histcache.HistoryCache(tmp_path / "cache")
    e = read(c, "s1", tmp_path / "none.jsonl")
    assert e is not None and e.buf == b""

    async def down(target, script):
        return None
    assert read(c, "s1", tmp_path / "none.jsonl", down) is None


def test_a_new_session_id_never_sees_another_ones_history(tmp_path):
    """A /clear makes a new session id (and file): its cache starts empty."""
    old = tmp_path / "old.jsonl"
    new = tmp_path / "new.jsonl"
    old.write_text("".join(rec(i) for i in range(5)))
    new.write_text(rec(50))
    c = histcache.HistoryCache(tmp_path / "cache")
    read(c, "old-id", old)
    e = read(c, "new-id", new)
    assert e.buf == new.read_bytes()
    assert b"message number 1\"" not in e.buf


def test_least_recently_used_sessions_go_first(tmp_path):
    c = histcache.HistoryCache(tmp_path / "cache", max_total=9000)
    for n in range(4):
        f = tmp_path / f"s{n}.jsonl"
        f.write_text("".join(rec(i) for i in range(20)))  # about 2.7 KB each with its meta
        read(c, f"s{n}", f)
    left = sorted(p.stem for p in (tmp_path / "cache").glob("*.json"))
    assert left == ["s1", "s2", "s3"] and "s0" not in c.mem


def test_a_first_read_is_small_and_the_older_part_comes_after(tmp_path):
    f = tmp_path / "s.jsonl"
    f.write_text("".join(rec(i) for i in range(300)))
    c = histcache.HistoryCache(tmp_path / "cache", max_bytes=20000, first_bytes=3000)
    e = read(c, "s1", f)
    assert len(e.buf) <= 3000 and f.read_bytes().endswith(e.buf) and e.buf.startswith(b"{") and e.start > 0
    assert asyncio.run(c.extend("s1", "workmac", local_run))
    e = c.mem["s1"]
    whole = f.read_bytes()
    assert 17000 < len(e.buf) <= 20000 and whole.endswith(e.buf) and e.buf.startswith(b"{") and e.end == len(whole)
    assert not asyncio.run(c.extend("s1", "workmac", local_run))  # full: nothing more to read
    with open(f, "a") as fh:  # and new lines still come in as before
        fh.write(rec(300))
    e = read(c, "s1", f)
    assert f.read_bytes().endswith(e.buf) and c.stats["delta"] == 1
