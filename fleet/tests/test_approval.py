"""Approval dialogs: only a click on Allow approves; a give-up is "no answer",
never "user denied"; Casey is told through the alert channel that a prompt is
waiting and on which machine; every dialog is logged with how it ended.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests -q
"""
import json
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402


class FakeProc:
    """Stands in for the osascript dialog (no real dialog ever opens in a test).
    block=True: it stays open until killed (an app answer closes it)."""

    def __init__(self, state, args):
        self.args, self.state, self.returncode = list(args), state, None
        self.killed = threading.Event()
        state["procs"].append(self)

    def communicate(self, timeout=None):
        st = self.state
        st["kw"] = {"timeout": timeout}
        if isinstance(st["raise"], subprocess.TimeoutExpired):
            raise st["raise"]
        if st["block"] or st["delay"]:
            self.killed.wait(timeout=st["delay"] or 10)
            if self.killed.is_set():
                return "", ""
        self.returncode = st["rc"]
        return st["stdout"], st["stderr"]

    def poll(self):
        return self.returncode

    def kill(self):
        self.killed.set()
        if self.returncode is None:
            self.returncode = -9


@pytest.fixture()
def ap(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    monkeypatch.setattr(fleet, "FLEET_DIR", d)
    monkeypatch.setattr(fleet, "APPROVALS_LOG", d / "approvals.jsonl")
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "op-sid")
    monkeypatch.delenv("FLEET_GRANT_TIMEOUT", raising=False)
    monkeypatch.setenv("FLEET_APPROVALS_URL", "off")  # no bridge unless a test sets one up
    state = {"alerts": [], "argv": None, "stdout": "", "stderr": "", "rc": 0, "raise": None,
             "block": False, "delay": 0, "procs": [], "kw": {}}

    def fake_alert(msg, urgent=False, sid="", priority=None, approval=""):
        state["alerts"].append({"msg": msg, "sid": sid, "priority": priority, "approval": approval})
        return {"alerted": True}

    def fake_popen(args, **kw):
        state["argv"] = list(args)
        if isinstance(state["raise"], OSError):
            raise state["raise"]
        return FakeProc(state, args)

    def no_run(*a, **k):
        raise AssertionError("approvals must not call subprocess.run")
    # Never a real alert (phone, desktop) and never a real dialog from a test.
    monkeypatch.setattr(fleet, "_alert_owner", fake_alert)
    class FakePopen:  # a class, so `subprocess.Popen[bytes]` in imported libraries still works
        __class_getitem__ = classmethod(lambda cls, item: cls)

        def __new__(cls, args, **kw):
            return fake_popen(args, **kw)
    monkeypatch.setattr(subprocess, "Popen", FakePopen)
    monkeypatch.setattr(subprocess, "run", no_run)
    state["log"] = d / "approvals.jsonl"
    return state


def test_allow_click_approves(ap):
    ap["stdout"] = "button returned:Allow, gave up:false\n"
    res = fleet._ask_approval("Create persona 'X'?", 120, kind="create_persona")
    assert res["outcome"] == "allow"
    assert fleet._confirm("Create persona 'X'?", 120) is True


def test_deny_click_is_a_denial(ap):
    ap["stdout"] = "button returned:Deny, gave up:false\n"
    res = fleet._ask_approval("q", 120)
    assert res["outcome"] == "deny"
    assert fleet._approval_error("persona creation", res) == {
        "error": "user denied persona creation", "outcome": "deny"}
    assert fleet._confirm("q", 120) is False


def test_give_up_is_no_answer_not_denied(ap):
    # What osascript prints when the dialog times out with nobody clicking.
    ap["stdout"] = "button returned:, gave up:true\n"
    res = fleet._ask_approval("q", 300)
    assert res["outcome"] == "no_answer"
    err = fleet._approval_error("persona creation", res)
    assert err["outcome"] == "no_answer"
    assert "denied" not in err["error"]
    assert "no answer" in err["error"] and "300 s" in err["error"] and "redmac" in err["error"]
    assert "not a denial" in err["error"]
    assert fleet._confirm("q", 300) is False


def test_dialog_error_is_reported_as_error(ap):
    ap["stdout"], ap["rc"] = "", 1
    ap["stderr"] = "execution error: No user interaction allowed. (-1713)"
    res = fleet._ask_approval("q", 60)
    assert res["outcome"] == "error"
    err = fleet._approval_error("persona creation", res)
    assert "denied" not in err["error"] and "-1713" in err["error"]


def test_osascript_missing_or_hung_is_error_not_allow(ap):
    ap["raise"] = OSError("No such file or directory: 'osascript'")
    assert fleet._ask_approval("q", 60)["outcome"] == "error"
    ap["raise"] = subprocess.TimeoutExpired("osascript", 90)
    assert fleet._ask_approval("q", 60)["outcome"] == "error"
    assert ap["procs"][-1].killed.is_set()  # a hung dialog is closed


def test_nothing_but_a_clean_allow_approves(ap):
    for out in ["", "button returned:Allow, gave up:true\n", "garbage", "button returned:Deny\n"]:
        ap["stdout"] = out
        assert fleet._confirm("q", 60) is False, out


