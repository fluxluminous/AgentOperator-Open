"""Keychain reads never prompt (bluemac, 2026-11-18: a background `fleet.py quota` put
"security wants to use the login keychain" on Casey's screen while the keychain was
locked). Every read goes through fleet/keychain.py, which checks the lock state with
SecKeychainGetStatus first and skips `security` when locked.

Nothing here touches a real keychain: the frameworks and `security` are fakes.

Run: backend/.venv/bin/python -m pytest fleet/tests/test_keychain.py -q
"""
import ctypes
import json
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import keychain  # noqa: E402

# The real functions, kept before conftest replaces them for every test.
REAL_UNLOCKED = keychain.login_keychain_unlocked
REAL_INTERACTIVE = keychain.interactive
REAL_RUN = keychain._run
REAL_FLEET_TOKEN = fleet._keychain_token
DUMMY = "not-a-real-token"


class Done:
    def __init__(self, rc=0, out="", err=""):
        self.returncode, self.stdout, self.stderr = rc, out, err


@pytest.fixture
def mac(monkeypatch):
    """A Mac with a person at a terminal: the lock-state rules below apply."""
    monkeypatch.setattr(keychain.sys, "platform", "darwin")
    monkeypatch.setattr(keychain, "interactive", lambda: True)


@pytest.fixture
def background(monkeypatch):
    """A Mac, no terminal (launchd, statusline, hook, MCP): the real interactive()
    sees no tty, and the lock check and `security` must never be reached."""
    monkeypatch.setattr(keychain.sys, "platform", "darwin")
    monkeypatch.delenv("FLEET_NO_KEYCHAIN", raising=False)
    monkeypatch.setattr(keychain, "interactive", REAL_INTERACTIVE)
    monkeypatch.setattr(keychain.os, "isatty", lambda fd: False)
    probes = {"lock_checks": 0, "frameworks": 0}

    def lock_check():
        probes["lock_checks"] += 1
        return True

    def frameworks():
        probes["frameworks"] += 1
        raise AssertionError("no terminal, yet the Security framework was opened")
    monkeypatch.setattr(keychain, "login_keychain_unlocked", lock_check)
    monkeypatch.setattr(keychain, "_frameworks", frameworks)
    return probes


@pytest.fixture
def calls(monkeypatch):
    """The `security` argv lists run, answered by `answer` (a Done or an exception)."""
    seen = {"argv": [], "answer": Done(0, DUMMY + "\n")}

    def run(cmd):
        seen["argv"].append(cmd)
        a = seen["answer"]
        if isinstance(a, BaseException):
            raise a
        return a(cmd) if callable(a) else a
    monkeypatch.setattr(keychain, "_run", run)
    return seen


# ------------------------------------------------------------ lock state

class FakeSec:
    def __init__(self, open_rc=0, status_rc=0, flags=7):
        self.open_rc, self.status_rc, self.flags, self.released = open_rc, status_rc, flags, 0

    def SecKeychainOpen(self, path, ref):
        ref._obj.value = 1234
        return self.open_rc

    def SecKeychainGetStatus(self, ref, status):
        status._obj.value = self.flags
        return self.status_rc


class FakeCF:
    def __init__(self, sec):
        self.sec = sec

    def CFRelease(self, ref):
        self.sec.released += 1


def _with(monkeypatch, tmp_path, sec, keychain_file=True):
    monkeypatch.setattr(keychain.Path, "home", lambda: tmp_path)
    if keychain_file:
        (tmp_path / "Library" / "Keychains").mkdir(parents=True)
        (tmp_path / "Library" / "Keychains" / "login.keychain-db").write_text("")
    monkeypatch.setattr(keychain, "_frameworks", lambda: (sec, FakeCF(sec)))


def test_unlocked_keychain_reads_as_unlocked(mac, monkeypatch, tmp_path):
    sec = FakeSec(flags=7)
    _with(monkeypatch, tmp_path, sec)
    assert REAL_UNLOCKED() is True
    assert sec.released == 1


def test_locked_keychain_reads_as_locked(mac, monkeypatch, tmp_path):
    sec = FakeSec(flags=6)  # read and write permission, no unlock bit
    _with(monkeypatch, tmp_path, sec)
    assert REAL_UNLOCKED() is False
    assert sec.released == 1


@pytest.mark.parametrize("sec", [FakeSec(open_rc=-25294), FakeSec(status_rc=-25294)])
def test_any_framework_error_counts_as_locked(mac, monkeypatch, tmp_path, sec):
    _with(monkeypatch, tmp_path, sec)
    assert REAL_UNLOCKED() is False


def test_no_login_keychain_file_counts_as_locked(mac, monkeypatch, tmp_path):
    _with(monkeypatch, tmp_path, FakeSec(), keychain_file=False)
    assert REAL_UNLOCKED() is False


def test_framework_that_will_not_load_counts_as_locked(mac, monkeypatch, tmp_path):
    def boom():
        raise OSError("no Security.framework")
    monkeypatch.setattr(keychain, "_frameworks", boom)
    assert REAL_UNLOCKED() is False


