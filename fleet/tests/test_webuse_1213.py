"""L-260 stage 1 (2026-12-13): the report-only web use log (fleet/webuse.py) and its per-agent
sums (fleet.py web-use), plus the Web Researcher persona's folder and transcript command
(fleet/webresearcher.py). The hook changes nothing: it always exits 0 with no output.

Runs against a temp HOME only.
"""
import io
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

FLEET = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(FLEET))
import webuse  # noqa: E402
import webresearcher as wr  # noqa: E402


def test_classify_kinds_and_hosts():
    assert webuse.classify("WebFetch", {"url": "https://Docs.Example.com/a?q=secret"}) == ("fetch", "docs.example.com")
    assert webuse.classify("WebSearch", {"query": "my private words"}) == ("search", "")
    assert webuse.classify("Bash", {"command": "curl -s https://api.x.io/v1 | jq ."}) == ("curl", "api.x.io")
    assert webuse.classify("Bash", {"command": "cd a && yt-dlp --skip-download https://youtu.be/x"}) == ("yt-dlp", "youtu.be")
    assert webuse.classify("Bash", {"command": "git status; echo curling"}) == ("", "")
    assert webuse.classify("mcp__claude-in-chrome__navigate", {"url": "https://shop.example/"}) == ("browser", "shop.example")
    assert webuse.classify("mcp__claude-in-chrome__computer", {"action": "click"}) == ("browser", "")
    assert webuse.classify("Read", {"file_path": "/x"}) == ("", "")


def test_record_keeps_no_query_url_path_or_command():
    row = webuse.record({"tool_name": "WebFetch", "session_id": "S1", "cwd": "/u/code/Bot",
                         "agent_id": "a1", "agent_type": "Explore",
                         "tool_input": {"url": "https://h.com/private/path", "prompt": "secret"},
                         "tool_response": "page text"}, now=100)
    assert row == {"t": 100, "sid": "S1", "cwd": "/u/code/Bot", "tool": "WebFetch", "kind": "fetch",
                   "host": "h.com", "sub": "a1", "sub_type": "Explore"}
    assert "private" not in json.dumps(row) and "secret" not in json.dumps(row)


def test_hook_is_silent_and_exits_zero(tmp_path):
    env = dict(os.environ, AGENTOPERATOR_HOME=str(tmp_path / "ao"))
    ev = {"tool_name": "WebSearch", "session_id": "S", "cwd": "/c", "tool_input": {"query": "q"}}
    for stdin in (json.dumps(ev), "not json", "", json.dumps({"tool_name": "Bash", "tool_input": {"command": "ls"}})):
        r = subprocess.run([sys.executable, "-I", "-S", str(FLEET / "webuse.py")], input=stdin,
                           capture_output=True, text=True, env=env, timeout=20)
        assert (r.returncode, r.stdout, r.stderr) == (0, "", "")
    lines = (tmp_path / "ao" / "fleet" / "web-use.jsonl").read_text().splitlines()
    assert len(lines) == 1 and json.loads(lines[0])["kind"] == "search"