def test_owner_is_alerted_with_machine_before_dialog(ap):
    ap["stdout"] = "button returned:, gave up:true\n"
    fleet._ask_approval("Create persona 'OperatorLab'?", 300)
    assert len(ap["alerts"]) == 1
    a = ap["alerts"][0]
    assert "redmac" in a["msg"] and "OperatorLab" in a["msg"] and "5 min" in a["msg"]
    assert a["priority"] == 2 and a["sid"] == "op-sid"


def test_failed_alert_does_not_decide_the_approval(ap, monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("alert down")
    monkeypatch.setattr(fleet, "_alert_owner", boom)
    ap["stdout"] = "button returned:Deny, gave up:false\n"
    assert fleet._ask_approval("q", 60)["outcome"] == "deny"
    ap["stdout"] = "button returned:Allow, gave up:false\n"
    assert fleet._ask_approval("q", 60)["outcome"] == "allow"


def test_dialog_activates_has_no_default_button_and_escapes(ap):
    ap["stdout"] = "button returned:, gave up:true\n"
    fleet._ask_approval('evil" & do shell script "x', 77)
    argv = ap["argv"]
    assert argv[:3] == ["osascript", "-e", "activate"]
    script = argv[-1]
    # No default button: Return or Enter on the Mac answers nothing, only a click does.
    assert "default button" not in script and 'buttons {"Deny", "Allow"} giving up after 77' in script
    assert 'evil\\" & do shell script \\"x' in script
    assert ap["kw"]["timeout"] > 77


def test_default_timeout_is_five_minutes_and_env_overrides(ap, monkeypatch):
    ap["stdout"] = "button returned:, gave up:true\n"
    assert fleet._ask_approval("q")["timeout"] == 300
    assert "giving up after 300" in ap["argv"][-1]
    monkeypatch.setenv("FLEET_GRANT_TIMEOUT", "600")
    assert fleet._ask_approval("q")["timeout"] == 600
    monkeypatch.setenv("FLEET_GRANT_TIMEOUT", "nonsense")
    assert fleet._ask_approval("q")["timeout"] == 300


def test_every_dialog_is_logged(ap):
    ap["stdout"] = "button returned:, gave up:true\n"
    fleet._ask_approval("Create persona 'OperatorLab'?", 300, kind="create_persona")
    ap["stdout"] = "button returned:Allow, gave up:false\n"
    fleet._ask_approval("Allow 'a' to message 'b'?", 300, kind="grant")
    rows = [json.loads(l) for l in ap["log"].read_text().splitlines()]
    assert [r["outcome"] for r in rows] == ["no_answer", "allow"]
    assert rows[0]["kind"] == "create_persona" and rows[0]["machine"] == "redmac"
    assert rows[1]["kind"] == "grant"


def test_mcp_create_persona_reports_no_answer(ap, monkeypatch):
    """The MCP tool itself: a timed-out dialog must not come back as 'user denied',
    and nothing is created."""
    fastmcp = pytest.importorskip("mcp.server.fastmcp")
    servers = []
    monkeypatch.setattr(fastmcp.FastMCP, "run", lambda self, *a, **k: servers.append(self))
    created = []
    monkeypatch.setattr(fleet, "_create_persona", lambda *a, **k: created.append(a) or {"created": a[0]})
    monkeypatch.setattr(fleet, "_permission_modes", lambda binary="": ["manual", "bypassPermissions"])  # no claude --help
    monkeypatch.setattr(fleet, "_calling_sender", lambda claimed="": {  # no ps walk from a test
        "trust": "unverified", "claimed": claimed, "machine": "redmac"})
    monkeypatch.delenv("FLEET_MCP_ONLY", raising=False)
    servers.append(fleet.build_mcp())  # the tools the shim serves
    tools = {t.name: t for t in servers[0]._tool_manager.list_tools()}
    fn = tools["create_persona"].fn

    ap["stdout"] = "button returned:, gave up:true\n"
    out = json.loads(fn(name="OperatorLab", cwd="/tmp/x", sender="operator"))
    assert out["outcome"] == "no_answer" and "denied" not in out["error"]
    assert created == []

    ap["stdout"] = "button returned:Deny, gave up:false\n"
    out = json.loads(fn(name="OperatorLab", cwd="/tmp/x", sender="operator"))
    assert out == {"error": "user denied persona creation", "outcome": "deny"}
    assert created == []

    ap["stdout"] = "button returned:Allow, gave up:false\n"
    out = json.loads(fn(name="OperatorLab", cwd="/tmp/x", sender="operator"))
    assert out == {"created": "OperatorLab"} and len(created) == 1

    # request_grant asks only when Casey has switched messaging back to per-pair grants.
    grant = tools["request_grant"].fn
    monkeypatch.setattr(fleet, "_fleet_messaging", lambda: "grants")
    ap["stdout"] = "button returned:, gave up:true\n"
    out = json.loads(grant(sender="a", target="b"))
    assert out["granted"] is False and out["outcome"] == "no_answer"


# ---------------------------------------------------------------- the app path
# fleet registers each request with the voice bridge and waits for whichever answers
# first: the dialog or a paired device in the app. FakeBridge is the bridge's approval
# book seen from fleet; the last test runs against the real bridge code over HTTP.

class FakeBridge:
    def __init__(self):
        self.calls, self.down, self.resolved = [], False, None
        self.nonce = self.id = None
        self.answer = None              # (decision, device) once a paired device taps
        self.answered = threading.Event()
        self.lock = threading.Lock()

    def tap(self, decision, device=None):
        self.answer = (decision, device or {"id": "d1", "name": "iPhone"})
        self.answered.set()

    def __call__(self, base, method, path, body=None, nonce="", timeout=5):
        with self.lock:
            self.calls.append({"method": method, "path": path, "body": body, "nonce": nonce})
        if self.down:
            raise OSError("connection refused")
        if path == "/api/approvals/register":
            self.id, self.nonce = body["id"], body["nonce"]
            return {"id": self.id, "state": "pending"}
        assert nonce == self.nonce, "fleet must send its nonce on every follow-up call"
        if path.startswith(f"/api/approvals/{self.id}/wait"):
            if self.answered.wait(0.3):
                return {"state": "answered", "decision": self.answer[0], "device": self.answer[1]}
            return {"state": "pending"}
        if path == f"/api/approvals/{self.id}/resolved":
            self.resolved = body
            return {"state": "resolved"}
        raise AssertionError(path)


@pytest.fixture()
def br(ap, monkeypatch):
    b = FakeBridge()
    monkeypatch.setenv("FLEET_APPROVALS_URL", "http://bridge.test")
    monkeypatch.setattr(fleet, "_approval_http", b)
    return b


def _ask_in_thread(*a, **k):
    out = {}
    t = threading.Thread(target=lambda: out.update(fleet._ask_approval(*a, **k)), daemon=True)
    t.start()
    return t, out


def _wait_for(cond, secs=5):
    end = time.time() + secs
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.02)
    return False


