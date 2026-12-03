"""The persona launcher: which credential a launch uses, the Claude session name,
and what the persona's status says about the Claude app.

Rule under test: when this Mac's normal claude.ai login works in the launch
context, launch WITHOUT the long-lived token (the token cannot open Remote
Control, so the persona would be missing from the Claude apps); when it does not
work, or the check fails in any way, launch with the token as before and record
why. An override (auto | login | token) per persona or per Mac wins. The persona
name goes to Claude as --name. A fake tmux and a fake `claude auth status`; no
real pane, no real login, no real token.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests -q
"""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402

DUMMY = "DUMMY-NOT-A-REAL-TOKEN-launch-7c2a"
LOGGED_IN = {"loggedIn": True, "authMethod": "claude.ai", "subscriptionType": "max"}
LOGGED_OUT = {"loggedIn": False, "authMethod": "none"}


class World:
    """Fake subprocess.run: a tmux server (up or not) and `claude auth status`."""

    def __init__(self):
        self.calls = []
        self.tmux_up = True
        self.status = LOGGED_IN   # a dict, raw text, or an Exception to raise
        self.status_rc = 0

    def _status(self, argv):
        if isinstance(self.status, Exception):
            raise self.status
        text = self.status if isinstance(self.status, str) else json.dumps(self.status)
        return subprocess.CompletedProcess(argv, self.status_rc, stdout=text, stderr="")

    def run(self, argv, **kw):
        argv = [str(a) for a in argv]
        self.calls.append({"argv": argv, "env": kw.get("env")})
        if "list-sessions" in argv:
            return subprocess.CompletedProcess(argv, 0 if self.tmux_up else 1, "", "")
        if "run-shell" in argv or argv[1:3] == ["auth", "status"]:
            return self._status(argv)
        return subprocess.CompletedProcess(argv, 0, stdout="%7", stderr="")

    def probes(self):
        return [c for c in self.calls
                if "run-shell" in c["argv"] or c["argv"][1:3] == ["auth", "status"]]

    def launch(self):
        return next(c["argv"][-1] for c in self.calls if "new-session" in c["argv"])


