import importlib.util
import os
import sys
from pathlib import Path

import pytest


def _live_guard():
    """fleet/tests/live_guard.py, loaded once per process as "ao_live_guard" (shared with
    voice/bridge/tests/conftest.py). See its docstring."""
    if "ao_live_guard" not in sys.modules:
        spec = importlib.util.spec_from_file_location(
            "ao_live_guard", Path(__file__).resolve().parent / "live_guard.py")
        sys.modules["ao_live_guard"] = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sys.modules["ao_live_guard"])
    return sys.modules["ao_live_guard"]


# Before any test module imports fleet: HOME is a temp folder for the whole session (so
# every path fleet derives from it at import, and every child process, stays out of the
# live ~/.agentoperator) and writes under the real one are refused.
_live_guard().install()

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

# The product's suite tests the product alone, also in a checkout that holds an extension:
# extensions test themselves (their conftest switches them back on after loading this one).
os.environ["AO_EXTENSIONS"] = "off"


@pytest.fixture(autouse=True)
def _never_live_state():
    """Fails the test that tried to change live fleet state, even if the code it ran caught
    the refusal."""
    guard = _live_guard()
    guard.check()  # a write outside any test (collection, a session fixture) shows up here
    yield
    guard.check()


@pytest.fixture(autouse=True)
def _own_pane_locks(monkeypatch, tmp_path):
    """Pane locks (panesend.py) go in the test's own folder, never ~/.agentoperator."""
    import panesend
    monkeypatch.setattr(panesend, "LOCK_DIR", tmp_path / "pane-locks")


@pytest.fixture(autouse=True)
def _own_claude_json(monkeypatch, tmp_path):
    """Folder pre-trust (_pre_trust) writes the test's own file, never the real ~/.claude.json."""
    import fleet
    monkeypatch.setattr(fleet, "CLAUDE_JSON", tmp_path / "claude.json")


@pytest.fixture(autouse=True)
def _own_permission_mode_files(monkeypatch, tmp_path):
    """The permission mode cache, the last-agent record and Claude's settings are the
    test's own files, never the real ones."""
    import fleet
    monkeypatch.setattr(fleet, "PERMISSION_MODES_CACHE", tmp_path / "permission-modes.json")
    monkeypatch.setattr(fleet, "NEWAGENT_LAST", tmp_path / "newagent-last.json")
    monkeypatch.setattr(fleet, "CLAUDE_SETTINGS", tmp_path / "claude-settings.json")
    # fleet/config.json (this Mac's chosen default among others) is the test's own, absent
    # unless a test writes it: as in a fresh checkout, never the real file
    monkeypatch.setattr(fleet, "FLEET_CONFIG", tmp_path / "fleet-config.json")
    # the first-setup permission question and the restart roll keep their records here too
    monkeypatch.setattr(fleet, "PERMISSION_QUESTION_STATE", tmp_path / "permission-question.json")
    monkeypatch.setattr(fleet, "PERMISSION_RESTART_STATUS", tmp_path / "permission-restart.json")
    monkeypatch.setattr(fleet, "PERMISSION_RESTART_LOG", tmp_path / "permission-restart.log")
    # the owner-facing name table (_name_table) is built fresh per test, from the test's own files
    monkeypatch.setattr(fleet, "_NAME_TABLE", {})
    monkeypatch.setattr(fleet, "SHOWN_NAMES_SEEN", tmp_path / "shown-names-seen.json")
    monkeypatch.setattr(fleet, "SHOWN_NAMES_LOG", tmp_path / "shown-names.jsonl")


@pytest.fixture(autouse=True)
def _owner_operator(monkeypatch, tmp_path_factory):
    """Every test runs with an operator that has its own job description (an owner's
    OPERATOR.md, a file of the test's own), the same in a private checkout (docs/OPERATOR.md)
    and in the public one (no such file): so no test gets the stock operator's extras (shown
    name, support agent, setup question) unless it asks for them. The gate tests in
    test_support_agent.py remove it to get a stock install."""
    import fleet
    own = tmp_path_factory.mktemp("owner")  # beside the test's tmp_path, never inside it
    doc = own / "OPERATOR.md"
    doc.write_text("# The owner's own operator\n")
    monkeypatch.setattr(fleet, "OWNER_OPERATOR_DOC", doc)
    monkeypatch.setattr(fleet, "OWNER_OVERLAY", own / "overlay")
    monkeypatch.setattr(fleet, "SYSTEM_AGENT_HOME", own / "system-agent")


@pytest.fixture(autouse=True)
def _own_auth_probe_cache(monkeypatch, tmp_path):
    """The login check's 2 minute cache is the test's own. With the real one, a real
    `fleet.py launch-line` or revive on this Mac just before a run changed what
    test_secret_argv's launches looked like."""
    import fleet
    monkeypatch.setattr(fleet, "AUTH_PROBE_CACHE", tmp_path / "auth-probe.json")


