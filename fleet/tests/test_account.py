"""fleet.py account (fleet/account.py, accountpane.py) against a fake tmux of fake Claude panes.
No real tmux, claude, /login or ~/.claude.json is ever touched."""
import json
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import account as A  # noqa: E402
import accountpane as ap  # noqa: E402

RULE = "─" * 40
LINK = "https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz"
CODE = "SECRETcode#4711-zz"


class Pane:
    """A Claude Code pane, enough of it: the input box, the /remote-control dialog and the
    /login screens."""

    def __init__(self, sid, tmux, name, rc="active", busy=False, box="", menu_extra=0,
                 login="menu", on_login=None, history=None):
        self.sid, self.tmux, self.name = sid, tmux, name
        self.rc, self.busy, self.box = rc, busy, box
        self.mode, self.cursor = "idle", 0
        self.history = list(history or ["╭ Claude Code", "  some earlier conversation"])
        self.menu_extra = menu_extra  # extra dialog rows: Up Up then lands on the wrong line
        self.login, self.on_login, self.code = login, on_login, ""
        self.typed = []  # every key and text sent here, in order

    def options(self):
        return ["Disconnect this session"] + ["Extra option"] * self.menu_extra + ["Show QR code", "Continue"]

    def render(self):
        rows = list(self.history)
        if self.mode == "dialog":
            rows += ["", " Remote Control"]
            rows += [("❯ " if i == self.cursor else "  ") + o for i, o in enumerate(self.options())]
            return rows
        if self.mode == "login_menu":
            rows += ["", " Select login method:"]
            opts = ["1. Claude account with subscription · Pro, Max", "2. Anthropic Console account"]
            rows += [("❯ " if i == self.cursor else "  ") + o for i, o in enumerate(opts)]
            return rows
        if self.mode == "login_code":
            rows += ["", " Browser didn't open? Use the url below to sign in:", "", LINK, "",
                     " Paste code here if prompted > " + "*" * len(self.code)]
            return rows
        if self.mode == "login_weird":
            rows += ["", " Something new and unknown happened"]
            return rows
        if self.busy:
            rows += ["", "✻ Pondering… (12s)"]
        rows += ["", RULE, "❯ " + self.box, RULE]
        rows += ["  esc to interrupt" if self.busy else "  ? for shortcuts"]
        return rows

    # --- keys
    def text(self, t):
        self.typed.append(("text", t))
        if self.mode == "login_code":
            self.code += t
        elif self.mode == "idle":
            self.box += t

    def paste(self, t):
        self.typed.append(("paste", "<pasted>"))
        if self.mode == "login_code":
            self.code += t
        elif self.mode == "idle":
            self.box += t

    def key(self, k):
        self.typed.append(("key", k))
        if self.mode == "dialog":
            n = len(self.options())
            if k == "Up":
                self.cursor = max(0, self.cursor - 1)
            elif k == "Down":
                self.cursor = min(n - 1, self.cursor + 1)
            elif k == "Escape":
                self.mode = "idle"
            elif k == "Enter":
                if self.options()[self.cursor] == "Disconnect this session":
                    self.rc = "disconnected"
                    self.history.append("  ⎿  Remote Control disconnected.")
                self.mode = "idle"
            return
        if self.mode == "login_menu":
            if k == "Enter":
                self.mode = "login_code"
            elif k == "Escape":
                self.mode = "idle"
            return
        if self.mode == "login_code":
            if k == "Enter":
                self.history.append(" Paste code here if prompted > " + "*" * len(self.code))
                if self.code == CODE:
                    self.history.append(" Login successful. Press Enter to continue…")
                    self.mode = "login_done"
                    if self.on_login:
                        self.on_login()
                else:
                    self.history.append(" OAuth error: Invalid code")
                    self.mode = "idle"
                self.code = ""
            return
        if self.mode == "login_done":
            if k == "Enter":
                self.mode = "idle"
            return
        if k == "Enter" and self.mode == "idle":
            cmd, self.box = self.box.strip(), ""
            self.history.append("❯ " + cmd)
            if cmd.startswith("/remote-control"):
                want = cmd[len("/remote-control"):].strip()
                if self.rc == "active":
                    self.mode, self.cursor = "dialog", len(self.options()) - 1
                else:
                    self.rc = "active"
                    self.name_now = want or "redmac-xyz123"
                    self.history.append("  ⎿  /remote-control is active · Continue here, on your phone, or at "
                                        "https://claude.ai/code/session_01ABC")
            elif cmd == "/login":
                self.mode, self.cursor = {"menu": ("login_menu", 0), "direct": ("login_code", 0),
                                          "weird": ("login_weird", 0),
                                          "menu_wrong": ("login_menu", 1)}[self.login]


