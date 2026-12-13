"""bootservices: helper services started once after a boot, with tmux, shell and the clock faked.

Nothing here runs tmux, sysctl or a service: FakeSystem answers every call and records it.

Run: nice -n 19 python3 -m pytest fleet/tests/test_bootservices.py -q
"""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bootservices as B  # noqa: E402

BOOT = 1_000_000


class FakeSystem(B.System):
    def __init__(self, uptime=600, running=(), sessions=(), prechecks_fail=(), start_ok=True,
                 comes_up=True):
        self.t = BOOT + uptime
        self.running = set(running)      # check commands that pass
        self.sessions = set(sessions)    # tmux sessions that exist
        self.prechecks_fail = set(prechecks_fail)
        self.start_ok, self.comes_up = start_ok, comes_up
        self.calls, self.slept = [], []

    def boot_time(self):
        return BOOT

    def now(self):
        return self.t

    def sleep(self, s):
        self.slept.append(s)
        self.t += s

    def shell(self, cmd, cwd, timeout=60):
        self.calls.append(("shell", cmd, cwd))
        if cmd.startswith("pre-"):
            return 1 if cmd in self.prechecks_fail else 0
        return 0 if cmd in self.running else 1

    def tmux_has(self, name):
        return name in self.sessions

    def tmux_start(self, name, cwd, command):
        self.calls.append(("tmux", name, cwd, command))
        if not self.start_ok:
            return "boom"
        self.sessions.add(name)
        if self.comes_up:
            self.running.add(f"check-{name}")
        return ""

    def process_start(self, name, cwd, command, logdir):
        self.calls.append(("process", name, cwd, command))
        if self.comes_up:
            self.running.add(f"check-{name}")
        return ""

    def starts(self):
        return [c[1] for c in self.calls if c[0] in ("tmux", "process")]


def svc(name, kind="tmux", **kw):
    return dict({"name": name, "persona": "Owner", "cwd": "/tmp", "kind": kind,
                 "command": f"run-{name}", "check": f"check-{name}", "wait_seconds": 10}, **kw)


def write_cfg(fd, services, **kw):
    fd.mkdir(parents=True, exist_ok=True)
    (fd / B.CONFIG_NAME).write_text(json.dumps(dict({"after_boot_seconds": 300,
                                                     "stagger_seconds": 20}, services=services, **kw)))


@pytest.fixture
def fd(tmp_path):
    return tmp_path / "fleet"


def test_no_config_does_nothing(fd):
    s = FakeSystem()
    assert B.boot_pass(fd, s)["status"] == "no config"
    assert s.calls == []


def test_waits_for_the_boot_delay(fd):
    write_cfg(fd, [svc("a")])
    s = FakeSystem(uptime=100)
    assert B.boot_pass(fd, s)["status"] == "waiting"
    assert s.starts() == [] and not (fd / B.STATE_NAME).exists()


def test_starts_missing_in_order_once_per_boot_with_stagger(fd):
    write_cfg(fd, [svc("a"), svc("b"), svc("c", kind="process")])
    s = FakeSystem(running={"check-b"})  # b already runs
    r = B.boot_pass(fd, s)
    assert r["status"] == "ran"
    assert [x["result"] for x in r["services"]] == ["started", "running", "started"]
    assert s.starts() == ["a", "c"]
    assert ("tmux", "a", "/tmp", "run-a") in s.calls
    assert 20 in s.slept  # stagger before c, after a started
    state = json.loads((fd / B.STATE_NAME).read_text())
    assert state["boot"] == BOOT and len(state["results"]) == 3
    assert "a (Owner): started" in (fd / B.LOG_NAME).read_text()
    s2 = FakeSystem()
    assert B.boot_pass(fd, s2)["status"] == "done this boot"
    assert s2.calls == []


def test_existing_tmux_session_with_failing_check_is_left_alone(fd):
    write_cfg(fd, [svc("a")])
    s = FakeSystem(sessions={"a"})
    told = []
    r = B.boot_pass(fd, s, notify=lambda p, t: told.append((p, t)))
    assert r["services"][0]["result"] == "stale"
    assert s.starts() == [] and told and told[0][0] == "Owner"


def test_precheck_failure_holds_and_tells_the_owner(fd):
    write_cfg(fd, [svc("send", precheck="pre-send"), svc("b")])
    s = FakeSystem(prechecks_fail={"pre-send"})
    told = []
    r = B.boot_pass(fd, s, notify=lambda p, t: told.append((p, t)))
    assert [x["result"] for x in r["services"]] == ["held", "started"]
    assert s.starts() == ["b"]
    assert len(told) == 1 and "send is held" in told[0][1] and "services start send" in told[0][1]


def test_precheck_passing_starts(fd):
    write_cfg(fd, [svc("send", precheck="pre-send")])
    s = FakeSystem()
    assert B.boot_pass(fd, s)["services"][0]["result"] == "started"


