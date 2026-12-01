"""Protected-path policy and idle detach."""

import asyncio
import json
import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import main
from app.policy import Policy
from app.sessions import SessionManager, merge_roster
from app.voices import VoiceStore

YAML = """\
sessions:
  - tabName: AtlasBot
    tmuxName: catalogue
    cwd: ~/code/AtlasBot
    command: claude -c
  # - tabName: Commented
  #   cwd: ~/code/Commented
"""


@pytest.fixture
def home(tmp_path):
    h = tmp_path / "home"
    for d in (".agentoperator/fleet/old-job", "code/AtlasBot/sub", "code/AtlasBotX",
              "code/Commented", "code/AgentOperator/voice/scratch/demo", "code/Launcher"):
        (h / d).mkdir(parents=True)
    (h / "code/Launcher/launch-orchestrator.yaml").write_text(YAML)
    return h


def make_policy(home, minutes=30.0):
    p = Policy(orchestrator_yaml="~/code/Launcher/launch-orchestrator.yaml",
               idle_detach_minutes=minutes, home=home)
    p.allow(home / "code/AgentOperator/voice/scratch")  # SessionManager does this for its scratch root
    return p


CASES = {  # session id -> (cwd relative to home, expected block reason)
    "s-fleet": (".agentoperator/fleet/old-job", "protected path"),
    "s-bot": ("code/AtlasBot/sub", "protected path"),
    "s-scratch": ("code/AgentOperator/voice/scratch/demo", None),
    "s-missing": ("code/AgentOperator/voice/scratch/gone", "cwd missing"),
}


def test_block_reason(home):
    p = make_policy(home)
    for _, (rel, want) in CASES.items():
        assert p.block_reason(str(home / rel)) == want, rel
    assert p.is_protected("~/code/AtlasBot")  # tilde form, bot dir from the yaml
    assert not p.is_protected(str(home / "code/Launcher"))  # the launcher's own folder is not built in
    assert not p.is_protected(str(home / "code/AtlasBotX"))  # prefix is not a parent
    assert not p.is_protected(str(home / "code/Commented"))  # commented out in yaml
    assert p.block_reason(None) == "cwd missing"
    assert p.is_protected(str(home / "code/AgentOperator/voice"))  # only scratch is carved out
    assert p.is_protected(str(home / "code/AgentOperator/fleet"))


def test_policy_json_and_env(tmp_path, home, monkeypatch):
    cfg = tmp_path / "cfg"
    cfg.mkdir()
    (cfg / "policy.json").write_text(json.dumps({
        "extra_protected_paths": ["~/code/AtlasBotX"], "idle_detach_minutes": 5,
        "orchestrator_yaml": None}))
    monkeypatch.delenv("IDLE_DETACH_MINUTES", raising=False)
    p = Policy.load(cfg, home=home)
    assert p.idle_detach_minutes == 5
    assert p.is_protected(str(home / "code/AtlasBotX"))
    assert p.is_protected(str(home / ".agentoperator"))  # defaults kept
    assert not p.is_protected(str(home / "code/AtlasBot"))  # yaml disabled
    monkeypatch.setenv("IDLE_DETACH_MINUTES", "0")
    assert Policy.load(cfg, home=home).idle_detach_minutes == 0
    assert Policy.load(tmp_path / "none", home=home).idle_detach_minutes == 0  # env still wins
    monkeypatch.delenv("IDLE_DETACH_MINUTES")
    assert Policy.load(tmp_path / "none", home=home).idle_detach_minutes == 30


def test_roster_marks_protected(home, tmp_path):
    p = make_policy(home)
    infos = [{"session_id": sid, "cwd": str(home / rel)} for sid, (rel, _) in CASES.items()]
    vs = VoiceStore(tmp_path / "v.json")
    rows = {r["session_id"]: r for r in
            merge_roster([], infos, {}, vs.get, set(), block_reason=p.block_reason)}
    for sid, (_, want) in CASES.items():
        assert rows[sid]["attachable"] is (want is None), sid
        assert rows[sid]["reason"] == want, sid