class FakeIO(A.IO):
    def __init__(self, panes, account=None, machine="testmac"):
        super().__init__("tmux-fake")
        self.p = {f"%{i}": pane for i, pane in enumerate(panes)}
        self.acct = account or {"email": "old@example.com", "org": "Old Org"}
        self.mac = machine
        self.t = 0.0
        self.calls = []
        self.buffers = {}
        self.extra_procs = []

    # processes: pane shell 100+i -> claude 200+i
    def procs(self):
        out = []
        for i, (pid, pane) in enumerate(self.p.items()):
            out.append((100 + i, 1, "-zsh"))
            out.append((200 + i, 100 + i, f"claude --remote-control {pane.name}" if pane.name
                        else "claude --dangerously-skip-permissions"))
        return out + self.extra_procs

    def records(self):
        return {200 + i: {"pid": 200 + i, "sessionId": pane.sid, "status": "busy" if pane.busy else "idle",
                          **({"bridgeSessionId": "b"} if pane.rc == "active" else {})}
                for i, pane in enumerate(self.p.values())}

    def account(self):
        return dict(self.acct)

    def machine(self):
        return self.mac

    def sleep(self, s):
        self.t += s

    def now(self):
        return self.t

    def tmux(self, *args):
        self.calls.append(list(args))
        a = list(args)
        if a[0] == "list-panes":
            return 0, "".join(f"{pid}\t{100 + i}\t{pane.tmux}\tclaude\n" for i, (pid, pane) in enumerate(self.p.items()))
        t = a[a.index("-t") + 1] if "-t" in a else None
        pane = self.p.get(t)
        if a[0] == "capture-pane":
            if not pane:
                return 1, ""
            rows = pane.render()
            return 0, "\n".join(rows if "-S" in a else rows[-30:]) + "\n"
        if a[0] == "send-keys":
            if "-l" in a:
                pane.text(a[-1])
            else:
                pane.key(a[-1])
            return 0, ""
        if a[0] == "paste-buffer":
            b = a[a.index("-b") + 1]
            pane.paste(self.buffers.pop(b))
            return 0, ""
        if a[0] == "delete-buffer":
            self.buffers.pop(a[a.index("-b") + 1], None)
            return 0, ""
        return 1, ""

    def tmux_stdin(self, data, *args):
        self.calls.append(list(args))
        assert args[0] == "load-buffer" and args[-1] == "-"
        self.buffers[args[args.index("-b") + 1]] = data
        return 0


def rows_by(io, **kw):
    return {r["tmux"]: r for r in A.sessions(io, **kw)}


# ---------------------------------------------------------------- status
def test_status_parses_account_and_each_session():
    gen = Pane("s1", "alpha", "Alpha", history=["❯ /remote-control",
                                                "  ⎿  /remote-control is active · Continue here"])
    off = Pane("s2", "beta", "Beta", rc="disconnected",
               history=["Remote Control disconnected: signed-in claude.ai account or organization changed"])
    good = Pane("s3", "gamma", "Gamma", history=["❯ /remote-control Gamma",
                                                 "  ⎿  /remote-control is active · Continue here"])
    busy = Pane("s4", "delta", "Delta", busy=True)
    text = Pane("s5", "eps", "Eps", box="half a thought")
    io = FakeIO([gen, off, good, busy, text])
    st = A.status(io)
    assert st["account"] == {"email": "old@example.com", "org": "Old Org"}
    r = {x["tmux"]: x for x in st["sessions"]}
    assert r["alpha"]["needs"] == "rename" and r["alpha"]["last_rc"] == "/remote-control"
    assert r["beta"]["needs"] == "reconnect" and r["beta"]["rc"] == "disconnected"
    assert r["gamma"]["needs"] == "ok"
    assert r["delta"]["busy"] is True
    assert r["eps"]["input"] == "typed"
    assert r["alpha"]["session_id"] == "s1"
    out = A.table(st)
    assert "old@example.com" in out and "alpha" in out and "rename" in out
    json.dumps(st)  # JSON-safe


