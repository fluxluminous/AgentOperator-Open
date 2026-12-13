"""Prerequisites: install.sh checks them before it changes anything (and installs tmux with
Homebrew), `create` with no tmux answers one sentence instead of a traceback (greenmac,
2026-11-18), and `fleet.py doctor` lists every piece with its fix.

install.sh runs against fake programs only (AO_INSTALL_PATH, a temp HOME, a fake
launchctl and claude), so no real LaunchAgent, hook or MCP registration is touched.

Run: backend/.venv/bin/python -m pytest fleet/tests/test_prereqs.py -q
"""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402

INSTALL = Path(__file__).resolve().parents[1] / "install.sh"


# ------------------------------------------------------------ install.sh

def _exe(path: Path, body: str) -> None:
    path.write_text("#!/bin/bash\n" + body + "\n")
    path.chmod(0o755)


@pytest.fixture()
def box(tmp_path):
    """A temp HOME and a bin dir: python3, git, ssh, perl, uname and a logging launchctl
    and claude. No tmux, no brew until a test adds them."""
    home, bin_ = tmp_path / "home", tmp_path / "bin"
    home.mkdir()
    bin_.mkdir()
    log = tmp_path / "calls.log"
    for name in ("git", "ssh", "perl", "uname", "dirname", "hostname", "cat", "mkdir", "grep"):
        real = next((p for p in (f"/usr/bin/{name}", f"/bin/{name}") if os.path.exists(p)), None)
        if real:
            (bin_ / name).symlink_to(real)
    (bin_ / "python3").symlink_to(sys.executable)
    _exe(bin_ / "launchctl", f'echo "launchctl $*" >> {log}')
    _exe(bin_ / "claude", f'echo "claude $*" >> {log}')

    def run(*args):
        env = {"HOME": str(home), "AO_INSTALL_PATH": str(bin_), "PATH": str(bin_),
               "AO_FLEET_DIR": str(tmp_path / "fleet")}
        return subprocess.run(["/bin/bash", str(INSTALL), *args], capture_output=True, text=True,
                              env=env, timeout=60)

    def calls():
        return log.read_text() if log.exists() else ""
    return {"home": home, "bin": bin_, "run": run, "calls": calls, "log": log}


def test_no_tmux_and_no_brew_stops_before_any_change(box):
    r = box["run"]()
    assert r.returncode == 1
    assert "Homebrew is not installed" in r.stderr and "brew install tmux" in r.stderr
    assert "missing: tmux" in r.stderr.strip().splitlines()[-1]
    assert not (box["home"] / ".claude").exists()  # no hooks written
    assert box["calls"]() == ""                     # no launchctl, no claude mcp


def test_dry_run_says_it_would_install_tmux(box):
    _exe(box["bin"] / "brew", f'echo "brew $*" >> {box["log"]}')
    r = box["run"]("--dry-run")
    assert r.returncode == 0, r.stderr
    assert "would install tmux (brew install tmux)" in r.stdout
    assert "brew" not in box["calls"]()
    assert not (box["home"] / ".claude").exists()


def test_brew_installs_tmux_then_the_install_runs_and_is_idempotent(box):
    tmux = box["bin"] / "tmux"
    _exe(box["bin"] / "brew", f'echo "brew $*" >> {box["log"]}\n'
                              f'[ "$1 $2" = "install tmux" ] && printf "#!/bin/bash\\n" > {tmux} '
                              f'&& chmod +x {tmux}')
    r = box["run"]()
    assert r.returncode == 0, r.stderr
    assert "prereq: installing tmux" in r.stdout and "hooks: wired" in r.stdout
    assert "brew install tmux" in box["calls"]() and "launchctl load" in box["calls"]()
    hooks = json.loads((box["home"] / ".claude" / "settings.json").read_text())["hooks"]
    assert set(fleet.HOOK_EVENTS) <= set(hooks)
    # The sub-agent cap is off by default (Casey, 2026-12-05): its hook is not wired.
    assert "subagentctx.py" not in json.dumps(hooks.get("PostToolUse", []))
    r2 = box["run"]()
    assert r2.returncode == 0 and "hooks: already in place" in r2.stdout
    assert box["calls"]().count("brew install tmux") == 1


