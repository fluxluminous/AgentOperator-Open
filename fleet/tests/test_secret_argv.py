"""No secret value may ever sit in a process command line (ps shows argv to every
user on the Mac; a tmux server started by `new-session` keeps that client argv
for its whole life). Every launcher and every curl that carries a token is run
here with a dummy secret and fake subprocess calls; the dummy must not appear in
any argv, only in env or stdin.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests -q
"""
import io
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402

DUMMY = "DUMMY-NOT-A-REAL-TOKEN-test-5b1e"
REAL_RUN = subprocess.run  # the fixture fakes subprocess; real-shell tests use this


class Rec:
    """Stand-in for subprocess.run/Popen that records every call."""

    def __init__(self, stdout=""):
        self.calls = []
        self.stdout = stdout

    def _argv(self, args):
        return [str(a) for a in args] if isinstance(args, (list, tuple)) else [str(args)]

    def run(self, args, **kw):
        self.calls.append({"argv": self._argv(args), "input": kw.get("input"),
                           "env": kw.get("env")})
        return subprocess.CompletedProcess(args, 0, stdout=self.stdout, stderr="")

    def popen(self, args, **kw):
        call = {"argv": self._argv(args), "input": "", "env": kw.get("env")}
        self.calls.append(call)

        class P:
            returncode = 0

            class stdin:
                @staticmethod
                def write(s):
                    call["input"] += s

                @staticmethod
                def close():
                    pass

            def poll(self):
                return 0
        return P()

    def assert_clean(self):
        assert self.calls, "nothing was launched"
        for c in self.calls:
            for a in c["argv"]:
                assert DUMMY not in a, f"secret in argv: {c['argv'][0]} ..."


@pytest.fixture()
def fl(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    (d / "accounts").mkdir(parents=True)
    tok = d / "accounts" / "default.token"
    tok.write_text(DUMMY + "\n")
    tok.chmod(0o600)
    for name, path in {"FLEET_DIR": d, "STATUS_LOG": d / "status.jsonl",
                       "INBOX_DIR": d / "inbox", "PERSONAS": d / "personas.json",
                       "POLICY": d / "policy.json", "NAG_MUTES": d / "nag-mutes.json",
                       "LINEAGE": d / "lineage.json", "OPERATOR": d / "operator.json",
                       "AUTH_TOKEN": tok, "MODELS_CACHE": d / "models-cache.json",
                       "NTFY_TOPIC": d / "ntfy-topic", "DISCORD": d / "discord.json"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_find_bin", lambda name: f"/opt/bin/{name}")
    monkeypatch.setattr(fleet.time, "sleep", lambda s: None)
    monkeypatch.delenv("CLAUDE_CODE_OAUTH_TOKEN", raising=False)
    # nothing else runs these conversations (the fork guards in revive, adopt, wake)
    monkeypatch.setattr(fleet, "_conversation_live", lambda sid: [])
    monkeypatch.setattr(fleet, "_session_owners", lambda: {})
    rec = Rec(stdout="%7")
    monkeypatch.setattr(subprocess, "run", rec.run)  # Popen stays real: REAL_RUN needs it
    fleet._rec = rec
    return fleet


def test_auth_prefix_names_file_not_value(fl):
    p = fl._auth_env_prefix()
    assert DUMMY not in p
    assert str(fl.AUTH_TOKEN) in p and p.endswith("exec ")


def test_auth_prefix_empty_without_token(fl):
    fl.AUTH_TOKEN.unlink()
    assert fl._auth_env_prefix() == ""


@pytest.mark.parametrize("shell", ["/bin/sh", "/bin/zsh", "/bin/bash"])
def test_prefix_delivers_token_to_child_env(fl, shell):
    """Real shells, as tmux's default-shell runs the launch string: the child
    gets the value in its environment while argv holds only the file path."""
    if not os.path.exists(shell):
        pytest.skip(f"{shell} missing")
    launch = fl._auth_env_prefix() + "/usr/bin/printenv CLAUDE_CODE_OAUTH_TOKEN"
    assert DUMMY not in launch
    env = {k: v for k, v in os.environ.items() if k != "CLAUDE_CODE_OAUTH_TOKEN"}
    r = REAL_RUN([shell, "-c", launch], capture_output=True, text=True, env=env)
    assert r.stdout.strip() == DUMMY


def test_prefix_tolerates_file_without_newline(fl):
    fl.AUTH_TOKEN.write_text(DUMMY)
    launch = fl._auth_env_prefix() + "/usr/bin/printenv CLAUDE_CODE_OAUTH_TOKEN"
    env = {k: v for k, v in os.environ.items() if k != "CLAUDE_CODE_OAUTH_TOKEN"}
    r = REAL_RUN(["/bin/sh", "-c", launch], capture_output=True, text=True, env=env)
    assert r.stdout.strip() == DUMMY


def test_create_persona_launch_is_clean(fl, monkeypatch, tmp_path):
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "sid-new")
    res = fl._create_persona("probe", str(tmp_path), "hello")
    assert res.get("created") == "probe", res
    fl._rec.assert_clean()
    launch = next(c["argv"][-1] for c in fl._rec.calls if "new-session" in c["argv"])
    assert "read -r CLAUDE_CODE_OAUTH_TOKEN" in launch


def test_revive_launch_is_clean(fl, monkeypatch, tmp_path, capsys):
    fl.PERSONAS.write_text(json.dumps({"sid-old": {"name": "p", "pane": "%1",
                                                   "cwd": str(tmp_path)}}))
    monkeypatch.setattr(fl, "_pane_alive", lambda pane: False)
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "sid-new")
    fl.cmd_revive([])
    assert "revived" in capsys.readouterr().out
    fl._rec.assert_clean()