def test_quoted_notices_in_a_message_do_not_count():
    p = Pane("s1", "op", "operator", rc="disconnected", history=[
        "Remote Control disconnected: signed-in claude.ai account or organization changed",
        'wait for "Remote Control disconnected."; Confirm the pane prints "/remote-control is active".'])
    assert ap.rc_state("\n".join(p.render())) == "disconnected"


def test_launch_name_and_overrides():
    assert A.launch_name("claude --remote-control CoinBot --x") == "CoinBot"
    assert A.launch_name("claude --name=Foo") == "Foo"
    assert A.launch_name("claude -c") == ""
    assert A.proper_name("profit", "so-profit", {"Profit": "CoinBot"}) == "CoinBot"
    assert A.proper_name("x", "so-profit", {"so-profit": "CoinBot"}) == "CoinBot"
    assert A.proper_name("Alpha", "alpha", {}) == "Alpha"


def test_name_override_is_what_gets_typed():
    p = Pane("s1", "profit", "profit", rc="disconnected")
    io = FakeIO([p])
    res = A.reconnect(io, names={"profit": "CoinBot"})
    assert res["done"] == [{"tmux": "profit", "name": "CoinBot"}]
    assert ("text", "/remote-control CoinBot") in p.typed
    assert p.name_now == "CoinBot"


# ---------------------------------------------------------------- reconnect
def test_reconnect_disconnected_pane_types_only_the_named_command():
    p = Pane("s1", "beta", "Beta", rc="disconnected",
             history=["Remote Control disconnected: signed-in claude.ai account or organization changed"])
    io = FakeIO([p])
    res = A.reconnect(io)
    assert res["done"] == [{"tmux": "beta", "name": "Beta"}] and not res["failed"]
    assert [t for t in p.typed if t[0] == "text"] == [("text", "/remote-control Beta")]
    assert p.rc == "active" and p.name_now == "Beta"


def test_reconnect_connected_with_generated_name_disconnects_first():
    p = Pane("s1", "alpha", "Alpha", history=["❯ /remote-control", "  ⎿  /remote-control is active · x"])
    io = FakeIO([p])
    res = A.reconnect(io)
    assert res["done"] == [{"tmux": "alpha", "name": "Alpha"}], res
    assert p.typed == [("text", "/remote-control"), ("key", "Enter"), ("key", "Up"), ("key", "Up"),
                       ("key", "Enter"), ("text", "/remote-control Alpha"), ("key", "Enter")]
    assert p.name_now == "Alpha"
    assert rows_by(io)["alpha"]["needs"] == "ok"


def test_wrong_menu_selection_aborts_with_escape():
    p = Pane("s1", "alpha", "Alpha", menu_extra=1, history=["❯ /remote-control", "  ⎿  /remote-control is active · x"])
    io = FakeIO([p])
    res = A.reconnect(io)
    assert not res["done"] and res["failed"][0]["tmux"] == "alpha"
    assert "Disconnect this session" in res["failed"][0]["why"]
    assert p.typed[-1] == ("key", "Escape")
    assert ("key", "Enter") not in p.typed[2:]  # nothing chosen in the dialog
    assert p.rc == "active" and p.mode == "idle"