def test_fleethelper_step_only_reports_and_never_fails(box):
    """fleetHelper: no repo -> a note; repo but no CLI -> the one command and the two grants;
    CLI there -> its status line. Never runs the helper's installer, exit 0 every time."""
    _exe(box["bin"] / "tmux", "")
    r = box["run"]("--dry-run")
    assert r.returncode == 0, r.stderr
    assert "fleethelper: skipped, no" in r.stdout
    repo = box["home"] / "code" / "fleetHelper"
    repo.mkdir(parents=True)
    _exe(repo / "install.sh", f'echo "fleethelper-install $*" >> {box["log"]}')
    r = box["run"]("--dry-run")
    assert r.returncode == 0, r.stderr
    assert f"Run: cd {repo} && ./install.sh --no-permissions" in r.stdout
    assert "Screen & System Audio Recording" in r.stdout and "Accessibility" in r.stdout
    status = {"ok": True, "permissions": {"screenRecording": True, "accessibility": False,
                                          "postEvents": True}, "paused": False}
    _exe(box["bin"] / "fleet-helper",
         f'echo "fleet-helper $*" >> {box["log"]}\ncat <<\'J\'\n{json.dumps(status)}\nJ')
    r = box["run"]("--dry-run")
    assert r.returncode == 0, r.stderr
    assert ("fleethelper: installed, screenRecording=true accessibility=false postEvents=true "
            "(grants missing)") in r.stdout
    assert "fleet-helper status" in box["calls"]()
    assert "fleethelper-install" not in box["calls"]()
    assert "request-permissions" not in box["calls"]()


def test_missing_claude_cli_is_named_with_its_installer(box):
    (box["bin"] / "claude").unlink()
    _exe(box["bin"] / "tmux", "")
    r = box["run"]("--dry-run")
    assert r.returncode == 1
    assert "claude.ai/install.sh" in r.stderr and "missing: claude CLI" in r.stderr


# ------------------------------------------------------------ create with no tmux

@pytest.fixture()
def no_tmux(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    monkeypatch.setattr(fleet, "PERSONAS", d / "personas.json")
    monkeypatch.setattr(fleet, "TMUX", "tmux")
    monkeypatch.setattr(fleet, "_find_bin", lambda name: "" if name == "tmux" else f"/opt/bin/{name}")
    ran = []
    monkeypatch.setattr(subprocess, "run", lambda argv, **k: ran.append(argv) or
                        subprocess.CompletedProcess(argv, 0, "", ""))
    return ran


def test_create_without_tmux_is_one_sentence(no_tmux, tmp_path):
    res = fleet._create_persona("probe", str(tmp_path))
    assert res == {"error": fleet._missing_tool("tmux")}
    assert "brew install tmux" in res["error"] and "\n" not in res["error"]
    assert not any("new-session" in a for a in no_tmux)


def test_revive_without_tmux_prints_the_sentence(no_tmux, capsys):
    fleet.PERSONAS.write_text(json.dumps({"sid-1": {"name": "x", "pane": "%1", "cwd": "/tmp"}}))
    fleet.cmd_revive([])
    assert json.loads(capsys.readouterr().out) == {"error": fleet._missing_tool("tmux")}


def test_require_tmux_finds_one_installed_later(monkeypatch):
    monkeypatch.setattr(fleet, "TMUX", "tmux")
    monkeypatch.setattr(fleet, "_find_bin", lambda name: "/opt/homebrew/bin/tmux")
    assert fleet._require_tmux() == "" and fleet.TMUX == "/opt/homebrew/bin/tmux"


def test_cli_missing_program_reads_as_one_line_not_a_traceback():
    code = ("import sys; sys.path.insert(0, %r); import fleet; "
            "sys.excepthook = fleet._friendly_missing_tool; "
            "raise FileNotFoundError(2, 'No such file or directory', 'tmux')"
            % str(INSTALL.parent))
    r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=30)
    assert r.returncode == 1
    assert "Traceback" not in r.stderr
    assert r.stderr.strip() == fleet._missing_tool("tmux")


def test_other_file_errors_keep_their_traceback():
    code = ("import sys; sys.path.insert(0, %r); import fleet; "
            "sys.excepthook = fleet._friendly_missing_tool; open('/no/such/file')"
            % str(INSTALL.parent))
    r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=30)
    assert r.returncode == 1 and "Traceback" in r.stderr


# ------------------------------------------------------------ doctor

@pytest.fixture()
def doc(tmp_path, monkeypatch):
    """A Mac where everything is in place; tests take pieces away."""
    world = {"bins": {n: f"/opt/bin/{n}" for n in ("tmux", "claude", "git", "brew")},
             "ssh": {}, "launchctl": 0}
    monkeypatch.setattr(fleet, "TMUX", "tmux")
    monkeypatch.setattr(fleet, "_find_bin", lambda n: world["bins"].get(n, ""))
    settings = tmp_path / "settings.json"
    cmd = f'python3 "{INSTALL.parent}/fleet.py" log'
    settings.write_text(json.dumps({"hooks": {ev: [{"hooks": [{"type": "command", "command": cmd}]}]
                                              for ev in fleet.HOOK_EVENTS}}))
    monkeypatch.setattr(fleet, "CLAUDE_SETTINGS", settings)
    fleet.CLAUDE_JSON.write_text(json.dumps({"mcpServers": {"fleet": {"command": "/venv/python"}}}))
    monkeypatch.setattr(fleet, "AUTH_PROBE_CACHE", tmp_path / "auth-probe.json")
    monkeypatch.setattr(fleet, "AUTH_TOKEN", tmp_path / "no-token")
    monkeypatch.setattr(fleet, "_tmux_server_up", lambda: False)
    monkeypatch.setattr(fleet, "_hosts", lambda: {n: {"ssh": t} for n, t in world["ssh"].items()})

    def run(argv, timeout=10):
        argv = [str(a) for a in argv]
        if argv[0] == "git":
            return 0, "git@github.com:exampleorg/AgentOperator.git\n", ""
        if argv[0] == "launchctl":
            return world["launchctl"], "", ""
        if argv[0] == "ssh":
            return world["ssh_result"].get(argv[-2], (0, "", ""))
        if argv[0] == "/usr/bin/security":
            return 44, "", ""
        return 0, "", ""  # the mcp import check
    world["ssh_result"] = {}
    monkeypatch.setattr(fleet, "_doctor_run", run)

    class Resp:
        status = 200
        def __enter__(self): return self
        def __exit__(self, *a): return False
    import urllib.request
    monkeypatch.setattr(urllib.request, "urlopen", lambda *a, **k: Resp())
    return world


