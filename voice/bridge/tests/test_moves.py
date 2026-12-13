"""A session the fleet moves to another Mac keeps one row, never a dead one (app/moves.py).

Dec 6, 2026, about 2:15 PM: 2DBot moved from redmac to bluemac with `fleet.py move`. The app
listed one 2DBot row, on redmac, closed (its transcript left behind), and nothing on bluemac,
where Claude sat at "Is this a project you trust?" before writing its session record, so no
prompt card could show and Casey was told to use tmux. These tests replay that state.
"""

import asyncio
import json
import time
from pathlib import Path

import pytest

from app import moves as moves_mod
from app import paneprompts
from app import remote as remote_mod
from app.sessions import Unavailable
from test_relay import FakeTmux, make_mgr

SID = "1b1dad0f-0000-cb37-b2da-50c5102efcaf"
OLD_CWD = "/Users/sam/code/2DBot"
NEW_CWD = "/Users/alex/code/2DBot"


def _probe(start_wait=True, live=False, pane_alive=True, moved_from=True):
    entry = {"name": "2DBot", "pane": "%15" if start_wait else None, "cwd": NEW_CWD}
    if moved_from:
        entry["moved_from"] = {"machine": "redmac", "cwd": OLD_CWD, "at": 1796589827}
    if start_wait:
        entry["start_wait"] = {"since": 1796589900, "pane": "%15", "what": "asks if you trust this folder"}
    recs = [{"pid": 23604, "sessionId": SID, "cwd": NEW_CWD, "kind": "interactive", "startedAt": 5,
             "name": "2DBot", "status": "idle"}] if live else []
    return "\n".join([
        "@@SESSIONS", *[json.dumps(r) for r in recs],
        "@@STARTS", "23604 Sun Dec  6 20:43:48 2026" if live else "",
        "@@PANES", *(["23604\t%15\t1\tso-2DBot"] if pane_alive else []),
        "@@PS", "23604 1029",
        "@@PERSONAS", json.dumps({SID: entry}),
        "@@HOME", "/Users/alex"])


def _mgr(tmp_path, probe_out, moved):
    tmp_path.mkdir(parents=True, exist_ok=True)
    fake = FakeTmux(tmp_path / "x.jsonl", lambda p: [], delay=0.01)
    (tmp_path / "x.jsonl").write_text("")
    m = make_mgr(tmp_path, fake)
    m.hosts_loader = lambda: {"bluemac": "bluemac@bluemac"}
    m.personas_path = tmp_path / "fleet" / "personas.json"
    m.personas_path.parent.mkdir(exist_ok=True)
    m.personas_path.write_text("{}")  # the move took it out of this Mac's registry
    (tmp_path / "fleet" / "moved.json").write_text(json.dumps(moved))
    # The transcript the move left behind on this Mac (the SDK lists it: the dead row).
    m.sdk_lister = lambda: [{"session_id": SID, "cwd": OLD_CWD, "custom_title": "2DBot",
                             "last_modified": 1796589822255}]

    async def prober(machine, target):
        return remote_mod.parse_probe(machine, probe_out())
    m.prober = prober
    return m


MOVED_TODAY = {SID: {"name": "2DBot", "to": "bluemac", "to_cwd": NEW_CWD, "from_cwd": OLD_CWD,
                     "at": 1796589827, "new_session_id": SID, "entry": {"name": "2DBot"}, "record": None}}


def _rows(roster):
    return [r for r in roster if r["session_id"] == SID]


async def test_todays_dead_row_becomes_one_row_on_bluemac_with_the_prompt_card(tmp_path):
    """The exact state of Dec 6: the moved.json record as the move wrote it (no phase), the
    transcript left on redmac, bluemac's pane %15 at the trust question. Old code: one closed
    row on redmac and no way to answer. Now: one row, on bluemac, in relay mode with its pane,
    needing him, and the card's screen read finds that pane."""
    m = _mgr(tmp_path, lambda: _probe(), MOVED_TODAY)
    rows = _rows(await m.roster())
    assert len(rows) == 1, rows
    r = rows[0]
    assert r["machine"] == "bluemac" and r["mode"] == "relay" and r["pane"] == "%15"
    assert r["state"] == "needs_attention" and r["attachable"] is True and r["name"] == "2DBot"
    assert r["moved_from"] == "redmac" and r["cwd"] == NEW_CWD
    t = await paneprompts.locate(m, SID)
    assert (t.machine, t.pane, t.local) == ("bluemac", "%15", False)
    await m.shutdown()