def test_not_a_mac_never_asks(monkeypatch, calls):
    monkeypatch.setattr(keychain.sys, "platform", "linux")
    assert REAL_UNLOCKED() is False
    assert keychain.read("svc", "acct") == ("", "not a Mac")
    assert calls["argv"] == []


def test_the_real_frameworks_load_on_this_mac():
    # Loading the libraries and their signatures asks nothing; no keychain is opened here.
    if sys.platform != "darwin":
        pytest.skip("macOS only")
    sec, cf = keychain._frameworks()
    assert sec.SecKeychainGetStatus.restype is ctypes.c_int32


# ------------------------------------------------------------ read

def test_locked_keychain_is_never_read(mac, monkeypatch, calls):
    monkeypatch.setattr(keychain, "login_keychain_unlocked", lambda: False)
    assert keychain.read("svc", "acct") == ("", "keychain is locked")
    assert calls["argv"] == []


def test_unlocked_keychain_is_read_with_a_timeout_and_no_stdin(mac, monkeypatch):
    monkeypatch.setattr(keychain, "login_keychain_unlocked", lambda: True)
    seen = {}

    def run(cmd, **kw):
        seen.update(cmd=cmd, **kw)
        return Done(0, DUMMY + "\n")
    monkeypatch.setattr(keychain.subprocess, "run", run)
    monkeypatch.setattr(keychain, "_run", REAL_RUN)
    assert keychain.read("svc", "acct") == (DUMMY, "")
    assert seen["cmd"] == ["/usr/bin/security", "find-generic-password", "-s", "svc", "-a", "acct", "-w"]
    assert seen["timeout"] == keychain.TIMEOUT and seen["stdin"] is subprocess.DEVNULL


def test_presence_check_reads_no_secret(mac, monkeypatch, calls):
    monkeypatch.setattr(keychain, "login_keychain_unlocked", lambda: True)
    assert keychain.read("svc", "fleet", password=False) == ("", "")
    assert "-w" not in calls["argv"][0]


def test_timeout_is_a_plain_failure(mac, monkeypatch, calls):
    monkeypatch.setattr(keychain, "login_keychain_unlocked", lambda: True)
    calls["answer"] = subprocess.TimeoutExpired(["security"], keychain.TIMEOUT)
    assert keychain.read("svc") == ("", "keychain read timed out")


def test_missing_security_tool_is_a_plain_failure(mac, monkeypatch, calls):
    monkeypatch.setattr(keychain, "login_keychain_unlocked", lambda: True)
    calls["answer"] = FileNotFoundError("/usr/bin/security")
    assert keychain.read("svc") == ("", "security tool not found")


def test_locked_after_the_check_reads_as_locked(mac, monkeypatch, calls):
    monkeypatch.setattr(keychain, "login_keychain_unlocked", lambda: True)
    calls["answer"] = Done(51, "", "security: SecKeychainSearchCopyNext: User interaction is not allowed.")
    assert keychain.read("svc") == ("", "keychain is locked")


def test_missing_item(mac, monkeypatch, calls):
    monkeypatch.setattr(keychain, "login_keychain_unlocked", lambda: True)
    calls["answer"] = Done(44, "", "security: SecKeychainSearchCopyNext: The specified item could not be found.")
    assert keychain.read("svc") == ("", "no such item")


# ------------------------------------------------------------ Claude Code login

def test_claude_token_names_the_user_account_first(mac, monkeypatch, calls):
    monkeypatch.setattr(keychain, "login_keychain_unlocked", lambda: True)
    monkeypatch.setattr(keychain.getpass, "getuser", lambda: "someone")
    calls["answer"] = Done(0, json.dumps({"claudeAiOauth": {"accessToken": DUMMY}}))
    assert keychain.claude_code_token() == (DUMMY, "")
    assert calls["argv"][0][-3:] == ["-a", "someone", "-w"]


def test_claude_token_locked_stops_at_once(mac, monkeypatch, calls):
    monkeypatch.setattr(keychain, "login_keychain_unlocked", lambda: False)
    assert keychain.claude_code_token() == ("", "keychain is locked")
    assert calls["argv"] == []


# ------------------------------------------------------------ quota degrades plainly

def test_quota_with_a_locked_keychain_says_so_and_keeps_the_last_numbers(mac, monkeypatch, tmp_path, calls):
    monkeypatch.setattr(keychain, "login_keychain_unlocked", lambda: False)
    monkeypatch.setattr(fleet, "QUOTA_CACHE", tmp_path / "quota-cache.json")
    import urllib.request

    def no_net(*a, **k):
        raise AssertionError("no token, so no request")
    monkeypatch.setattr(urllib.request, "urlopen", no_net)
    raw = {"five_hour": {"utilization": 12, "resets_at": None},
           "seven_day": {"utilization": 34, "resets_at": None}, "limits": []}
    (tmp_path / "quota-cache.json").write_text(json.dumps(
        {"raw": raw, "fetched_at": 1000.0, "attempted_at": 0}))
    out = fleet._quota()
    assert out["error"] == "keychain is locked"
    assert out["rows"] and out["fetched_at"]          # last good numbers still served
    assert calls["argv"] == []                         # security never ran
    saved = json.loads((tmp_path / "quota-cache.json").read_text())
    assert saved["backoff_until"] == 0 and saved["attempted_at"] > 1000  # next try after the usual 10 min


