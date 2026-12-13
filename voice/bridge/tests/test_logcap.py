"""logcap.py: the bridge caps its own launchd logs by rename and dup2, never by truncation, keeps
the last two days as plain pieces and gzips older ones into logs/archive (never deleted)."""
import gzip
import os
import time

from app import logcap

T0 = time.mktime((2026, 12, 8, 10, 0, 0, 0, 0, -1))  # an injected clock, local time
DAY = 86400


def opened(path):
    return os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)


def write(fd, n):
    os.write(fd, b"x" * n)


class Clock:
    def __init__(self, t=T0):
        self.t = t

    def __call__(self):
        return self.t


def total(tmp_path, name):
    """Every byte of one log, live file, plain pieces and archives together, in time order."""
    out = b"".join(p.read_bytes() for p in logcap.readable(tmp_path, name))
    arch = sorted((tmp_path / "archive").glob(f"{name}.*.gz")) if (tmp_path / "archive").is_dir() else []
    return b"".join(gzip.decompress(p.read_bytes()) for p in arch) + out


def test_rotation_keeps_every_piece_named_by_time(tmp_path):
    p, clock = tmp_path / "bridge.out.log", Clock()
    fd = opened(p)
    try:
        c = logcap.Capped(fd, p, cap=100, clock=clock)
        write(fd, 100)
        assert not c.check()  # at the cap: not yet
        for i in range(5):
            write(fd, 150 + i)
            clock.t += 60
            assert c.check()
            write(fd, 7)  # lands in the fresh file through the same fd
            assert p.stat().st_size == 7
        got = logcap.pieces(tmp_path, "bridge.out.log")
        assert len(got) == 5  # none dropped
        assert [q.stat().st_size for q in got] == [250, 7 + 151, 7 + 152, 7 + 153, 7 + 154]
        assert [logcap.piece_time(q) for q in got] == [T0 + 60 * i for i in range(1, 6)]
        assert logcap.readable(tmp_path, "bridge.out.log") == got + [p]
    finally:
        os.close(fd)


def test_two_rotations_in_one_second_never_overwrite(tmp_path):
    p, clock = tmp_path / "bridge.err.log", Clock()
    fd = opened(p)
    try:
        c = logcap.Capped(fd, p, cap=10, clock=clock)
        write(fd, 20)
        assert c.check()
        write(fd, 30)
        assert c.check()
        assert [q.stat().st_size for q in logcap.pieces(tmp_path, "bridge.err.log")] == [20, 30]
    finally:
        os.close(fd)


def test_young_pieces_stay_plain_old_ones_go_to_the_archive(tmp_path):
    name = "bridge.out.log"
    for age_h, body in ((60, b"oldest\n"), (49, b"old\n"), (47, b"young\n"), (1, b"newest\n")):
        (tmp_path / f"{name}.{logcap.stamp(T0 - age_h * 3600)}").write_bytes(body)
    (tmp_path / name).write_bytes(b"live\n")
    before = total(tmp_path, name)
    did = logcap.tidy(tmp_path, [name], now=T0, cap=100, big=1000)
    assert len(did) == 2
    plain = logcap.pieces(tmp_path, name)
    assert [q.read_bytes() for q in plain] == [b"young\n", b"newest\n"]
    arch = sorted((tmp_path / "archive").glob("*.gz"))
    assert [gzip.decompress(q.read_bytes()) for q in arch] == [b"oldest\n", b"old\n"]
    assert (tmp_path / "archive" / ".metadata_never_index").exists()
    assert total(tmp_path, name) == before  # nothing lost
    # an archive is never deleted or overwritten, even when the same name comes again
    (tmp_path / f"{name}.{logcap.stamp(T0 - 60 * 3600)}").write_bytes(b"again\n")
    logcap.tidy(tmp_path, [name], now=T0, cap=100, big=1000)
    assert len(list((tmp_path / "archive").glob("*.gz"))) == 3
    assert logcap.tidy(tmp_path, [name], now=T0 + 3 * DAY, cap=100, big=1000)
    assert not logcap.pieces(tmp_path, name) and len(list((tmp_path / "archive").glob("*.gz"))) == 5


