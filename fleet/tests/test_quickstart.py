"""The Desktop quick start (fleet/quickstart.py): starts only what is not running, never
kills or relaunches anything that is up, and makes the Desktop item without touching a file
that is not its own. Everything outside runs against a fake Mac."""
import os
import plistlib
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

import quickstart as qs

LABELS = [s[0] for s in qs.SERVICES]
BRIDGE = qs.SERVICES[2][0]


class FakeMac:
    """jobs: {label: {"running": bool}} for loaded jobs; plists: labels with a plist file."""

    def __init__(self, home, jobs=None, plists=None, reg=None, alive=(), live=None, app=True):
        self.home = Path(home)
        self.jobs = dict(jobs if jobs is not None else
                         {lb: {"running": kind == "keepalive"} for lb, _, kind, _ in qs.SERVICES})
        self.plists = set(plists if plists is not None else LABELS)
        self.reg = reg if reg is not None else {"s1": {"name": "alpha", "pane": "%1"}}
        self.alive = set(alive if alive or reg is not None else {"alpha"})
        self.live = live or {}
        self.has_app = app
        self.calls = []

    def job_state(self, label):
        return self.jobs.get(label)

    def plist(self, label):
        return self.home / ("present" if label in self.plists else "absent") / f"{label}.plist"

    def bootstrap(self, label):
        self.calls.append(("bootstrap", label))
        self.jobs[label] = {"running": True}
        return 0, ""

    def kickstart(self, label):
        self.calls.append(("kickstart", label))
        return 0, ""

    def personas(self):
        return (self.reg, lambda e, reg: e.get("name") in self.alive,
                lambda sid: self.live.get(sid, []))

    def spawn_revive(self):
        self.calls.append(("spawn", "revive"))
        return 0, ""

    def app(self):
        return Path("/Applications/Agent Operator.app") if self.has_app else None

    def open(self, target):
        self.calls.append(("open", target))
        return 0, ""

    def notify(self, text):
        self.calls.append(("notify", text))


@pytest.fixture(autouse=True)
def _log_here(tmp_path, monkeypatch):
    monkeypatch.setattr(qs, "LOG_PATH", tmp_path / "ao" / "quickstart.log")
    monkeypatch.setattr(qs, "_DRY", False)


@pytest.fixture()
def home(tmp_path):
    h = tmp_path / "home"
    (h / "present").mkdir(parents=True)
    for lb in LABELS:
        (h / "present" / f"{lb}.plist").write_text("x")
    return h


# ------------------------------------------------------------ the decisions

def test_service_step():
    assert qs.service_step("keepalive", {"running": True}, True) == "ok"
    assert qs.service_step("keepalive", {"running": False}, True) == "kickstart"
    assert qs.service_step("interval", {"running": False}, True) == "ok"  # timer job: loaded is enough
    assert qs.service_step("keepalive", None, True) == "bootstrap"
    assert qs.service_step("interval", None, True) == "bootstrap"
    assert qs.service_step("keepalive", None, False) == "missing"


def test_agent_rows_follow_revive():
    reg = {
        "a": {"name": "up", "pane": "%1"},
        "b": {"name": "ext", "external": True},
        "c": {"name": "cdx", "harness": "codex"},
        "d": {"name": "elsewhere"},
        "e": {"name": "down"},
        "f": {"name": "unknown"},
        "g": "not a dict",
    }
    live = {"d": [123], "e": [], "f": None}
    rows = qs.agent_rows(reg, lambda e, r: e.get("name") == "up", lambda sid: live[sid])
    assert {r["agent"]: r["state"] for r in rows} == {
        "up": "alive", "ext": "external", "cdx": "revive",
        "elsewhere": "running", "down": "revive", "unknown": "check"}
    assert qs.revive_pass_needed(rows)


def test_alive_and_running_elsewhere_need_no_pass():
    rows = qs.agent_rows({"a": {"name": "up"}, "b": {"name": "other"}, "c": {"name": "x", "external": True}},
                         lambda e, r: e["name"] == "up", lambda sid: [99])
    assert not qs.revive_pass_needed(rows)
    assert not qs.revive_pass_needed([])