def test_busy_and_unsent_text_are_skipped_never_typed():
    busy = Pane("s1", "busy", "Busy", rc="disconnected", busy=True)
    text = Pane("s2", "text", "Text", rc="disconnected", box="my unsent words")
    io = FakeIO([busy, text])
    res = A.reconnect(io)
    why = {s["tmux"]: s["why"] for s in res["skipped"]}
    assert why == {"busy": "busy", "text": "unsent_text"}
    assert busy.typed == [] and text.typed == []


def test_wait_retries_until_idle():
    p = Pane("s1", "busy", "Busy", rc="disconnected", busy=True)
    io = FakeIO([p])
    orig = io.sleep

    def sleep(s):
        orig(s)
        if io.t > 12:
            p.busy = False
    io.sleep = sleep
    res = A.reconnect(io, wait=60)
    assert res["done"] == [{"tmux": "busy", "name": "Busy"}]


def test_never_types_into_the_callers_own_pane_and_hands_it_to_the_operator():
    me = Pane("s1", "dev", "OperatorLab", rc="disconnected")
    op = Pane("s2", "operator", "operator", busy=True,
              history=["❯ /remote-control operator", "  ⎿  /remote-control is active · x"])
    io = FakeIO([me, op])
    res = A.reconnect(io, self_pane="%0")
    assert me.typed == []
    h = res["handoff"]
    assert h["tmux"] == "dev" and h["helper"]["name"] == "operator" and h["helper"]["session_id"] == "s2"
    assert "/remote-control OperatorLab" in h["text"] and "Disconnect this session" in h["text"]


def test_operator_caller_hands_its_pane_to_another_idle_agent():
    op = Pane("s1", "operator", "operator", rc="disconnected")
    busy = Pane("s2", "b", "Busy", busy=True)
    idle = Pane("s3", "c", "Idle", history=["❯ /remote-control Idle", "  ⎿  /remote-control is active · x"])
    io = FakeIO([op, busy, idle])
    res = A.reconnect(io, self_pane="%0")
    assert op.typed == []
    assert res["handoff"]["helper"]["name"] == "Idle"


def test_own_pane_found_from_the_process_tree():
    io = FakeIO([Pane("s1", "a", "A"), Pane("s2", "b", "B")])
    io.extra_procs = [(900, 201, "/bin/zsh -c fleet"), (901, 900, "python3 fleet.py account reconnect")]
    assert A.own_pane(io, pid=901, env={}) == "%1"
    assert A.own_pane(io, pid=12345, env={"TMUX_PANE": "%7"}) == "%7"


def test_dry_run_types_nothing():
    p = Pane("s1", "beta", "Beta", rc="disconnected")
    io = FakeIO([p])
    res = A.reconnect(io, dry_run=True)
    assert res["would"] == [{"tmux": "beta", "name": "Beta", "needs": "reconnect"}]
    assert p.typed == []


def test_session_without_a_name_is_skipped():
    p = Pane("s1", "x", "", rc="disconnected")
    io = FakeIO([p])
    res = A.reconnect(io)
    assert res["skipped"][0]["why"] == "no_name" and p.typed == []


def test_log_has_steps_and_no_pane_text(tmp_path):
    p = Pane("s1", "alpha", "Alpha", rc="disconnected")
    io = FakeIO([p, Pane("s2", "busy", "Busy", rc="disconnected", busy=True)])
    logf = tmp_path / "account.jsonl"
    A.reconnect(io, log=A.make_log(logf, "testmac", "tester"))
    rows = [json.loads(x) for x in logf.read_text().splitlines()]
    ev = [r["event"] for r in rows]
    assert "account-reconnect-start" in ev and "account-reconnect-done" in ev and "account-reconnect-skip" in ev
    assert all(r["machine"] == "testmac" and r["who"] == "tester" for r in rows)
    skip = next(r for r in rows if r["event"] == "account-reconnect-skip")
    assert skip["tmux"] == "busy" and skip["why"] == "busy"


# ---------------------------------------------------------------- /login and the switch
class Relay:
    def __init__(self, code=CODE):
        self._code, self.shown, self.cleared = code, None, False

    def show(self, link, mac, tmux):
        self.shown = (link, mac, tmux)

    def code(self, timeout=0):
        return self._code

    def clear(self):
        self.cleared = True