@pytest.mark.parametrize("decision", ["allow", "deny"])
def test_app_answer_resolves_and_closes_the_dialog(ap, br, decision):
    ap["block"] = True  # nobody clicks the dialog
    t, out = _ask_in_thread("Create persona 'X'?", 60, kind="create_persona",
                            title="create persona X", requested_by="operator")
    assert _wait_for(lambda: br.id and ap["procs"])
    br.tap(decision)
    t.join(5)
    assert out["outcome"] == decision and out["via"] == "app"
    assert out["device"] == {"id": "d1", "name": "iPhone"}
    assert ap["procs"][0].killed.is_set(), "the dialog must close when the app answers"
    assert br.resolved == {"outcome": decision, "via": "app", "device": {"id": "d1", "name": "iPhone"}}
    reg = br.calls[0]["body"]
    assert reg["kind"] == "create_persona" and reg["title"] == "create persona X"
    assert reg["machine"] == "redmac" and reg["requested_by"] == "operator" and reg["timeout"] == 60
    assert fleet._confirm  # unchanged wrapper still present


def test_timeout_is_no_answer_and_is_reported(ap, br):
    ap["stdout"] = "button returned:, gave up:true\n"
    ap["delay"] = 0.5
    res = fleet._ask_approval("q", 60)
    assert res["outcome"] == "no_answer" and res["via"] is None
    assert br.resolved["outcome"] == "no_answer" and br.resolved["via"] == "timeout"
    err = fleet._approval_error("persona creation", res)
    assert "denied" not in err["error"] and "in the app" in err["error"] and "60 s" in err["error"]


def test_dialog_answer_posts_resolved(ap, br):
    ap["stdout"], ap["delay"] = "button returned:Allow, gave up:false\n", 0.4
    res = fleet._ask_approval("q", 60)
    assert res["outcome"] == "allow" and res["via"] == "dialog" and res["device"] is None
    assert br.resolved == {"outcome": "allow", "via": "dialog", "device": None}
    ap["stdout"] = "button returned:Deny, gave up:false\n"
    assert fleet._ask_approval("q", 60)["outcome"] == "deny"
    assert br.resolved["outcome"] == "deny" and br.resolved["via"] == "dialog"


def test_race_settles_on_one_outcome(ap, br):
    """The dialog's Allow and the app's Deny land together: exactly one wins, the bridge is
    told that one, and the log has one row with it."""
    seen = set()
    for i in range(15):
        br.answered.clear()
        ap["stdout"], ap["delay"], ap["block"] = "button returned:Allow, gave up:false\n", 0.15, False
        t, out = _ask_in_thread("q", 60)
        assert _wait_for(lambda: br.id and len(ap["procs"]) == i + 1)
        time.sleep(0.14)
        br.tap("deny")
        t.join(5)
        assert out["outcome"] in ("allow", "deny")
        assert br.resolved["outcome"] == out["outcome"]
        assert ap["procs"][-1].poll() is not None, "no dialog is left open"
        seen.add(out["via"])
        if out["via"] == "app":
            assert out["outcome"] == "deny"
        else:
            assert out["outcome"] == "allow" and out["via"] == "dialog"
    rows = [json.loads(l) for l in ap["log"].read_text().splitlines()]
    assert len(rows) == 15