def test_quota_command_prints_the_reason_without_a_traceback(mac, monkeypatch, tmp_path, calls, capsys):
    monkeypatch.setattr(keychain, "login_keychain_unlocked", lambda: False)
    monkeypatch.setattr(fleet, "QUOTA_CACHE", tmp_path / "quota-cache.json")
    fleet.cmd_quota([])
    out = capsys.readouterr().out
    assert "no data yet; last call: keychain is locked" in out
    assert calls["argv"] == []


def test_fleet_token_read_goes_through_the_guard(mac, monkeypatch, calls):
    monkeypatch.setattr(fleet.sys, "platform", "darwin")
    monkeypatch.setattr(keychain, "login_keychain_unlocked", lambda: False)
    monkeypatch.setitem(fleet._KEYCHAIN_CACHE, "at", 0.0)
    assert REAL_FLEET_TOKEN() == ""
    assert calls["argv"] == []
    monkeypatch.setattr(keychain, "login_keychain_unlocked", lambda: True)
    monkeypatch.setitem(fleet._KEYCHAIN_CACHE, "at", 0.0)
    assert REAL_FLEET_TOKEN() == DUMMY
    assert calls["argv"][-1][-4:] == [fleet.KEYCHAIN_SERVICE, "-a", "fleet", "-w"]


# ------------------------------------------------------------ no terminal: never touch the keychain
# bluemac, 2026-11-18: the dialog came back after the lock check shipped. Rule now: a
# process with no terminal never runs `security`, not even to check the lock.

@pytest.mark.parametrize("tty0,tty2", [(False, False), (True, False), (False, True)])
def test_interactive_needs_stdin_and_stderr_terminals(monkeypatch, tty0, tty2):
    monkeypatch.delenv("FLEET_NO_KEYCHAIN", raising=False)
    monkeypatch.setattr(keychain.os, "isatty", lambda fd: {0: tty0, 2: tty2}.get(fd, False))
    assert REAL_INTERACTIVE() is False


def test_interactive_person_at_a_terminal(monkeypatch):
    monkeypatch.delenv("FLEET_NO_KEYCHAIN", raising=False)
    monkeypatch.setattr(keychain.os, "isatty", lambda fd: True)
    assert REAL_INTERACTIVE() is True
    monkeypatch.setenv("FLEET_NO_KEYCHAIN", "1")
    assert REAL_INTERACTIVE() is False


def test_no_terminal_never_runs_security(background, monkeypatch):
    ran = []

    def spy_run(*a, **k):
        ran.append(a)
        raise AssertionError("security ran without a terminal")
    monkeypatch.setattr(keychain.subprocess, "run", spy_run)
    monkeypatch.setattr(keychain, "_run", REAL_RUN)  # the real path, down to subprocess.run
    assert keychain.read("svc", "acct") == ("", keychain.NO_TERMINAL)
    assert keychain.read("svc", "fleet", password=False) == ("", keychain.NO_TERMINAL)
    assert keychain.claude_code_token() == ("", keychain.NO_TERMINAL)
    assert ran == []
    assert background == {"lock_checks": 0, "frameworks": 0}


def test_background_quota_keeps_the_cache_and_never_runs_security(background, monkeypatch, tmp_path):
    ran = []
    monkeypatch.setattr(keychain.subprocess, "run", lambda *a, **k: ran.append(a))
    monkeypatch.setattr(keychain, "_run", REAL_RUN)
    monkeypatch.setattr(fleet, "QUOTA_CACHE", tmp_path / "quota-cache.json")
    import urllib.request

    def no_net(*a, **k):
        raise AssertionError("no token, so no request")
    monkeypatch.setattr(urllib.request, "urlopen", no_net)
    raw = {"five_hour": {"utilization": 12, "resets_at": None},
           "seven_day": {"utilization": 34, "resets_at": None}, "limits": []}
    (tmp_path / "quota-cache.json").write_text(json.dumps(
        {"raw": raw, "fetched_at": 1000.0, "attempted_at": 0}))
    out = fleet._quota(refresh=True)
    assert out["error"].startswith("not refreshed in the background")
    assert out["rows"] and out["age_min"] > 0      # last numbers served, visibly old
    assert ran == [] and background["lock_checks"] == 0


def test_background_fleet_token_never_runs_security(background, monkeypatch):
    ran = []
    monkeypatch.setattr(keychain.subprocess, "run", lambda *a, **k: ran.append(a))
    monkeypatch.setattr(keychain, "_run", REAL_RUN)
    monkeypatch.setattr(fleet.sys, "platform", "darwin")
    monkeypatch.setitem(fleet._KEYCHAIN_CACHE, "at", 0.0)
    assert REAL_FLEET_TOKEN() == ""
    assert ran == [] and background["lock_checks"] == 0