def _switch_fleet(login="menu"):
    io = FakeIO([])

    def signed_in():
        io.acct = {"email": "new@example.com", "org": "New Org"}
        for q in io.p.values():  # every session on the Mac drops Remote Control
            if q.rc == "active":
                q.rc = "disconnected"
                q.history.append("Remote Control disconnected: signed-in claude.ai account or organization changed")
    a = Pane("s1", "alpha", "Alpha", login=login, on_login=signed_in,
             history=["❯ /remote-control Alpha", "  ⎿  /remote-control is active · x"])
    b = Pane("s2", "beta", "Beta", history=["❯ /remote-control Beta", "  ⎿  /remote-control is active · x"])
    io.p = {"%0": a, "%1": b}
    return io, a, b


def test_switch_relays_link_and_code_and_reconnects_everything(tmp_path, capsys):
    io, a, b = _switch_fleet()
    logf = tmp_path / "account.jsonl"
    log = A.make_log(logf, "testmac", "tester")
    mac = A.LocalMac(io, log=log)
    relay = Relay()
    said = []
    res = A.switch(mac, relay, "new@example.com", log=log, settle=0, say=said.append)
    assert res["state"] == "switched", res
    assert relay.shown == (LINK, "testmac", "alpha") and relay.cleared
    assert res["account"]["email"] == "new@example.com"
    assert {d["tmux"] for d in res["reconnect"]["done"]} == {"alpha", "beta"}
    assert res["verified"]["ok"] is True
    assert a.name_now == "Alpha" and b.name_now == "Beta"
    # The code never in argv, a log, the result or any output.
    assert all(CODE not in " ".join(c) for c in io.calls)
    assert CODE not in logf.read_text() and LINK not in logf.read_text()
    assert CODE not in json.dumps(res) and CODE not in " ".join(said)
    out = capsys.readouterr()
    assert CODE not in out.out and CODE not in out.err
    assert ("paste", "<pasted>") in a.typed


def test_switch_works_when_login_goes_straight_to_the_link():
    io, a, b = _switch_fleet(login="direct")
    res = A.switch(A.LocalMac(io), Relay(), "new@example.com", settle=0)
    assert res["state"] == "switched"


def test_unknown_login_screen_fails_closed_with_manual_steps():
    io, a, b = _switch_fleet(login="weird")
    relay = Relay()
    res = A.switch(A.LocalMac(io), relay, "new@example.com", settle=0)
    assert res["state"] == "stopped" and "not recognised" in res["why"]
    assert "by hand" in res["manual"] and relay.shown is None
    assert b.typed == []


def test_login_menu_on_the_wrong_option_fails_closed():
    io, a, b = _switch_fleet(login="menu_wrong")
    res = A.switch(A.LocalMac(io), Relay(), "new@example.com", settle=0)
    assert res["state"] == "stopped" and "subscription" in res["why"]
    assert ("key", "Enter") not in a.typed[2:]


def test_wrong_code_stops_without_reconnecting():
    io, a, b = _switch_fleet()
    res = A.switch(A.LocalMac(io), Relay("wrong-code"), "new@example.com", settle=0)
    assert res["state"] == "stopped" and "failed" in res["why"]
    assert b.typed == []


def test_no_code_stops_and_says_what_to_do():
    io, a, b = _switch_fleet()
    relay = Relay(None)
    res = A.switch(A.LocalMac(io), relay, "new@example.com", settle=0)
    assert res["state"] == "stopped" and "paste the code by hand" in res["manual"] and relay.cleared


def test_signed_in_as_someone_else_is_reported():
    io, a, b = _switch_fleet()
    res = A.switch(A.LocalMac(io), Relay(), "other@example.com", settle=0)
    assert res["state"] == "wrong_account" and "new@example.com" in res["why"]


def test_switch_refuses_when_not_quiet():
    io, a, b = _switch_fleet()
    b.busy = True
    res = A.switch(A.LocalMac(io), Relay(), "new@example.com", settle=0)
    assert res["state"] == "stopped" and "beta" in res["why"] and a.typed == []