def test_app_answer_while_dialog_cannot_show(ap, br):
    """A Mac nobody can see (dialog error): the app can still answer."""
    ap["stdout"], ap["rc"] = "", 1
    ap["stderr"] = "execution error: No user interaction allowed. (-1713)"
    t, out = _ask_in_thread("q", 60)
    assert _wait_for(lambda: ap["procs"] and ap["procs"][0].returncode == 1)
    time.sleep(0.2)
    assert t.is_alive(), "a dialog error must not end the request while the app can answer"
    br.tap("allow")
    t.join(5)
    assert out["outcome"] == "allow" and out["via"] == "app"


def test_bridge_down_is_dialog_only_as_before(ap, br):
    br.down = True
    ap["stdout"] = "button returned:Allow, gave up:false\n"
    res = fleet._ask_approval("Create persona 'OperatorLab'?", 300)
    assert res["outcome"] == "allow" and res["via"] == "dialog" and res["app"] is False
    assert [c["path"] for c in br.calls] == ["/api/approvals/register"]  # no wait, no resolved
    assert ap["alerts"][0]["msg"].startswith("Approval needed on redmac's screen (5 min to answer)")
    ap["stdout"] = "button returned:, gave up:true\n"
    err = fleet._approval_error("persona creation", fleet._ask_approval("q", 300))
    assert "dialog on redmac's screen" in err["error"]


def test_bridge_restart_mid_request_leaves_the_dialog(ap, br, monkeypatch):
    """The bridge forgot the request (restart): fleet registers it again (same id and nonce,
    the time left) and keeps polling; the dialog still decides when clicked."""
    import urllib.error
    real = br.__call__

    def forgetful(base, method, path, body=None, nonce="", timeout=5):
        if "/wait" in path:
            br.calls.append({"method": method, "path": path, "body": body, "nonce": nonce})
            raise urllib.error.HTTPError(base + path, 404, "Not Found", {}, None)
        return real(base, method, path, body, nonce, timeout)
    monkeypatch.setattr(fleet, "_approval_http", forgetful)
    ap["stdout"], ap["delay"] = "button returned:Allow, gave up:false\n", 0.6
    res = fleet._ask_approval("q", 60)
    assert res["outcome"] == "allow" and res["via"] == "dialog"
    regs = [c["body"] for c in br.calls if c["path"] == "/api/approvals/register"]
    assert len(regs) >= 2 and len({r["id"] for r in regs}) == 1 and len({r["nonce"] for r in regs}) == 1
    assert 10 <= regs[1]["timeout"] <= 60 and regs[0]["screen"] is True


def test_a_bridge_restart_brings_the_app_only_card_back_and_a_tap_still_counts(ap, br, monkeypatch):
    """2026-11-30: an auto-deploy restarted the bridge 27 minutes into the operator's clear card;
    fleet gave up at once and logged "no answer". Now the card is registered again and a tap on
    it after the restart decides."""
    import urllib.error
    real, forgot = br.__call__, {"n": 0}

    def restart_once(base, method, path, body=None, nonce="", timeout=5):
        if "/wait" in path and forgot["n"] == 0:
            forgot["n"] += 1
            raise urllib.error.HTTPError(base + path, 404, "Not Found", {}, None)
        return real(base, method, path, body, nonce, timeout)
    monkeypatch.setattr(fleet, "_approval_http", restart_once)
    t, out = _ask_in_thread("q", 60, kind="self_clear", screen_dialog=False)
    assert _wait_for(lambda: sum(c["path"] == "/api/approvals/register" for c in br.calls) == 2)
    br.tap("deny")
    t.join(5)
    assert out["outcome"] == "deny" and out["via"] == "app"
    assert br.calls[0]["body"]["screen"] is False, "the card must not claim a dialog on the Mac"
    assert ap["procs"] == [], "no dialog on any screen"
    row = json.loads(ap["log"].read_text().splitlines()[-1])
    assert row["reregistered"] == 1


def test_an_answer_given_by_voice_settles_it_and_closes_the_card(ap, br):
    box = {}
    t, out = _ask_in_thread("q", 60, kind="self_clear", screen_dialog=False,
                            external=lambda: box.get("v"))
    assert _wait_for(lambda: br.id)
    box["v"] = {"decision": "allow", "by": "Casey by voice"}
    t.join(5)
    assert out["outcome"] == "allow" and out["via"] == "voice" and out["device"] is None
    assert br.resolved == {"outcome": "allow", "via": "voice", "device": None}
    assert json.loads(ap["log"].read_text().splitlines()[-1])["answered_via"] == "voice"


def test_a_card_that_ends_early_does_not_claim_the_full_wait(ap, br, monkeypatch):
    real = br.__call__

    def expired(base, method, path, body=None, nonce="", timeout=5):
        if "/wait" in path:
            return {"state": "expired"}
        return real(base, method, path, body, nonce, timeout)
    monkeypatch.setattr(fleet, "_approval_http", expired)
    res = fleet._ask_approval("q", 600, screen_dialog=False)
    assert res["outcome"] == "no_answer" and "ended after" in res["detail"] and "600 s" in res["detail"]


def test_alert_says_open_the_app_when_the_bridge_has_it(ap, br):
    ap["stdout"] = "button returned:Deny, gave up:false\n"
    fleet._ask_approval("Create persona 'OperatorLab'?", 300)
    m = ap["alerts"][0]["msg"]
    assert "Open Agent Operator to answer" in m and "redmac" in m and "5 min" in m
    # the alert names the app's card, so the phone raises that card instead of a text banner
    assert ap["alerts"][0]["approval"] == br.id and br.id