# ------------------------------------------------------------ everything already up

def test_dry_run_with_everything_up_says_nothing_to_do(home, capsys, monkeypatch):
    mac = FakeMac(home)
    monkeypatch.setattr(qs, "Mac", lambda: mac)
    assert qs.main(["--dry-run"]) == 0
    out = capsys.readouterr().out
    assert "nothing to do" in out and "would open /Applications/Agent Operator.app" in out
    assert "would start" not in out and "would restart" not in out and "would run" not in out
    assert mac.calls == []                # nothing started, opened or shown
    assert not qs.LOG_PATH.exists()       # a dry run writes nothing, not even the log


def test_real_run_with_everything_up_only_opens_the_app(home):
    mac = FakeMac(home)
    res = qs.quickstart(mac)
    assert res == {"changed": [], "problems": []}
    assert mac.calls == [("open", "/Applications/Agent Operator.app")]
    assert "nothing to do" in qs.LOG_PATH.read_text()


# ------------------------------------------------------------ starting what is down

def test_down_services_and_agent_are_started_once(home):
    jobs = {lb: {"running": True} for lb in LABELS}
    del jobs["com.superorchestrator.fleet-dashboard"]               # not loaded
    jobs[BRIDGE] = {"running": False}           # loaded, crashed
    mac = FakeMac(home, jobs=jobs, reg={"s1": {"name": "alpha"}}, alive=())
    res = qs.quickstart(mac)
    assert res["problems"] == []
    assert ("bootstrap", "com.superorchestrator.fleet-dashboard") in mac.calls
    assert ("kickstart", BRIDGE) in mac.calls
    assert ("kickstart", qs.REVIVE_LABEL) in mac.calls              # revive decides per agent
    assert not any(c[0] == "notify" for c in mac.calls)


def test_reviver_loaded_now_is_not_kicked_again(home):
    jobs = {lb: {"running": True} for lb in LABELS if lb != qs.REVIVE_LABEL}
    mac = FakeMac(home, jobs=jobs, reg={"s1": {"name": "alpha"}}, alive=())
    qs.quickstart(mac)
    assert mac.calls.count(("bootstrap", qs.REVIVE_LABEL)) == 1
    assert ("kickstart", qs.REVIVE_LABEL) not in mac.calls          # its RunAtLoad pass does it


def test_agent_running_outside_its_pane_is_left_alone(home):
    mac = FakeMac(home, reg={"s1": {"name": "alpha"}}, alive=(), live={"s1": [4242]})
    assert qs.quickstart(mac)["changed"] == []
    assert mac.calls == [("open", "/Applications/Agent Operator.app")]


def test_no_reviver_job_runs_revive_detached(home):
    jobs = {lb: {"running": True} for lb in LABELS if lb != qs.REVIVE_LABEL}
    plists = [lb for lb in LABELS if lb != qs.REVIVE_LABEL]
    mac = FakeMac(home, jobs=jobs, plists=plists, reg={"s1": {"name": "alpha"}}, alive=())
    res = qs.quickstart(mac)
    assert ("spawn", "revive") in mac.calls
    assert res["problems"] == ["the agent reviver is not installed"]


# ------------------------------------------------------------ problems and the window

def test_missing_dashboard_shows_one_plain_notification(home):
    jobs = {lb: {"running": True} for lb in LABELS if lb != "com.superorchestrator.fleet-dashboard"}
    plists = [lb for lb in LABELS if lb != "com.superorchestrator.fleet-dashboard"]
    mac = FakeMac(home, jobs=jobs, plists=plists, app=False)
    qs.quickstart(mac)
    notes = [c[1] for c in mac.calls if c[0] == "notify"]
    assert len(notes) == 1 and "the dashboard is not installed" in notes[0]
    assert "quickstart.log" in notes[0]
    assert ("open", qs.DASHBOARD_URL) in mac.calls                   # no app: the dashboard page


def test_optional_voice_missing_is_quiet(home):
    voice = [s[0] for s in qs.SERVICES if not s[3]]
    jobs = {lb: {"running": True} for lb in LABELS if lb not in voice}
    mac = FakeMac(home, jobs=jobs, plists=[lb for lb in LABELS if lb not in voice])
    assert qs.quickstart(mac)["problems"] == []
    assert not any(c[0] == "notify" for c in mac.calls)