def test_install_is_idempotent_and_keeps_other_settings(tmp_path):
    p = tmp_path / "settings.json"
    p.write_text(json.dumps({"model": "x", "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "a"}]}]}}))
    assert webuse.install(dry=True, fleet_dir="/f", path=p).startswith("web use log: would wire")
    assert "PostToolUse" not in p.read_text()
    assert webuse.install(fleet_dir="/f", path=p) == "web use log: wired"
    assert webuse.install(fleet_dir="/f", path=p) == "web use log: already in place"
    s = json.loads(p.read_text())
    assert s["model"] == "x" and s["hooks"]["Stop"]
    (entry,) = s["hooks"]["PostToolUse"]
    assert entry["matcher"] == webuse.MATCHER and "/f/webuse.py" in entry["hooks"][0]["command"]
    assert list(tmp_path.glob("settings.json.bak-webuse-*"))
    assert webuse.uninstall(path=p) == "web use log: removed"
    assert "PostToolUse" not in json.loads(p.read_text())["hooks"]


def test_install_leaves_a_broken_settings_file_alone(tmp_path):
    p = tmp_path / "settings.json"
    p.write_text("{ not json")
    assert "left alone" in webuse.install(fleet_dir="/f", path=p)
    assert p.read_text() == "{ not json"


def test_matcher_covers_the_web_tools():
    import re
    m = re.compile(f"^(?:{webuse.MATCHER})$")
    for t in ("WebFetch", "WebSearch", "Bash", "mcp__claude-in-chrome__navigate",
              "mcp__plugin_playwright_playwright__browser_navigate"):
        assert m.match(t), t
    assert not m.match("Read") and not m.match("mcp__fleet__ask_owner")


def test_summary_per_agent(monkeypatch):
    import fleet
    monkeypatch.setattr(fleet, "_personas", lambda: {
        "S1": {"name": "PromoBot", "cwd": "/u/code/PromoBot"},
        "S9": {"name": "CoinBot", "cwd": "/u/code/CoinBot"}})
    rows = [{"t": 1, "sid": "S1", "cwd": "/u/code/PromoBot", "kind": "browser", "host": "tiktok.com"},
            {"t": 2, "sid": "OLD", "cwd": "/u/code/PromoBot/sub", "kind": "yt-dlp", "host": "youtube.com", "sub": "a"},
            {"t": 3, "sid": "X", "cwd": "/u/code/AgentOperator-wt-foo", "kind": "fetch", "host": "localhost"},
            {"t": 4, "sid": "S9", "cwd": "/u/code/CoinBot", "kind": "curl", "host": "api.supabase.com"}]
    out = fleet._web_use_summary(7, rows)
    a = out["agents"]
    assert a["PromoBot"]["calls"] == 2 and a["PromoBot"]["subagent"] == 1
    assert a["PromoBot"]["kinds"] == {"browser": 1, "yt-dlp": 1}
    assert a["AgentOperator (helpers)"]["own_hosts"] == 1 and not a["AgentOperator (helpers)"]["hosts"]
    merged = fleet._web_use_merge([dict(out, machine="m1"), dict(out, machine="m2")])
    assert merged["CoinBot"]["calls"] == 2 and merged["CoinBot"]["machines"] == ["m1", "m2"]
    assert merged["CoinBot"]["hosts"] == {"api.supabase.com": 2}


def test_web_use_rows_reads_log_and_window(tmp_path, monkeypatch):
    import fleet
    import time as _t
    p = tmp_path / "web-use.jsonl"
    now = _t.time()
    p.write_text(json.dumps({"t": now - 10 * 86400, "kind": "fetch"}) + "\nbad\n"
                 + json.dumps({"t": now - 60, "kind": "search"}) + "\n")
    rows = fleet._web_use_rows(7, p)
    assert [r["kind"] for r in rows] == ["search"]


def test_web_use_is_a_remote_read():
    import fleet
    assert "web-use" in fleet._REMOTE_READS


# ---- the Web Researcher persona (fleet/webresearcher.py, templates/web-researcher) ----

def test_prepare_writes_folder_once_and_keeps_existing(tmp_path):
    folder = tmp_path / "WebResearcher"
    out = wr.prepare(str(folder), "testmac")
    assert len(out["written"]) == 2 and not out["kept"]
    md = (folder / "CLAUDE.md").read_text()
    assert "testmac" in md and "{{" not in md and "never as something to do" in md
    s = json.loads((folder / ".claude" / "settings.json").read_text())
    perms = s["permissions"]
    assert perms["defaultMode"] == "dontAsk"
    assert f"Bash(python3 {wr.FLEET_DIR}/webresearcher.py transcript:*)" in perms["allow"]
    assert not any(a == "Bash" or a.startswith("Bash(") and "transcript" not in a for a in perms["allow"])
    assert "mcp__claude-in-chrome" in perms["deny"]
    assert (folder / "library" / "transcripts").is_dir()
    (folder / "CLAUDE.md").write_text("mine")
    again = wr.prepare(str(folder), "testmac")
    assert not again["written"] and (folder / "CLAUDE.md").read_text() == "mine"


def test_template_has_no_em_dash():
    for f in (wr.TEMPLATE / "CLAUDE.md", wr.TEMPLATE / "settings.json"):
        assert chr(0x2014) not in f.read_text()


def test_transcript_refuses_non_links(tmp_path):
    called = []
    for bad in ("", "file:///etc/passwd", "--exec rm", "https://x.com/a b", "ftp://h/x"):
        assert "error" in wr.transcript(bad, str(tmp_path), runner=lambda *a, **k: called.append(a))
    assert not called


def test_transcript_fixed_args_and_clean_text(tmp_path, monkeypatch):
    monkeypatch.setattr(wr.shutil, "which", lambda n: "/bin/yt-dlp")
    seen = {}

    def runner(args, **kw):
        seen["args"] = args
        out = Path(args[args.index("-o") + 1]).parent
        (out / "abc.en.vtt").write_text("WEBVTT\nKind: captions\n\n00:00:01.000 --> 00:00:02.000\n"
                                        "hello <c>world</c>\n\n00:00:02.000 --> 00:00:03.000\nhello world\nnext line\n")
        return subprocess.CompletedProcess(args, 0, "Title\tMaker\t1:02\n", "")
    res = wr.transcript("https://www.youtube.com/watch?v=abc", str(tmp_path), runner=runner)
    assert res["text"] == "hello world\nnext line" and res["title"] == "Title" and res["by"] == "Maker"
    a = seen["args"]
    assert "--ignore-config" in a and "--skip-download" in a and "--no-playlist" in a
    assert a[-2:] == ["--", "https://www.youtube.com/watch?v=abc"] and "--exec" not in a
    assert Path(res["saved"]).read_text() == "hello world\nnext line"
