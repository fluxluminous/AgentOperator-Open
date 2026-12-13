"""Rename in Claude and remove/archive scratch sessions (rename.py): fake SDK calls, a fake
tmux pane and a fake `claude agents`; no real session, terminal or transcript is touched."""

import json
import os

import pytest
from fastapi.testclient import TestClient

from app import main, rename
from app.policy import Policy
from app.sessions import SessionManager
from app.voices import VoiceStore

from test_relay import BUSY, EMPTY, MENU, RULE, TYPED

SID = "11111111-1111-4111-8111-111111111111"


class Pane:
    """A Claude Code pane: Enter on "/rename X" renames the session in the fake agents list."""

    def __init__(self, screens=None, eat_enter=0, alive=True):
        self.screens = list(screens or [EMPTY])  # successive captures; the last one repeats
        self.box = ""
        self.log = []
        self.eat_enter = eat_enter
        self.is_alive = alive
        self.name = "Old Name"
        self.status = "idle"

    async def list_panes(self):
        return {100: "%9"}

    async def windows(self):
        return {}

    async def alive(self, pane):
        return self.is_alive

    async def capture(self, pane):
        if self.box:
            return "\n".join(["", RULE, "❯ " + self.box, RULE])
        return self.screens.pop(0) if len(self.screens) > 1 else self.screens[0]

    async def send_text(self, pane, text):
        self.log.append(("text", pane, text))
        self.box += text

    async def send_key(self, pane, key):
        self.log.append(("key", pane, key))
        if key == "Enter" and self.box:
            if self.eat_enter:
                self.eat_enter -= 1
                return
            cmd, self.box = self.box, ""
            if cmd.startswith("/rename "):
                self.name = cmd[len("/rename "):]

    def typed(self):
        return [x[2] for x in self.log if x[0] == "text"]


def make(tmp_path, pane=None, live=True, in_pane=True, pids=None, infos=None, transcript=None):
    pane = pane or Pane()
    pids = pids if pids is not None else [os.getpid()]

    async def agents():
        if not live:
            return []
        return [{"pid": p, "cwd": str(tmp_path / "proj"), "kind": "interactive", "startedAt": 1,
                 "sessionId": SID, "name": pane.name, "status": pane.status, "nameSource": "user"} for p in pids]

    async def panes(agents_list, own):
        return {SID: "%9"} if (live and in_pane) else {}

    m = SessionManager(VoiceStore(tmp_path / "v.json"), tmp_path / "cfg", scratch_root=tmp_path / "scratch",
                       agents_fetcher=agents, sdk_lister=lambda: list(infos or []),
                       policy=Policy(protected=[], orchestrator_yaml=None), tmux=pane, pane_finder=panes)
    m.relay_file_finder = lambda sid, cwd: transcript
    m.pane = pane
    calls = []
    titles = {}

    def fake_rename(sid, title, cwd):
        calls.append((sid, title, cwd))
        titles[sid] = title
    m.sdk_rename = fake_rename
    m.sdk_title = lambda sid, cwd: titles.get(sid)
    m.sdk_calls = calls
    return m


@pytest.fixture(autouse=True)
def _fast(monkeypatch):
    monkeypatch.setattr(rename, "CONFIRM_SECONDS", 1.2)
    monkeypatch.setattr(rename, "CONFIRM_POLL", 0.05)
    monkeypatch.setattr(rename, "ENTER_RETRY_AT", (0.2, 0.5))


def actions(m):
    try:
        return [json.loads(x) for x in (m.config_dir / "session_actions.jsonl").read_text().splitlines()]
    except FileNotFoundError:
        return []


# ---------------------------------------------------------------------------
def test_clean_title():
    assert rename.clean_title("  Hire   Nora ") == "Hire Nora"
    for bad in ["", "   ", "a\nb", "tab\there", "x\x1b[31m", "/exit", "!rm", "n" * 61, "zero​width"]:
        with pytest.raises(rename.RenameError) as e:
            rename.clean_title(bad)
        assert e.value.status == 400, bad
    assert len(rename.clean_title("n" * 60)) == 60