def test_real_launchctl_calls_never_kill(monkeypatch):
    seen = []
    mac = qs.Mac()
    monkeypatch.setattr(mac, "_run", lambda argv, timeout=10: seen.append(argv) or (0, ""))
    mac.kickstart(qs.REVIVE_LABEL)
    mac.bootstrap("com.superorchestrator.fleet-dashboard")
    assert all("-k" not in a and "bootout" not in a and "kill" not in a for a in seen)
    assert seen[0][:2] == ["launchctl", "kickstart"]


def test_job_state_reads_launchctl_print(monkeypatch):
    mac = qs.Mac()
    out = {"a": (0, "gui/501/a = {\n\tstate = running\n\tpid = 12\n}"),
           "b": (0, "gui/501/b = {\n\tstate = not running\n}"),
           "c": (113, "Could not find service")}
    monkeypatch.setattr(mac, "_run", lambda argv, timeout=10: out[argv[-1].rsplit("/", 1)[-1]])
    assert mac.job_state("a") == {"running": True}
    assert mac.job_state("b") == {"running": False}
    assert mac.job_state("c") is None


# ------------------------------------------------------------ the Desktop item

def test_install_desktop_creates_refreshes_and_is_idempotent(tmp_path):
    desk = tmp_path / "Desktop"
    desk.mkdir()
    assert qs.install_desktop(desk, "/usr/bin/true", dry=True) == "created"
    assert not any(desk.iterdir())                                  # dry: nothing made
    assert qs.install_desktop(desk, "/opt/homebrew/bin/python3") == "created"
    app = desk / qs.ITEM_NAME
    info = plistlib.loads((app / "Contents" / "Info.plist").read_bytes())
    assert info["CFBundleIdentifier"] == qs.ITEM_ID and info["CFBundleExecutable"] == qs.ITEM_EXE
    exe = app / "Contents" / "MacOS" / qs.ITEM_EXE
    assert os.access(exe, os.X_OK)
    body = exe.read_text()
    assert str(Path(qs.__file__).resolve()) in body                 # calls the repo by absolute path
    assert "osascript -e 'display notification" in body and "tell application" not in body
    assert subprocess.run(["/bin/bash", "-n", str(exe)]).returncode == 0
    assert qs.install_desktop(desk, "/opt/homebrew/bin/python3") == "current"
    assert qs.install_desktop(desk, "/usr/local/bin/python3") == "updated"
    assert "/usr/local/bin/python3" in exe.read_text()
    assert sorted(p.name for p in desk.iterdir()) == [qs.ITEM_NAME]
    assert not list(tmp_path.glob(".ao-start-*"))                   # no work folder left


def test_install_desktop_never_touches_a_file_that_is_not_ours(tmp_path):
    desk = tmp_path / "Desktop"
    desk.mkdir()
    theirs = desk / qs.ITEM_NAME
    theirs.mkdir()
    (theirs / "note.txt").write_text("mine")
    assert qs.install_desktop(desk, "/usr/bin/python3") == "refused"
    assert (theirs / "note.txt").read_text() == "mine"
    theirs_link = tmp_path / "D2"
    theirs_link.mkdir()
    (theirs_link / qs.ITEM_NAME).symlink_to(tmp_path)
    assert qs.install_desktop(theirs_link, "/usr/bin/python3") == "refused"


def test_install_desktop_without_a_desktop_folder(tmp_path):
    assert qs.install_desktop(tmp_path / "nope", "/usr/bin/python3") == "no-desktop"
    assert not (tmp_path / "nope").exists()


