"""A restart keeps the channels the session really runs with, sets the Mac's normal PATH itself,
and over ssh with no tmux server starts the session from the desktop (gui/<uid>) context (L-310,
Dec 15). Fake IO only: no pane, process, launchd job or Keychain is touched."""
import plistlib
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import restart as rs  # noqa: E402
from test_restart import SID, World  # noqa: E402

DISCORD = "plugin:discord@claude-plugins-official"
DEV = "plugin:discord@discord-link"


def build(sid, e):
    """A stand-in for fleet's launch builder: the flags come from the entry, as _claude_launch does."""
    line = f"claude --resume {sid}"
    if e.get("channels"):
        line += " --channels " + " ".join(e["channels"])
    if e.get("dev_channels"):
        line += " --dangerously-load-development-channels " + " ".join(e["dev_channels"])
    return line


def test_the_channels_the_live_process_runs_with_come_back_and_are_reported():
    w = World()
    w.ps_[200] = (100, f"claude --resume {SID} --channels {DISCORD} --remote-control ZestFX")
    personas = {SID: {"name": "Demo", "pane": "%1", "cwd": "/tmp/demo"}}
    p = rs.plan(SID, personas, {}, w, build)
    assert p["can"] and f"--channels {DISCORD}" in p["line"]
    assert p["kept_channels"] == {"channels": [DISCORD]}
    assert "channels" not in personas[SID]  # the plan never edits the registry itself


def test_development_channels_too_and_nothing_twice():
    w = World()
    w.ps_[200] = (100, f"claude --resume {SID} --channels {DISCORD} --dangerously-load-development-channels {DEV}")
    personas = {SID: {"name": "Demo", "pane": "%1", "cwd": "/tmp/demo", "channels": [DISCORD]}}
    p = rs.plan(SID, personas, {}, w, build)
    assert p["line"].count(DISCORD) == 1 and DEV in p["line"]
    assert p["kept_channels"] == {"dev_channels": [DEV]}


def test_a_session_with_no_channels_is_built_as_before():
    w = World()
    p = rs.plan(SID, {SID: {"name": "Demo", "pane": "%1", "cwd": "/tmp/demo"}}, {}, w, build)
    assert p["line"] == f"claude --resume {SID}" and "kept_channels" not in p


def test_normal_path_puts_homebrew_in_front_once():
    got = rs.normal_path("/usr/bin:/bin:/opt/homebrew/bin", home="/Users/x").split(":")
    assert got[:2] == ["/opt/homebrew/bin", "/usr/local/bin"]
    assert got.count("/opt/homebrew/bin") == 1 and "/Users/x/.local/bin" in got and "/sbin" in got


class Ssh(World):
    """A caller over ssh; server: whether a tmux server already runs."""

    def __init__(self, server=True, **kw):
        super().__init__(**kw)
        self.server = server
        self.jobs = []
        self.files = {}
        self.tmux_bin = "/opt/homebrew/bin/tmux"

    def environ(self):
        return {"SSH_CONNECTION": "1.2.3.4 5 6.7.8.9 22", "PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"}

    def tmux(self, *a):
        if a[0] == "list-sessions":
            self.calls.append(a)
            return (0 if self.server else 1), ""
        return super().tmux(*a)

    def launchctl(self, *a):
        self.jobs.append(a)
        if a[0] == "bootstrap":
            argv = plistlib.loads(self.files[Path(a[2])])["ProgramArguments"]
            assert argv[0] == self.tmux_bin
            self.server = True
            super().tmux(*argv[1:])  # the job runs the tmux line in the desktop context
        return 0

    def write_file(self, path, data):
        self.files[Path(path)] = data

    def remove_file(self, path):
        self.files.pop(Path(path), None)


def test_over_ssh_with_no_tmux_server_the_session_starts_from_the_desktop_context(tmp_path):
    w = Ssh(server=False, running=False)
    del w.panes_["%1"]
    out = rs.restart(SID, {SID: {"name": "Demo", "pane": "%1", "cwd": "/tmp/demo"}}, {}, w, build, lock_dir=tmp_path)
    assert out["state"] == "started"
    assert [j[0] for j in w.jobs] == ["bootstrap", "bootout"] and w.jobs[0][1].startswith("gui/")
    assert w.files == {}  # the one-shot job's file is removed
    ns = w.new_sessions()
    assert len(ns) == 1 and ns[0][-1] == f"claude --resume {SID}"
    path = ns[0][ns[0].index("-e") + 1]
    assert path.startswith("PATH=/opt/homebrew/bin:/usr/local/bin:")


def test_over_ssh_with_a_server_running_it_starts_directly_with_the_normal_path(tmp_path):
    w = Ssh(server=True, running=False)
    del w.panes_["%1"]
    out = rs.restart(SID, {SID: {"name": "Demo", "pane": "%1", "cwd": "/tmp/demo"}}, {}, w, build, lock_dir=tmp_path)
    assert out["state"] == "started" and w.jobs == [] and "context" not in out
    ns = w.new_sessions()
    assert ns[0][ns[0].index("-e") + 1].startswith("PATH=/opt/homebrew/bin:/usr/local/bin:")


def test_a_recorded_env_path_is_kept_as_its_launcher_set_it(tmp_path):
    w = World(running=False)
    del w.panes_["%1"]
    p = {"kind": "recorded", "tmux": "so-Demo", "cwd": "/tmp/demo", "line": "claude -c", "env": {"PATH": "/x/bin"}}
    rs.relaunch(p, SID, w)
    ns = w.new_sessions()[0]
    assert [a for a in ns if a.startswith("PATH=")] == ["PATH=/x/bin"]
