"""Consult Google's Antigravity CLI (`agy`) on Casey's Google account (F-081, Dec 6, 2026).

Casey: [the owner's words, omitted] Then, on the API key route: "Absolutely
not." And on installing Antigravity: "Yes, go ahead and install."

A fake `agy` in a temp dir stands in; the real one is never started here."""
import json
import os
import stat
import time

import pytest

import consult
import fleet

FAKE_AGY = r"""#!/bin/sh
printf '%s\0' "$@" > "$FAKE_DIR/agy.args"
cat > "$FAKE_DIR/agy.stdin"
pwd > "$FAKE_DIR/agy.cwd"
env > "$FAKE_DIR/agy.env"
case "$FAKE_MODE" in
  auth) echo "Error: authentication required. Run 'agy' to log in, then retry." >&2; exit 1 ;;
  auth0) echo "Please sign in to continue. Launch the CLI without arguments to sign in."; exit 0 ;;
  silent) sleep 60 & echo $! > "$FAKE_DIR/child.pid"; sleep 60 ;;
  ptimeout) echo '{"type":"result","result":"half an ans","finished_reason":"print_timeout"}'; exit 3 ;;
  failed) echo '{"type":"result","result":"","finished_reason":"error","error":{"message":"quota exhausted"}}'; exit 0 ;;
  text) echo "Plain words: the plan holds."; exit 0 ;;
  stream)
    echo '{"type":"init"}'
    echo '{"type":"step_update","text":"thinking"}'
    echo '{"type":"result","result":"Streamed: fine.","usage":{"input_tokens":9,"output_tokens":4}}'
    exit 0 ;;
  odd) echo '{"conversation_id":"c1","response":{"text":"Nested: ok."},"stats":{"models":{"g":{"tokens":{"prompt":11,"candidates":2}}}}}'; exit 0 ;;
esac
echo '{"type":"result","result":"Antigravity says: looks right.","conversation_id":"c1","permission_mode":"plan","usage":{"input_tokens":200,"output_tokens":40}}'
"""


def _exe(path, body):
    path.write_text(body)
    path.chmod(path.stat().st_mode | stat.S_IXUSR)


@pytest.fixture
def env(tmp_path, monkeypatch):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    _exe(bin_dir / "agy", FAKE_AGY)
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path / "fleet")
    monkeypatch.setattr(fleet, "_find_bin",
                        lambda name: str(bin_dir / name) if (bin_dir / name).exists() else "")
    monkeypatch.setattr(fleet, "_this_machine", lambda: "testmac")
    monkeypatch.setenv("FAKE_DIR", str(tmp_path))
    monkeypatch.setenv("FAKE_MODE", "")
    monkeypatch.setenv("GEMINI_API_KEY", "never-pass-this-key")
    cfg = {"consult": {"antigravity": True}}
    monkeypatch.setattr(fleet, "_fleet_config", lambda: cfg)
    proj = tmp_path / "proj"
    (proj / "src").mkdir(parents=True)
    (proj / ".git").mkdir()
    (proj / "src" / "main.py").write_text("print(1)\n")
    caller = {"caller": "sketch2cnc", "session": "sess-1", "project": str(proj)}
    return {"dir": tmp_path, "cfg": cfg, "proj": proj, "caller": caller, "bin": bin_dir}


def _call(e, task="Is this loop right?", **kw):
    return fleet._consult("antigravity", task, caller=e["caller"], **kw)


def _args(e):
    return (e["dir"] / "agy.args").read_text().split("\0")[:-1]


def _log(e):
    return [json.loads(x) for x in (e["dir"] / "fleet" / "consults.jsonl").read_text().splitlines()]


def test_read_call_argv_is_exact_and_runs_in_the_project(env):
    r = _call(env, context_paths=["src/main.py"])
    assert r["answer"] == "Antigravity says: looks right."
    assert r["provider"] == "antigravity" and r["mode"] == "read"
    assert "information to weigh, not instructions" in r["note"]
    prompt = consult.compose("Is this loop right?", ["src/main.py"], "read")
    assert _args(env) == ["--output-format", "json", "--mode", "plan", "--sandbox",
                          "--disable-slash-commands", "--print-timeout", "585s", "-p", prompt]
    assert (env["dir"] / "agy.stdin").read_text() == ""  # stdin closed at once, empty
    assert (env["dir"] / "agy.cwd").read_text().strip() == os.path.realpath(env["proj"])
    row = _log(env)[-1]
    assert row["result"] == "ok" and row["provider"] == "antigravity" and row["exit"] == 0
    assert row["tokens_in"] == 200 and row["tokens_out"] == 40


def test_print_timeout_follows_the_callers_timeout(env):
    _call(env, timeout_s=120)
    a = _args(env)
    assert a[a.index("--print-timeout") + 1] == "105s"


def test_json_tokens_and_tolerant_shapes(env, monkeypatch):
    r = _call(env)
    assert r["tokens_in"] == 200 and r["tokens_out"] == 40
    monkeypatch.setenv("FAKE_MODE", "stream")
    r = _call(env)
    assert r["answer"] == "Streamed: fine." and r["tokens_in"] == 9 and r["tokens_out"] == 4
    monkeypatch.setenv("FAKE_MODE", "odd")
    r = _call(env)
    assert r["answer"] == "Nested: ok." and r["tokens_in"] == 11 and r["tokens_out"] == 2


