"""History of a session on another Mac: a read that fails is an error, never an empty history.

2026-11-19, TIDE OS on bluemac (resumed in tmux after a reboot): at 1:05 AM PST one history read
timed out during a short network drop and the bridge answered [], so the app showed
"No history yet." over hours of conversation."""

import asyncio
import subprocess
from pathlib import Path
import json

from fastapi.testclient import TestClient

from app import histcache, main
from app import remote as remote_mod
from app.sessions import SessionManager
from app.voices import VoiceStore


def _fake_ssh(monkeypatch, results):
    """Each ssh run takes the next result: ("rc", code, bytes) or ("hang",)."""
    calls = []

    class P:
        def __init__(self, r):
            self.r = r
            self.returncode = None

        async def communicate(self):
            if self.r[0] == "hang":
                await asyncio.sleep(60)
            self.returncode = self.r[1]
            return self.r[2], b""

        def kill(self):
            pass

    async def fake_exec(*argv, **kw):
        calls.append(argv)
        return P(results.pop(0))
    monkeypatch.setattr(remote_mod.asyncio, "create_subprocess_exec", fake_exec)
    return calls


def _read(**kw):
    return asyncio.run(remote_mod.remote_history_bytes("bluemac", "/x/s.jsonl", **kw))


def test_history_read_tells_unreachable_from_empty(monkeypatch):
    _fake_ssh(monkeypatch, [("rc", 0, b"line\n")])
    assert _read() == b"line\n"
    _fake_ssh(monkeypatch, [("rc", 3, b"")])
    assert _read() == b""  # no transcript file yet: a session with no history
    calls = _fake_ssh(monkeypatch, [("rc", 255, b""), ("rc", 255, b"")])
    assert _read() is None and len(calls) == 2  # ssh down: tried twice, then "could not read"
    _fake_ssh(monkeypatch, [("rc", 255, b""), ("rc", 0, b"ok\n")])
    assert _read() == b"ok\n"  # a stale shared connection after a reboot: the second try reads it
    _fake_ssh(monkeypatch, [("hang",), ("hang",)])
    assert _read(timeout=0.05) is None


def _u(text, ts):
    return {"type": "user", "timestamp": ts, "message": {"role": "user", "content": text}}


def _a(mid, text, ts):
    return {"type": "assistant", "timestamp": ts,
            "message": {"id": mid, "role": "assistant", "content": [{"type": "text", "text": text}]}}


def test_history_after_resume_says_unreachable_not_empty(monkeypatch, tmp_path):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")

    async def agents():
        return []
    m = SessionManager(VoiceStore(tmp_path / "v.json"), tmp_path / "cfg", scratch_root=tmp_path / "scratch",
                       agents_fetcher=agents, sdk_lister=lambda: [])
    sid = "9b5cacae-resumed"
    home = tmp_path / "bluemac-home"  # "bluemac"'s files, read by the real remote scripts in a local zsh
    m.remote_index[sid] = {"machine": "bluemac", "target": "bluemac", "cwd": "/Users/me/code/spintoys",
                           "home": str(home), "pane": "%1"}
    f = Path(remote_mod.remote_jsonl_path(str(home), "/Users/me/code/spintoys", sid))
    f.parent.mkdir(parents=True)
    up = {"on": False}

    async def fake_ssh(target, script, **kw):
        assert target == "bluemac"
        if not up["on"]:
            return None
        p = await asyncio.to_thread(subprocess.run, ["/bin/zsh", "-c", script], capture_output=True)
        return p.returncode, p.stdout
    monkeypatch.setattr(remote_mod, "ssh_bytes", fake_ssh)
    monkeypatch.setattr(main, "HISTORY", histcache.HistoryCache(tmp_path / "cache"))
    main.app.state.mgr = m
    try:
        with TestClient(main.app) as c:
            r = c.get(f"/api/sessions/{sid}/transcript")
            assert r.status_code == 503 and "bluemac" in r.json()["detail"]
            up["on"] = True
            assert c.get(f"/api/sessions/{sid}/transcript").json() == []  # no file yet: no history
            f.write_text("".join(json.dumps(r) + "\n" for r in [
                _u("Are you there?", "2026-11-19T09:03:40.963Z"), _a("m1", "Yes, I'm here.", "2026-11-19T09:03:43.788Z")]))
            items = c.get(f"/api/sessions/{sid}/transcript").json()
            assert [(i["role"], i["text"]) for i in items] == [("user", "Are you there?"), ("assistant", "Yes, I'm here.")]
            # Only what is new is read, and only what the app does not have is sent (since).
            with open(f, "a") as fh:
                fh.write(json.dumps(_u("The latest Xcode is installing.", "2026-11-19T09:05:32.053Z")) + "\n")
            items = c.get(f"/api/sessions/{sid}/transcript", params={"since": "2026-11-19T09:03:43.788Z"}).json()
            assert [i["text"] for i in items] == ["Yes, I'm here.", "The latest Xcode is installing."]
            assert main.HISTORY.stats["delta"] == 1 and main.HISTORY.stats["full"] == 1
            up["on"] = False  # the Mac drops off: an error, never an empty history
            assert c.get(f"/api/sessions/{sid}/transcript").status_code == 503
    finally:
        del main.app.state.mgr


def test_history_of_a_fast_clock_mac_carries_its_time_on_this_clock():
    """bluemac ran about 100 s fast: its items get "at" on this Mac's clock; ts stays as written."""
    items = [{"role": "user", "text": "hi", "ts": "2026-11-19T09:03:40.000Z"},
             {"role": "assistant", "text": "yo", "ts": "2026-11-19T09:05:20.000Z"},
             {"role": "compaction", "text": "s", "ts": None}]
    out = remote_mod.on_local_clock(items, -100.0)
    assert out[1]["ts"] == "2026-11-19T09:05:20.000Z"
    assert out[1]["at"] - out[0]["at"] == 100_000 and "at" not in out[2]
    assert out[0]["at"] == 1795079020000 - 100_000
    assert remote_mod.on_local_clock(items, 0.0) is items  # no skew: as written