def test_the_one_time_split_of_a_big_err_log(tmp_path):
    """Stamped lines decide the boundary; an unstamped traceback stays with its entry."""
    p, clock = tmp_path / "bridge.err.log", Clock()
    lines = []
    for h in range(96, 0, -1):  # one entry an hour for four days, each with a traceback line
        ts = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(T0 - h * 3600))
        lines += [f"{ts},000 INFO x: entry {h}\n".encode(), b"Traceback line\n"]
    data = b"".join(lines)
    fd = opened(p)
    try:
        os.write(fd, data)
        c = logcap.Capped(fd, p, cap=600, clock=clock)
        assert c.check()  # the fd swap: a fresh live file at once
        os.write(fd, b"after the swap\n")
        did = logcap.tidy(tmp_path, ["bridge.err.log"], now=T0, cap=600, big=1200)
        assert len(did) == 1 and did[0].startswith("split")
        assert p.read_bytes() == b"after the swap\n"
        plain = logcap.pieces(tmp_path, "bridge.err.log")
        assert plain and all(q.stat().st_size <= 600 + 60 for q in plain)
        assert all(q.name.startswith(f"bridge.err.log.{logcap.stamp(T0)}-") for q in plain)
        readable = b"".join(q.read_bytes() for q in plain)
        assert readable.startswith(b"20") and b"entry 49\n" in readable  # 49 h: the entry before the cut
        assert b"entry 50\n" not in readable
        (arch,) = (tmp_path / "archive").glob("*.gz")
        old = gzip.decompress(arch.read_bytes())
        assert old.endswith(b"entry 50\nTraceback line\n") and b"entry 96\n" in old
        assert arch.name == f"bridge.err.log.{logcap.stamp(T0 - 50 * 3600)}-00.gz"
        assert old + readable == data  # every byte, in order
        # two days later the split pieces go to the archive too, nothing dropped
        logcap.tidy(tmp_path, ["bridge.err.log"], now=T0 + 2 * DAY + 1, cap=600, big=1200)
        assert not logcap.pieces(tmp_path, "bridge.err.log")
        assert total(tmp_path, "bridge.err.log") == data + b"after the swap\n"
    finally:
        os.close(fd)


def test_the_one_time_split_of_a_big_out_log_uses_the_alerts_since(tmp_path):
    p = tmp_path / "bridge.out.log.20261208-100000"
    lines = []
    for h in range(96, 0, -1):
        lines.append(b'INFO:     1.2.3.4:0 - "GET /api/health HTTP/1.1" 200 OK\n' * 3)
        lines.append(f'INFO:     1.2.3.4:0 - "GET /v/ab/api/alerts?since={T0 - h * 3600:.6f} HTTP/1.1" 200 OK\n'.encode())
    data = b"".join(lines)
    p.write_bytes(data)
    logcap.tidy(tmp_path, ["bridge.out.log"], now=T0, cap=10_000, big=20_000)
    (arch,) = (tmp_path / "archive").glob("*.gz")
    old = gzip.decompress(arch.read_bytes())
    readable = b"".join(q.read_bytes() for q in logcap.pieces(tmp_path, "bridge.out.log"))
    assert old + readable == data
    # the cut is where since = 48 h + the 3 h margin first shows: lines from 51 h on stay readable
    assert readable.startswith(f'INFO:     1.2.3.4:0 - "GET /v/ab/api/alerts?since={T0 - 51 * 3600:.6f}'.encode())


def test_no_evidence_keeps_it_all_readable(tmp_path):
    p = tmp_path / "bridge.out.log.20261208-100000"
    data = b'INFO:     1.2.3.4:0 - "GET /api/health HTTP/1.1" 200 OK\n' * 500
    p.write_bytes(data)
    logcap.tidy(tmp_path, ["bridge.out.log"], now=T0, cap=10_000, big=20_000)
    plain = logcap.pieces(tmp_path, "bridge.out.log")
    assert len(plain) == 3 and b"".join(q.read_bytes() for q in plain) == data
    assert not (tmp_path / "archive").exists()


def test_the_first_versions_numbered_pieces_are_adopted(tmp_path):
    p = tmp_path / "bridge.out.log"
    (tmp_path / "bridge.out.log.1").write_bytes(b"one\n")
    os.utime(tmp_path / "bridge.out.log.1", (T0 - 3600, T0 - 3600))
    fd = opened(p)
    try:
        logcap.Capped(fd, p, cap=100)
        (q,) = logcap.pieces(tmp_path, "bridge.out.log")
        assert q.read_bytes() == b"one\n" and logcap.piece_time(q) == T0 - 3600
    finally:
        os.close(fd)


def test_a_file_the_fd_does_not_write_is_never_touched(tmp_path):
    p, other = tmp_path / "bridge.out.log", tmp_path / "elsewhere.log"
    p.write_bytes(b"y" * 500)
    fd = opened(other)
    try:
        write(fd, 500)
        c = logcap.Capped(fd, p, cap=100)
        assert not c.check()
        assert p.stat().st_size == 500 and not logcap.pieces(tmp_path, "bridge.out.log")
    finally:
        os.close(fd)


def test_for_bridge_names_the_launchd_files(tmp_path):
    names = [(c.fd, c.path.name) for c in logcap.for_bridge(tmp_path)]
    assert names == [(1, "bridge.out.log"), (2, "bridge.err.log")]
    assert all(not c.check() for c in logcap.for_bridge(tmp_path))  # pytest's fd 1 and 2: not these files


def test_the_child_runs_tidy_at_low_priority(tmp_path):
    import asyncio
    name = "bridge.err.log"
    (tmp_path / f"{name}.{logcap.stamp(T0 - 3 * DAY)}").write_bytes(b"old\n")
    asyncio.run(logcap._run_tidy(tmp_path, now=T0))
    (arch,) = (tmp_path / "archive").glob("*.gz")
    assert gzip.decompress(arch.read_bytes()) == b"old\n"