async def test_never_started_session_takes_the_name_in_the_bridge(tmp_path):
    m = make(tmp_path, live=False)
    sid = m.create(None, "Higher NORA")["session_id"]
    out = await rename.rename(m, sid, "Hire Nora", by="agent:operator")
    assert out["renamed"] and out["route"] == "pending" and out["old"] == "Higher NORA"
    assert m.meta[sid]["name"] == "Hire Nora" and m.sdk_calls == [] and m.pane.log == []
    assert next(r for r in await m.roster() if r["session_id"] == sid)["name"] == "Hire Nora"
    a = actions(m)[-1]
    assert (a["by"], a["old"], a["new"], a["outcome"]) == ("agent:operator", "Higher NORA", "Hire Nora", "renamed")


async def test_closed_session_is_renamed_through_the_sdk(tmp_path):
    tx = tmp_path / "t.jsonl"
    tx.write_text('{"type":"user"}\n')
    infos = [{"session_id": SID, "custom_title": "Old Name", "cwd": str(tmp_path / "proj"), "last_modified": 5}]
    m = make(tmp_path, live=False, infos=infos, transcript=tx)
    out = await rename.rename(m, SID, "New Name", by="phone-1")
    assert out["renamed"] and out["route"] == "closed" and out["old"] == "Old Name"
    assert m.sdk_calls == [(SID, "New Name", str(tmp_path / "proj"))]
    assert m.pane.log == []  # nothing typed anywhere
    assert actions(m)[-1]["route"] == "closed" and actions(m)[-1]["by"] == "phone-1"


async def test_closed_rename_that_claude_does_not_read_back_is_an_error(tmp_path):
    tx = tmp_path / "t.jsonl"
    tx.write_text("{}\n")
    infos = [{"session_id": SID, "custom_title": "Old Name", "cwd": str(tmp_path), "last_modified": 5}]
    m = make(tmp_path, live=False, infos=infos, transcript=tx)
    m.sdk_title = lambda sid, cwd: "Old Name"
    with pytest.raises(rename.RenameError) as e:
        await rename.rename(m, SID, "New Name")
    assert e.value.code == "unconfirmed"


async def test_live_idle_empty_box_gets_the_literal_command_and_is_confirmed(tmp_path):
    m = make(tmp_path)
    out = await rename.rename(m, SID, "New Name", by="agent:operator")
    assert out["renamed"] and out["route"] == "typed"
    assert m.pane.typed() == ["/rename New Name"]  # only the literal command
    assert [x[2] for x in m.pane.log if x[0] == "key"] == ["Enter"]
    assert m.sdk_calls == []  # an outside rename never reaches a running process
    a = actions(m)[-1]
    assert (a["by"], a["old"], a["new"], a["route"]) == ("agent:operator", "Old Name", "New Name", "typed")


@pytest.mark.parametrize("case,code", [
    ("status_busy", "busy"), ("spinner", "busy"), ("typed", "typed"), ("menu", "prompt"),
    ("changed_before_typing", "typed"), ("sending", "sending"), ("no_capture", "prompt"),
])
async def test_live_guard_matrix_types_nothing(tmp_path, case, code):
    pane = Pane({"spinner": [BUSY], "typed": [TYPED], "menu": [MENU], "no_capture": [""],
                 "changed_before_typing": [EMPTY, TYPED]}.get(case, [EMPTY]))
    m = make(tmp_path, pane)
    if case == "status_busy":
        pane.status = "busy"
    if case == "sending":
        m.delivery.pending = lambda sid=None: [{"turn_id": "t1", "sid": SID}]
    with pytest.raises(rename.RenameError) as e:
        await rename.rename(m, SID, "New Name", by="agent:x")
    assert e.value.code == code and e.value.wait and e.value.status == 409
    assert "cannot be renamed right now" in e.value.message
    assert pane.log == [] and pane.name == "Old Name"
    assert actions(m)[-1]["outcome"] == "refused" and actions(m)[-1]["why"] == code