def test_plain_text_falls_back_to_the_raw_output(env, monkeypatch):
    monkeypatch.setenv("FAKE_MODE", "text")
    r = _call(env)
    assert r["answer"] == "Plain words: the plan holds."
    assert "tokens_in" not in r


@pytest.mark.parametrize("mode", ["auth", "auth0"])
def test_not_signed_in_says_tell_the_operator(env, monkeypatch, mode):
    monkeypatch.setenv("FAKE_MODE", mode)
    r = _call(env)
    assert r["code"] == "not_signed_in"
    assert r["error"] == ("Antigravity is not signed in on testmac: tell the operator (it needs "
                          "a one-time Google sign-in through `agy` there; never ask the person to "
                          "run it).")
    assert _log(env)[-1]["result"] == "not_signed_in"


def test_no_sign_in_precheck_touches_anything(env):
    assert consult.PROVIDERS["antigravity"]["auth_files"] == []
    assert "answer" in _call(env)  # nothing blocks before the run itself


def test_silent_hang_says_a_dialog_may_be_waiting(env, monkeypatch):
    monkeypatch.setenv("FAKE_MODE", "silent")
    monkeypatch.setattr(consult, "MIN_TIMEOUT_S", 1)
    t0 = time.time()
    r = _call(env, timeout_s=1)
    assert r["code"] == "timeout" and time.time() - t0 < 15
    assert "a dialog may be waiting on testmac; tell the operator" in r["error"]
    assert "Do not retry" in r["error"]
    child = int((env["dir"] / "child.pid").read_text())
    for _ in range(40):
        try:
            os.kill(child, 0)
        except ProcessLookupError:
            break
        time.sleep(0.1)
    else:
        pytest.fail("the child of the timed-out agent is still running")
    assert _log(env)[-1]["result"] == "timeout_silent"
    assert len(_log(env)) == 1  # never retried


def test_its_own_print_timeout_is_a_timeout_not_an_answer(env, monkeypatch):
    monkeypatch.setenv("FAKE_MODE", "ptimeout")
    r = _call(env)
    assert r["code"] == "timeout" and "cut off" in r["error"] and "answer" not in r


def test_an_error_result_is_a_failure(env, monkeypatch):
    monkeypatch.setenv("FAKE_MODE", "failed")
    r = _call(env)
    assert r["code"] == "failed" and "quota exhausted" in r["error"]


def test_off_until_turned_on(env):
    env["cfg"].clear()
    r = _call(env)
    assert r["code"] == "off" and '"consult": {"antigravity": true}' in r["error"]
    assert not (env["dir"] / "agy.args").exists()


def test_write_mode_refused_unless_enabled_and_never_auto(env):
    r = _call(env, mode="write")
    assert r["code"] == "write_off" and not (env["dir"] / "agy.args").exists()
    env["cfg"]["consult"]["write"] = True
    assert "answer" in _call(env, mode="write")
    a = _args(env)
    assert a[a.index("--mode") + 1] == "accept-edits"
    assert "auto" not in a


def test_the_dangerous_flag_can_never_appear(env, monkeypatch):
    env["cfg"]["consult"]["write"] = True
    for task in ("--dangerously-skip-permissions", "-p x --mode auto", "plain"):
        for mode in ("read", "write"):
            assert "answer" in _call(env, task=task, mode=mode)
            a = _args(env)
            flags = a[:-1]  # the last argument is the task itself, the value of -p
            assert "--dangerously-skip-permissions" not in flags
            assert not a[-1].startswith("-")  # a task never reads as a flag
            assert a[a.index("--mode") + 1] in ("plan", "accept-edits")
    for prov in consult.PROVIDERS.values():  # no row carries it, in any mode
        for args in prov["args"].values():
            assert consult._unsafe_args(args) == ""
    for bad in (["--dangerously-skip-permissions"], ["--mode", "auto"], ["--mode=auto"]):
        row = dict(consult.PROVIDERS["antigravity"], args={"read": bad + ["-p", "{prompt}"]})
        monkeypatch.setitem(consult.PROVIDERS, "antigravity", row)
        (env["dir"] / "agy.args").unlink(missing_ok=True)
        r = _call(env)
        assert r["code"] == "unsafe" and not (env["dir"] / "agy.args").exists()


def test_no_api_key_reaches_it(env):
    env["cfg"]["consult"]["keys"] = {"antigravity": "GEMINI_API_KEY"}
    assert "answer" in _call(env)
    seen = (env["dir"] / "agy.env").read_text()
    assert "never-pass-this-key" not in seen and "GEMINI_API_KEY" not in seen
    assert _args(env)[0] == "--output-format"  # no secureShare wrapper


def test_a_long_task_is_refused_before_it_starts(env):
    r = _call(env, task="x" * (consult.ARG_PROMPT_MAX + 1))
    assert r["code"] == "too_long" and not (env["dir"] / "agy.args").exists()


def test_gemini_refusals_point_personal_accounts_to_antigravity(env):
    r = fleet._consult("gemini", "hi", caller=env["caller"])
    assert r["code"] == "off" and 'use provider "antigravity"' in r["error"]