def test_adopt_launch_is_clean(fl, monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(fl, "_load_sessions", lambda: {
        "sid-closed": {"last_event": "SessionEnd", "cwd": str(tmp_path)}})
    monkeypatch.setattr(fl, "_resolve", lambda ref: ref)
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "sid-new")
    fl.cmd_adopt(["sid-closed", "adoptee"])
    assert "adopted" in capsys.readouterr().out
    fl._rec.assert_clean()


def test_failover_launch_is_clean(fl, monkeypatch, tmp_path):
    fl.PERSONAS.write_text(json.dumps({"sid-a": {"name": "a", "pane": "%1",
                                                 "cwd": str(tmp_path)}}))
    monkeypatch.setattr(fl, "_resolve", lambda ref: "sid-a")
    monkeypatch.setattr(fl, "_load_sessions", lambda: {})
    res = fl._failover("a")
    assert res.get("created") == "a-codex", res
    fl._rec.assert_clean()


def test_remote_create_carries_no_secret(fl):
    """create on another Mac is `ssh host zsh -lc 'python3 fleet.py create ...'`;
    the target reads its own token file, nothing secret crosses the wire."""
    fl._rec.stdout = "{}"
    fl._remote({"ssh": "someone@somewhere"}, ["create", "p", "~/code/x", "hi"])
    fl._rec.assert_clean()


def test_headless_turns_pass_token_by_env_only(fl, monkeypatch, tmp_path):
    env = fl._headless_env()
    assert env["CLAUDE_CODE_OAUTH_TOKEN"] == DUMMY
    for argv in (fl._triage_argv("sonnet"),):
        assert all(DUMMY not in str(a) for a in argv)


def test_models_curl_header_on_stdin(fl):
    fl._rec.stdout = json.dumps({"data": []})
    fl._models_live(force=True)
    fl._rec.assert_clean()
    curl = next(c for c in fl._rec.calls if c["argv"][0] == "curl")
    assert "-K" in curl["argv"] and DUMMY in curl["input"]


def test_discord_token_on_stdin(fl):
    fl.DISCORD.write_text(json.dumps({"token": DUMMY}))
    fl._rec.stdout = "{}"
    fl._discord_api("POST", "/channels/1/messages", {"content": "x"})
    fl._rec.assert_clean()
    assert DUMMY in fl._rec.calls[0]["input"]


def test_ntfy_topic_on_stdin(fl, monkeypatch):
    monkeypatch.setattr(subprocess, "Popen", fl._rec.popen)
    fl.NTFY_TOPIC.write_text(DUMMY)
    fl._ntfy("t", "b", high=False)
    fl._rec.assert_clean()
    assert DUMMY in fl._rec.calls[0]["input"]


def test_curl_config_quotes(fl):
    cfg = fl._curl_config(url="https://x/y", headers=('A: "q" \\ z',))
    assert cfg == 'url = "https://x/y"\nheader = "A: \\"q\\" \\\\ z"\n'


def test_curl_config_really_parses(fl):
    """Real curl reads the stdin config: url and header both reach a local server."""
    if not shutil.which("curl"):
        pytest.skip("no curl")
    import http.server
    import threading
    seen = {}

    class H(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            seen["path"], seen["auth"] = self.path, self.headers.get("Authorization")
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, *a):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.handle_request, daemon=True).start()
    url = f"http://127.0.0.1:{srv.server_port}/secret-topic"
    cfg = fl._curl_config(url=url, headers=(f"Authorization: Bearer {DUMMY}",))
    r = REAL_RUN(["curl", "-s", "-m", "5", "-K", "-"], input=cfg,
                 capture_output=True, text=True)
    srv.server_close()
    assert r.returncode == 0, r.stderr
    assert seen == {"path": "/secret-topic", "auth": f"Bearer {DUMMY}"}