@pytest.fixture
def api(tmp_path, home, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")

    async def agents():
        return []

    m = SessionManager(VoiceStore(tmp_path / "voices.json"), tmp_path / "config",
                       scratch_root=home / "code/AgentOperator/voice/scratch", agents_fetcher=agents,
                       sdk_lister=lambda: [], policy=make_policy(home))
    for sid, (rel, _) in CASES.items():
        m.meta[sid] = {"name": sid, "cwd": str(home / rel), "created": 1.0, "pending": False}
    main.app.state.mgr = m
    with TestClient(main.app) as c:
        yield c, m
    del main.app.state.mgr


def test_attach_and_send_refused_by_policy(api):
    c, m = api
    for sid, (_, want) in CASES.items():
        if want is None:
            continue
        r = c.post(f"/api/sessions/{sid}/attach")
        assert r.status_code == 409 and r.json()["reason"] == want, sid
        r = c.post(f"/api/sessions/{sid}/send", json={"text": "hi"})
        assert r.status_code == 409 and r.json()["reason"] == want, sid
        assert sid not in m.sessions
    roster = {r["session_id"]: r for r in c.get("/api/sessions").json()}
    assert roster["s-scratch"]["attachable"] is True
    assert roster["s-fleet"]["reason"] == "protected path"
    assert roster["s-missing"]["reason"] == "cwd missing"


def test_create_refuses_protected_cwd(api, home):
    c, _ = api
    body = {"cwd": str(home / "code/AtlasBot"), "allow_any_cwd": True}
    # Any folder means a session with permissions bypassed: only a paired device may ask.
    assert c.post("/api/sessions", json=body).status_code == 401
    assert c.post("/api/sessions", json=body, headers={"Authorization": "Device nope"}).status_code == 401
    _, token = c.app.state.devices.add("iPhone")
    r = c.post("/api/sessions", json=body, headers={"Authorization": f"Device {token}"})
    assert r.status_code == 409


# --------------------------------------------------------------------------
# Idle detach with a fake SDK client
# --------------------------------------------------------------------------
class FakeClient:
    instances: list["FakeClient"] = []

    def __init__(self, options):
        self.sid = options.session_id or options.resume
        self.q: asyncio.Queue = asyncio.Queue()
        self.release = asyncio.Event()
        self.closed = False
        FakeClient.instances.append(self)

    async def connect(self):
        pass

    async def disconnect(self):
        self.closed = True

    async def query(self, text):
        self.q.put_nowait(text)

    async def interrupt(self):
        pass

    async def receive_messages(self):
        from claude_agent_sdk import ResultMessage

        while True:
            text = await self.q.get()
            if text == "slow":
                await self.release.wait()
            yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1,
                                is_error=False, num_turns=1, session_id=self.sid, result="ok")


async def next_event(q, etype, timeout=5.0):
    while True:
        ev = await asyncio.wait_for(q.get(), timeout)
        if ev["type"] == etype:
            return ev


def idle_manager(tmp_path, home, monkeypatch, minutes, clock=None):
    import claude_agent_sdk

    monkeypatch.setattr(claude_agent_sdk, "ClaudeSDKClient", FakeClient)
    FakeClient.instances = []

    async def agents():
        return []

    kw = {"clock": clock} if clock else {}
    m = SessionManager(VoiceStore(tmp_path / "voices.json"), tmp_path / "config",
                       scratch_root=home / "code/AgentOperator/voice/scratch", agents_fetcher=agents,
                       sdk_lister=lambda: [], policy=make_policy(home, minutes), **kw)
    m.meta["s-scratch"] = {"name": None, "cwd": str(home / CASES["s-scratch"][0]),
                           "created": 1.0, "pending": False}
    return m


async def test_idle_detach_fake_clock(tmp_path, home, monkeypatch):
    now = [0.0]
    m = idle_manager(tmp_path, home, monkeypatch, minutes=30, clock=lambda: now[0])
    m._ensure_reaper = lambda: None  # drive reap_idle by hand
    sid = "s-scratch"
    q = m.subscribe(sid)
    try:
        await m.send(sid, "hi")
        await next_event(q, "turn_end")
        now[0] = 29 * 60
        assert await m.reap_idle() == []  # not idle long enough

        await m.send(sid, "slow")  # long turn: never detached mid-turn
        await next_event(q, "turn_start")
        now[0] = 10_000
        assert await m.reap_idle() == []
        FakeClient.instances[0].release.set()
        await next_event(q, "turn_end")  # turn end resets the idle timer
        now[0] = 10_000 + 29 * 60
        assert await m.reap_idle() == []
        now[0] = 10_000 + 30 * 60
        assert await m.reap_idle() == [sid]
        assert (await next_event(q, "detached")) == {"type": "detached", "reason": "idle"}
        assert sid not in m.sessions and FakeClient.instances[0].closed

        await m.send(sid, "back")  # next send re-attaches
        await next_event(q, "turn_end")
        assert len(FakeClient.instances) == 2 and m.sessions[sid].attached
    finally:
        await m.shutdown()


async def test_idle_detach_real_timer_and_disable(tmp_path, home, monkeypatch):
    m = idle_manager(tmp_path, home, monkeypatch, minutes=1 / 60)  # 1 second
    sid = "s-scratch"
    q = m.subscribe(sid)
    try:
        await m.send(sid, "hi")
        await next_event(q, "turn_end")
        assert (await next_event(q, "detached", timeout=4))["reason"] == "idle"
        await asyncio.sleep(0.05)
        assert sid not in m.sessions
    finally:
        await m.shutdown()

    off = idle_manager(tmp_path, home, monkeypatch, minutes=0, clock=lambda: 1e9)
    try:
        await off.send(sid, "hi")
        assert off._reaper is None
        assert await off.reap_idle() == []
    finally:
        await off.shutdown()
