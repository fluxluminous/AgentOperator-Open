import importlib.util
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
    # fleet/config.json (this Mac's chosen default among others) and the permission question
    # records are the test's own, absent unless a test writes them: never the real files
    monkeypatch.setattr(fleet, "FLEET_CONFIG", tmp_path / "fleet-config.json")
    monkeypatch.setattr(fleet, "PERMISSION_QUESTION_STATE", tmp_path / "permission-question.json")
    monkeypatch.setattr(fleet, "PERMISSION_RESTART_STATUS", tmp_path / "permission-restart.json")


@pytest.fixture(autouse=True)
def _own_auth_probe_cache(monkeypatch, tmp_path):
    """The login check's 2 minute cache is the test's own. With the real one, a real
    `fleet.py launch-line` or revive on this Mac just before a run changed what
    test_secret_argv's launches looked like."""
    import fleet
    monkeypatch.setattr(fleet, "AUTH_PROBE_CACHE", tmp_path / "auth-probe.json")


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