def test_switch_never_types_login_into_the_callers_pane():
    io, a, b = _switch_fleet()
    mac = A.LocalMac(io, self_pane="%0")
    a.busy = True  # the caller is mid-turn: it does not count against quiet
    pre = A.preflight(mac.status())
    assert pre["ok"] and pre["login_session"] == "beta"


def test_file_relay_takes_the_code_through_a_pipe_never_a_file(tmp_path):
    folder = tmp_path / "acct"
    r = A.FileRelay(folder)
    assert A.give_code(folder, r.id, CODE)["ok"] is False  # nobody waiting yet
    r.show(LINK, "testmac", "alpha")
    assert oct(os.stat(r.request).st_mode & 0o777) == "0o600"
    assert CODE not in r.request.read_text()
    assert A.give_code(folder, r.id, CODE)["ok"] is True
    assert r.code(timeout=5) == CODE
    for f in folder.iterdir():
        if f.is_file():
            assert CODE not in f.read_text()
    r.clear()
    assert list(folder.iterdir()) == []


def test_cli_status_json(monkeypatch, capsys):
    import fleet
    io, a, b = _switch_fleet()
    monkeypatch.setattr(fleet, "_account_local", lambda io_=None: A.LocalMac(io))
    fleet.cmd_account(["status", "--json"])
    st = json.loads(capsys.readouterr().out)
    assert st["account"]["email"] == "old@example.com" and len(st["sessions"]) == 2


def test_mcp_reconnect_sends_the_own_pane_handoff_to_the_operator(monkeypatch, tmp_path):
    fastmcp = pytest.importorskip("mcp.server.fastmcp")
    import fleet
    me = Pane("s1", "dev", "OperatorLab", rc="disconnected")
    op = Pane("s2", "operator", "operator", history=["❯ /remote-control operator", "  ⎿  /remote-control is active · x"])
    io = FakeIO([me, op])
    log = A.make_log(tmp_path / "account.jsonl", "testmac", "tester")
    monkeypatch.setattr(fleet, "_account_local", lambda io_=None: A.LocalMac(io, self_pane="%0", log=log))
    sent = []
    monkeypatch.setattr(fleet, "_account_handoff_send",
                        lambda sid, text, sender, ms: sent.append((sid, text, sender)) or {"delivered": "x"})
    monkeypatch.setattr(fastmcp.FastMCP, "run", lambda self, *a, **k: None)
    monkeypatch.delenv("FLEET_MCP_ONLY", raising=False)
    tools = {t.name: t.fn for t in fleet.build_mcp()._tool_manager.list_tools()}
    res = json.loads(tools["account_reconnect"](sender="OperatorLab"))
    assert me.typed == []
    assert sent and sent[0][0] == "s2" and "/remote-control OperatorLab" in sent[0][1]
    assert res["handoff"]["sent"]["ok"] is True
    st = json.loads(tools["account_status"]())
    assert st["account"]["email"] == "old@example.com"
    assert "account-handoff-sent" in (tmp_path / "account.jsonl").read_text()


def test_a_typed_name_other_than_the_launch_name_is_left_alone_and_warned():
    p = Pane("s1", "profit", "CoinProjects", history=["❯ /remote-control CoinBot",
                                                        "  ⎿  /remote-control is active · x"])
    io = FakeIO([p])
    r = rows_by(io)["profit"]
    assert r["needs"] == "named_differently"
    res = A.reconnect(io)
    assert res["skipped"][0]["why"] == "named_differently" and p.typed == []
    assert "CoinBot" in A.preflight(A.status(io))["warnings"][0]
    assert rows_by(io, names={"profit": "CoinBot"})["profit"]["needs"] == "ok"


def test_plan_only_types_nothing():
    io, a, b = _switch_fleet()
    relay = Relay()
    res = A.switch(A.LocalMac(io), relay, "new@example.com", settle=0, plan_only=True)
    assert res["state"] == "plan" and "alpha" in res["why"]
    assert a.typed == [] and b.typed == [] and relay.shown is None
