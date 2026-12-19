import asyncio
import asyncio.base_events
import asyncio.runners
import importlib.util
import sys
from pathlib import Path

import os

import pytest

# The product's own tests never depend on an extension (same as fleet/tests/conftest.py): the house
# extension has its own suite under extensions/house/tests/bridge, which switches them back on.
os.environ["AO_EXTENSIONS"] = "off"

# ------------------------------------------------------------------ a test's loop closes in seconds
# Dec 9, 2026: the deploy's test run stopped for good twice in one test's teardown. pytest-asyncio
# closes each test's loop with asyncio.Runner.close, which on Python 3.11 cancels the tasks still
# running and then waits for them, and for the default executor, with no limit at all. A task that
# does not end on cancel (it swallows CancelledError or waits on something that never comes) held
# the whole run idle at 0% CPU until the deploy's 20 minute limit. Here both waits are bounded:
# after LOOP_CLOSE_S the test fails with the tasks (or threads) still alive, named, and the run goes on.
LOOP_CLOSE_S = 5.0


def _where(task) -> str:
    frames = task.get_stack(limit=1)
    at = f" at {frames[0].f_code.co_filename.rsplit('/', 1)[-1]}:{frames[0].f_lineno}" if frames else ""
    coro = task.get_coro()
    return f"{task.get_name()} ({getattr(coro, '__qualname__', coro)}{at})"


def _bounded_cancel_all_tasks(loop):
    to_cancel = asyncio.all_tasks(loop)
    if not to_cancel:
        return
    for task in to_cancel:
        task.cancel()
    done, pending = loop.run_until_complete(asyncio.wait(to_cancel, timeout=LOOP_CLOSE_S))
    for task in done:  # as asyncio's own: an error a cancelled task raised is reported, not lost
        if not task.cancelled() and task.exception() is not None:
            loop.call_exception_handler({"message": "unhandled exception during the test loop's shutdown",
                                         "exception": task.exception(), "task": task})
    if pending:
        pytest.fail(f"{len(pending)} task(s) still running {LOOP_CLOSE_S:g} s after the test's loop cancelled "
                    f"them (each must end on cancel): " + "; ".join(sorted(_where(t) for t in pending)),
                    pytrace=False)


async def _bounded_shutdown_default_executor(self, *a, **kw):
    """asyncio's own, but its wait is bounded. Not a wrapper: on 3.11 the original joins its helper
    thread in a `finally`, so cancelling it blocks just the same."""
    import threading
    self._executor_shutdown_called = True
    ex = self._default_executor
    if ex is None:
        return
    done = self.create_future()

    def finished():
        if not done.done():
            done.set_result(None)

    def work():
        ex.shutdown(wait=True)
        try:
            self.call_soon_threadsafe(finished)
        except RuntimeError:  # the loop was closed meanwhile (the bound below fired)
            pass
    threading.Thread(target=work, name="test-loop-executor-shutdown", daemon=True).start()
    try:
        await asyncio.wait_for(done, LOOP_CLOSE_S)
    except asyncio.TimeoutError:
        busy = [t.name for t in threading.enumerate() if t.name.startswith("asyncio_")]
        pytest.fail(f"a to_thread / run_in_executor call still running {LOOP_CLOSE_S:g} s after the test "
                    f"ended (threads {busy}); a blocking call needs a timeout", pytrace=False)


asyncio.runners._cancel_all_tasks = _bounded_cancel_all_tasks
asyncio.base_events.BaseEventLoop.shutdown_default_executor = _bounded_shutdown_default_executor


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
# rows into the live messages.jsonl before this (2026-11-25).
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
def _owner_named_casey(request, monkeypatch):
    """This install's owner (voice/config/site.json owner_name, gitignored) is Casey in every test
    of this suite, so a text that names him reads the same on every checkout, with or without a
    site.json. Another suite that reuses this conftest by path keeps its own install's owner."""
    if Path(__file__).resolve().parent not in Path(str(request.node.fspath)).resolve().parents:
        return
    from app import site
    monkeypatch.setitem(site.SITE, "owner_name", "Casey")


@pytest.fixture(autouse=True)
def _no_real_tmux(monkeypatch):
    """Keep tests hermetic: never look at the machine's real tmux panes."""
    async def none(agents, own_pids, tmux, *a, **kw):
        return {}
    monkeypatch.setattr("app.sessions.find_panes", none)


@pytest.fixture(autouse=True)
def _no_real_fast_ack(monkeypatch):
    """Never a real `claude` for the quick acknowledgement (fastack.py); its tests fake the CLI."""
    monkeypatch.setenv("FLEETVOICE_FAST_ACK", "0")


@pytest.fixture(autouse=True)
def _no_real_personas(monkeypatch):
    monkeypatch.setattr("app.sessions.personas", lambda *a, **kw: [])


@pytest.fixture(autouse=True)
def _no_real_shown_names(monkeypatch):
    """The owner-facing name table (shownnames.py) never reads this Mac's real name map; a test
    that wants one sets shownnames._STATE["table"]."""
    from app import shownnames
    monkeypatch.setattr(shownnames, "_names_map", lambda: {})
    monkeypatch.setattr(shownnames, "_STATE", {"at": 0.0, "table": None, "mgr": None})