@pytest.fixture()
def fl(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    (d / "accounts").mkdir(parents=True)
    tok = d / "accounts" / "default.token"
    tok.write_text(DUMMY + "\n")
    tok.chmod(0o600)
    for name, path in {"FLEET_DIR": d, "STATUS_LOG": d / "status.jsonl",
                       "INBOX_DIR": d / "inbox", "PERSONAS": d / "personas.json",
                       "POLICY": d / "policy.json", "LINEAGE": d / "lineage.json",
                       "OPERATOR": d / "operator.json", "AUTH_TOKEN": tok,
                       "AUTH_PROBE_CACHE": d / "auth-probe.json",
                       "FLEET_CONFIG": d / "config.json"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_find_bin", lambda name: f"/opt/bin/{name}")
    monkeypatch.setattr(fleet, "_session_jsonl", lambda sid: None)
    monkeypatch.setattr(fleet.time, "sleep", lambda s: None)
    monkeypatch.setattr(fleet, "_wait_session_start", lambda *a, **k: "sid-new")
    monkeypatch.delenv("CLAUDE_CODE_OAUTH_TOKEN", raising=False)
    # nothing else runs these conversations (the fork guards in revive, adopt, wake)
    monkeypatch.setattr(fleet, "_conversation_live", lambda sid: [])
    monkeypatch.setattr(fleet, "_session_owners", lambda: {})
    w = World()
    monkeypatch.setattr(subprocess, "run", w.run)
    fleet._w = w
    return fleet


def has_token(launch: str) -> bool:
    return "read -r CLAUDE_CODE_OAUTH_TOKEN" in launch


# ------------------------------------------------------------ the decision

def test_login_usable_launches_without_the_token(fl, tmp_path):
    res = fl._create_persona("Probe", str(tmp_path))
    launch = fl._w.launch()
    assert not has_token(launch) and str(fl.AUTH_TOKEN) not in launch
    assert launch.startswith("env -u CLAUDE_CODE_OAUTH_TOKEN /opt/bin/claude")
    assert res["auth"] == "login" and res["remote_control"] is True
    assert "remote_control_note" not in res
    # the fleet standard blocks land in the persona's own folder, once each
    text = (tmp_path / "CLAUDE.md").read_text()
    assert text.count("## Session handoff (fleet standard)") == 1
    assert text.count("## Open loops (fleet standard)") == 1


def test_new_persona_in_a_folder_with_a_pending_handoff_gets_one_kick(fl, tmp_path, monkeypatch):
    import time as _t
    (tmp_path / "HANDOFF.md").write_text("# Handoff\nStatus: PENDING\nStart: NOW\n"
                                         f"Written: {_t.strftime('%Y-%m-%d')}\n")
    monkeypatch.setattr(fl, "HANDOFF_KICKS", fl.FLEET_DIR / "handoff-kicks.json")
    monkeypatch.setattr(fl, "MESSAGES_LOG", fl.FLEET_DIR / "messages.jsonl")
    woke = []
    monkeypatch.setattr(fl, "_spawn_autowake", lambda sid, watch=False: woke.append(sid))
    monkeypatch.setattr(fl, "_ensure_autowake_watch", lambda sid: True)
    fl._create_persona("Probe", str(tmp_path))
    rows = (fl.INBOX_DIR / "sid-new.jsonl").read_text().splitlines()
    assert len(rows) == 1 and json.loads(rows[0])["driven"] == "handoff" and woke == ["sid-new"]


def test_login_unusable_launches_with_the_token_and_says_why(fl, tmp_path):
    fl._w.status, fl._w.status_rc = LOGGED_OUT, 1
    res = fl._create_persona("Probe", str(tmp_path))
    assert has_token(fl._w.launch())
    assert res["auth"] == "token" and res["remote_control"] is False
    assert "one-time login" in res["remote_control_note"]
    entry = json.loads(fl.PERSONAS.read_text())["sid-new"]
    assert entry["launch"]["auth"] == "token"
    assert "one-time login" in entry["launch"]["reason"]


@pytest.mark.parametrize("status", [
    "", "not json at all", "%7", subprocess.TimeoutExpired("claude", 20),
    OSError("boom"), {"loggedIn": True, "authMethod": "oauth_token"},
    {"loggedIn": True, "authMethod": "api_key"},
    {"loggedIn": True, "authMethod": "claude.ai", "loginExpiresAt": "2020-01-01T00:00:00Z"},
])
def test_any_probe_failure_keeps_the_token(fl, tmp_path, status):
    fl._w.status = status
    res = fl._create_persona("Probe", str(tmp_path))
    assert has_token(fl._w.launch())
    assert res["auth"] == "token" and res["remote_control"] is False


def test_a_token_in_the_keychain_is_read_by_the_panes_shell_never_written_in_the_line(fl, tmp_path, monkeypatch):
    # The app's Add a Mac sign-in keeps the token in that Mac's login keychain, no file.
    fl.AUTH_TOKEN.unlink()
    monkeypatch.setattr(fl, "_keychain_token", lambda: DUMMY)
    fl._w.status, fl._w.status_rc = LOGGED_OUT, 1
    res = fl._create_persona("Probe", str(tmp_path))
    launch = fl._w.launch()
    assert res["auth"] == "token" and DUMMY not in launch
    assert launch.startswith("CLAUDE_CODE_OAUTH_TOKEN=$(/usr/bin/security find-generic-password -s "
                             "agentoperator-claude-token -a fleet -w 2>/dev/null) && export CLAUDE_CODE_OAUTH_TOKEN; exec ")


def test_tmux_wraps_a_failed_exit_and_the_answer_is_still_read(fl):
    """`tmux run-shell` appends "'cmd' returned 1" after the output."""
    fl._w.status = json.dumps(LOGGED_OUT) + "\n'env -u X claude auth status' returned 1\n"
    p = fl._login_probe(force=True)
    assert p["usable"] is False and "no Claude login" in p["why"]


def test_no_login_and_no_token_launches_plainly_as_before(fl, tmp_path):
    fl.AUTH_TOKEN.unlink()
    fl._w.status = LOGGED_OUT
    res = fl._create_persona("Probe", str(tmp_path))
    assert fl._w.launch().startswith("/opt/bin/claude")
    assert res["auth"] == "none" and res["remote_control"] is False
    assert "one-time login" in res["remote_control_note"]


# ------------------------------------------------------- where the probe runs

def test_probe_runs_inside_the_tmux_server_when_one_is_up(fl):
    p = fl._login_probe(force=True)
    assert p["usable"] and p["via"] == "tmux"
    probe = fl._w.probes()[0]["argv"]
    assert "run-shell" in probe
    assert "env -u CLAUDE_CODE_OAUTH_TOKEN /opt/bin/claude auth status --json" in probe[-1]


def test_probe_runs_here_without_a_server_and_never_sees_the_token(fl, monkeypatch):
    fl._w.tmux_up = False
    monkeypatch.setenv("CLAUDE_CODE_OAUTH_TOKEN", DUMMY)
    p = fl._login_probe(force=True)
    assert p["usable"] and p["via"] == "process"
    call = fl._w.probes()[0]
    assert call["argv"] == ["/opt/bin/claude", "auth", "status", "--json"]
    assert "CLAUDE_CODE_OAUTH_TOKEN" not in call["env"]


def test_probe_result_is_cached_briefly(fl, monkeypatch):
    fl._login_probe()
    fl._login_probe()
    assert len(fl._w.probes()) == 1
    real = fleet.time.time()
    monkeypatch.setattr(fleet.time, "time", lambda: real + fl.AUTH_PROBE_TTL + 5)
    fl._login_probe()
    assert len(fl._w.probes()) == 2


def test_cache_is_per_context(fl):
    fl._login_probe()                # through tmux: usable
    fl._w.tmux_up = False
    fl._w.status = LOGGED_OUT
    assert fl._login_probe()["usable"] is False   # no server: its own answer


# --------------------------------------------------------------- overrides

def test_override_token_per_persona_skips_the_probe(fl, tmp_path):
    res = fl._create_persona("Probe", str(tmp_path), auth="token")
    assert has_token(fl._w.launch())
    assert res["auth"] == "token" and "auth: token" in res["remote_control_note"]
    assert fl._w.probes() == []
    assert json.loads(fl.PERSONAS.read_text())["sid-new"]["auth"] == "token"


def test_override_login_never_uses_the_token(fl, tmp_path):
    fl._w.status = LOGGED_OUT
    res = fl._create_persona("Probe", str(tmp_path), auth="login")
    assert not has_token(fl._w.launch())
    assert res["auth"] == "login" and res["remote_control"] is False
    assert "one-time login" in res["remote_control_note"]


def test_override_per_mac_and_per_persona_in_config(fl):
    fl.FLEET_CONFIG.write_text(json.dumps(
        {"launch_auth": {"default": "token", "personas": {"TrailBot": "login"}}}))
    assert fl._auth_mode("Other") == "token"
    assert fl._auth_mode("TrailBot") == "login"
    assert fl._auth_mode("TrailBot", {"auth": "auto"}) == "auto"   # registry wins
    fl.FLEET_CONFIG.write_text(json.dumps({"launch_auth": "login"}))
    assert fl._auth_mode("Other") == "login"
    fl.FLEET_CONFIG.write_text(json.dumps({"launch_auth": "nonsense"}))
    assert fl._auth_mode("Other") == "auto"
    fl.FLEET_CONFIG.unlink()
    assert fl._auth_mode("Other") == "auto"


def test_unknown_auth_is_refused_before_anything_starts(fl, tmp_path):
    res = fl._create_persona("Probe", str(tmp_path), auth="keychain")
    assert "error" in res
    assert not any("new-session" in c["argv"] for c in fl._w.calls)


def test_auth_command_sets_overrides(fl, tmp_path, capsys):
    fl.PERSONAS.write_text(json.dumps({"sid-a": {"name": "TrailBot", "pane": "%1"}}))
    fl.cmd_auth(["TrailBot", "token"])
    assert json.loads(fl.PERSONAS.read_text())["sid-a"]["auth"] == "token"
    fl.cmd_auth(["--mac", "login"])
    assert json.loads(fl.FLEET_CONFIG.read_text())["launch_auth"]["default"] == "login"
    capsys.readouterr()
    fl.cmd_auth([])
    out = json.loads(capsys.readouterr().out)
    assert out["login_usable"] is True and out["token_file"] is True
    assert out["personas"][0]["mode"] == "token"
    assert DUMMY not in json.dumps(out)


# ------------------------------------------------------------------ the name

def test_persona_name_is_the_claude_session_name(fl, tmp_path):
    fl._create_persona("AtlasBot", str(tmp_path), model="fable")
    launch = fl._w.launch()
    assert " --name AtlasBot" in launch
    assert " --model fable" in launch
    assert f" --settings {fl.FLEET_DIR / 'rc-on.json'}" in launch   # Remote Control armed as before


def test_name_flag_with_the_token_too(fl, tmp_path):
    fl._w.status = LOGGED_OUT
    fl._create_persona("AtlasBot", str(tmp_path))
    launch = fl._w.launch()
    assert has_token(launch) and launch.endswith(
        f"exec /opt/bin/claude --name AtlasBot --settings {fl.FLEET_DIR / 'rc-on.json'}")


def test_a_title_is_the_shown_name_and_the_key_stays(fl, tmp_path):
    # the operator is shown as OPERATOR; its persona key stays "operator" for every lookup
    fl._create_persona("operator", str(tmp_path), title="OPERATOR")
    assert " --name OPERATOR" in fl._w.launch()
    entry = next(iter(fl._personas().values()))
    assert entry["name"] == "operator" and entry["title"] == "OPERATOR"
    launch, _ = fl._claude_launch("system-agent", "/opt/bin/claude", entry={"title": "OPERATOR SUPPORT"})
    assert " --name 'OPERATOR SUPPORT'" in launch


def test_a_hidden_agent_never_gets_remote_control_and_others_are_unchanged(fl):
    """A hidden persona (the operator's support agent) launches without the Remote Control
    settings file, on create and on a revive; an ordinary persona's line is exactly as before."""
    rc = f" --settings {fl.FLEET_DIR / 'rc-on.json'}"
    plain, rec = fl._claude_launch("atlasbot", "/opt/bin/claude", entry={"title": "AtlasBot"})
    assert plain.endswith(f"/opt/bin/claude --name AtlasBot{rc}")
    hidden, rec = fl._claude_launch("system-agent", "/opt/bin/claude",
                                    entry={"title": "OPERATOR SUPPORT", "hidden": True})
    assert rc not in hidden and "--settings" not in hidden
    assert hidden.endswith("/opt/bin/claude --name 'OPERATOR SUPPORT'")
    assert rec["remote_control"] is False and "Hidden" in rec["reason"]
    revive, _ = fl._claude_launch("system-agent", "/opt/bin/claude", resume="s1",
                                  entry={"title": "OPERATOR SUPPORT", "hidden": True})
    assert "--resume s1" in revive and rc not in revive


def test_a_revive_drops_a_retired_name_but_keeps_one_the_owner_chose(fl, tmp_path, monkeypatch):
    """A system agent made as OP TECH carries that Claude name; a resume normally keeps a
    chosen name, but a retired fleet name gives way to the registry's new title."""
    jsonl = tmp_path / "s.jsonl"
    monkeypatch.setattr(fleet, "_session_jsonl", lambda sid: str(jsonl))
    entry = {"title": fleet.SYSTEM_AGENT_NAME, "hidden": True}
    jsonl.write_text('{"type":"custom-title","customTitle":"OP TECH","sessionId":"s1"}\n')
    launch, _ = fl._claude_launch("system-agent", "/opt/bin/claude", resume="s1", entry=entry)
    assert " --name 'OPERATOR SUPPORT'" in launch
    jsonl.write_text('{"type":"custom-title","customTitle":"Fixer","sessionId":"s1"}\n')
    launch, _ = fl._claude_launch("system-agent", "/opt/bin/claude", resume="s1", entry=entry)
    assert "--name" not in launch  # the owner's own /rename survives a revive


def test_odd_names_are_quoted(fl):
    launch, _ = fl._claude_launch("Agent Operator", "/opt/bin/claude")
    assert " --name 'Agent Operator'" in launch


def test_codex_launch_is_untouched(fl, tmp_path):
    fl._create_persona("Twin", str(tmp_path), harness="codex")
    assert fl._w.launch() == "/opt/bin/codex"
    assert fl._w.probes() == []
    assert "launch" not in json.loads(fl.PERSONAS.read_text())["codex-Twin"]


def _revive(fl, tmp_path, capsys, entry=None):
    fl.PERSONAS.write_text(json.dumps(
        {"sid-old": {"name": "TrailBot", "pane": "%1", "cwd": str(tmp_path), **(entry or {})}}))
    fl.cmd_revive([])
    return json.loads(capsys.readouterr().out)[0]


def test_revive_names_a_session_that_has_no_chosen_name(fl, monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(fl, "_pane_alive", lambda pane: False)
    row = _revive(fl, tmp_path, capsys)
    launch = fl._w.launch()
    assert launch.startswith("env -u CLAUDE_CODE_OAUTH_TOKEN /opt/bin/claude --resume sid-old")
    assert " --name TrailBot" in launch and " --settings " in launch
    assert row["status"] == "revived" and row["auth"] == "login" and row["remote_control"]
    entry = json.loads(fl.PERSONAS.read_text())["sid-new"]
    assert entry["launch"]["auth"] == "login" and entry["name"] == "TrailBot"


def test_revive_keeps_a_name_owner_chose(fl, monkeypatch, tmp_path, capsys):
    """/rename (or an earlier --name) leaves a custom-title record; a resume keeps
    that name by itself, so the registry name must not overwrite it."""
    t = tmp_path / "sid-old.jsonl"
    t.write_text('{"type":"user","message":{"content":"custom-title in a message"}}\n'
                 '{"type":"custom-title","customTitle":"TRAIL CLUB","sessionId":"sid-old"}\n')
    monkeypatch.setattr(fl, "_session_jsonl", lambda sid: t)
    monkeypatch.setattr(fl, "_pane_alive", lambda pane: False)
    _revive(fl, tmp_path, capsys)
    assert "--name" not in fl._w.launch()
    t.write_text('{"type":"user","message":{"content":"custom-title in a message"}}\n')
    fl._w.calls.clear()
    fl.PERSONAS.unlink()
    _revive(fl, tmp_path, capsys)
    assert " --name TrailBot" in fl._w.launch()


def test_revive_falls_back_to_the_token_and_respects_the_override(fl, monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(fl, "_pane_alive", lambda pane: False)
    fl._w.status = LOGGED_OUT
    row = _revive(fl, tmp_path, capsys)
    assert has_token(fl._w.launch())
    assert row["auth"] == "token" and "one-time login" in row["remote_control_note"]
    fl._w.calls.clear()
    fl.PERSONAS.unlink()
    fl._w.status = LOGGED_IN
    fl.AUTH_PROBE_CACHE.unlink()
    row = _revive(fl, tmp_path, capsys, {"auth": "token"})
    assert has_token(fl._w.launch()) and row["auth"] == "token"
    assert json.loads(fl.PERSONAS.read_text())["sid-new"]["auth"] == "token"   # override survives


def test_adopt_uses_the_same_launcher(fl, monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(fl, "_load_sessions", lambda: {
        "sid-closed": {"last_event": "SessionEnd", "cwd": str(tmp_path)}})
    monkeypatch.setattr(fl, "_resolve", lambda ref: ref)
    fl.cmd_adopt(["sid-closed", "Adoptee"])
    out = json.loads(capsys.readouterr().out)
    launch = fl._w.launch()
    assert "--resume sid-closed" in launch and " --name Adoptee" in launch
    assert not has_token(launch) and out["auth"] == "login"


# ------------------------------------------------------------------ dry run

def test_launch_line_is_a_dry_run(fl, tmp_path, capsys):
    fl.cmd_launch_line(["Throwaway", str(tmp_path), "--model", "haiku"])
    out = json.loads(capsys.readouterr().out)
    assert out["dry_run"] is True and out["auth"] == "login" and out["remote_control"]
    assert out["tmux"][1:5] == ["new-session", "-d", "-s", "so-Throwaway"]
    assert out["tmux"][-1] == out["launch"] and " --name Throwaway" in out["launch"]
    assert not any("new-session" in c["argv"] for c in fl._w.calls)   # nothing started
    assert not fl.PERSONAS.exists()


def test_launch_line_never_holds_the_secret(fl, tmp_path, capsys):
    fl.cmd_launch_line(["Throwaway", str(tmp_path), "--auth", "token"])
    text = capsys.readouterr().out
    assert DUMMY not in text and str(fl.AUTH_TOKEN) in text
    assert all(DUMMY not in a for c in fl._w.calls for a in c["argv"])


@pytest.mark.parametrize("shell", ["/bin/sh", "/bin/zsh", "/bin/bash"])
def test_login_launch_drops_an_inherited_token(fl, shell):
    """Real shells: a token variable inherited from the tmux server or the caller
    must not reach a login launch, or it would outrank the login again."""
    if not os.path.exists(shell):
        pytest.skip(f"{shell} missing")
    launch, rec = fl._claude_launch("P", "/usr/bin/printenv")
    assert rec["auth"] == "login"
    line = launch.split(" --name ")[0] + " CLAUDE_CODE_OAUTH_TOKEN"
    r = subprocess.Popen([shell, "-c", line], stdout=subprocess.PIPE, text=True,
                         env={**os.environ, "CLAUDE_CODE_OAUTH_TOKEN": DUMMY})
    assert r.communicate()[0].strip() == "" and r.returncode == 1


# ------------------------------------------------------------------- status

def _sessions_dir(monkeypatch, tmp_path, rows):
    home = tmp_path / "home"
    d = home / ".claude" / "sessions"
    d.mkdir(parents=True)
    for i, row in enumerate(rows):
        (d / f"{os.getpid()}{i}.json").write_text(json.dumps({"pid": os.getpid(), **row}))
    monkeypatch.setattr(fleet.Path, "home", staticmethod(lambda: home))


def test_status_registered_session_shows_its_claude_name(fl, monkeypatch, tmp_path):
    _sessions_dir(monkeypatch, tmp_path, [
        {"sessionId": "sid-a", "name": "TrailBot", "bridgeSessionId": "b1",
         "tmux": "so-TrailBot:@1.%1"}])
    st = fl._persona_claude_status({"pane": "%1", "launch": {"auth": "login"}},
                                   "sid-a", fl._live_claude_sessions())
    assert st == {"auth": "login", "claude_name": "TrailBot", "remote_control": True}


def test_status_token_launch_gives_the_plain_reason(fl, monkeypatch, tmp_path):
    _sessions_dir(monkeypatch, tmp_path, [
        {"sessionId": "sid-a", "name": "trail-3c", "tmux": "so-TrailBot:@1.%1"}])
    reason = fl._launch_auth("TrailBot", mode="token")["reason"]
    st = fl._persona_claude_status({"pane": "%1", "launch": {"auth": "token", "reason": reason}},
                                   "sid-a", fl._live_claude_sessions())
    assert st["remote_control"] is False and st["auth"] == "token"
    assert st["remote_control_note"].startswith("Not in the Claude app")


def test_status_follows_a_later_login_in_the_pane(fl, monkeypatch, tmp_path):
    """Launched on the token, then the owner ran /login and /remote-control: the live
    registration wins over the launch record."""
    _sessions_dir(monkeypatch, tmp_path, [
        {"sessionId": "sid-a", "name": "TRAIL CLUB", "bridgeSessionId": "b1"}])
    st = fl._persona_claude_status(
        {"pane": "%9", "launch": {"auth": "token", "reason": "Not in the Claude app: x"}},
        "sid-a", fl._live_claude_sessions())
    assert st["remote_control"] is True and "remote_control_note" not in st


def test_status_duplicate_process_pane_match_wins(fl, monkeypatch, tmp_path):
    """Two processes on one conversation (HomeBot, resumed twice): the fleet
    pane's own record decides, not the other copy's registration."""
    _sessions_dir(monkeypatch, tmp_path, [
        {"sessionId": "sid-a", "name": "HomeBot", "bridgeSessionId": "b1"},
        {"sessionId": "sid-a", "name": "HomeBot", "tmux": "so-homebot:@0.%0"}])
    st = fl._persona_claude_status({"pane": "%0"}, "sid-a", fl._live_claude_sessions())
    assert st["remote_control"] is False and "Remote Control is not connected" in st["remote_control_note"]


def test_status_ignores_dead_processes_and_unknown_sessions(fl, monkeypatch, tmp_path):
    home = tmp_path / "home"
    d = home / ".claude" / "sessions"
    d.mkdir(parents=True)
    (d / "1.json").write_text(json.dumps({"pid": 2 ** 22 + 12345, "sessionId": "sid-a",
                                          "bridgeSessionId": "b"}))
    (d / "2.json").write_text("not json")
    monkeypatch.setattr(fleet.Path, "home", staticmethod(lambda: home))
    assert fl._live_claude_sessions() == {}
    assert fl._persona_claude_status({"pane": "%1"}, "sid-a", {}) == {}


def test_revive_does_not_mistake_another_personas_reused_pane_id(fl, monkeypatch, tmp_path, capsys):
    """After a reboot tmux numbers panes from %0 again. Revive can bring ATLAS-WORKMAC back
    in a new so-ATLAS-WORKMAC whose pane is %0; it must not then see TrailBot's registered %0
    alive and leave TrailBot down. A pane in another persona's so- session is
    not TrailBot's; a pane in its own (or a hand-made) session still is."""
    monkeypatch.setattr(fl, "_pane_alive", lambda pane: pane == "%0")
    holder = {"session": "so-ATLAS-WORKMAC"}
    real = fl._w.run

    def run(argv, **kw):
        argv = [str(a) for a in argv]
        if "list-panes" in argv and "-a" in argv:
            fl._w.calls.append({"argv": argv, "env": kw.get("env")})
            return subprocess.CompletedProcess(argv, 0, stdout=f"%0\t{holder['session']}\n", stderr="")
        return real(argv, **kw)
    monkeypatch.setattr(subprocess, "run", run)
    other = {"sid-b": {"name": "ATLAS-WORKMAC", "pane": "%0", "cwd": str(tmp_path)}}
    fl.PERSONAS.write_text(json.dumps(
        {"sid-old": {"name": "TrailBot", "pane": "%0", "cwd": str(tmp_path)}, **other}))
    fl.cmd_revive([])
    rows = {r["persona"]: r for r in json.loads(capsys.readouterr().out)}
    assert rows["TrailBot"]["status"] == "revived" and rows["ATLAS-WORKMAC"]["status"] == "alive"
    assert "so-TrailBot" in next(c["argv"] for c in fl._w.calls if "new-session" in c["argv"])

    for session in ("so-TrailBot", "0", "so-SomeoneGone"):  # its own, hand-made, not a persona
        holder["session"] = session
        fl._w.calls.clear()
        fl.PERSONAS.write_text(json.dumps(
            {"sid-old": {"name": "TrailBot", "pane": "%0", "cwd": str(tmp_path)}, **other}))
        fl.cmd_revive([])
        rows = {r["persona"]: r for r in json.loads(capsys.readouterr().out)}
        assert rows["TrailBot"]["status"] == "alive", session
        assert not any("new-session" in c["argv"] and "so-TrailBot" in c["argv"] for c in fl._w.calls)
