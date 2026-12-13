"""Repository creation for fleet sessions (F-084, 2026-12-06): fleet/repos.py and its glue.

gh is always a fake (no repository is ever made, no token read); git runs for real in temp
folders except `git push`, which is recorded and answered by the fake (never the network).

Run: nice -n 19 uv run --offline --with pytest --with 'mcp<2' pytest fleet/tests/test_repos.py -q
"""
import json
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import handoff  # noqa: E402
import repos as R  # noqa: E402

GH = "/fake/bin/gh"
TOKEN = "gho_" + "FAKEtoken0123456789abcdefABCDEF"  # never a real one
OWNER = "someuser"


class Fake:
    """The runner: gh answers from a script, git push is recorded, other git runs for real."""

    def __init__(self, gh=None, push_rc=0, gh_raises=None):
        self.calls, self.envs = [], []
        self.gh = gh or (lambda argv: (0, f"https://github.com/{OWNER}/{argv[3].split('/')[-1]}\n", ""))
        self.push_rc, self.gh_raises = push_rc, gh_raises

    def __call__(self, argv, cwd=None, timeout=None, env=None):
        argv = [str(a) for a in argv]
        self.calls.append(argv)
        self.envs.append(dict(env or {}))
        if argv[0] == GH:
            if self.gh_raises:
                raise self.gh_raises
            rc, out, err = self.gh(argv)
            return subprocess.CompletedProcess(argv, rc, out, err)
        assert argv[0] == "git", argv
        if "push" in argv:
            return subprocess.CompletedProcess(argv, self.push_rc, "",
                                               "" if self.push_rc == 0 else "ssh: connect failed")
        return subprocess.run(argv, cwd=cwd, capture_output=True, text=True, timeout=timeout,
                              env=env, stdin=subprocess.DEVNULL)

    def gh_calls(self):
        return [c for c in self.calls if c[0] == GH]

    def pushes(self):
        return [c for c in self.calls if c[0] == "git" and "push" in c]


def git(d, *args):
    subprocess.run(["git", "-C", str(d), "-c", "user.name=t", "-c", "user.email=t@example.com",
                    *args], check=True, capture_output=True)


def committed_repo(d: Path, branch="main") -> Path:
    d.mkdir(parents=True, exist_ok=True)
    git(d, "init", "-b", branch)
    (d / "README.md").write_text("hi\n")
    git(d, "add", "README.md")
    git(d, "commit", "-m", "first")
    return d


def caller(project, persona="TideOS"):
    return {"session": "sid-123", "persona": persona, "project": str(project), "owner": False}


def make(tmp_path, name="newthing", fake=None, pol=None, approved=False, notify=None, **kw):
    fake = fake or Fake()
    project = kw.pop("project", tmp_path / "proj")
    Path(project).mkdir(parents=True, exist_ok=True)
    r = R.create(name, caller=kw.pop("caller", caller(project)),
                 pol=pol or R.policy({}), approved=approved, runner=fake, gh=kw.pop("gh", GH),
                 log_path=tmp_path / "repos.jsonl", machine="testmac", notify=notify, **kw)
    return r, fake


def log_rows(tmp_path):
    p = tmp_path / "repos.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


# ------------------------------------------------------------------ create and push