def test_unconfirmed_and_failed_starts_are_reported(fd):
    write_cfg(fd, [svc("a")])
    s = FakeSystem(comes_up=False)
    told = []
    r = B.boot_pass(fd, s, notify=lambda p, t: told.append(p))
    assert r["services"][0]["result"] == "unconfirmed" and told == ["Owner"]
    fd2 = fd.parent / "fleet2"
    write_cfg(fd2, [svc("a")])
    r = B.boot_pass(fd2, FakeSystem(start_ok=False), notify=lambda p, t: None)
    assert r["services"][0]["result"] == "failed" and r["services"][0]["reason"] == "boom"


def test_boot_is_claimed_before_starting(fd):
    """A pass that dies mid-way never starts the services again in the same boot."""
    write_cfg(fd, [svc("a")])

    class Dies(FakeSystem):
        def tmux_start(self, name, cwd, command):
            raise KeyboardInterrupt  # the process is killed here

    with pytest.raises(KeyboardInterrupt):
        B.boot_pass(fd, Dies())
    assert json.loads((fd / B.STATE_NAME).read_text())["boot"] == BOOT
    s = FakeSystem()
    assert B.boot_pass(fd, s)["status"] == "done this boot" and s.starts() == []


def test_one_bad_service_never_stops_the_others(fd):
    write_cfg(fd, [svc("a"), svc("b")])

    class Odd(FakeSystem):
        def tmux_start(self, name, cwd, command):
            if name == "a":
                raise RuntimeError("x")
            return super().tmux_start(name, cwd, command)

    r = B.boot_pass(fd, Odd(), notify=lambda p, t: 1 / 0)  # a failing notify is logged only
    assert [x["result"] for x in r["services"]] == ["failed", "started"]


def test_dry_run_starts_and_writes_nothing(fd):
    write_cfg(fd, [svc("a"), svc("b", precheck="pre-b")])
    s = FakeSystem(uptime=10, prechecks_fail={"pre-b"})
    r = B.boot_pass(fd, s, dry_run=True)
    assert r["status"] == "dry run"
    assert [x["result"] for x in r["services"]] == ["would start", "held"]
    assert s.starts() == []
    assert not (fd / B.STATE_NAME).exists() and not (fd / B.LOG_NAME).exists()


def test_disabled_and_invalid_services_are_skipped(fd):
    write_cfg(fd, [svc("off", enabled=False), svc("so-Bad"), svc("rel", cwd="tmp"),
                   svc("p", kind="process", check=None), svc("ok"), svc("ok"),
                   svc("weird", kind="launchd")])
    cfg, errs = B.load_config(fd)
    assert [s["name"] for s in cfg["services"]] == ["off", "ok"]
    assert len(errs) == 5
    s = FakeSystem()
    r = B.boot_pass(fd, s)
    assert s.starts() == ["ok"] and len(r["config_errors"]) == 5


def test_broken_config_file(fd):
    fd.mkdir(parents=True)
    (fd / B.CONFIG_NAME).write_text("{nope")
    s = FakeSystem()
    r = B.boot_pass(fd, s)
    assert r["services"] == [] and r["config_errors"] and s.starts() == []


def test_skip_this_boot_and_listing(fd):
    write_cfg(fd, [svc("a"), svc("b")])
    s = FakeSystem(running={"check-a"})
    assert B.skip_this_boot(fd, s)["boot"] == BOOT
    assert B.boot_pass(fd, s)["status"] == "done this boot" and s.starts() == []
    rows = B.listing(fd, s)["services"]
    assert [(x["service"], x["now"]) for x in rows] == [("a", "running"), ("b", "missing")]


def test_manual_start_skips_running_and_honours_precheck(fd):
    write_cfg(fd, [svc("a", precheck="pre-a")])
    a = B.find(fd, "a")
    s = FakeSystem(prechecks_fail={"pre-a"})
    assert B.start_one(a, s, fd)["result"] == "held"
    assert B.start_one(a, s, fd, skip_precheck=True)["result"] == "started"
    assert B.start_one(a, s, fd)["result"] == "running"
    assert s.starts() == ["a"]


def test_revive_runs_the_boot_pass_and_survives_its_failure(monkeypatch, capsys):
    import fleet
    seen = []

    class FakeB:
        @staticmethod
        def boot_pass(notify=None):
            seen.append(notify)
            raise RuntimeError("boom")

    monkeypatch.setattr(fleet, "_personas", lambda: {})
    monkeypatch.setattr(fleet, "_heal_persona_panes", lambda: [])
    monkeypatch.setattr(fleet, "_boot_services", lambda: FakeB)
    fleet.cmd_revive([])
    out = capsys.readouterr()
    assert json.loads(out.out) == []
    assert seen == [fleet._boot_services_notify]
    assert "boot services failed (RuntimeError)" in out.err