async def test_live_refusals_that_waiting_cannot_fix(tmp_path):
    for kw, code in [({"in_pane": False}, "not_reachable"), ({"pids": [os.getpid(), os.getppid()]}, "two_owners")]:
        m = make(tmp_path, **kw)
        with pytest.raises(rename.RenameError) as e:
            await rename.rename(m, SID, "New Name", when_idle=True)
        assert e.value.code == code and not e.value.wait and m.pane.log == [] and not m.rename_queue
    m = make(tmp_path, Pane(alive=False))
    with pytest.raises(rename.RenameError) as e:
        await rename.rename(m, SID, "New Name")
    assert e.value.code == "gone" and m.pane.log == []


async def test_a_name_that_is_not_safe_to_type_is_refused_for_a_live_session(tmp_path):
    m = make(tmp_path)
    for bad in ["read @file", "a; b", "tick`s", "$HOME", "#tag"]:
        with pytest.raises(rename.RenameError) as e:
            await rename.rename(m, SID, bad)
        assert e.value.code == "unsafe_name" and e.value.status == 400
    assert m.pane.log == []


async def test_enter_eaten_once_is_pressed_again_only_on_our_own_text(tmp_path):
    pane = Pane(eat_enter=1)
    m = make(tmp_path, pane)
    out = await rename.rename(m, SID, "New Name")
    assert out["renamed"] and pane.typed() == ["/rename New Name"]  # never retyped
    assert [x[2] for x in pane.log if x[0] == "key"] == ["Enter", "Enter"]


@pytest.mark.parametrize("stock,words", [(False, "Press Enter there"), (True, "Tap Send it")])
async def test_stuck_command_is_reported_not_called_renamed(tmp_path, monkeypatch, stock, words):
    from app import site
    monkeypatch.setattr(site, "stock_operator", lambda: stock)  # an owner's fleet keeps its words
    pane = Pane(eat_enter=99)
    m = make(tmp_path, pane)
    with pytest.raises(rename.RenameError) as e:
        await rename.rename(m, SID, "New Name")
    assert e.value.code == "stuck" and words in e.value.message
    assert actions(m)[-1]["outcome"] == "refused"


async def test_rename_when_idle_is_queued_visible_bounded_and_applied(tmp_path, monkeypatch):
    pane = Pane()
    pane.status = "busy"
    m = make(tmp_path, pane)
    monkeypatch.setattr(rename, "_ensure_runner", lambda mgr: None)  # the test steps the queue itself
    out = await rename.rename(m, SID, "New Name", by="agent:operator", when_idle=True)
    assert out["queued"] and not out["renamed"] and out["reason"] == "it is working" and out["until"]
    row = next(r for r in await m.roster() if r["session_id"] == SID)
    assert row["rename_pending"]["name"] == "New Name" and row["rename_pending"]["by"] == "agent:operator"
    await rename.run_queue_once(m)  # still busy: stays, nothing typed
    assert SID in m.rename_queue and pane.log == []
    pane.status = "idle"
    await rename.run_queue_once(m)
    assert SID not in m.rename_queue and pane.name == "New Name" and pane.typed() == ["/rename New Name"]
    assert rename.status(m, SID)["last"]["outcome"] == "renamed"
    assert [a["outcome"] for a in actions(m)] == ["queued", "renamed"]
    # bounded: an entry past its time is dropped, and nothing is typed
    pane.status = "busy"
    await rename.rename(m, SID, "Third Name", when_idle=True)
    m.rename_queue[SID]["until"] = 0
    pane.status = "idle"
    await rename.run_queue_once(m)
    assert SID not in m.rename_queue and pane.name == "New Name"
    assert rename.status(m, SID)["last"]["outcome"] == "expired"
    # cancel
    pane.status = "busy"
    await rename.rename(m, SID, "Fourth", when_idle=True)
    assert rename.cancel(m, SID)["cancelled"] and not m.rename_queue


async def test_warns_about_another_sessions_name_but_still_renames(tmp_path):
    m = make(tmp_path)
    other = m.create(None, "Hire Nora")["session_id"]
    m.sessions[other] = type("S", (), {"attached": True, "turn": None, "cwd": m.meta[other]["cwd"], "name": "Hire Nora",
                                       "child_pid": None, "machine": None})()
    out = await rename.rename(m, SID, "Hire Nora")
    assert out["renamed"]
    assert any(w["why"] == "same" and w["session"] == "Hire Nora" for w in out["warnings"])


