"""The fleet's own checker (`claude -p` in the fleet home) uses an LLM gateway when this Mac
routes the fleet home there, the way its agents' folders do (Dec 18, 2026: bluemac's checker ran on
the Mac's own sign-in and used its week while its agents used the gateway). Values here are fakes."""
import json
import subprocess

import fleet

GW = {"ANTHROPIC_BASE_URL": "http://gateway.example:1", "ANTHROPIC_AUTH_TOKEN": "fake-gw",
      "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY": "1"}


def _settings(tmp_path, env):
    p = tmp_path / "settings.local.json"
    p.write_text(json.dumps({"env": env, "permissions": {}}))
    return p


def test_gateway_file_routes_the_checker_and_drops_the_fleet_token(monkeypatch, tmp_path):
    monkeypatch.setattr(fleet, "_headless_env", lambda silent=False: {
        "FLEET_NO_LOG": "1", "CLAUDE_CODE_OAUTH_TOKEN": "fake-oauth", "PATH": "/bin"})
    env = fleet._internal_env(_settings(tmp_path, dict(GW, OTHER="x")))
    assert "CLAUDE_CODE_OAUTH_TOKEN" not in env
    for k in fleet.GATEWAY_KEYS:
        assert env[k] == GW[k]
    assert "OTHER" not in env and env["PATH"] == "/bin" and env["FLEET_NO_LOG"] == "1"


def test_no_file_or_half_a_route_leaves_the_env_as_before(monkeypatch, tmp_path):
    base = {"FLEET_NO_LOG": "1", "CLAUDE_CODE_OAUTH_TOKEN": "fake-oauth"}
    monkeypatch.setattr(fleet, "_headless_env", lambda silent=False: dict(base))
    assert fleet._internal_env(tmp_path / "missing.json") == base
    assert fleet._internal_env(_settings(tmp_path, {"ANTHROPIC_BASE_URL": "http://x:1"})) == base
    bad = tmp_path / "bad.json"
    bad.write_text("{not json")
    assert fleet._internal_env(bad) == base


def test_classifier_spawns_with_the_gateway_env(monkeypatch, tmp_path):
    tp = tmp_path / "t.jsonl"
    tp.write_text("")
    monkeypatch.setattr(fleet, "ATTN_CACHE", tmp_path / "attn-cache.json")
    monkeypatch.setattr(fleet, "FLEET_LOCAL_SETTINGS", _settings(tmp_path, GW))
    monkeypatch.setattr(fleet, "_transcript_tail", lambda p, n: [
        {"role": "user", "text": "fix it"}, {"role": "assistant", "text": "Fixed. Push to main?"}])
    monkeypatch.setattr(fleet, "_find_bin", lambda name: "/fake/claude")
    monkeypatch.setattr(fleet, "_headless_env", lambda silent=False: {"CLAUDE_CODE_OAUTH_TOKEN": "fake-oauth"})
    seen = {}

    def fake_run(argv, **kw):
        seen.update(argv=argv, env=kw.get("env"), cwd=kw.get("cwd"))
        return subprocess.CompletedProcess(argv, 0, stdout="BLOCKED: approve the push\n", stderr="")
    monkeypatch.setattr(subprocess, "run", fake_run)
    assert fleet._classify_idle("s1", {"last_event_ts": 5, "transcript_path": str(tp)}, [1])[0] == "blocked"
    assert seen["env"]["ANTHROPIC_BASE_URL"] == GW["ANTHROPIC_BASE_URL"]
    assert "CLAUDE_CODE_OAUTH_TOKEN" not in seen["env"]
    assert seen["argv"][:3] == ["/fake/claude", "--model", fleet.TRIAGE_MODEL]  # same model alias as before
    assert seen["cwd"] == str(fleet.FLEET_DIR)