def test_the_item_script_runs_quickstart_and_logs_when_it_is_gone(tmp_path):
    """The wrapper itself, with a stand-in quickstart.py: it runs it with the baked python;
    with the file gone it logs a line (osascript replaced, so nothing is shown)."""
    home = tmp_path / "h"
    home.mkdir()
    fake_q = tmp_path / "q.py"
    fake_q.write_text("import pathlib, os\npathlib.Path(os.environ['HOME'], 'ran').write_text('yes')\n")
    script = tmp_path / "start"
    script.write_text(qs.item_script(sys.executable, fake_q).replace("/usr/bin/osascript", "true"))
    script.chmod(0o755)
    env = {"HOME": str(home), "PATH": "/usr/bin:/bin"}
    assert subprocess.run([str(script)], env=env, timeout=30).returncode == 0
    assert (home / "ran").read_text() == "yes"
    fake_q.unlink()
    assert subprocess.run([str(script)], env=env, timeout=30).returncode == 1
    assert "not found" in (home / ".agentoperator" / "quickstart.log").read_text()


def test_install_sh_dry_run_names_the_desktop_item(tmp_path):
    """install.sh --dry-run against fake programs, from this checkout: it says it would make
    the item and makes nothing."""
    home, bin_ = tmp_path / "home", tmp_path / "bin"
    (home / "Desktop").mkdir(parents=True)
    bin_.mkdir()
    for name in ("git", "ssh", "perl", "uname", "dirname", "hostname", "cat", "mkdir", "grep", "bash"):
        real = next((p for p in (f"/usr/bin/{name}", f"/bin/{name}") if os.path.exists(p)), None)
        if real:
            (bin_ / name).symlink_to(real)
    (bin_ / "python3").symlink_to(sys.executable)
    for name in ("launchctl", "claude", "tmux"):
        (bin_ / name).write_text("#!/bin/bash\n")
        (bin_ / name).chmod(0o755)
    install = Path(qs.__file__).resolve().parent / "install.sh"
    # AO_DESKTOP=1: a checkout with its owner's docs/OPERATOR.md skips the item by default
    env = {"HOME": str(home), "AO_INSTALL_PATH": str(bin_), "PATH": str(bin_), "AO_DESKTOP": "1"}
    r = subprocess.run(["/bin/bash", str(install), "--dry-run"], capture_output=True, text=True,
                       env=env, timeout=60)
    assert r.returncode == 0, r.stderr
    assert f"desktop: would create {home / 'Desktop' / qs.ITEM_NAME}" in r.stdout
    assert list((home / "Desktop").iterdir()) == []
    r = subprocess.run(["/bin/bash", str(install), "--dry-run"], capture_output=True, text=True,
                       env={**env, "AO_NO_DESKTOP": "1"}, timeout=60)
    assert "desktop:" not in r.stdout


def test_install_sh_skips_the_desktop_item_on_an_owner_checkout(tmp_path):
    """A checkout with its owner's own docs/OPERATOR.md (a fleet that runs its own way) gets no
    new Desktop item unless AO_DESKTOP=1; a stock checkout gets it (test above)."""
    repo = tmp_path / "repo"
    (repo / "fleet").mkdir(parents=True)
    (repo / "docs").mkdir()
    src = Path(qs.__file__).resolve().parent
    for name in ("install.sh", "quickstart.py"):
        shutil.copy(src / name, repo / "fleet" / name)
    (repo / "docs" / "OPERATOR.md").write_text("own operator\n")
    home, bin_ = tmp_path / "home", tmp_path / "bin"
    (home / "Desktop").mkdir(parents=True)
    bin_.mkdir()
    for name in ("git", "ssh", "perl", "uname", "dirname", "hostname", "cat", "mkdir", "grep", "bash"):
        real = next((p for p in (f"/usr/bin/{name}", f"/bin/{name}") if os.path.exists(p)), None)
        if real:
            (bin_ / name).symlink_to(real)
    (bin_ / "python3").symlink_to(sys.executable)
    for name in ("launchctl", "claude", "tmux"):
        (bin_ / name).write_text("#!/bin/bash\n")
        (bin_ / name).chmod(0o755)
    env = {"HOME": str(home), "AO_INSTALL_PATH": str(bin_), "PATH": str(bin_)}
    r = subprocess.run(["/bin/bash", str(repo / "fleet" / "install.sh"), "--dry-run"],
                       capture_output=True, text=True, env=env, timeout=60)
    assert "desktop: skipped" in r.stdout and "would create" not in r.stdout
    assert list((home / "Desktop").iterdir()) == []