def test_private_create_and_push_over_ssh(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    told = []
    r, fake = make(tmp_path, project=proj, notify=told.append, description="A test")
    assert r["ok"] and r["created"] and r["visibility"] == "private"
    assert r["ssh_url"] == f"git@github.com:{OWNER}/newthing.git"
    assert r["web_url"] == f"https://github.com/{OWNER}/newthing"
    assert r["pushed"] == "main"
    gh = fake.gh_calls()
    assert gh == [[GH, "repo", "create", "newthing", "--private", "--description=A test"]]
    assert not any(f in a for a in gh[0] for f in ("--source", "--push", "--clone"))
    origin = subprocess.run(["git", "-C", str(proj), "remote", "get-url", "origin"],
                            capture_output=True, text=True).stdout.strip()
    assert origin == f"git@github.com:{OWNER}/newthing.git"
    assert fake.pushes() == [["git", "-C", str(proj.resolve()), "push", "-u", "origin", "main"]]
    env = fake.envs[fake.calls.index(fake.pushes()[0])]
    assert env["GIT_TERMINAL_PROMPT"] == "0" and "BatchMode=yes" in env["GIT_SSH_COMMAND"]
    assert env["SSH_ASKPASS_REQUIRE"] == "never" and "GIT_ASKPASS" not in env
    assert fake.envs[0]["GH_PROMPT_DISABLED"] == "1"
    rows = log_rows(tmp_path)
    assert rows[-1]["outcome"] == "created" and rows[-1]["visibility"] == "private"
    assert rows[-1]["persona"] == "TideOS" and rows[-1]["machine"] == "testmac"
    assert rows[-1]["session"] == "sid-123" and rows[-1]["pushed"] == "main"
    assert told and "newthing" in told[0] and "TideOS" in told[0] and "private" in told[0]


def test_new_subfolder_is_made_and_initialized_but_not_pushed_without_commits(tmp_path):
    proj = tmp_path / "proj"
    proj.mkdir()
    r, fake = make(tmp_path, project=proj, directory=str(proj / "sub"))
    assert r["ok"] and r["pushed"] == "" and "no commits" in r["note"]
    assert (proj / "sub" / ".git").exists()
    assert not fake.pushes()


def test_no_push_leaves_it_unpushed(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    r, fake = make(tmp_path, project=proj, push=False)
    assert r["ok"] and not fake.pushes() and r["pushed"] == ""


def test_org_goes_to_the_org(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    fake = Fake(gh=lambda a: (0, "https://github.com/myorg/newthing\n", ""))
    r, _ = make(tmp_path, project=proj, org="myorg", fake=fake)
    assert fake.gh_calls()[0][3] == "myorg/newthing"
    assert r["ssh_url"] == "git@github.com:myorg/newthing.git"


def test_owner_read_from_gh_api_when_the_url_is_missing(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    fake = Fake(gh=lambda a: (0, "", "") if a[1] == "repo" else (0, OWNER + "\n", ""))
    r, _ = make(tmp_path, project=proj, fake=fake)
    assert [GH, "api", "user", "--jq", ".login"] in fake.calls
    assert r["ssh_url"] == f"git@github.com:{OWNER}/newthing.git"


# ------------------------------------------------------------------ policy

def test_public_refused_without_approval_and_nothing_made(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    r, fake = make(tmp_path, project=proj, private=False)
    assert not r["ok"] and r["reason"] == "public_ask" and "ask_owner" in r["why"]
    assert not fake.calls
    assert log_rows(tmp_path)[-1]["outcome"] == "refused"
    assert log_rows(tmp_path)[-1]["visibility"] == "public"


def test_public_with_his_confirmed_yes(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    r, fake = make(tmp_path, project=proj, private=False, approved=True)
    assert r["ok"] and r["visibility"] == "public"
    assert "--public" in fake.gh_calls()[0]


def test_policy_off_refuses(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    r, fake = make(tmp_path, project=proj, pol=R.policy({"repos": {"create": "off"}}))
    assert not r["ok"] and r["reason"] == "create_off" and not fake.calls


def test_create_ask_needs_approval(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    pol = R.policy({"repos": {"create": "ask"}})
    r, fake = make(tmp_path, project=proj, pol=pol)
    assert r["reason"] == "create_ask" and not fake.calls
    r, fake = make(tmp_path, project=proj, pol=pol, approved=True)
    assert r["ok"]


def test_per_agent_override(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    pol = R.policy({"repos": {"create": "off",
                              "agents": {"tideos": {"create": "all", "public": "all"}}}})
    r, _ = make(tmp_path, project=proj, pol=pol, caller=caller(proj, "TideOS"), private=False)
    assert r["ok"] and r["visibility"] == "public"
    r, fake = make(tmp_path, project=proj, pol=pol, caller=caller(proj, "Other"), name="x2")
    assert r["reason"] == "create_off" and not fake.calls


def test_defaults_and_bad_values():
    assert R.policy({}) == {"create": "all", "public": "ask", "agents": {}}
    p = R.policy({"repos": {"create": "nonsense", "public": "off", "agents": {"A": {"public": "x"}}}})
    assert p["create"] == "all" and p["public"] == "off" and p["agents"] == {"A": {}}


def test_set_policy_shapes():
    cfg = R.set_policy({"other": 1}, "all", "deny", False)
    assert cfg["other"] == 1 and cfg["repos"] == {"create": "off", "public": "off"}
    cfg = R.set_policy(cfg, "TideOS", "allow", True)
    assert cfg["repos"]["agents"]["TideOS"] == {"public": "all", "create": "all"}
    cfg = R.set_policy(cfg, "tideos", "ask", True)
    assert cfg["repos"]["agents"] == {"TideOS": {"public": "ask", "create": "all"}}
    eff = R.effective(R.policy(cfg), "TIDEOS")
    assert eff == {"create": "all", "public": "ask"}


# ------------------------------------------------------------------ folders

def test_directory_outside_the_project_is_refused(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    other = committed_repo(tmp_path / "other")
    r, fake = make(tmp_path, project=proj, directory=str(other))
    assert r["reason"] == "outside_project" and not fake.calls
    r, fake = make(tmp_path, project=proj, directory=str(proj / ".." / "other"))
    assert r["reason"] == "outside_project" and not fake.calls
    (proj / "link").symlink_to(other)
    r, fake = make(tmp_path, project=proj, directory=str(proj / "link"))
    assert r["reason"] == "outside_project" and not fake.calls


def test_existing_origin_is_never_overwritten(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    git(proj, "remote", "add", "origin", "git@github.com:someone/else.git")
    r, fake = make(tmp_path, project=proj)
    assert r["reason"] == "origin_exists" and "someone/else" in r["existing_origin"]
    assert not fake.gh_calls()
    out = subprocess.run(["git", "-C", str(proj), "remote", "get-url", "origin"],
                         capture_output=True, text=True).stdout.strip()
    assert out == "git@github.com:someone/else.git"


def test_an_insteadof_rewrite_to_https_is_never_pushed(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    git(proj, "config", "url.https://github.com/.pushInsteadOf", "git@github.com:")
    r, fake = make(tmp_path, project=proj)
    assert r["ok"] and not fake.pushes() and "rewrites" in r["note"]


def test_https_is_never_used(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    r, fake = make(tmp_path, project=proj)
    for argv in fake.calls:
        if argv[0] == "git":
            assert not any("https://" in a for a in argv), argv
    assert r["ssh_url"].startswith("git@github.com:")


# ------------------------------------------------------------------ names and errors

@pytest.mark.parametrize("bad", ["", "a/b", "../x", "-rf", ".hidden", "x y", "thing.git",
                                 "x" * 101, "~/x", TOKEN,
                                 "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8"])
def test_bad_names_are_refused_before_anything(tmp_path, bad):
    r, fake = make(tmp_path, name=bad)
    assert not r["ok"] and r["reason"] == "bad_name" and not fake.calls


def test_a_secret_looking_name_is_not_logged(tmp_path):
    r, _ = make(tmp_path, name=TOKEN)
    assert TOKEN not in (tmp_path / "repos.jsonl").read_text()
    assert TOKEN not in json.dumps(r)


def test_name_taken(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    fake = Fake(gh=lambda a: (1, "", "GraphQL: Name already exists on this account "
                                     "(createRepository)\n"))
    r, _ = make(tmp_path, project=proj, fake=fake)
    assert r["reason"] == "name_taken" and "already exists" in r["why"]
    assert not fake.pushes()


def test_not_signed_in(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    fake = Fake(gh=lambda a: (4, "", "To get started with GitHub CLI, please run:  gh auth login\n"))
    r, _ = make(tmp_path, project=proj, fake=fake)
    assert r["reason"] == "not_signed_in" and "gh auth login" in r["why"]
    assert "operator" in r["why"]


def test_no_permission_and_network(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    fake = Fake(gh=lambda a: (1, "", "HTTP 403: Resource not accessible by integration\n"))
    assert make(tmp_path, project=proj, fake=fake)[0]["reason"] == "no_permission"
    fake = Fake(gh=lambda a: (1, "", "error connecting to api.github.com\n"))
    assert make(tmp_path, project=proj, fake=fake)[0]["reason"] == "network"


def test_gh_missing(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    r, _ = make(tmp_path, project=proj, gh="")
    assert r["reason"] == "no_gh"


def test_a_hung_gh_is_reported_once_and_never_retried(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    fake = Fake(gh_raises=subprocess.TimeoutExpired(GH, R.GH_TIMEOUT_S))
    r, _ = make(tmp_path, project=proj, fake=fake)
    assert r["reason"] == "gh_timeout" and "dialog may be waiting on testmac" in r["why"]
    assert len(fake.gh_calls()) == 1 and not fake.pushes()


def test_tokens_never_reach_results_or_the_log(tmp_path):
    proj = committed_repo(tmp_path / "proj")
    leaky = Fake(gh=lambda a: (1, f"  - Token: {TOKEN}\n", f"HTTP 401: Bad credentials {TOKEN}\n"))
    r, _ = make(tmp_path, project=proj, fake=leaky)
    assert TOKEN not in json.dumps(r)
    proj2 = committed_repo(tmp_path / "proj2")
    leaky_push = Fake(push_rc=1)
    r2, _ = make(tmp_path, project=proj2, fake=leaky_push, name="other")
    assert r2["ok"] and "push" in r2["note"]
    status = R.gh_status(lambda argv, **k: subprocess.CompletedProcess(argv, 0, (
        "github.com\n  ✓ Logged in to github.com account someuser (keyring)\n"
        "  - Active account: true\n  - Git operations protocol: https\n"
        f"  - Token: {TOKEN}\n  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'\n"), ""),
        GH)
    assert status["signed_in"] and status["account"] == "someuser"
    assert status["scopes"] == ["gist", "read:org", "repo", "workflow"]
    blob = json.dumps(status) + (tmp_path / "repos.jsonl").read_text() + json.dumps(r2)
    assert TOKEN not in blob and "gho_" not in blob


def test_scrub():
    assert TOKEN not in R.scrub(f"x {TOKEN} y")
    assert "Token:" not in R.scrub(f"  - Token: gho_****\nok")
    assert R.scrub("github_pat_" + "11ABCDEFG0123456789_abcdef") == "[removed]"


def test_gh_status_not_signed_in_and_missing():
    st = R.gh_status(lambda argv, **k: subprocess.CompletedProcess(
        argv, 1, "", "You are not logged into any GitHub hosts. To log in, run: gh auth login\n"),
        GH, "testmac")
    assert not st["signed_in"] and "gh auth login" in st["why"]
    assert R.gh_status(None, "", "testmac") == {"installed": False, "signed_in": False,
                                                "why": "gh is not installed on testmac"}


# ------------------------------------------------------------------ fleet glue

@pytest.fixture
def glue(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")  # the owner's name comes from settings
    fake = Fake()
    told = []
    monkeypatch.setattr(R, "run", fake)
    monkeypatch.setattr(fleet, "REPOS_LOG", tmp_path / "repos.jsonl")
    monkeypatch.setattr(fleet, "FLEET_CONFIG", tmp_path / "config.json")
    monkeypatch.setattr(fleet, "_find_bin", lambda n: GH if n == "gh" else "")
    monkeypatch.setattr(fleet, "_repos_tell_operator", lambda text: told.append(text) or {})
    proj = committed_repo(tmp_path / "proj")
    c = {"sender": {"trust": "verified", "session_id": "sid-9", "name": "TideOS",
                    "machine": "testmac"},
         "session": "sid-9", "persona": "TideOS", "title": "", "project": str(proj.resolve()),
         "owner": False}
    return {"fake": fake, "told": told, "caller": c, "proj": proj, "tmp": tmp_path}


def test_glue_private_by_default_tells_the_operator(glue):
    r = fleet._repo_create("abc", caller=glue["caller"])
    assert r["ok"] and r["visibility"] == "private" and glue["told"]


def test_glue_public_needs_a_confirmed_quote(glue, monkeypatch):
    seen = []

    def check(who, quote, **k):
        seen.append(quote)
        return {"status": grade[0], "quote": quote, "why": "", "why_text": ""}
    monkeypatch.setattr(fleet, "_owner_quote_check", check)
    grade = ["found_in_transcript"]
    r = fleet._repo_create("abc", private=False, owner_quote="yes make it public",
                           caller=glue["caller"])
    assert r["reason"] == "public_ask" and r["owner_quote"]["grade"] == "found_in_transcript"
    grade[0] = "confirmed"
    r = fleet._repo_create("abc", private=False, owner_quote="yes make it public",
                           caller=glue["caller"])
    assert r["ok"] and r["visibility"] == "public" and r["owner_quote"]["grade"] == "confirmed"
    assert seen == ["yes make it public"] * 2


def test_glue_refuses_an_unverified_caller(glue):
    c = dict(glue["caller"], sender={"trust": "unverified", "machine": "x"}, owner=False)
    r = fleet._repo_create("abc", caller=c)
    assert r["reason"] == "no_session" and not glue["fake"].calls


def test_glue_reads_the_policy_from_config(glue):
    glue["tmp"].joinpath("config.json").write_text(json.dumps({"repos": {"create": "off"}}))
    r = fleet._repo_create("abc", caller=glue["caller"])
    assert r["reason"] == "create_off"


def test_policy_changes_are_owner_only(glue):
    agent = {"trust": "verified", "session_id": "sid-9", "name": "TideOS", "machine": "testmac"}
    r = fleet._repo_policy_set("TideOS", "allow", True, agent)
    assert not r["ok"] and "only Casey" in r["why"]
    assert not glue["tmp"].joinpath("config.json").exists()
    ssh = {"trust": "unverified", "machine": "another Mac", "over_ssh": True}
    assert not fleet._repo_policy_set("all", "deny", False, ssh)["ok"]
    terminal = {"trust": "unverified", "machine": "testmac"}
    r = fleet._repo_policy_set("TideOS", "allow", True, terminal)
    assert r["ok"] and r["now"] == {"create": "all", "public": "all"}
    cfg = json.loads(glue["tmp"].joinpath("config.json").read_text())
    assert cfg["repos"]["agents"]["TideOS"]["public"] == "all"
    r = fleet._repo_policy_set("all", "deny", False, terminal)
    assert r["ok"] and r["now"]["create"] == "off"
    rows = [json.loads(x) for x in glue["tmp"].joinpath("repos.jsonl").read_text().splitlines()]
    assert [x["outcome"] for x in rows] == ["refused", "refused", "changed", "changed"]


def test_status_shows_policy_gh_and_recent(glue, monkeypatch):
    monkeypatch.setattr(R, "run", lambda argv, **k: subprocess.CompletedProcess(
        argv, 0, f"  ✓ Logged in to github.com account {OWNER} (keyring)\n  - Token: {TOKEN}\n", ""))
    R.log(fleet.REPOS_LOG, {"name": "old", "outcome": "created", "visibility": "private"})
    st = fleet._repo_status("TideOS")
    assert st["policy"]["create"] == "all" and st["you"]["public"] == "ask"
    assert st["gh"]["account"] == OWNER and st["recent"][0]["name"] == "old"
    assert TOKEN not in json.dumps(st)


def test_the_tools_are_registered(glue, monkeypatch):
    pytest.importorskip("mcp.server.fastmcp")
    monkeypatch.setattr(fleet, "_repo_caller", lambda carried="": glue["caller"])
    srv = fleet.build_mcp()
    import asyncio
    names = {t.name for t in asyncio.run(srv.list_tools())}
    assert {"create_repo", "repo_status"} <= names
    res = asyncio.run(srv.call_tool("create_repo", {"name": "viamcp"}))
    content = res[0] if isinstance(res, tuple) else res
    out = json.loads(content[0].text)
    assert out["ok"] and out["visibility"] == "private" and out["pushed"] == "main"
    res = asyncio.run(srv.call_tool("create_repo", {"name": "viamcp2", "private": False}))
    content = res[0] if isinstance(res, tuple) else res
    assert json.loads(content[0].text)["reason"] == "public_ask"


# ------------------------------------------------------------------ the standard block

def test_block_text():
    b = R.block("Casey")
    assert b.startswith(R.HEADING + "\n") and b.endswith("\n")
    assert "\u2014" not in b and "OWNER" not in b and "Casey's yes" in b
    for must in ("`create_repo`", "private by default", "SSH", "never https", "`ask_owner`",
                 "`owner_quote`", "own project folder", "tell the operator"):
        assert must in b, must
    assert "the owner's yes" in R.block("")


def test_plain_standard_rules_leave_the_block_out_until_its_rollout_is_approved(tmp_path,
                                                                               monkeypatch):
    """Dec 7: Casey asked for repository creation, not for this block in every agent's
    CLAUDE.md, so a plain run writes nothing for it and reports nothing for it."""
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    monkeypatch.delenv("FLEET_GIT_REPOS_RULE", raising=False)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    (tmp_path / "CLAUDE.md").write_text("# Mine\nkept\n")
    r = fleet._ensure_standard_rules(str(tmp_path))
    assert "git_repos" not in r and r["speak_first"] == "added"
    assert R.HEADING not in (tmp_path / "CLAUDE.md").read_text()
    monkeypatch.setenv("FLEET_GIT_REPOS_RULE", "0")
    assert "git_repos" not in fleet._ensure_standard_rules(str(tmp_path))


def test_rule_off_leaves_a_copy_already_written_untouched(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    monkeypatch.delenv("FLEET_GIT_REPOS_RULE", raising=False)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    old = R.block("Casey").split("\n- `gh` is fine")[0] + "\n"  # an older, shorter copy
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + old)
    before = (tmp_path / "CLAUDE.md").read_text()
    assert fleet._ensure_standard_rules(str(tmp_path))["git_repos"] == "off (left as is)"
    assert (tmp_path / "CLAUDE.md").read_text().startswith(before)


def test_config_key_turns_the_block_on(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    monkeypatch.delenv("FLEET_GIT_REPOS_RULE", raising=False)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"git_repos_rule": True})
    assert fleet._git_repos_rule_on()
    assert fleet._ensure_standard_rules(str(tmp_path))["git_repos"] == "added"
    assert R.block("Casey") in (tmp_path / "CLAUDE.md").read_text()


def test_standard_rules_add_the_block_once(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    monkeypatch.setenv("FLEET_GIT_REPOS_RULE", "1")
    (tmp_path / "CLAUDE.md").write_text("# Mine\nkept\n")
    assert fleet._ensure_standard_rules(str(tmp_path))["git_repos"] == "added"
    assert fleet._ensure_standard_rules(str(tmp_path))["git_repos"] == "present"
    text = (tmp_path / "CLAUDE.md").read_text()
    assert text.startswith("# Mine\nkept\n") and text.count(R.HEADING) == 1
    assert handoff.ensure_block(tmp_path, R.block("Casey")) == "present"
