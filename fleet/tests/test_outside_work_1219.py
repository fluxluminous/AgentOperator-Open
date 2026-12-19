"""Outside work (2026-12-19): fleet.py work hands one job to Codex or Antigravity.

The owner, Dec 18: hand work to these engines easily, and later switch the fleet between
engines with one setting. Fake `codex` and `agy` stand in; no real model is called."""
import json
import os
import stat
import subprocess

import pytest

import fleet
import outsidework as ow

FAKE_CODEX = r"""#!/bin/sh
printf '%s\n' "$@" > "$FAKE_DIR/args"
env > "$FAKE_DIR/env"
pwd > "$FAKE_DIR/cwd"
cat > "$FAKE_DIR/stdin"
out=""; prev=""
for a in "$@"; do [ "$prev" = "-o" ] && out="$a"; prev="$a"; done
case "$FAKE_MODE" in
  signin) echo "Error: not logged in, run codex login" >&2; exit 1 ;;
  sleep) sleep 30 ;;
esac
[ -n "$FAKE_EDIT" ] && echo "made by codex" > "$FAKE_EDIT"
echo '{"type":"thread.started","thread_id":"t1"}'
echo '{"type":"turn.completed","usage":{"input_tokens":1200,"cached_input_tokens":800,"output_tokens":45}}'
printf 'The voice deploy script is scripts/deploy_voice.sh.\n' > "$out"
"""

FAKE_AGY = r"""#!/bin/sh
printf '%s\n' "$@" > "$FAKE_DIR/args"
env > "$FAKE_DIR/env"
pwd > "$FAKE_DIR/cwd"
LOG=""; prev=""
for x in "$@"; do [ "$prev" = "--log-file" ] && LOG="$x"; prev="$x"; done
[ -n "$LOG" ] && echo 'I1219 04:14:32.861357 1 printmode.go:221] Print mode: starting' > "$LOG"
case "$FAKE_MODE" in
  softdeny) echo '{"event":"init","init":{"model":"gemini-4-neon-xhigh"}}'
          echo 'I1219 04:14:47.534025 612 tool_confirmation_manager.go:283] Print mode: soft-denying tool confirmation "ReadFile" at step 6' >> "$LOG"
          echo '{"event":"step_update","step_update":{"step_type":"tool","tool_name":"read_file","state":"RUNNING","tool_info":{"parameters":{"Path":"/r/.git/config"}}}}'
          echo 'token ghp_FAKEfakeFAKEfake0000 leaked' >&2
          echo '{"event":"result","result":{"status":"SUCCESS","usage":{"input_tokens":13849,"output_tokens":1607,"thinking_tokens":1423}}}'; exit 0 ;;
  browser) echo '{"event":"step_update","step_update":{"step_type":"tool","tool_name":"open_browser_url","state":"RUNNING"}}'; sleep 30 ;;
  signin) echo "Error: authentication required. Run 'agy login' to log in" >&2; exit 1 ;;
  denied) echo '{"event":"init","init":{"model":"gemini-4-neon-xhigh"}}'
          echo '{"event":"result","result":{"status":"CANCELLED","usage":{"input_tokens":11696,"output_tokens":320}}}'; exit 0 ;;
esac
echo '{"event":"init","init":{"model":"gemini-4-neon-xhigh"}}'
echo '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"It is in scripts/"}}'
echo '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"deploy_voice.sh."}}'
echo '{"event":"result","result":{"status":"SUCCESS","usage":{"input_tokens":900,"output_tokens":30,"thinking_tokens":12,"cache_read_tokens":400},"duration_seconds":3}}'
"""


def _exe(path, body):
    path.write_text(body)
    path.chmod(path.stat().st_mode | stat.S_IXUSR)
    return str(path)


def _git(cwd, *a):
    return subprocess.run(["git", "-C", str(cwd), *a], capture_output=True, text=True, check=True)


