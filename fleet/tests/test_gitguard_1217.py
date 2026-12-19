"""L-309 layer 1 (2026-12-17): the fleet git guard refuses history-destroying commands and lets
ordinary git through. A table of allowed and refused commands, the hook's answer, the lift file,
the log, the install and the speed."""

import io
import json
import os
import re
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import gitguard  # noqa: E402

ALLOWED = [
    "git status",
    "git commit -m 'never git push --force here'",
    'git commit -m "$(cat <<\'EOF\'\nDocs: git push --force and git filter-repo are refused\nEOF\n)"',
    "git commit -F - <<'EOF'\ngit push --force is refused\nrm -rf .git\nEOF",
    "git pull --ff-only origin main",
    "git fetch --prune origin",
    "git fetch origin && git merge origin/main",
    "git push",
    "git push origin main",
    "git push -u origin feature-x",
    "git push origin HEAD:refs/heads/feature",
    "git push --tags origin",
    "git push -o ci.skip origin main",
    "git push origin :",
    "git -C /tmp/repo push origin main",
    "git rebase origin/main",
    "git rebase -i HEAD~3",
    "git branch -D old-local",
    "git tag -d v0-local",
    "git reset --hard HEAD~1",
    "git gc",
    "git gc --no-prune",
    "git reflog show",
    "git remote prune origin",
    "git worktree prune",
    "git update-ref refs/heads/x HEAD",
    "git config user.name Someone",
    "git config --get gc.pruneExpire",
    "scripts/ship.sh land",
    "scripts/ship.sh start my-branch",
    "rm -rf build/",
    "rm -rf ../AgentOperator-wt-old",
    "rm .git/index.lock",
    "rm -rf .github/workflows",
    "gh repo view o/x",
    "gh repo create x --private",
    "gh api repos/o/r/rulesets",
    "gh api repos/o/r/branches/main/protection",
    "gh api -X DELETE repos/o/r/issues/comments/5",
    "gh auth status",
    "gh ruleset list",
    "curl -s https://api.github.com/repos/o/r",
    "ls ~/.agentoperator/git-guard-lift",
    "grep -r git-guard-lift docs",
    "echo 'git push -f' > /dev/null",
    "python3 -c 'print(1)'",
    "bash scripts/deploy_all.sh",
    "ssh -o BatchMode=yes bluemac 'cd code/x && git pull'",
    "git log --oneline | head -5",
]

REFUSED = [
    "git push --force",
    "git push -f origin main",
    "git push -uf origin main",
    "git push --force-with-lease origin main",
    "git push --force-with-lease=main:abc origin main",
    "git push --force-if-includes origin main",
    "git push --mirror git@github.com:o/r.git",
    "git push --delete origin old",
    "git push -d origin old",
    "git push origin :old",
    "git push origin :refs/tags/v1",
    "git push origin +main",
    "git push origin +HEAD:main",
    "git push --prune origin 'refs/heads/*:refs/heads/*'",
    "git push origin --tags --force",
    "git -C /tmp/r push --force",
    "git -c remote.origin.mirror=true push origin",
    "git --git-dir=/tmp/r.git push -f",
    "GIT_SSH_COMMAND='ssh -i k' git push -f",
    "cd repo && git push -f",
    "git add . ; git push -f",
    "true || git push -f",
    "git status | git push -f",
    "(cd x && git push -f)",
    "echo $(git push -f)",
    'echo "$(git push --force origin main)"',
    "echo `git push -f`",
    "bash -c 'git push -f origin main'",
    "sh -c \"cd x; git push --force\"",
    "zsh -lc 'git push origin +main'",
    "eval git push -f",
    "echo main | xargs git push -f origin",
    "echo main | xargs -I{} git push origin :{}",
    "nice -n 19 git push -f",
    "env A=1 nohup timeout 30 git push --force",
    "ssh -o BatchMode=yes bluemac 'cd code/x && git push -f'",
    "for b in a b; do git push origin :$b; done",
    "git filter-branch --tree-filter 'rm x' HEAD",
    "git filter-repo --path secret --invert-paths",
    "git-filter-repo --path x",
    "bfg --delete-files secret.txt",
    "java -jar ~/bfg-1.14.0.jar --strip-blobs-bigger-than 1M",
    "git reflog expire --expire=now --all",
    "git reflog delete HEAD@{1}",
    "git gc --prune=now",
    "git gc --aggressive --prune=now",
    "git gc --prune",
    "git prune",
    "git prune --expire now",
    "git update-ref -d refs/heads/x",
    "git config gc.pruneExpire now",
    "git config --global gc.reflogExpire 0",
    "git config core.logAllRefUpdates false",
    "gh repo delete o/r --yes",
    "gh repo archive o/r",
    "gh api -X DELETE repos/o/r",
    "gh api --method DELETE /repos/o/r",
    "gh api --method=DELETE repos/o/r/git/refs/heads/x",
    "gh api -XDELETE repos/o/r/branches/x",
    "gh api -X PUT repos/o/r/branches/main/protection -f x=1",
    "gh api -X DELETE repos/o/r/branches/main/protection",
    "gh api repos/o/r/rulesets -f name=x",
    "gh api -X DELETE repos/o/r/rulesets/5",
    "gh api -X PATCH repos/o/r/git/refs/heads/main -f sha=abc -F force=true",
    "gh api -X PATCH repos/o/r -F archived=true",
    "gh api graphql -f query='mutation { deleteRef(input:{refId:\"x\"}) { clientMutationId } }'",
    "gh auth refresh -s delete_repo",
    "curl -X DELETE -H 'Authorization: token x' https://api.github.com/repos/o/r",
    "curl -X PUT https://api.github.com/repos/o/r/branches/main/protection -d '{}'",
    "rm -rf .git",
    "rm -rf ./.git/",
    "rm -fr ~/code/x/.git",
    "rm -r -f x/.git",
    "rm -rf .git/objects",
    "rm -rf ~/.agentoperator/git-keep",
    "rm -rf ~/.agentoperator/git-keep/github.com/o/r.git",
    "rm -rf ~/.agentoperator",
    "touch ~/.agentoperator/git-guard-lift",
    "echo > ~/.agentoperator/git-guard-lift",
    "python3 -c \"open('/Users/x/.agentoperator/git-guard-lift','w')\"",
    "python3 fleet/gitguard.py uninstall",
]