# ---------------------------------------------------------------------------
async def test_remove_empty_scratch_session(tmp_path):
    m = make(tmp_path, live=False)
    made = m.create(None, "Higher NORA")
    sid, cwd = made["session_id"], made["cwd"]
    keep = m.create(None, "Hire Nora")["session_id"]
    assert os.path.isdir(cwd)
    out = await rename.remove(m, sid, by="agent:operator")
    assert out["removed"] and out["turns"] == 0 and out["folder_removed"]
    assert sid not in m.meta and not os.path.exists(cwd) and keep in m.meta
    assert sid not in json.loads((m.config_dir / "bridge_sessions.json").read_text())
    assert [r["session_id"] for r in await m.roster() if r["session_id"] in (sid, keep)] == [keep]
    a = actions(m)[-1]
    assert (a["action"], a["by"], a["outcome"], a["name"]) == ("remove", "agent:operator", "removed", "Higher NORA")


async def test_remove_keeps_a_folder_that_has_files(tmp_path):
    m = make(tmp_path, live=False)
    made = m.create(None, "Notes")
    open(os.path.join(made["cwd"], "keep.txt"), "w").write("x")
    out = await rename.remove(m, made["session_id"])
    assert out["removed"] and not out["folder_removed"] and os.path.exists(os.path.join(made["cwd"], "keep.txt"))


async def test_remove_refuses_a_session_with_turns_and_archive_only_hides_it(tmp_path):
    tx = tmp_path / "t.jsonl"
    tx.write_text('{"type":"user","message":{}}\n{"type":"assistant","message":{}}\n{"type":"custom-title"}\n')
    m = make(tmp_path, live=False, transcript=tx)
    sid = m.create(None, "Has Words")["session_id"]
    m.meta[sid]["pending"] = False
    with pytest.raises(rename.RenameError) as e:
        await rename.remove(m, sid, by="agent:x")
    assert e.value.code == "has_turns" and e.value.extra == {"turns": 2, "can_archive": True}
    assert sid in m.meta and tx.exists() and actions(m)[-1]["outcome"] == "refused"
    out = await rename.remove(m, sid, by="phone", archive=True)
    assert out == {"session_id": sid, "name": "Has Words", "removed": False, "archived": True, "turns": 2}
    assert tx.exists() and m.meta[sid]["hidden"] is True  # never deleted
    assert sid not in [r["session_id"] for r in await m.roster()]
    assert next(r for r in await m.roster(archived=True) if r["session_id"] == sid)["archived"] is True
    assert rename.unarchive(m, sid)["archived"] is False
    assert sid in [r["session_id"] for r in await m.roster()]


async def test_remove_refuses_what_is_not_a_scratch_session_or_is_open(tmp_path):
    infos = [{"session_id": SID, "custom_title": "Real Work", "cwd": str(tmp_path / "proj"), "last_modified": 5}]
    m = make(tmp_path, live=False, infos=infos)
    with pytest.raises(rename.RenameError) as e:
        await rename.remove(m, SID, archive=True)
    assert e.value.code == "not_scratch" and e.value.status == 403
    m = make(tmp_path)  # a live terminal session
    with pytest.raises(rename.RenameError) as e:
        await rename.remove(m, SID)
    assert e.value.code in ("not_scratch", "open_in_terminal")
    with pytest.raises(rename.RenameError) as e:
        await rename.remove(m, "no-such-session")
    assert e.value.status == 404


