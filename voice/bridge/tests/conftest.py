import importlib.util
import sys
from pathlib import Path

import pytest


def _live_guard():
    """fleet/tests/live_guard.py, loaded once per process as "ao_live_guard" (shared with
    fleet/tests/conftest.py). See its docstring."""
    if "ao_live_guard" not in sys.modules:
        spec = importlib.util.spec_from_file_location(
            "ao_live_guard", Path(__file__).resolve().parents[3] / "fleet" / "tests" / "live_guard.py")
        sys.modules["ao_live_guard"] = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sys.modules["ao_live_guard"])
    return sys.modules["ao_live_guard"]


# Before any test module imports app or fleet: HOME is a temp folder for the whole session
# (so every path derived from it at import, and every child process, stays out of the live
# ~/.agentoperator) and writes under the real one are refused. test_priority.py wrote 686
# rows into the live messages.jsonl before this guard existed.
_live_guard().install()


@pytest.fixture(autouse=True)
def _never_live_state():
    """Fails the test that tried to change live fleet state, even if the code it ran caught
    the refusal."""
    guard = _live_guard()
    guard.check()
    yield
    guard.check()


@pytest.fixture(autouse=True)
def _no_real_tmux(monkeypatch):
    """Keep tests hermetic: never look at the machine's real tmux panes."""
    async def none(agents, own_pids, tmux, *a, **kw):
        return {}
    monkeypatch.setattr("app.sessions.find_panes", none)


@pytest.fixture(autouse=True)
def _no_real_personas(monkeypatch):
    monkeypatch.setattr("app.sessions.personas", lambda *a, **kw: [])


@pytest.fixture(autouse=True)
def _own_tts_cache_and_log(monkeypatch, tmp_path):
    """Each test starts with no kept clips, and the TTS timing log is the test's own file."""
    monkeypatch.setenv("FLEETVOICE_TTS_LOG", str(tmp_path / "tts.log"))
    from app import proxy
    proxy.tts_cache_clear()
    yield
    proxy.tts_cache_clear()


@pytest.fixture(autouse=True)
def _no_real_remote_machines(monkeypatch):
    monkeypatch.setattr("app.remote.load_hosts", lambda *a, **kw: {})


@pytest.fixture(autouse=True)
def _own_agent_key(monkeypatch, tmp_path):
    """The bridge makes ~/.agentoperator/fleet/bridge-agent.key at startup: never the real one."""
    monkeypatch.setattr("app.paneprompts.AGENT_KEY", tmp_path / "bridge-agent.key")


@pytest.fixture(autouse=True)
def _no_real_model_discovery(monkeypatch):
    """Never call /v1/models (or read the Keychain) from a test."""
    def offline():
        raise RuntimeError("offline in tests")
    monkeypatch.setattr("app.models.fetch_live", offline)


@pytest.fixture(autouse=True)
def _no_real_fleet_calls(monkeypatch):
    """Never run fleet.py from a bridge test: it would open a real dialog on the Mac's screen
    and send the owner a real alert (pairing asks, tamper alerts)."""
    async def refuse(*a, **kw):
        raise AssertionError("a bridge test tried to run fleet.py")
    monkeypatch.setattr("app.main._fleet", refuse)


@pytest.fixture(autouse=True)
def _own_approvals_log(monkeypatch, tmp_path):
    """Creates from the app log to the test's own file, never ~/.agentoperator, and never run
    fleet.py or ssh unless the test installs a fake (app.state.fleet_exec)."""
    monkeypatch.setattr("app.newagent.APPROVALS_LOG", tmp_path / "approvals.jsonl")
    monkeypatch.setattr("app.newagent.NEWAGENT_LAST", tmp_path / "newagent-last.json")
    monkeypatch.setattr("app.newagent._modes_cache", {})

    async def refuse(*a, **kw):
        raise AssertionError("a bridge test tried to run fleet.py (new agent)")
    monkeypatch.setattr("app.newagent.fleet_exec", refuse)


@pytest.fixture(autouse=True)
def _own_pane_locks(monkeypatch, tmp_path):
    """Pane locks (fleet/panesend.py) go in the test's own folder, never ~/.agentoperator."""
    monkeypatch.setattr("app.relay.PANE_LOCK_DIR", tmp_path / "locks")


@pytest.fixture(autouse=True)
def _no_real_pane_actions(monkeypatch, tmp_path):
    """Pane answers and restarts never run fleet.py or write the real approvals log."""
    async def refuse(*a, **kw):
        raise AssertionError("a bridge test tried to run fleet.py restart")
    monkeypatch.setattr("app.restarts.run_fleet", refuse)
    monkeypatch.setattr("app.paneprompts.ACTION_LOG", tmp_path / "approvals.jsonl")


@pytest.fixture(autouse=True)
def _no_real_add_a_mac(monkeypatch, tmp_path):
    """Add a Mac never runs ssh, an installer, gh or a command here unless the test installs a
    fake (app.state.addmac_transport / addmac_here / addmac_pusher); its log and lists are the
    test's own files."""
    class Refuse:
        def __init__(self, target):
            raise AssertionError("a bridge test tried to reach a Mac (add a Mac)")

    async def refuse(*a, **kw):
        raise AssertionError("a bridge test tried to run a command (add a Mac)")
    monkeypatch.setattr("app.addmac.Transport", Refuse)
    monkeypatch.setattr("app.addmac.run_here", refuse)
    monkeypatch.setattr("app.addmac.push_key", refuse)
    monkeypatch.setattr("app.addmac.APPROVALS_LOG", tmp_path / "addmac-approvals.jsonl")
    monkeypatch.setattr("app.addmac.INSTALLATIONS", tmp_path / "installations.json")


@pytest.fixture(autouse=True)
def _no_real_apple_push(monkeypatch):
    """Never run the secret helper or reach Apple's push servers from a test:
    the APNs key reads as missing and curl refuses, unless a test installs its own fakes."""
    monkeypatch.setattr("app.apns.run_secret_helper", lambda *a, **kw: None)

    async def refuse(*a, **kw):
        raise AssertionError("a bridge test tried to run curl (Apple push)")
    monkeypatch.setattr("app.apns._run", refuse)