def test_alert_names_no_card_when_the_bridge_is_down(ap):
    ap["stdout"] = "button returned:Deny, gave up:false\n"
    fleet._ask_approval("q", 60)
    assert ap["alerts"][0]["approval"] == ""


def test_create_persona_names_the_calling_session_not_unknown(ap, monkeypatch):
    """2026-12-03: the operator called create_persona without `sender` and the approval said
    "(requested by 'unknown')". The fleet knows the calling session: it names it; with nobody
    known the clause is left out."""
    fastmcp = pytest.importorskip("mcp.server.fastmcp")
    servers = []
    monkeypatch.setattr(fastmcp.FastMCP, "run", lambda self, *a, **k: servers.append(self))
    monkeypatch.setattr(fleet, "_permission_modes", lambda binary="": ["manual", "bypassPermissions"])
    monkeypatch.delenv("FLEET_MCP_ONLY", raising=False)
    asked = []
    monkeypatch.setattr(fleet, "_ask_approval", lambda q, *a, **k: asked.append((q, k)) or
                        {"outcome": "deny", "machine": "redmac", "timeout": 300, "detail": ""})
    servers.append(fleet.build_mcp())
    fn = {t.name: t for t in servers[0]._tool_manager.list_tools()}["create_persona"].fn

    monkeypatch.setattr(fleet, "_calling_sender", lambda claimed="": {
        "trust": "verified", "session_id": "op-sid", "name": "operator", "machine": "redmac"})
    fn(name="ZestStuff", cwd="/tmp/x")
    assert "(requested by 'operator')" in asked[-1][0] and asked[-1][1]["requested_by"] == "operator"

    monkeypatch.setattr(fleet, "_calling_sender", lambda claimed="": {
        "trust": "unverified", "claimed": claimed, "machine": "redmac"})
    fn(name="ZestStuff", cwd="/tmp/x")
    assert "requested by" not in asked[-1][0] and "unknown" not in asked[-1][0]
    fn(name="ZestStuff", cwd="/tmp/x", sender="cron")
    assert "(requested by 'cron (unverified)')" in asked[-1][0]


def test_log_fields_and_the_nonce_stays_secret(ap, br):
    ap["block"] = True
    t, out = _ask_in_thread("q1", 60, kind="grant", requested_by="a")
    assert _wait_for(lambda: br.id and ap["procs"])
    br.tap("allow", {"id": "d9", "name": "Mac app"})
    t.join(5)
    ap["block"], ap["stdout"] = False, "button returned:Deny, gave up:false\n"
    br.answered.clear()
    fleet._ask_approval("q2", 60, kind="create_persona")
    text = ap["log"].read_text()
    rows = [json.loads(l) for l in text.splitlines()]
    assert rows[0]["answered_via"] == "app" and rows[0]["device"] == {"id": "d9", "name": "Mac app"}
    assert rows[0]["kind"] == "grant" and rows[0]["requested_by"] == "a" and rows[0]["app"] is True
    assert rows[1]["answered_via"] == "dialog" and rows[1]["device"] is None
    nonce = br.nonce
    assert len(nonce) >= 32 and nonce not in text
    assert all(nonce not in " ".join(p.args) for p in ap["procs"])
    assert all(nonce not in c["path"] for c in br.calls), "the nonce never goes in a URL"
    assert all(nonce not in a["msg"] for a in ap["alerts"])


def test_approvals_url_defaults(ap, monkeypatch, tmp_path):
    monkeypatch.delenv("FLEET_APPROVALS_URL")
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "redmac"})
    assert fleet._approvals_url() == "http://127.0.0.1:8010"
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "bluemac"})
    monkeypatch.setattr(fleet, "_json_file", lambda p: {"bridge_url": "https://op.example:8444/"})
    assert fleet._approvals_url() == "https://op.example:8444"
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"approvals_url": "off"})
    assert fleet._approvals_url() == ""
    monkeypatch.setenv("FLEET_APPROVALS_URL", "http://x:1/")
    assert fleet._approvals_url() == "http://x:1"


def test_cli_ask_approval_prints_the_result(ap, capsys):
    ap["stdout"] = "button returned:Deny, gave up:false\n"
    fleet.cmd_ask_approval(["--kind", "pair_device", "--title", "pair device iPhone",
                            "--timeout", "60", "Pair", "device?"])
    out = json.loads(capsys.readouterr().out)
    assert out["outcome"] == "deny" and out["timeout"] == 60
    row = json.loads(ap["log"].read_text().splitlines()[-1])
    assert row["kind"] == "pair_device" and row["question"] == "Pair device?"


# ------------------------------------------------- against the real bridge code

def _free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


@pytest.fixture()
def real_bridge(ap, tmp_path, monkeypatch):
    pytest.importorskip("fastapi")
    uvicorn = pytest.importorskip("uvicorn")
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "voice" / "bridge"))
    from fastapi import FastAPI
    from app import approvals, devices
    app = FastAPI()
    app.include_router(approvals.router)
    app.include_router(devices.router)
    events = []
    app.state.approvals = approvals.ApprovalBook(broadcast=events.append)
    app.state.devices = devices.DeviceStore(tmp_path / "devices.json")
    port = _free_port()
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    th = threading.Thread(target=server.run, daemon=True)
    th.start()
    assert _wait_for(lambda: server.started, 10)
    monkeypatch.setenv("FLEET_APPROVALS_URL", f"http://127.0.0.1:{port}")
    yield {"base": f"http://127.0.0.1:{port}", "app": app, "events": events}
    server.should_exit = True
    th.join(5)


