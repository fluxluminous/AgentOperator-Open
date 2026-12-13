"""The fleet's helper types: fleet/install_agents.sh copies fleet/agents/*.md into
~/.claude/agents (idempotent, never over a file the fleet did not write), and deploy runs it
on every Mac. Asked Dec 12, 2026: helpers use a lean type with "a budget of 60 steps per
helper; it stops and reports" ("Yes, that trade is acceptable.").

Runs against a temp HOME only; no real ~/.claude is touched.

Run: backend/.venv/bin/python -m pytest fleet/tests/test_install_agents_1212.py -q
"""
import os
import re
import subprocess
from pathlib import Path

import pytest

FLEET = Path(__file__).resolve().parents[1]
REPO = FLEET.parent
SCRIPT = FLEET / "install_agents.sh"
SOURCE = FLEET / "agents" / "lean-helper.md"
MARK = "# agent-operator-fleet:"


@pytest.fixture()
def home(tmp_path):
    h = tmp_path / "home"
    h.mkdir()
    return h


def run(home, *args):
    env = {"HOME": str(home), "PATH": "/usr/bin:/bin"}
    return subprocess.run(["/bin/bash", str(SCRIPT), *args], capture_output=True, text=True,
                          env=env, timeout=30)


def test_installs_then_is_idempotent(home):
    target = home / ".claude" / "agents" / "lean-helper.md"
    r = run(home)
    assert r.returncode == 0, r.stderr
    assert f"agents: installed {target}" in r.stdout
    assert target.read_text() == SOURCE.read_text()
    r2 = run(home)
    assert r2.returncode == 0 and "lean-helper.md already in place" in r2.stdout
    assert not [p for p in target.parent.iterdir() if ".tmp." in p.name]


def test_never_overwrites_a_file_the_fleet_did_not_write(home):
    target = home / ".claude" / "agents" / "lean-helper.md"
    target.parent.mkdir(parents=True)
    target.write_text("---\nname: lean-helper\n---\nmine\n")
    r = run(home)
    assert r.returncode == 0
    assert "kept" in r.stdout and "not written by the fleet" in r.stdout
    assert target.read_text().endswith("mine\n")


def test_replaces_an_older_fleet_copy(home):
    target = home / ".claude" / "agents" / "lean-helper.md"
    target.parent.mkdir(parents=True)
    target.write_text(f"---\n{MARK} old\nname: lean-helper\n---\nold prompt\n")
    r = run(home)
    assert r.returncode == 0 and "agents: installed" in r.stdout
    assert target.read_text() == SOURCE.read_text()


def test_dry_run_changes_nothing(home):
    r = run(home, "--dry-run")
    assert r.returncode == 0 and "agents: would install" in r.stdout
    assert not (home / ".claude").exists()


def test_the_type_is_lean_generic_and_marked():
    text = SOURCE.read_text()
    front, body = text.split("---\n", 2)[1:]
    assert front.splitlines()[0].startswith(MARK)
    fields = dict(l.split(": ", 1) for l in front.splitlines() if not l.startswith("#"))
    assert fields["name"] == "lean-helper"
    assert fields["model"] == "opus" and fields["maxTurns"] == "60"
    assert fields["tools"] == "Read, Edit, Write, Bash, Grep, Glob"
    assert "omitClaudeMd" not in fields          # other projects' rules reach the helper
    assert len(body.split()) < 300
    assert chr(0x2014) not in text
    for personal in ("redmac", "bluemac", "greenmac", "Casey", "AgentOperator", "8766"):
        assert personal not in text


def test_deploy_runs_it_on_every_mac():
    local = (REPO / "scripts" / "deploy_all.sh").read_text()
    remote = (REPO / "scripts" / "deploy_remote.sh").read_text()
    assert re.search(r'bash "\$REPO/fleet/install_agents.sh" \|\| true', local)
    # Remote: inside the ssh command, after the pull, before the dashboard check.
    ssh = remote[remote.index('ssh "$HOST"'):]
    assert ssh.index("git pull") < ssh.index("bash fleet/install_agents.sh || true") \
        < ssh.index("${CHECK}")
    assert "install_agents.sh" in (FLEET / "install.sh").read_text()
    assert os.access(SCRIPT, os.X_OK)