@pytest.fixture
def env(tmp_path, monkeypatch):
    bare = tmp_path / "origin.git"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(bare)], check=True)
    repo = tmp_path / "Proj"
    subprocess.run(["git", "init", "-q", "-b", "main", str(repo)], check=True)
    _git(repo, "config", "user.email", "t@t")
    _git(repo, "config", "user.name", "t")
    (repo / "README").write_text("hi\n")
    _git(repo, "add", "README")
    _git(repo, "commit", "-q", "-m", "init")
    _git(repo, "remote", "add", "origin", str(bare))
    _git(repo, "push", "-q", "origin", "main")
    bins = tmp_path / "bin"
    bins.mkdir()
    cfg = {"work": {"bins": {"codex": _exe(bins / "codex", FAKE_CODEX),
                             "gemini": _exe(bins / "agy", FAKE_AGY)}}}
    brief = tmp_path / "where-deploy.md"
    brief.write_text("Where in this repo does the voice deploy script live?\nAnswer in one line.\n")
    monkeypatch.setenv("FAKE_DIR", str(tmp_path))
    monkeypatch.delenv("FAKE_MODE", raising=False)
    monkeypatch.delenv("FAKE_EDIT", raising=False)
    monkeypatch.setenv("GIT_AUTHOR_NAME", "t")
    monkeypatch.setenv("GIT_AUTHOR_EMAIL", "t@t")
    monkeypatch.setenv("GIT_COMMITTER_NAME", "t")
    monkeypatch.setenv("GIT_COMMITTER_EMAIL", "t@t")
    return {"tmp": tmp_path, "repo": repo, "cfg": cfg, "brief": str(brief),
            "fleet": tmp_path / "fleethome"}


def _run(e, engine, kind, **kw):
    return ow.run(engine, kind, kw.pop("brief", e["brief"]), cfg=kw.pop("cfg", e["cfg"]),
                  fleet_dir=e["fleet"], caller="The Surveyor", cwd=str(e["repo"]), **kw)


def _log(e):
    return [json.loads(x) for x in (e["fleet"] / "model-lab" / "runs.jsonl").read_text().splitlines()]


def _args(e):
    return (e["tmp"] / "args").read_text().splitlines()


# Arguments


def test_cli_rejects_missing_and_bad_arguments(capsys):
    assert ow.main(["--engine", "codex", "--kind", "build"]) == 2
    assert ow.main(["--engine", "grok", "--kind", "lookup", "--brief", "x"]) == 2
    assert ow.main(["--engine", "codex", "--kind", "land", "--brief", "x"]) == 2


def test_missing_and_empty_brief_refused(env):
    r = _run(env, "codex", "lookup", brief=str(env["tmp"] / "nope.md"))
    assert r["exit"] == "refused" and r["code"] == 2 and "brief file not found" in r["report"]
    empty = env["tmp"] / "empty.md"
    empty.write_text("  \n")
    assert "empty" in _run(env, "codex", "lookup", brief=str(empty))["report"]


def test_brief_from_stdin(env):
    import io
    r = ow.run("codex", "lookup", "-", cfg=env["cfg"], cwd=str(env["repo"]),
               stdin=io.StringIO("Where is the deploy script?"))
    assert r["exit"] == "ok" and r["brief"] == "stdin"
    assert "Where is the deploy script?" in (env["tmp"] / "stdin").read_text()


# Models


@pytest.mark.parametrize("engine,model", [("codex", "gpt-6.2-astra"), ("codex", "o4-mini"),
                                          ("gemini", "gemini-4-neon-xhigh"),
                                          ("gemini", "claude-opus-5-5")])
def test_allowed_models(engine, model):
    ow.check_model(engine, model)


@pytest.mark.parametrize("engine,model,why", [
    ("codex", "qwen3-coder", "Chinese"), ("gemini", "deepseek-v4", "Chinese"),
    ("codex", "kimi-k3", "Chinese"), ("gemini", "glm-5", "Chinese"),
    ("codex", "router/gpt-6", "proxy"), ("codex", "auto", "proxy"),
    ("codex", "llama-5", "allowed maker"), ("codex", "gemini-4-neon", "does not serve"),
    ("gemini", "gpt-6.2-astra", "does not serve")])
def test_refused_models(engine, model, why):
    with pytest.raises(ow.Refused, match=why):
        ow.check_model(engine, model)


def test_chinese_model_run_refused_and_logged(env):
    r = _run(env, "codex", "lookup", model="qwen3-coder")
    assert r["exit"] == "refused" and "Chinese" in r["report"]
    assert not (env["tmp"] / "args").exists()  # the engine never started
    assert _log(env)[-1]["exit"] == "refused"


# Environment