def _http(base, method, path, body=None, headers=None):
    req = urllib.request.Request(base + path, method=method, headers={"Content-Type": "application/json", **(headers or {})},
                                 data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def test_end_to_end_with_the_real_bridge(ap, real_bridge):
    base, app = real_bridge["base"], real_bridge["app"]
    _, token = app.state.devices.add("iPhone")
    ap["block"] = True
    t, out = _ask_in_thread("Create persona 'OperatorLab'?", 60, kind="create_persona",
                            title="create persona OperatorLab")
    assert _wait_for(lambda: _http(base, "GET", "/api/approvals")[1]["approvals"])
    pend = _http(base, "GET", "/api/approvals")[1]["approvals"][0]
    assert pend["title"] == "create persona OperatorLab" and "nonce" not in json.dumps(pend)
    # A forged answer: no token, then a wrong one. Neither decides anything.
    assert _http(base, "POST", f"/api/approvals/{pend['id']}/answer", {"decision": "allow"})[0] == 401
    assert _http(base, "POST", f"/api/approvals/{pend['id']}/answer", {"decision": "allow"},
                 {"Authorization": "Device not-a-token"})[0] == 401
    # Without the nonce nobody can read fleet's answer or close the request.
    assert _http(base, "GET", f"/api/approvals/{pend['id']}/wait?timeout=1")[0] == 404
    assert _http(base, "POST", f"/api/approvals/{pend['id']}/resolved", {"outcome": "allow"},
                 {"X-Approval-Nonce": "f" * 64})[0] == 404
    time.sleep(0.3)
    assert t.is_alive() and "outcome" not in out
    code, body = _http(base, "POST", f"/api/approvals/{pend['id']}/answer", {"decision": "allow"},
                       {"Authorization": f"Device {token}"})
    assert code == 200
    t.join(10)
    assert out["outcome"] == "allow" and out["via"] == "app" and out["device"]["name"] == "iPhone"
    assert ap["procs"][0].killed.is_set()
    # A late second answer is refused.
    assert _http(base, "POST", f"/api/approvals/{pend['id']}/answer", {"decision": "deny"},
                 {"Authorization": f"Device {token}"})[0] == 409
    kinds = [e["type"] for e in real_bridge["events"]]
    assert kinds[0] == "approval" and "approval_resolved" in kinds
    row = json.loads(ap["log"].read_text().splitlines()[-1])
    assert row["answered_via"] == "app" and row["device"]["name"] == "iPhone"
    assert token not in ap["log"].read_text()


def _poll_pairing(base, pid, hdr, secs=8):
    end = time.time() + secs
    while True:
        got = _http(base, "GET", f"/api/devices/pair/{pid}", headers=hdr)[1]
        if got.get("state") != "pending" or time.time() > end:
            return got
        time.sleep(0.05)


def test_first_pairing_end_to_end_then_the_phone_answers(ap, real_bridge):
    """The whole first pairing with the real bridge code over real HTTP: a device with no
    token asks to pair, fleet shows the Mac's dialog (faked here) with the same code the
    device shows, a click on Allow pairs it, the device collects its token once, and that
    token then answers a later approval from the app, which closes that approval's dialog."""
    import asyncio
    from app import devices
    base, app = real_bridge["base"], real_bridge["app"]

    async def ask(kind, title, question, requested_by, timeout):
        return await asyncio.to_thread(fleet._ask_approval, question, timeout, kind, title, requested_by)
    app.state.pairing = devices.Pairing(app.state.devices, ask, machine="redmac")
    # The dialog stays open for a moment (someone walks to the Mac), then Allow is clicked.
    ap["delay"], ap["stdout"] = 0.6, "button returned:Allow, gave up:false\n"
    code, p = _http(base, "POST", "/api/devices/pair", {"name": "iPhone"})
    assert code == 202 and p["first"] is True and p["machine"] == "redmac" and len(p["code"]) == 4
    hdr = {"X-Pair-Claim": p["claim"]}
    assert _wait_for(lambda: ap["procs"])
    script = ap["procs"][0].args[-1]
    assert f"Pair iPhone with code {p['code']}?" in script and "default button" not in script
    # While the dialog is open the request is pending, visible to all, answerable by no one unpaired.
    assert _http(base, "GET", f"/api/devices/pair/{p['pair_id']}", headers=hdr)[1]["state"] == "pending"
    (card,) = _http(base, "GET", "/api/approvals")[1]["approvals"]
    assert card["kind"] == "pair_device" and p["code"] in card["title"]
    assert _http(base, "POST", f"/api/approvals/{card['id']}/answer", {"decision": "allow"})[0] == 401
    got = _poll_pairing(base, p["pair_id"], hdr)  # the first answer after Allow carries the token
    assert got["state"] == "paired" and got["device"]["name"] == "iPhone"
    token = got.pop("token")
    assert "token" not in _http(base, "GET", f"/api/devices/pair/{p['pair_id']}", headers=hdr)[1]  # once
    row = json.loads(ap["log"].read_text().splitlines()[-1])
    assert row["kind"] == "pair_device" and row["outcome"] == "allow" and row["answered_via"] == "dialog"
    assert token not in ap["log"].read_text() and token not in (ap["log"].parent.parent / "devices.json").read_text()
    # Now a fleet approval: the paired phone answers it and the Mac's dialog is closed.
    ap["delay"], ap["block"], ap["stdout"] = 0, True, ""
    t, out = _ask_in_thread("Create persona 'Garden'?", 60, kind="create_persona", title="create persona Garden")
    assert _wait_for(lambda: _http(base, "GET", "/api/approvals")[1]["approvals"])
    (pend,) = _http(base, "GET", "/api/approvals")[1]["approvals"]
    assert _http(base, "POST", f"/api/approvals/{pend['id']}/answer", {"decision": "deny"},
                 {"Authorization": f"Device {token}"})[0] == 200
    t.join(10)
    assert out["outcome"] == "deny" and out["via"] == "app" and out["device"]["name"] == "iPhone"
    assert ap["procs"][-1].killed.is_set()
    row = json.loads(ap["log"].read_text().splitlines()[-1])
    assert row["answered_via"] == "app" and row["device"]["name"] == "iPhone" and row["outcome"] == "deny"
    # A second device is approved from the phone, with nobody at the Mac.
    code, p2 = _http(base, "POST", "/api/devices/pair", {"name": "Mac app"})
    assert p2["first"] is False
    assert _wait_for(lambda: _http(base, "GET", "/api/approvals")[1]["approvals"])
    (card2,) = _http(base, "GET", "/api/approvals")[1]["approvals"]
    assert _http(base, "POST", f"/api/approvals/{card2['id']}/answer", {"decision": "allow"},
                 {"Authorization": f"Device {token}"})[0] == 200
    hdr2 = {"X-Pair-Claim": p2["claim"]}
    assert _wait_for(lambda: ap["procs"][-1].killed.is_set())  # the Mac's pairing dialog closes
    got2 = _poll_pairing(base, p2["pair_id"], hdr2)
    assert got2["state"] == "paired" and got2["token"] != token


def test_a_python_without_ca_certs_still_verifies_with_the_system_bundle(monkeypatch, tmp_path):
    """bluemac's fleet MCP runs on a Python with no CA bundle: its HTTPS call to the bridge
    failed verification and approvals there stayed dialog-only. It now retries with macOS's
    bundle, and only for a certificate failure; other errors pass through untouched."""
    import ssl
    import urllib.error
    import urllib.request
    calls = []

    class Resp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return b'{"ok": true}'

    def fake_urlopen(req, timeout=None, context=None):
        calls.append(context)
        if context is None:
            raise urllib.error.URLError(ssl.SSLCertVerificationError(1, "certificate verify failed"))
        return Resp()
    ca = tmp_path / "cert.pem"
    ca.write_text("")
    made = []
    monkeypatch.setattr(fleet, "SYSTEM_CA", str(ca))
    monkeypatch.setattr(ssl, "create_default_context", lambda cafile=None: made.append(cafile) or "ctx")
    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    assert fleet._approval_http("https://x", "GET", "/api/approvals") == {"ok": True}
    assert calls == [None, "ctx"] and made == [str(ca)]  # verified against the system bundle
    # No bundle on disk: the failure stands. A refused connection is never retried.
    monkeypatch.setattr(fleet, "SYSTEM_CA", str(tmp_path / "missing.pem"))
    with pytest.raises(urllib.error.URLError):
        fleet._approval_http("https://x", "GET", "/api/approvals")

    def refused(req, timeout=None, context=None):
        calls.append("refused")
        raise urllib.error.URLError(ConnectionRefusedError(61, "refused"))
    monkeypatch.setattr(fleet, "SYSTEM_CA", str(ca))
    monkeypatch.setattr(urllib.request, "urlopen", refused)
    del calls[:]
    with pytest.raises(urllib.error.URLError):
        fleet._approval_http("https://x", "GET", "/api/approvals")
    assert calls == ["refused"]


# ------------------------------------------- pairing is asked on every Mac's screen

class _Pipe:
    def __init__(self, text="", delay=0.0, gate=None):
        self.text, self.delay, self.gate, self.closed = text, delay, gate, False

    def read(self):
        if self.gate is not None:
            self.gate.wait(5)
            return ""
        time.sleep(self.delay)
        return self.text

    def close(self):
        self.closed = True
        if self.gate is not None:
            self.gate.set()


def _all_macs_popen(monkeypatch, remote_reply, remote_delay=0.2):
    made = {"local": [], "ssh": []}

    class P:
        def __init__(self, args, **kw):
            self.args, self.returncode = list(args), None
            self.killed = threading.Event()
            if args[0] == "ssh":
                gate = threading.Event() if remote_reply is None else None
                self.stdin, self.stdout = _Pipe(gate=gate), _Pipe(remote_reply or "", remote_delay, gate)
                self.stdin.gate = gate
                made["ssh"].append(self)
            else:
                made["local"].append(self)

        def communicate(self, timeout=None):  # the local dialog: nobody clicks it
            self.killed.wait(10)
            return "", ""

        def poll(self):
            return self.returncode

        def wait(self, timeout=None):
            self.returncode = 0
            return 0

        def kill(self):
            self.killed.set()
            self.returncode = -9
    monkeypatch.setattr(subprocess, "Popen", P)
    return made


def test_pairing_dialog_opens_on_every_mac_and_any_screen_can_allow(ap, monkeypatch):
    """He is rarely at the Mac that runs the bridge. With all_macs the same dialog opens on
    every Mac in hosts.json over ssh; a click on any screen answers and the others close."""
    monkeypatch.setattr(fleet, "_hosts", lambda: {"bluemac": {"ssh": "bluemac@bluemac"},
                                                  "redmac": {"ssh": "self"}})
    made = _all_macs_popen(monkeypatch, json.dumps({"outcome": "allow", "machine": "bluemac"}))
    res = fleet._ask_approval("Pair iPhone with code 4821? It's \"his\".", 60, kind="pair_device",
                              title="pair device iPhone, code 4821", all_macs=True)
    assert res["outcome"] == "allow" and res["via"] == "dialog"
    assert res["detail"] == "allowed on bluemac's screen"
    (ssh,) = made["ssh"]  # this Mac is not asked over ssh
    assert ssh.args[:1] == ["ssh"] and "bluemac@bluemac" in ssh.args
    assert "gui-dialog 60 " in ssh.args[-1] and "4821" in ssh.args[-1]
    assert made["local"][0].killed.is_set()  # this Mac's own dialog is closed
    assert ssh.stdin.closed
    assert "any of your Macs' screens (redmac, bluemac)" in ap["alerts"][0]["msg"]
    row = json.loads(ap["log"].read_text().splitlines()[-1])
    assert row["outcome"] == "allow" and row["answered_via"] == "dialog" and "bluemac" in row["detail"]


def test_other_macs_are_asked_only_for_pairing_and_a_dead_mac_changes_nothing(ap, monkeypatch):
    monkeypatch.setattr(fleet, "_hosts", lambda: {"bluemac": {"ssh": "bluemac@bluemac"}})
    made = _all_macs_popen(monkeypatch, "ssh: connect to host bluemac: Operation timed out")
    ap_local = {"n": 0}
    orig = made  # a normal approval: no ssh at all
    t = threading.Thread(target=lambda: ap_local.update(r=fleet._ask_approval("Create persona 'X'?", 10)), daemon=True)
    t.start()
    assert _wait_for(lambda: made["local"])
    time.sleep(0.3)
    assert made["ssh"] == []
    made["local"][0].kill()
    t.join(5)
    # Pairing with an unreachable Mac: it is skipped, and this Mac's dialog still decides.
    made["local"].clear()
    out = {}
    t = threading.Thread(target=lambda: out.update(fleet._ask_approval("Pair?", 10, all_macs=True)), daemon=True)
    t.start()
    assert _wait_for(lambda: made["ssh"] and made["local"])
    time.sleep(0.5)
    assert t.is_alive() and "outcome" not in out  # garbage from ssh decided nothing
    made["local"][0].kill()
    t.join(5)
    assert out["outcome"] in ("error", "no_answer") and orig is made


def test_gui_dialog_runs_in_the_screen_session_and_cleans_up(ap, monkeypatch, capsys):
    """fleet.py gui-dialog (run over ssh on the other Macs): the dialog is a one-off job in
    the GUI session; the click comes back as JSON; the job and its files are removed."""
    import plistlib
    calls = []

    def run(args, **kw):
        calls.append(list(args))
        if args[:2] == ["launchctl", "bootstrap"]:
            job = plistlib.loads(Path(args[3]).read_bytes())
            assert job["ProgramArguments"][0] == "/usr/bin/osascript"
            script = job["ProgramArguments"][-1]
            assert "Pair iPhone with code 4821?" in script and "default button" not in script
            assert "giving up after 30" in script
            Path(job["StandardOutPath"]).write_text("button returned:Allow, gave up:false\n")
        return subprocess.CompletedProcess(args, 0, stdout="", stderr="")
    monkeypatch.setattr(subprocess, "run", run)
    monkeypatch.setattr(fleet.sys.stdin, "isatty", lambda: True, raising=False)
    fleet.cmd_gui_dialog(["30", "Pair iPhone with code 4821?"])
    out = json.loads(capsys.readouterr().out)
    assert out["outcome"] == "allow" and out["machine"] == "redmac"
    assert calls[0][:2] == ["launchctl", "bootstrap"] and calls[0][2].startswith("gui/")
    assert calls[-1][:2] == ["launchctl", "bootout"]
    assert list((ap["log"].parent / "dialogs").iterdir()) == []

    def no_gui(args, **kw):
        calls.append(list(args))
        return subprocess.CompletedProcess(args, 5 if "bootstrap" in args else 0, stdout="", stderr="Bootstrap failed: 5")
    monkeypatch.setattr(subprocess, "run", no_gui)
    fleet.cmd_gui_dialog(["30", "Pair?"])
    out = json.loads(capsys.readouterr().out)
    assert out["outcome"] == "error" and "no screen session" in out["detail"]