def rows_by_item():
    return {r["item"]: r for r in fleet._doctor_checks()}


def test_doctor_all_in_place_has_nothing_missing(doc):
    rows = rows_by_item()
    assert not [r for r in rows.values() if r["status"] == "missing"]
    assert rows["tmux"]["status"] == "ok" and rows["hooks"]["status"] == "ok"


def test_doctor_names_missing_tmux_with_its_fix_and_exits_1(doc, capsys):
    del doc["bins"]["tmux"]
    rows = rows_by_item()
    assert rows["tmux"]["status"] == "missing" and rows["tmux"]["fix"] == "brew install tmux"
    with pytest.raises(SystemExit) as e:
        fleet.cmd_doctor(["--no-hosts"])
    assert e.value.code == 1
    out = capsys.readouterr().out
    assert "missing  tmux" in out and "fix: brew install tmux" in out


def test_doctor_missing_brew_is_not_fatal_and_codex_is_not_checked(doc):
    del doc["bins"]["brew"]
    rows = rows_by_item()
    assert rows["brew"]["status"] == "warn" and "codex" not in rows
    assert not [r for r in rows.values() if r["status"] == "missing"]


def test_doctor_reports_unwired_hooks_and_unloaded_agents(doc):
    fleet.CLAUDE_SETTINGS.write_text("{}")
    doc["launchctl"] = 113
    rows = rows_by_item()
    assert rows["hooks"]["status"] == "missing" and "install.sh" in rows["hooks"]["fix"]
    assert rows["launchd dashboard"]["status"] == "missing"


def test_doctor_one_mac_never_requires_ssh_or_perl(doc, monkeypatch):
    """A one-Mac install (no other host in hosts.json) does not need ssh or perl: if they
    are absent doctor says so as info and still exits 0. With another Mac they are required."""
    which, exists = fleet._shutil.which, fleet.os.path.exists
    gone = ("ssh", "perl", "/usr/bin/ssh", "/usr/bin/perl")
    monkeypatch.setattr(fleet._shutil, "which", lambda n, *a, **k: None if n in gone else which(n, *a, **k))
    monkeypatch.setattr(fleet.os.path, "exists", lambda p: False if p in gone else exists(p))
    rows = rows_by_item()
    assert rows["ssh"]["status"] == "info" and rows["perl"]["status"] == "info"
    assert not [r for r in rows.values() if r["status"] == "missing"]
    doc["ssh"] = {"workmac": "workmac@workmac"}
    rows = rows_by_item()
    assert rows["ssh"]["status"] == "missing" and rows["perl"]["status"] == "missing"


def test_doctor_https_origin_is_fine(doc, monkeypatch):
    """The public repo is cloned over https; that pulls with no sign-in, so it is not a warning."""
    run = fleet._doctor_run
    monkeypatch.setattr(fleet, "_doctor_run", lambda argv, timeout=10: (
        (0, "https://github.com/your-org/AgentOperator.git\n", "") if str(argv[0]) == "git"
        else run(argv, timeout)))
    assert rows_by_item()["git origin"]["status"] == "ok"


def test_doctor_reads_each_host_and_says_why_one_fails(doc):
    doc["ssh"] = {"bluemac": "bluemac@bluemac", "greenmac": "greenmac@greenmac"}
    doc["ssh_result"] = {"greenmac@greenmac": (255, "", "ssh: Could not resolve hostname greenmac.local")}
    rows = rows_by_item()
    assert rows["host bluemac"]["status"] == "ok"
    assert rows["host greenmac"]["status"] == "warn" and "tailnet name" in rows["host greenmac"]["fix"]


def test_ssh_fix_names_each_known_failure():
    assert "ssh-keygen -R greenmac" in fleet._ssh_fix(
        "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@", "greenmac")
    assert "ssh-copy-id me@graymac" in fleet._ssh_fix("Permission denied (publickey).", "me@graymac")
    assert "Remote Login" in fleet._ssh_fix("ssh: connect to host x port 22: Operation timed out", "x")