def test_child_env_strips_keys_proxies_and_ssh():
    base = {"PATH": "/usr/bin", "HOME": "/h", "OPENAI_API_KEY": "k", "GEMINI_API_KEY": "k",
            "GOOGLE_API_KEY": "k", "XAI_API_KEY": "k", "ANTHROPIC_BASE_URL": "http://omni",
            "OPENAI_BASE_URL": "http://omni", "HTTPS_PROXY": "http://p", "http_proxy": "http://p",
            "SSH_CONNECTION": "1 2 3 4", "SSH_CLIENT": "1 2 3", "SSH_TTY": "/dev/ttys1",
            "GITHUB_TOKEN": "t"}
    env, stripped = ow.child_env(base)
    assert env["PATH"] == "/usr/bin" and env["HOME"] == "/h"
    for k in ("OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY",
              "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL", "HTTPS_PROXY", "http_proxy",
              "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "GITHUB_TOKEN"):
        assert k not in env and k in stripped
    assert env["GIT_SSH_COMMAND"] == "false" and env["SHIP_NO_LAND"] == "1"


def test_real_child_gets_no_keys_or_ssh(env, monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-secret")
    monkeypatch.setenv("SSH_CONNECTION", "1.2.3.4 5 6.7.8.9 22")
    monkeypatch.setenv("OPENAI_BASE_URL", "http://localhost:20128/v1")
    r = _run(env, "codex", "lookup")
    seen = (env["tmp"] / "env").read_text()
    assert "sk-secret" not in seen and "SSH_CONNECTION" not in seen and "20128" not in seen
    assert {"OPENAI_API_KEY", "SSH_CONNECTION", "OPENAI_BASE_URL"} <= set(r["stripped_env"])


# Lookup and review (read-only)


def test_codex_lookup_read_only_in_main_checkout(env):
    r = _run(env, "codex", "lookup")
    a = _args(env)
    assert r["exit"] == "ok" and r["code"] == 0 and r["branch"] == ""
    assert a[:1] == ["exec"] and "read-only" in a and a[a.index("--sandbox") + 1] == "read-only"
    assert "workspace-write" not in a and a[a.index("-m") + 1] == "gpt-6.2-astra"
    assert "--dangerously-bypass-approvals-and-sandbox" not in a
    assert os.path.realpath((env["tmp"] / "cwd").read_text().strip()) == os.path.realpath(env["repo"])
    assert (r["tokens_in"], r["cached"], r["tokens_out"]) == (1200, 800, 45)
    assert "deploy_voice.sh" in r["report"]
    assert not list(env["tmp"].glob("Proj-wt-*"))


def test_agy_lookup_plan_mode_and_tokens(env):
    r = _run(env, "gemini", "lookup")
    a = _args(env)
    assert r["exit"] == "ok"
    # no --mode: agy ignores "--mode plan" with slash expansion off (Dec 19); deny rules instead
    assert "--mode" not in a and "--sandbox" in a and "--disable-slash-commands" in a
    deny = json.loads(a[a.index("--settings") + 1])["permissions"]["deny"]
    repo = str(env["repo"].resolve())
    assert f"read_file({repo}/.git)" in deny and f"write_file({repo})" in deny
    assert not any(d.startswith("command(") or d == "read_file(/)" for d in deny)
    assert "--dangerously-skip-permissions" not in a
    assert a[a.index("--model") + 1] == "gemini-4-neon-xhigh"
    i = a.index("-p")
    assert "voice deploy script" in "\n".join(a[i + 1:])  # the prompt is -p's value, last
    assert r["report"] == "It is in scripts/deploy_voice.sh."
    assert (r["tokens_in"], r["cached"], r["tokens_out"], r["thinking"]) == (900, 400, 30, 12)


def test_review_reads_named_worktree(env):
    _git(env["repo"], "worktree", "add", "-q", "-b", "feat", str(env["tmp"] / "Proj-wt-feat"))
    r = _run(env, "codex", "review", worktree="feat")
    assert r["exit"] == "ok" and r["branch"] == "feat"
    assert "read-only" in _args(env)
    assert _run(env, "codex", "review", worktree="nothere")["exit"] == "refused"
    assert "builds only" in _run(env, "codex", "review", base="main")["report"]


# Builds


def test_codex_build_makes_worktree_branch_and_commit(env, monkeypatch):
    wt = env["tmp"] / "Proj-wt-fix-thing"
    monkeypatch.setenv("FAKE_EDIT", str(wt / "new.txt"))
    r = _run(env, "codex", "build", worktree="fix-thing")
    assert r["exit"] == "ok", r
    assert r["branch"] == "fix-thing" and r["worktree"] == str(wt)
    assert _git(wt, "rev-parse", "--abbrev-ref", "HEAD").stdout.strip() == "fix-thing"
    a = _args(env)
    assert a[a.index("--sandbox") + 1] == "workspace-write"
    assert "sandbox_workspace_write.network_access=false" in a
    assert a[a.index("--cd") + 1] == str(wt)
    assert len(r["commits"]) == 1
    msg = _git(wt, "log", "-1", "--format=%B").stdout
    assert ow.TRAILER["codex"] in msg and "Co-Authored-By: Codex" in msg
    # the main checkout is untouched and nothing was pushed
    assert _git(env["repo"], "status", "--porcelain").stdout == ""
    assert _git(env["repo"], "rev-parse", "--abbrev-ref", "HEAD").stdout.strip() == "main"
    assert "fix-thing" not in _git(env["repo"], "ls-remote", "origin").stdout


def test_build_default_name_and_base(env):
    r = _run(env, "gemini", "build")
    assert r["exit"] == "ok"
    assert r["branch"].startswith("gemini-where-deploy-")
    assert r["worktree"].endswith("Proj-wt-" + r["branch"])
    assert ow.default_name("codex", "My Brief!", ow._dt.datetime(2026, 12, 19, 9, 5)) == \
        "codex-my-brief-1219-0905"


def test_build_refusals(env):
    (env["tmp"] / "Proj-wt-taken").mkdir()
    assert "already exists" in _run(env, "codex", "build", worktree="taken")["report"]
    _git(env["repo"], "branch", "oldbranch")
    assert "branch oldbranch already exists" in _run(env, "codex", "build",
                                                     worktree="oldbranch")["report"]
    for bad in ("../escape", "a/b", "-x", "x..y"):
        assert _run(env, "codex", "build", worktree=bad)["exit"] == "refused"
    assert "not a commit" in _run(env, "codex", "build", worktree="nb", base="nosuch")["report"]


def test_agy_build_mode_is_config(env):
    _run(env, "gemini", "build", worktree="a1")
    a = _args(env)
    assert a[a.index("--mode") + 1] == "accept-edits" and "--sandbox" in a
    cfg = {"work": dict(env["cfg"]["work"], agy_build_mode="skip")}
    _run(env, "gemini", "build", worktree="a2", cfg=cfg)
    assert "--dangerously-skip-permissions" in _args(env)
    cfg = {"work": dict(env["cfg"]["work"], agy_build_mode="yolo")}
    assert _run(env, "gemini", "build", worktree="a3", cfg=cfg)["exit"] == "refused"
    cfg = {"work": dict(env["cfg"]["work"], codex_build_sandbox="danger-full-access")}
    assert _run(env, "codex", "build", worktree="a4", cfg=cfg)["exit"] == "refused"


# Failure states


def test_timeout_kills_and_says_so(env, monkeypatch):
    monkeypatch.setenv("FAKE_MODE", "sleep")
    r = _run(env, "codex", "lookup", timeout_s=1)
    assert r["exit"] == "timeout" and r["code"] == 3 and r["wall_seconds"] < 20


@pytest.mark.parametrize("engine", ["codex", "gemini"])
def test_signin_is_plain_refusal(env, monkeypatch, engine):
    monkeypatch.setenv("FAKE_MODE", "signin")
    r = _run(env, engine, "lookup")
    assert r["exit"] == "signin" and r["code"] == 4 and "tell the operator" in r["report"]


def test_agy_browser_tool_stops_run(env, monkeypatch):
    monkeypatch.setenv("FAKE_MODE", "browser")
    r = _run(env, "gemini", "lookup")
    assert r["exit"] == "stopped" and r["code"] == 5 and "browser" in r["report"]


def test_missing_binary_refused(env):
    cfg = {"work": {"bins": {"codex": str(env["tmp"] / "none")}}}
    assert "not installed" in _run(env, "codex", "lookup", cfg=cfg)["report"]


# Usage log and CLI output


def test_log_line_fields(env):
    _run(env, "gemini", "lookup")
    row = _log(env)[-1]
    for k in ("time", "machine", "engine", "model", "kind", "branch", "wall_seconds",
              "tokens_in", "cached", "tokens_out", "exit", "brief", "caller"):
        assert k in row
    assert row["engine"] == "gemini" and row["brief"] == "where-deploy"
    assert row["caller"] == "The Surveyor" and row["exit"] == "ok"
    assert "report" not in row and "stripped_env" not in row


def test_cli_prints_report_then_json_line(env, capsys, monkeypatch):
    monkeypatch.chdir(env["repo"])
    code = ow.main(["--engine", "codex", "--kind", "lookup", "--brief", env["brief"]],
                   cfg=env["cfg"], fleet_dir=env["fleet"], caller="cli")
    lines = capsys.readouterr().out.strip().splitlines()
    assert code == 0 and "deploy_voice.sh" in lines[0]
    last = json.loads(lines[-1])
    assert last["engine"] == "codex" and last["exit"] == "ok" and "report" not in last


def test_fleet_mcp_tool_and_command(env, monkeypatch):
    monkeypatch.setattr(fleet, "_fleet_config", lambda: env["cfg"])
    monkeypatch.setattr(fleet, "FLEET_DIR", env["fleet"])
    monkeypatch.setattr(fleet, "_consult_caller",
                        lambda: {"caller": "Builder", "session": "s", "project": str(env["repo"])})
    tools = {t.name: t.fn for t in fleet.build_mcp()._tool_manager.list_tools()}
    out = json.loads(tools["work"]("codex", "lookup", "Where is the voice deploy script?"))
    assert out["exit"] == "ok" and out["caller"] == "Builder"
    assert _log(env)[-1]["caller"] == "Builder"


def test_agy_soft_denied_turn_is_a_failure_not_ok(env, monkeypatch):
    """Dec 19, the first real run: plan mode soft-denied a Bash call, the turn was cancelled
    and no answer came back; that is a failure with tokens still recorded."""
    monkeypatch.setenv("FAKE_MODE", "denied")
    r = _run(env, "gemini", "lookup")
    assert r["exit"] == "failed" and r["code"] == 1 and "CANCELLED" in r["report"]
    assert r["tokens_in"] == 11696


def test_agy_read_and_accept_edits_prompts_forbid_the_shell(env):
    _run(env, "gemini", "lookup")
    assert "Shell commands are not available" in "\n".join(_args(env))
    cfg = {"work": dict(env["cfg"]["work"], agy_build_mode="auto")}
    _run(env, "gemini", "build", worktree="b1", cfg=cfg)
    assert "Shell commands are not available" not in "\n".join(_args(env))
    _run(env, "codex", "lookup")
    assert "Shell commands are not available" not in (env["tmp"] / "stdin").read_text()


def test_agy_soft_denied_read_names_the_tool_and_keeps_raw_output(env, monkeypatch):
    """Dec 19, run 2: plan mode asked to read .git/config, print mode soft-denied it and
    cancelled the turn, yet the result said SUCCESS with no text. The report now names the
    denied tool, the log row records it, and the raw output is kept, redacted, beside the log."""
    monkeypatch.setenv("FAKE_MODE", "softdeny")
    r = _run(env, "gemini", "lookup")
    assert r["exit"] == "failed" and r["soft_denied"] == ["ReadFile"]
    assert "turned down ReadFile" in r["report"] and r["tokens_out"] == 1607
    assert _log(env)[-1]["soft_denied"] == ["ReadFile"]
    raw = (env["fleet"] / "model-lab" / "last-gemini-lookup.txt").read_text()
    assert "soft-denying tool confirmation" in raw and "/r/.git/config" in raw
    assert "ghp_" not in raw and "[redacted]" in raw
    assert "<prompt>" in raw and "voice deploy script" not in raw
    assert not list(env["tmp"].glob("fleet-work-*"))


def test_agy_build_keeps_its_mode_and_only_denies_git_reads(env):
    _run(env, "gemini", "build", worktree="b2")
    a = _args(env)
    assert a[a.index("--mode") + 1] == "accept-edits"
    deny = json.loads(a[a.index("--settings") + 1])["permissions"]["deny"]
    assert deny and all(d.startswith("read_file(") and d.endswith(".git)") or "/.git" in d
                        for d in deny)
    assert not any(d.startswith("write_file(") for d in deny)


def test_codex_raw_output_kept_too(env):
    _run(env, "codex", "lookup")
    raw = (env["fleet"] / "model-lab" / "last-codex-lookup.txt").read_text()
    assert raw.startswith("# argv") and "# stdout" in raw