@pytest.fixture(autouse=True)
def expected_names(monkeypatch):
    """A confirmed rename never starts a real fleet.py expected-name: the args are kept here."""
    runs = []
    monkeypatch.setattr("app.rename.expected_name_runner", runs.append)
    return runs


@pytest.fixture(autouse=True)
def _no_real_name_reports(monkeypatch, tmp_path):
    """The name check's quiet reports (namecheck.send) never start a real fleet.py msg, and what
    was reported is kept in the test's own folder, never this Mac's fleet state."""
    sent = []
    monkeypatch.setattr("app.namecheck.SHARED_STATE", tmp_path / "fleet-state" / "namecheck-reported.json")

    async def record(text):
        sent.append(text)
    monkeypatch.setattr("app.namecheck.send", record)
    return sent


@pytest.fixture(autouse=True)
def _own_tts_cache_and_log(monkeypatch, tmp_path):
    """Each test starts with no kept clips, and the TTS timing log is the test's own file."""
    monkeypatch.setenv("FLEETVOICE_TTS_LOG", str(tmp_path / "tts.log"))
    monkeypatch.setenv("FLEETVOICE_RELIABILITY_LOG", str(tmp_path / "reliability.jsonl"))
    from app import proxy
    proxy.tts_cache_clear()
    yield
    proxy.tts_cache_clear()


@pytest.fixture(autouse=True)
def _no_real_clear_start(monkeypatch):
    """The app's Clear marks it on the session's Mac with `fleet.py clear-start` (F-082): never
    a real fleet.py or ssh from a test. The calls are kept on the fake for tests that look."""
    calls = []

    async def fake(target, machine, args, timeout):
        calls.append((target, machine, list(args)))
        if args[:2] == ["clear-start", "mark"]:
            return 0, '{"ok": true, "id": "mark%d", "start_message": true}' % len(calls)
        return 0, '{"ok": true}'
    fake.calls = calls
    monkeypatch.setattr("app.sessions._clear_start_exec", fake)
    return fake


@pytest.fixture(autouse=True)
def _no_real_remote_machines(monkeypatch):
    monkeypatch.setattr("app.remote.load_hosts", lambda *a, **kw: {})


@pytest.fixture(autouse=True)
def _no_real_deep_him(monkeypatch):
    """The roster's one-time deeper look for his latest turn on another Mac (sessions.py
    _him_deep_remote) ran a real `ssh graymac` from any test whose roster had a live remote row
    (test_rename's remote rename test made two). Cancelled mid-ssh when the test's loop closed,
    it hung the deploy's test run for good on Dec 9, 2026 (12:25 PM and 1:53 PM). Offline here:
    the Mac "did not answer"; tests of the deeper look set mgr.him_deep_runner themselves."""
    async def offline(target, sids, timeout=30):
        return None
    monkeypatch.setattr("app.remote.deep_him", offline)


@pytest.fixture(autouse=True)
def _no_real_ssh(monkeypatch):
    """No test reaches another Mac: an `ssh` started through asyncio fails at once as if the Mac
    could not be reached (OSError, which every ssh path here handles). A full run on Dec 9, 2026
    found test_paneprompts' remote screen test running a real `ssh u@bluemac` three times, besides
    the deeper look above. Tests that need an answer fake ssh, ssh_argv or the caller themselves
    (a test's own monkeypatch of create_subprocess_exec replaces this one)."""
    import os
    real = asyncio.create_subprocess_exec

    async def guarded(program, *args, **kw):
        if os.path.basename(str(program)) == "ssh":
            raise OSError("a bridge test tried to reach another Mac over ssh")
        return await real(program, *args, **kw)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", guarded)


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
    and send Casey a real alert (pairing asks, tamper alerts)."""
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
def _no_real_explainer(monkeypatch):
    """The permission prompt explainer (app/explain.py) never runs fleet.py or claude from a
    test: its default runner answers "no explanation" (test_explain.py installs its own)."""
    async def offline(req):
        return {"ok": False, "error": "offline in tests"}
    monkeypatch.setattr("app.explain.run_fleet", offline)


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
    """Never read the Mac's Keychain (secureShare) or reach Apple's push servers from a test:
    the APNs key reads as missing and curl refuses, unless a test installs its own fakes."""
    monkeypatch.setattr("app.apns.run_secureshare", lambda *a, **kw: None)

    async def refuse(*a, **kw):
        raise AssertionError("a bridge test tried to run curl (Apple push)")
    monkeypatch.setattr("app.apns._run", refuse)


@pytest.fixture(autouse=True)
def _no_real_fleet_notices(monkeypatch):
    """Dec 12: his answer starts `fleet.py loop-tracked` (a fleet read and real fleet messages to the
    agents that track the loop). Never from a test: a no-op here unless a test installs its own."""
    monkeypatch.setattr("app.loopfeed.tell_trackers", lambda *a, **kw: False)
    # An errands run starting or ending tells the to-do agent (fleet.py errands-note): never from a test.
    monkeypatch.setattr("app.errands.notify_owner", lambda *a, **kw: False)