# ---------------------------------------------------------------------------
def test_http_rename_and_remove(tmp_path):
    pane = Pane()
    m = make(tmp_path, pane)
    main.app.state.mgr = m
    try:
        with TestClient(main.app) as c:
            r = c.post(f"/api/sessions/{SID}/rename", json={"name": "New Name", "by": "agent:operator"})
            assert r.status_code == 200 and r.json()["route"] == "typed" and pane.name == "New Name"
            pane.status = "busy"
            r = c.post(f"/api/sessions/{SID}/rename", json={"name": "Later Name"})
            assert r.status_code == 409 and r.json()["can_wait"] and r.json()["code"] == "busy"
            assert "it is working" in r.json()["detail"]
            r = c.post(f"/api/sessions/{SID}/rename", json={"name": "Later Name", "when_idle": True})
            assert r.status_code == 202 and r.json()["queued"]
            assert c.get(f"/api/sessions/{SID}/rename").json()["pending"]["name"] == "Later Name"
            assert c.delete(f"/api/sessions/{SID}/rename").json()["cancelled"]
            assert c.post(f"/api/sessions/{SID}/rename", json={"name": "/exit"}).status_code == 400
            assert c.post("/api/sessions/nope/rename", json={"name": "X"}).status_code == 404
            sid = c.post("/api/sessions", json={"name": "Mistake"}).json()["session_id"]
            r = c.delete(f"/api/sessions/{sid}?by=agent:operator")
            assert r.status_code == 200 and r.json()["removed"]
            assert c.delete(f"/api/sessions/{SID}").status_code in (403, 409)
            assert actions(m)[-2]["by"] == "agent:operator"
    finally:
        del main.app.state.mgr


def _probe(name):
    from app import remote as remote_mod
    return remote_mod.parse_probe("graymac", "\n".join([
        "@@AGENTS",
        json.dumps([{"pid": 1830, "cwd": "/Users/kim/code/HouseKit", "kind": "interactive", "startedAt": 5,
                     "sessionId": "r-home", "name": name, "status": "idle", "nameSource": "user"}]),
        "@@PANES", "900\t%3\t0\tHouseKit",
        "@@PS", "1830 900", "900 1",
        "@@PERSONAS", "{}",
        "@@HOME", "/Users/kim",
    ]))


async def test_remote_rename_sticks_in_the_list_at_once_even_when_a_stale_probe_lands(tmp_path, monkeypatch):
    """2026-11-19: the list read another Mac's sessions from a probe up to 10 s old, so right
    after "Renamed to ..." the next list said the old name again."""
    from app import remote as remote_mod
    pane = Pane()
    m = make(tmp_path, pane, live=False)
    m.hosts_loader = lambda: {"graymac": "graymac"}
    probes = {"name": "Old Name"}

    async def prober(machine, target):
        return _probe(probes["name"])
    m.prober = prober
    monkeypatch.setattr(remote_mod, "RemoteTmux", lambda target: pane)

    async def remote_agents(machine):
        return [{"sessionId": "r-home", "status": pane.status, "name": pane.name, "pid": 1830}]
    m.remote_agents = remote_agents
    row = lambda rows: next(r for r in rows if r["session_id"] == "r-home")  # noqa: E731
    assert row(await m.roster())["name"] == "Old Name"
    out = await rename.rename(m, "r-home", "New Name", by="phone-1")
    assert out["renamed"] and out["route"] == "typed" and pane.typed() == ["/rename New Name"]
    r = row(await m.roster())  # the cached probe is from before the rename
    assert r["name"] == "New Name" and r["name_source"] == "claude"
    m.remote_cache["graymac"] = dict(_probe("Old Name"), target="graymac")  # a probe that left before /rename
    assert row(await m.roster())["name"] == "New Name"
    probes["name"] = "New Name"  # Claude's records have it (and after a bridge restart)
    m.remote_cache["graymac"] = dict(_probe("New Name"), target="graymac")
    m.recent_renames.clear()
    assert row(await m.roster())["name"] == "New Name"
    # renamed again in Claude itself: shown as Claude has it, never held back
    rename.remember(m, "r-home", "Old Name", "New Name")
    m.remote_cache["graymac"] = dict(_probe("Third"), target="graymac")
    assert row(await m.roster())["name"] == "Third"
    # the hold is short: a stale read long after shows what Claude's records say
    m.recent_renames["r-home"]["until"] = 0
    m.remote_cache["graymac"] = dict(_probe("Old Name"), target="graymac")
    assert row(await m.roster())["name"] == "Old Name"