async def test_once_it_runs_there_it_is_one_live_row_and_nothing_brings_the_old_one_back(tmp_path):
    m = _mgr(tmp_path, lambda: _probe(start_wait=False, live=True), {**MOVED_TODAY, SID: {**MOVED_TODAY[SID], "phase": "waiting"}})
    rows = _rows(await m.roster())
    assert len(rows) == 1 and rows[0]["machine"] == "bluemac" and rows[0]["live"] is True
    # It closes there later (no row on bluemac): the stale transcript here is still not listed.
    m2 = _mgr(tmp_path / "b", lambda: _probe(start_wait=False, live=False), {SID: {**MOVED_TODAY[SID], "phase": "done"}})
    assert _rows(await m2.roster()) == []
    await m.shutdown()
    await m2.shutdown()


async def test_while_it_is_being_moved_the_row_here_stays_and_says_so(tmp_path):
    rec = {SID: {**MOVED_TODAY[SID], "phase": "moving"}}
    m = _mgr(tmp_path, lambda: _probe(start_wait=False, moved_from=False), rec)
    rows = _rows(await m.roster())
    assert len(rows) == 1 and rows[0]["machine"] == m.machine
    assert rows[0]["move"] == {"state": "moving", "to": "bluemac"}
    await m.shutdown()


async def test_a_failed_move_says_so_on_the_row_here(tmp_path):
    rec = {SID: {**MOVED_TODAY[SID], "phase": "failed", "returned": int(time.time()),
                 "failed": "it did not start on bluemac: refused"}}
    m = _mgr(tmp_path, lambda: _probe(start_wait=False, moved_from=False), rec)
    rows = _rows(await m.roster())
    assert len(rows) == 1 and rows[0]["move"]["state"] == "failed"
    assert "did not start" in rows[0]["move"]["why"]
    await m.shutdown()


async def test_a_start_he_declined_shows_stopped_on_the_new_mac_not_a_dead_row_here(tmp_path):
    m = _mgr(tmp_path, lambda: _probe(pane_alive=False), {SID: {**MOVED_TODAY[SID], "phase": "waiting"}})
    rows = _rows(await m.roster())
    assert len(rows) == 1 and rows[0]["machine"] == "bluemac"
    assert rows[0]["stopped"] is True and rows[0]["mode"] is None
    await m.shutdown()


async def test_nicknames_from_the_old_mac_follow_it(tmp_path):
    m = _mgr(tmp_path, lambda: _probe(start_wait=False, live=True), MOVED_TODAY)
    m.names.put("persona:redmac:2dbot", ["printer bot"], by="test")
    rows = _rows(await m.roster())
    assert rows[0]["nicknames"] == ["printer bot"] and rows[0]["name_key"] == "persona:redmac:2dbot"
    await m.shutdown()


async def test_a_message_while_it_moves_is_never_resumed_here_and_is_kept_by_the_page(tmp_path):
    """Before it is registered there it has no terminal: never an SDK resume on this Mac (a
    second copy); a 503 the page keeps and sends again by itself, logged without the text."""
    rec = {SID: {**MOVED_TODAY[SID], "phase": "moving"}}
    m = _mgr(tmp_path, lambda: _probe(start_wait=False, moved_from=False), rec)
    await m.roster()
    with pytest.raises(Unavailable):
        await m.send(SID, "are you there yet")
    assert SID not in m.sessions
    await m.shutdown()


def test_pure_merge_keeps_live_rows_here_and_drops_only_dead_ones():
    live_here = {"session_id": SID, "machine": "redmac", "live": True}
    there = {"session_id": SID, "machine": "bluemac", "live": True}
    out = moves_mod.merge([live_here, there], "redmac", {SID: {"to": "bluemac", "phase": "done"}})
    assert live_here in out and there in out  # two live processes: both real, never hidden
    dead = {"session_id": SID, "machine": "redmac", "live": False}
    out = moves_mod.merge([dead, there], "redmac", {SID: {"to": "bluemac", "phase": "done"}})
    assert out == [there]
    # came back (returned): the row here is just a row
    assert moves_mod.merge([dead], "redmac", {SID: {"to": "bluemac", "returned": 1}}) == [dead]