@pytest.fixture(autouse=True)
def _no_real_tmux_jobs(monkeypatch):
    """No test runs a shell job in a real tmux server unless it names a private socket
    (-L/-S). The login check runs `tmux run-shell -b` through Popen (2026-12-04, after a
    run-shell crash took down the live server), so a fixture that fakes only
    subprocess.run would otherwise reach this Mac's live server. A subclass, so code that
    checks isinstance(..., subprocess.Popen) still works; test fakes replace it."""
    import subprocess
    real = subprocess.Popen

    class GuardedPopen(real):
        def __init__(self, args, *a, **kw):
            argv = [str(x) for x in args] if isinstance(args, (list, tuple)) else [str(args)]
            if "run-shell" in argv and not ({"-L", "-S"} & set(argv)):
                raise AssertionError("a test ran `tmux run-shell` on the live tmux server")
            super().__init__(args, *a, **kw)
    monkeypatch.setattr(subprocess, "Popen", GuardedPopen)


@pytest.fixture(autouse=True)
def _own_launch_records(monkeypatch, tmp_path):
    """Persona writes keep launch records in step (_note_launch_records): in the test's own
    folder, never ~/.agentoperator."""
    import fleet
    monkeypatch.setattr(fleet, "LAUNCH_RECORDS", tmp_path / "launch-records.json")


@pytest.fixture(autouse=True)
def _no_real_autowake(monkeypatch, tmp_path):
    """Automatic wakes (a message waking its recipient) keep their state in the test's own
    file and find no pane to type into, so no test can nudge a real session on this Mac.
    Tests of the wake itself (test_autowake.py) put their own fakes in place."""
    import fleet
    monkeypatch.setattr(fleet, "AUTOWAKE_STATE", tmp_path / "autowake.json")
    monkeypatch.setattr(fleet, "_wake_target",
                        lambda sid: {"why": "no pane in tests"})
    monkeypatch.setattr(fleet, "_spawn_autowake", lambda sid, watch=False: None)
    # The operator wake hold never asks the real voice bridge on this Mac.
    monkeypatch.setattr(fleet, "_owner_recording", lambda: False)


@pytest.fixture(autouse=True)
def _own_pair_lifts(monkeypatch, tmp_path):
    """Pair-limit lifts (pair_allow, fleet.py pair-allow) are the test's own file, never
    the live ~/.agentoperator/fleet/pair-allow.json."""
    import fleet
    monkeypatch.setattr(fleet, "PAIR_LIFTS", tmp_path / "pair-allow.json")


@pytest.fixture(autouse=True)
def _no_real_keychain(monkeypatch):
    """The fleet token in the login keychain (_keychain_token) is never read by a test,
    and nothing reaches the real keychain through fleet/keychain.py: it looks locked and
    `security` is never run."""
    import fleet
    import keychain
    monkeypatch.setattr(fleet, "_keychain_token", lambda: "")
    monkeypatch.setattr(keychain, "login_keychain_unlocked", lambda: False)
    monkeypatch.setattr(keychain, "interactive", lambda: False)

    def no_security(*a, **k):
        raise AssertionError("a test ran the real `security` tool")
    monkeypatch.setattr(keychain, "_run", no_security)


@pytest.fixture(autouse=True)
def _own_work_kinds(monkeypatch):
    """His kinds of work are the seed in every test, and no test asks the live voice bridge for
    them (a test that wants a list patches fleet._work_kinds_fetch or calls loops.set_work_kinds)."""
    import fleet
    import loops
    monkeypatch.setattr(fleet, "_work_kinds_fetch", lambda: None)
    monkeypatch.setattr(fleet, "_WORK_KINDS_AT", {"t": 0.0})
    monkeypatch.setattr(loops, "_KINDS", None)
    monkeypatch.setattr(loops, "_kinds_loaded", True, raising=False)


@pytest.fixture(autouse=True)
def _no_live_someday_setting(monkeypatch):
    """No test asks the live voice bridge for the somedayReview setting (the weekly review's
    lists, reviewlists.py): unset, so the default applies unless a test patches it."""
    import fleet
    monkeypatch.setattr(fleet, "_someday_review_fetch", lambda: None)


@pytest.fixture(autouse=True)
def _revive_guards_quiet(monkeypatch, tmp_path):
    """The revive guards (reviveguard.py) keep their files in the test's own folder, judge the
    clock right without git or ssh, find every conversation file present and tell nobody.
    test_reviveguard.py puts the real ones back where it tests them."""
    import fleet
    monkeypatch.setattr(fleet, "REVIVE_GUARD_STATE", tmp_path / "revive-guard.json")
    monkeypatch.setattr(fleet, "REVIVE_GUARD_LOG", tmp_path / "revive-guard.jsonl")
    monkeypatch.setattr(fleet, "CLOCK_CHECK_CACHE", tmp_path / "clock-check.json")
    monkeypatch.setattr(fleet, "CLAUDE_USER_SETTINGS", tmp_path / "claude-user-settings.json")
    monkeypatch.setattr(fleet, "_clock_gate", lambda by: "")
    monkeypatch.setattr(fleet, "_revive_transcript_exists", lambda sid: True)
    monkeypatch.setattr(fleet, "_revive_guard_tell", lambda sid, text, level: False)