async def test_local_live_rename_reads_back_at_once(tmp_path):
    m = make(tmp_path)
    await rename.rename(m, SID, "New Name")
    r = next(r for r in await m.roster() if r["session_id"] == SID)
    assert r["name"] == "New Name" and r["name_source"] == "claude"


async def test_a_queued_rename_that_fails_says_so_on_its_row(tmp_path, monkeypatch):
    pane = Pane()
    pane.status = "busy"
    m = make(tmp_path, pane)
    monkeypatch.setattr(rename, "_ensure_runner", lambda mgr: None)
    await rename.rename(m, SID, "New Name", when_idle=True)
    m.rename_queue[SID]["until"] = 0
    await rename.run_queue_once(m)
    r = next(r for r in await m.roster() if r["session_id"] == SID)
    assert r["rename_failed"]["name"] == "New Name" and "never idle" in r["rename_failed"]["reason"]
    assert r["rename_failed"]["at"] > 0 and not r.get("rename_pending")


async def test_scratch_session_the_bridge_hosts_is_let_go_while_idle_then_renamed(tmp_path):
    import asyncio
    tx = tmp_path / "t.jsonl"
    tx.write_text('{"type":"user"}\n')
    m = make(tmp_path, live=False, transcript=tx)
    sid = m.create(None, "Higher NORA")["session_id"]
    m.meta[sid]["pending"] = False

    class Hosted:  # a BridgeSession's shape: the bridge's own SDK process holds the session
        def __init__(self):
            self.task = asyncio.create_task(asyncio.sleep(60))
            self.turn, self.queue, self.attached, self.name = None, asyncio.Queue(), True, "Higher NORA"
            self.cwd, self.child_pid, self.machine = m.meta[sid]["cwd"], None, None
    s = m.sessions[sid] = Hosted()
    detached = []

    async def detach(x):
        detached.append(x)
        m.sessions.pop(x, None)
        return True
    m.detach = detach
    s.turn = object()  # mid-turn: wait, never detach
    with pytest.raises(rename.RenameError) as e:
        await rename.rename(m, sid, "Hire Nora")
    assert e.value.code == "busy" and e.value.wait and detached == [] and m.sdk_calls == []
    s.turn = None
    out = await rename.rename(m, sid, "Hire Nora", by="agent:operator")
    assert out["route"] == "closed" and detached == [sid]
    assert m.sdk_calls == [(sid, "Hire Nora", m.meta[sid]["cwd"])] and m.meta[sid]["name"] == "Hire Nora"
    s.task.cancel()


# ---------------------------------------------------------------------------
# The Claude app title after an account change (LESSONS 2026-12-01)
def _bridge(tmp_path, *flags):
    tx = tmp_path / "t.jsonl"
    tx.write_text('{"type":"user"}\n' + "".join(
        json.dumps({"type": "bridge-session", "sessionId": SID, "bridgeSessionId": "cse_x",
                    "noHistoryBackfill": f}) + "\n" for f in flags))
    return tx


async def test_rename_of_a_suppressed_session_says_the_app_title_does_not_follow(tmp_path):
    m = make(tmp_path, transcript=_bridge(tmp_path, False, True))
    out = await rename.rename(m, SID, "New Name")
    assert out["renamed"] and out["route"] == "typed"
    note = out["remote_title_note"]
    assert "Disconnect this session" in note and note.endswith("/remote-control New Name")
    assert m.pane.typed() == ["/rename New Name"]  # never drives Remote Control itself


async def test_unchanged_local_name_is_not_reported_as_a_fixed_app_title(tmp_path):
    m = make(tmp_path, transcript=_bridge(tmp_path, True))
    out = await rename.rename(m, SID, "Old Name")
    assert out["route"] == "unchanged" and not out["renamed"]
    assert out["remote_title_note"].endswith("/remote-control Old Name") and m.pane.log == []


async def test_no_note_when_the_app_title_follows_a_rename(tmp_path):
    for tx in (_bridge(tmp_path, True, False), _bridge(tmp_path), None):
        m = make(tmp_path, transcript=tx)
        out = await rename.rename(m, SID, "New Name")
        assert out["renamed"] and "remote_title_note" not in out
    assert not rename.remote_title_stuck(tmp_path / "missing.jsonl")