async def test_his_message_waits_at_the_question_and_goes_once_he_answered(tmp_path, monkeypatch):
    """Sent while the moved session sits at the trust question on bluemac: held there (the wait
    code "menu" is what puts the card in front of him), never failed and never typed into the
    question; once he answered and Claude is up, typed into the same pane on bluemac."""
    from test_relay import EMPTY, collect
    from test_remote import FakeRemoteTail, RemotePaneTmux, _reply
    trust = (Path(__file__).resolve().parents[3] / "fleet" / "tests" / "fixtures" / "panes"
             / "prompt_trust.txt").read_text()
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])
    fake.screen = trust

    async def pane_state(pane):
        return "alive" if pane == "%15" else "gone"
    fake.pane_state = pane_state
    state = {"live": False}
    m = _mgr(tmp_path, lambda: _probe(start_wait=not state["live"], live=state["live"]), MOVED_TODAY)
    FakeRemoteTail.local_path, FakeRemoteTail.closed = jsonl, 0
    monkeypatch.setattr(remote_mod, "RemoteTmux", lambda target: fake)
    monkeypatch.setattr(remote_mod, "RemoteJsonlTail", FakeRemoteTail)

    async def remote_agents(machine):
        return [{"sessionId": SID, "status": "idle"}] if state["live"] else []
    m.remote_agents = remote_agents
    await m.roster()
    q = m.subscribe(SID)
    tid = await m.send(SID, "when you are up, check the plate")
    for _ in range(100):
        e = m.delivery.by_turn(tid)
        if e and e.get("code") == "menu":
            break
        await asyncio.sleep(0.05)
    assert m.delivery.by_turn(tid).get("code") == "menu", m.delivery.by_turn(tid)
    assert not [x for x in fake.log if x[0] == "text"]  # nothing typed into the question
    state["live"] = True  # he pressed "Yes, I trust this folder" on the card: Claude is up
    fake.screen = EMPTY
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error") and ev.get("turn_id") == tid, timeout=10)
    assert evs[-1]["type"] == "turn_end", evs[-1]
    assert ("text", "%15", "when you are up, check the plate") == tuple(fake.log[0][:3])
    await m.shutdown()


def _dev_probe(waiting=True, pane_alive=True):
    """bluemac on Dec 12: TideOS relaunched after a reboot and stopped at Claude Code's development
    channels warning (personas.json "dev_channels_wait", no start_wait, no session record)."""
    entry = {"name": "TideOS", "pane": "%0", "cwd": NEW_CWD}
    if waiting:
        entry["dev_channels_wait"] = {"since": 1797007120, "pane": "%0", "server": "1797007060"}
    return "\n".join([
        "@@SESSIONS", "@@STARTS", "",
        "@@PANES", *(["777\t%0\t1\tso-TideOS"] if pane_alive else []),
        "@@PS", "777 1",
        "@@PERSONAS", json.dumps({SID: entry}),
        "@@HOME", "/Users/alex"])


async def test_an_agent_at_the_dev_channels_warning_on_another_mac_is_blocked_on_him(tmp_path):
    """Dec 12: TideOS waited about 22 hours at the development channels warning on bluemac and the
    phone listed it only as unseen. Now it is a row needing him, in relay mode with its pane, so
    the card reads that pane and he answers it from the phone (nothing is pressed for him)."""
    m = _mgr(tmp_path, lambda: _dev_probe(), {})
    m.sdk_lister = lambda: []  # no transcript of it on this Mac
    rows = _rows(await m.roster())
    assert len(rows) == 1, rows
    r = rows[0]
    assert r["machine"] == "bluemac" and r["state"] == "needs_attention"
    assert r["mode"] == "relay" and r["pane"] == "%0" and r["attachable"]
    assert m.remote_index[SID]["pane"] == "%0" and m.remote_index[SID]["starting"]
    m.remote_cache.clear()
    m.prober = (lambda out: (lambda machine, target: _async(remote_mod.parse_probe(machine, out))))(_dev_probe(waiting=False))
    assert _rows(await m.roster()) == []  # answered (mark gone, not yet reported in): no row left behind
    await m.shutdown()


async def _async(v):
    return v


async def test_a_local_agent_at_the_dev_channels_warning_holds_his_message_for_the_page(tmp_path):
    m = _mgr(tmp_path, lambda: _dev_probe(waiting=False), {})
    m.personas_path.write_text(json.dumps({SID: {"name": "TideOS", "pane": "%0", "cwd": OLD_CWD,
                                                 "dev_channels_wait": {"since": 1797007120, "pane": "%0"}}}))
    with pytest.raises(Unavailable):
        m._move_hold(SID)