def test_token_cli_reads_stdin(fl, monkeypatch, capsys):
    fl.AUTH_TOKEN.unlink()
    monkeypatch.setattr(sys, "stdin", io.StringIO("  NEW-DUMMY-VALUE \n"))
    fl.cmd_token(["-"])
    assert fl.AUTH_TOKEN.read_text() == "NEW-DUMMY-VALUE\n"
    assert oct(fl.AUTH_TOKEN.stat().st_mode & 0o777) == "0o600"
    assert "NEW-DUMMY-VALUE" not in capsys.readouterr().out


def test_token_cli_warns_on_argv(fl, capsys):
    fl.cmd_token(["ANOTHER-DUMMY"])
    assert "warning" in capsys.readouterr().err


# ---- create from the app: folder trust, the permission choice, the screen on failure ----

def test_create_pre_trusts_the_folder_and_asks_by_default(fl, monkeypatch, tmp_path):
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "sid-new")
    fl.CLAUDE_JSON.write_text(json.dumps({"projects": {"/other": {"x": 1}}, "keep": True}))
    res = fl._create_persona("probe", str(tmp_path), "")
    assert res.get("created") == "probe", res
    cfg = json.loads(fl.CLAUDE_JSON.read_text())
    assert cfg["keep"] is True and cfg["projects"]["/other"] == {"x": 1}
    assert cfg["projects"][str(tmp_path)]["hasTrustDialogAccepted"] is True
    launch = next(c["argv"][-1] for c in fl._rec.calls if "new-session" in c["argv"])
    assert "--dangerously-skip-permissions" not in launch


def test_pre_trust_leaves_an_already_trusted_folder_alone(fl, tmp_path):
    fl._pre_trust(str(tmp_path))
    before = fl.CLAUDE_JSON.stat().st_mtime_ns
    fl._pre_trust(str(tmp_path))
    assert fl.CLAUDE_JSON.stat().st_mtime_ns == before


def test_create_skip_permissions_is_an_explicit_flag(fl, monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "sid-new")
    fl.cmd_create(["probe", str(tmp_path), "", "--model", "claude-x-1", "--skip-permissions"])
    out = json.loads(capsys.readouterr().out)
    assert out["created"] == "probe" and out["model"] == "claude-x-1"
    launch = next(c["argv"][-1] for c in fl._rec.calls if "new-session" in c["argv"])
    assert "--model claude-x-1" in launch and " --dangerously-skip-permissions" in launch
    fl._rec.assert_clean()
    # The choice is kept with the persona, so a revive starts it the same way.
    (entry,) = json.loads(fl.PERSONAS.read_text()).values()
    assert entry["skip_permissions"] is True
    again, _ = fl._claude_launch("probe", "/opt/bin/claude", resume="sid-new", entry=entry)
    assert "--dangerously-skip-permissions" in again
    plain, _ = fl._claude_launch("probe", "/opt/bin/claude", resume="sid-new", entry={"name": "probe"})
    assert "--dangerously-skip-permissions" not in plain


def test_create_failure_returns_the_screen_not_a_tmux_command(fl, monkeypatch, tmp_path):
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "")
    monkeypatch.setattr(fl, "_pane_tail", lambda target, lines=30: "Do you trust the files in this folder?\n> 1. Yes")
    res = fl._create_persona("probe", str(tmp_path), "")
    assert "created" not in res and "trust the files" in res["screen"]
    assert "tmux" not in json.dumps(res) and "inspect" not in res
    assert any("kill-session" in c["argv"] for c in fl._rec.calls)
    assert not json.loads(fl.PERSONAS.read_text() if fl.PERSONAS.exists() else "{}")


def test_pane_tail_keeps_the_last_lines(fl):
    fl._rec.stdout = "\n".join(f"line {i}" for i in range(50)) + "\n\n\n"
    tail = fl._pane_tail("so-x", lines=3)
    assert tail == "line 47\nline 48\nline 49"


def test_make_dir_only_inside_home(fl, monkeypatch, tmp_path):
    home = tmp_path / "home"
    (home / "code").mkdir(parents=True)
    monkeypatch.setattr(fl.Path, "home", classmethod(lambda cls: home))
    out = fl._make_dir(str(home / "code"), "My Project")
    assert out["path"] == str((home / "code" / "My Project").resolve()) and out["dirs"] == []
    assert "already exists" in fl._make_dir(str(home / "code"), "My Project")["error"]
    assert "error" in fl._make_dir(str(home / "code"), "../up")
    assert "error" in fl._make_dir(str(home / "code"), ".hidden")
    assert "inside your home" in fl._make_dir(str(tmp_path), "outside")["error"]
    assert not (tmp_path / "outside").exists()
