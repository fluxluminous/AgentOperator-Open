"""L-309 layer 2 (2026-12-17): the keep copy never loses a commit it has seen. A local temp remote
is force pushed and has a branch deleted; the old commits and the branch stay in the copy."""

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import gitkeep  # noqa: E402

ENV = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
       "GIT_COMMITTER_EMAIL": "t@t", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"}


def git(*args, cwd=None):
    r = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, env=ENV, check=True)
    return r.stdout.strip()


@pytest.fixture
def world(tmp_path, monkeypatch):
    home = tmp_path / ".agentoperator"
    (home / "fleet").mkdir(parents=True)
    monkeypatch.setenv("AGENTOPERATOR_HOME", str(home))
    monkeypatch.setenv("AO_GIT_KEEP_DIR", str(tmp_path / "keep"))
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", "/dev/null")
    remote = tmp_path / "remote.git"
    git("init", "--bare", "-q", "-b", "main", str(remote))
    work = tmp_path / "work"
    git("clone", "-q", str(remote), str(work))
    git("commit", "-q", "--allow-empty", "-m", "one", cwd=work)
    git("push", "-q", "origin", "HEAD:main", cwd=work)
    git("checkout", "-q", "-b", "side", cwd=work)
    git("commit", "-q", "--allow-empty", "-m", "side work", cwd=work)
    git("push", "-q", "origin", "side", cwd=work)
    git("checkout", "-q", "main", cwd=work)
    git("commit", "-q", "--allow-empty", "-m", "two", cwd=work)
    git("push", "-q", "origin", "main", cwd=work)
    gitkeep.setup("nobody", [str(remote)])
    return {"remote": remote, "work": work, "home": home}


def _all_commits(copy: Path) -> set:
    return set(git("-C", str(copy), "rev-list", "--all").split())


def test_force_push_and_deleted_branch_stay_in_the_copy(world):
    work = world["work"]
    side = git("rev-parse", "side", cwd=work)
    two = git("rev-parse", "main", cwd=work)
    st1 = gitkeep.run(use_hosts=False, now=time.time() - 60, echo=lambda t: None)
    key = st1["this_run"][0]
    copy = Path(st1["repos"][key]["path"])
    assert st1["repos"][key]["last_error"] == "" and {side, two} <= _all_commits(copy)
    # upstream: rewrite main (drop "two") and delete side
    git("reset", "-q", "--hard", "HEAD~1", cwd=work)
    git("commit", "-q", "--allow-empty", "-m", "rewritten", cwd=work)
    git("push", "-q", "--force", "origin", "main", cwd=work)
    git("push", "-q", "origin", "--delete", "side", cwd=work)
    st2 = gitkeep.run(use_hosts=False, echo=lambda t: None)
    r2 = st2["repos"][key]
    assert r2["last_error"] == "" and r2["changed"] is True and r2["runs_kept"] == 2
    commits = _all_commits(copy)
    assert side in commits and two in commits
    refs = git("-C", str(copy), "for-each-ref", "--format=%(refname) %(objectname)")
    assert f"/heads/side {side}" in refs and f"/heads/main {two}" in refs
    for k, v in gitkeep.KEEP_CONFIG.items():
        assert git("-C", str(copy), "config", k) == v
    # an unchanged upstream adds no new names
    st3 = gitkeep.run(use_hosts=False, echo=lambda t: None)
    assert st3["repos"][key]["changed"] is False and st3["repos"][key]["runs_kept"] == 2
    status = json.loads((gitkeep.keep_root() / "status.json").read_text())
    assert status["repos"][key]["last_good"]
    assert "1 of 1 repositories" in gitkeep.status_text()


def test_unreadable_repo_is_reported_not_retried(world):
    gitkeep.setup("nobody", [str(world["remote"]) + "-missing"])
    st = gitkeep.run(use_hosts=False, echo=lambda t: None)
    assert any("not on this Mac" in s["why"] for s in st["skipped"])


def test_normalize_is_ssh_only():
    assert gitkeep.normalize("https://github.com/Owner/Repo.git", False) == \
        ("github.com/owner/repo", "git@github.com:Owner/Repo.git")
    assert gitkeep.normalize("git@github.com:o/r.git", False) == ("github.com/o/r", "git@github.com:o/r.git")
    assert gitkeep.normalize("git@github.com:o/r", False)[0] == "github.com/o/r"
    assert gitkeep.normalize("https://gitlab.com/o/r.git", False)[0] == ""
    assert gitkeep.normalize("/Users/x/repo", False)[0] == ""


def test_install_only_on_the_keeper(world, tmp_path, monkeypatch):
    agents = tmp_path / "LaunchAgents"
    assert "not the keeper" in gitkeep.install(agents_dir=agents, load=False)
    assert not agents.exists()
    gitkeep.setup(gitkeep.this_machine(), [])
    assert "installed" in gitkeep.install(agents_dir=agents, load=False)
    text = (agents / f"{gitkeep.LABEL}.plist").read_text()
    assert "<string>nice</string>" in text.replace("/usr/bin/nice", "nice") and "<string>run</string>" in text
    assert "already in place" in gitkeep.install(agents_dir=agents, load=False)
    gitkeep.setup("othermac", [])
    assert "removed" in gitkeep.install(agents_dir=agents, load=False)
    assert not (agents / f"{gitkeep.LABEL}.plist").exists()


def test_guard_protects_the_copy(world):
    import gitguard
    assert gitguard.classify(f"rm -rf {gitkeep.keep_root()}", "/") != ""
