"""A restart keeps the session's channel plugins (channels.py): a fake failure cache and a
fake process table. No real cache file, pane or process is touched."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import channels as ch  # noqa: E402
import restart as rs  # noqa: E402
from test_restart import SID, World  # noqa: E402

NOW = 1_800_000_000.0  # the fake wall clock, seconds
ROOT = "/Users/x/.claude/plugins/cache/claude-plugins-official"
LINE = ("PATH=$HOME/bots:$PATH TELEGRAM_STATE_DIR=$HOME/.claude/channels/telegram-demo claude "
        "--channels plugin:telegram@claude-plugins-official --remote-control DemoBot "
        "--dangerously-skip-permissions -c")
PERSONAS = {SID: {"name": "DemoBot", "pane": "%1", "cwd": "/tmp/demo", "external": True}}
RECORDS = {"so-Demo": {"name": "DemoBot", "tmux": "so-Demo", "cwd": "/tmp/demo", "command": LINE}}


def server(name):
    return f"bun run --cwd {ROOT}/{name}/0.1.0 --shell=bun --silent start"


def is_server(root):
    return "/lsp-thing/" not in root  # an LSP plugin is not an MCP server plugin


class Bot(World):
    """The DemoBot pane: claude 200 with telegram and imessage servers. A relaunched claude
    gets the servers in `comes_back`; those in `dies` appear, then exit (no token)."""

    def __init__(self, comes_back=("telegram", "imessage"), dies=(), **kw):
        super().__init__(shell_pane=True, **kw)
        self.ps_[201] = (200, server("telegram"))
        self.ps_[202] = (200, server("imessage"))
        self.ps_[203] = (200, f"clangd from {ROOT}/lsp-thing/1.0")
        self.comes_back, self.dies, self.dying = comes_back, dies, []

    def _start(self, pane, line):
        super()._start(pane, line)
        pid = self.next_pid - 1
        for i, name in enumerate([*self.comes_back, *self.dies]):
            self.ps_[pid * 10 + i] = (pid, server(name))
            if name in self.dies:
                self.dying.append(pid * 10 + i)

    def sleep(self, s):
        super().sleep(s)
        if s >= ch.SETTLE:  # the settle wait: a server with no token has exited by now
            for p in self.dying:
                self.ps_.pop(p, None)


def entry(age_s, cid="abcdef0123456789"):
    return {"timestamp": int((NOW - age_s) * 1000), "id": cid}


def write_cache(tmp_path, d):
    p = tmp_path / "mcp-needs-auth-cache.json"
    p.write_text(json.dumps(d))
    return p


def go(w, cache, tmp_path):
    return rs.restart(SID, PERSONAS, RECORDS, w, None, cache=cache, wall=lambda: NOW,
                      is_server=is_server, lock_dir=tmp_path)


def test_fresh_failure_entries_for_its_channels_are_cleared_with_a_backup(tmp_path):
    cache = write_cache(tmp_path, {"plugin:telegram:telegram": entry(60), "plugin:imessage:imessage": entry(120),
                                   "plugin:discord:discord": entry(30), "plugin:vercel:vercel": {"timestamp": 1},
                                   "todoist": {"timestamp": 2}})
    w = Bot()
    out = go(w, cache, tmp_path)
    assert out["state"] == "restarted" and not out["why"]
    assert out["channels"]["back"] == ["imessage", "telegram"] and out["channels"]["missing"] == []
    assert out["channels"]["cache_cleared"] == ["plugin:imessage:imessage", "plugin:telegram:telegram"]
    left = json.loads(cache.read_text())
    assert sorted(left) == ["plugin:discord:discord", "plugin:vercel:vercel", "todoist"]  # only its own
    backup = Path(out["channels"]["cache_backup"])
    assert backup.parent == tmp_path and "plugin:telegram:telegram" in json.loads(backup.read_text())
    assert w.typed()[0] == "/exit"


def test_a_channel_that_does_not_come_back_is_reported_not_called_restarted(tmp_path):
    cache = write_cache(tmp_path, {})
    w = Bot(comes_back=("imessage",))
    out = go(w, cache, tmp_path)
    assert out["state"] == "restarted_missing_channels"
    assert out["why"] == "Restarted, but Telegram did not come back."
    assert out["channels"] == {"back": ["imessage"], "missing": ["telegram"]}
    assert out["session_id"] == SID and out["pids"]  # it did restart, on the same conversation


def test_a_server_that_starts_and_exits_counts_as_missing(tmp_path):
    w = Bot(comes_back=(), dies=("telegram", "imessage"))
    out = go(w, write_cache(tmp_path, {}), tmp_path)
    assert out["state"] == "restarted_missing_channels"
    assert out["why"] == "Restarted, but iMessage and Telegram did not come back."


def test_an_unreadable_cache_refuses_before_anything_is_typed(tmp_path):
    cache = tmp_path / "mcp-needs-auth-cache.json"
    cache.write_text("{not json")
    w = Bot()
    out = go(w, cache, tmp_path)
    assert out["state"] == "refused" and "failure cache could not be read" in out["why"]
    assert w.typed() == [] and w.keys() == [] and 200 in w.ps_


def test_old_entries_and_other_plugins_are_left_alone(tmp_path):
    d = {"plugin:telegram:telegram": entry(16 * 60), "plugin:discord:discord": entry(10)}
    cache = write_cache(tmp_path, d)
    out = go(Bot(), cache, tmp_path)
    assert out["state"] == "restarted" and "cache_cleared" not in out["channels"]
    assert json.loads(cache.read_text()) == d
    assert not list(tmp_path.glob("*.bak-*"))


def test_a_session_without_channels_never_touches_the_cache(tmp_path):
    cache = tmp_path / "mcp-needs-auth-cache.json"
    cache.write_text("{not json")  # would refuse if it were read
    w = World(shell_pane=True)  # no plugin servers, line names none
    records = {"so-Demo": {**RECORDS["so-Demo"], "command": "claude --remote-control DemoBot -c"}}
    out = rs.restart(SID, PERSONAS, records, w, None, cache=cache, wall=lambda: NOW, lock_dir=tmp_path)
    assert out["state"] == "restarted" and "channels" not in out
    assert cache.read_text() == "{not json"


def test_named_reads_only_plugin_channels():
    assert ch.named(LINE) == {"telegram"}
    assert ch.named("claude --channels plugin:discord@m plugin:telegram@m plugin:imessage@m --remote-control X") \
        == {"discord", "telegram", "imessage"}
    assert ch.named("claude --channels=plugin:telegram@m,server:mine -c") == {"telegram"}
    assert ch.named("claude --channels a b --remote-control X") == set()
    assert ch.named("claude --remote-control plugin:telegram@m") == set()


def test_running_counts_only_direct_server_plugins():
    procs = [(201, 200, server("telegram")), (202, 200, f"clangd {ROOT}/lsp-thing/1.0"),
             (301, 201, server("discord")), (401, 400, server("imessage"))]
    assert ch.running(200, procs, is_server) == {"telegram"}


def test_blocking_follows_the_clis_window():
    d = {"plugin:telegram:telegram": entry(14 * 60), "plugin:imessage:imessage": entry(15 * 60 + 1),
         "plugin:discord:discord": entry(-30), "plugin:x:x": {"timestamp": int((NOW - 2) * 1000), "ttlMs": 1000},
         "telegram": entry(1)}
    assert ch.blocking({"telegram", "imessage", "discord", "x"}, d, NOW) == \
        ["plugin:discord:discord", "plugin:telegram:telegram"]