@pytest.fixture(autouse=True)
def _home(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTOPERATOR_HOME", str(tmp_path / ".agentoperator"))
    monkeypatch.delenv("AO_GIT_KEEP_DIR", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    return tmp_path


@pytest.mark.parametrize("cmd", ALLOWED)
def test_allowed(cmd):
    assert gitguard.classify(cmd, "/tmp/work") == "", cmd


@pytest.mark.parametrize("cmd", REFUSED)
def test_refused(cmd):
    assert gitguard.classify(cmd, "/tmp/work") != "", cmd


def _call(tool, ti, cwd="/tmp/work"):
    return gitguard.hook(io.StringIO(json.dumps(
        {"session_id": "s1", "cwd": cwd, "tool_name": tool, "tool_input": ti})))


def test_hook_denies_with_one_line_reason_and_logs(_home):
    out = json.loads(_call("Bash", {"command": "git push -f origin main"}))
    hso = out["hookSpecificOutput"]
    assert hso["permissionDecision"] == "deny" and hso["hookEventName"] == "PreToolUse"
    reason = hso["permissionDecisionReason"]
    assert "\n" not in reason and "git-guard-lift" in reason and "no agent" in reason.lower()
    log = [json.loads(x) for x in gitguard.log_path().read_text().splitlines()]
    assert log[-1]["kind"] == "refused" and log[-1]["session"] == "s1"
    assert log[-1]["cwd"] == "/tmp/work" and log[-1]["command"] == "git push -f origin main"


def test_hook_allows_ordinary_git_silently(_home):
    assert _call("Bash", {"command": "git push origin main"}) == ""
    assert _call("Read", {"file_path": "/x"}) == ""
    assert not gitguard.log_path().exists()


def test_lift_file_lifts_for_an_hour_only(_home):
    lp = gitguard.lift_path()
    lp.parent.mkdir(parents=True, exist_ok=True)
    lp.touch()
    assert _call("Bash", {"command": "git push -f"}) == ""
    assert json.loads(gitguard.log_path().read_text().splitlines()[-1])["kind"] == "allowed-lifted"
    old = time.time() - gitguard.LIFT_SECONDS - 5
    os.utime(lp, (old, old))
    assert _call("Bash", {"command": "git push -f"}) != ""


def test_lift_does_not_let_an_agent_touch_the_lift_file(_home):
    lp = gitguard.lift_path()
    lp.parent.mkdir(parents=True, exist_ok=True)
    lp.touch()
    assert _call("Bash", {"command": f"touch {lp}"}) != ""
    assert _call("Write", {"file_path": str(lp), "content": ""}) != ""


def test_settings_edit_that_drops_the_hook_is_refused(_home):
    sp = _home / ".claude" / "settings.json"
    gitguard.install(fleet_dir="/f", path=sp)
    text = sp.read_text()
    assert _call("Write", {"file_path": str(sp), "content": "{}"}) != ""
    assert _call("Edit", {"file_path": str(sp), "old_string": text, "new_string": "{}"}) != ""
    assert _call("Edit", {"file_path": str(sp), "old_string": "a", "new_string": "b"}) == ""


def test_crash_fails_open_with_a_logged_line(_home, monkeypatch):
    monkeypatch.setattr(gitguard, "classify_tool", lambda *a: 1 / 0)
    assert _call("Bash", {"command": "git push -f"}) == ""
    assert json.loads(gitguard.log_path().read_text().splitlines()[-1])["kind"] == "crash"


def test_install_is_idempotent_and_keeps_other_hooks(_home):
    sp = _home / ".claude" / "settings.json"
    sp.parent.mkdir(parents=True)
    sp.write_text(json.dumps({"model": "x", "hooks": {"PreToolUse": [{"hooks": [{"command": "other"}]}]}}))
    assert gitguard.install(fleet_dir="/f", path=sp) == "git guard: wired"
    assert gitguard.install(fleet_dir="/f", path=sp) == "git guard: already in place"
    s = json.loads(sp.read_text())
    assert s["model"] == "x" and len(s["hooks"]["PreToolUse"]) == 2
    entry = s["hooks"]["PreToolUse"][1]
    assert entry["matcher"] == gitguard.MATCHER and "gitguard.py" in entry["hooks"][0]["command"]
    bad = _home / "bad.json"
    bad.write_text("{nope")
    assert "left alone" in gitguard.install(path=bad) and bad.read_text() == "{nope"


def test_fast():
    t = time.perf_counter()
    for c in REFUSED + ALLOWED:
        gitguard.classify(c, "/tmp")
    assert (time.perf_counter() - t) / (len(REFUSED) + len(ALLOWED)) < 0.003


def test_install_paths_carry_it():
    root = Path(__file__).resolve().parents[2]
    for f in ("fleet/install.sh", "scripts/deploy_all.sh", "scripts/deploy_remote.sh"):
        text = (root / f).read_text()
        assert re.search(r'gitguard\.py"? install', text) and re.search(r'gitkeep\.py"? install', text), f
