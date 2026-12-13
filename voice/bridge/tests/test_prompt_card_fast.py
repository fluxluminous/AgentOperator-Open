"""A prompt card is up when he taps the alert, not on the next roster probe (Dec 8, 2026).

Casey, Dec 8, about 5:55 PM: [the owner's words, omitted]

Measured that afternoon (moves to goldmac; alerts.jsonl, moves.jsonl, the
phone's client.log): the fleet's "<agent> is stopped at a prompt" alert reached the phone 0.5 s
after the trust question, the card 7 to 33 s after it (inkbot: alert 17:52:38.1, card 17:52:51.4;
sproutbot: 17:47:34.0, 17:48:07.2). The time went to waiting: the bridge probes another Mac only
REMOTE_TTL (10 s) after its last answer (a probe of goldmac takes about 1.5 s) and the page
reads the roster every 20 s; the card then took about 1 s (a pane read over the kept ssh
connection: 0.2 to 0.5 s). Now the alert makes the bridge probe at once and tell the pages, and a
card asked for a session not yet known probes at once too. These replay that state.
"""

import json
import time

from app import paneprompts
from app import phonealerts as pa
from app import remote as remote_mod
from test_moves import MOVED_TODAY, SID, _mgr, _probe

ALERT_AT = 1796777558.1  # 17:52:38.1 MST, inkbot's "stopped at a prompt (asks if you trust this folder)"


def _rig(tmp_path, monkeypatch):
    """The Mac answered 3 s before the alert, before the fleet marked the question: no row yet."""
    marked = {"now": False}
    calls = []
    m = _mgr(tmp_path, lambda: _probe(start_wait=marked["now"]), {**MOVED_TODAY, SID: {**MOVED_TODAY[SID], "phase": "waiting"}})
    plain = m.prober

    async def prober(machine, target):
        calls.append(time.time())
        return await plain(machine, target)
    m.prober = prober
    return m, marked, calls


async def _answered_3s_ago(m):
    await m.refresh_remote(wait=2.0)
    for d in m.remote_cache.values():
        d["ts"] = time.time() - 3  # the last answer: 3 s before the alert, so not due for 7 s more


async def test_the_alert_finds_the_row_at_once_and_tells_the_pages(tmp_path, monkeypatch):
    m, marked, calls = _rig(tmp_path, monkeypatch)
    await _answered_3s_ago(m)
    await m.remote_rows()
    assert SID not in m.remote_index
    sent = []
    m.broadcast_all = lambda ev: sent.append(ev) or 1
    marked["now"] = True  # the fleet marks start_wait, then raises the alert
    n = len(calls)
    # Before: the ordinary refresh does not ask the Mac again (TTL), so nothing is known.
    await m.refresh_remote()
    assert len(calls) == n
    await m.prompt_seen(SID)
    assert len(calls) == n + 1  # probed at once, not 7 s later
    info = m.remote_index[SID]
    assert info["pane"] == "%15" and info.get("starting")
    assert sent == [{"type": "pane_prompt", "session_id": SID, "event": "waiting"}]  # after the row is known
    row = next(r for r in await m.roster() if r["session_id"] == SID)
    assert row["state"] == "needs_attention" and row["mode"] == "relay"
    await m.shutdown()


async def test_a_card_asked_for_an_unknown_session_probes_now(tmp_path, monkeypatch):
    """His tap on the alert before any probe saw the question: /screen's locate asks the Macs now."""
    m, marked, calls = _rig(tmp_path, monkeypatch)
    await _answered_3s_ago(m)
    marked["now"] = True
    n = len(calls)
    t = await paneprompts.locate(m, SID)
    assert (t.machine, t.pane, t.local) == ("bluemac", "%15", False)
    assert len(calls) == n + 1
    await m.shutdown()


async def test_a_failing_mac_keeps_its_backoff(tmp_path, monkeypatch):
    m, marked, calls = _rig(tmp_path, monkeypatch)
    await _answered_3s_ago(m)
    m._remote_fails["bluemac"] = 2
    n = len(calls)
    await m.refresh_remote(wait=0.5, force=True)
    assert len(calls) == n  # a forced look never hammers a Mac that keeps failing
    await m.shutdown()


async def test_forced_probes_are_spaced(tmp_path, monkeypatch):
    m, marked, calls = _rig(tmp_path, monkeypatch)
    await m.refresh_remote(wait=2.0)  # just answered
    n = len(calls)
    await m.refresh_remote(wait=0.5, force=True)
    assert len(calls) == n  # within REMOTE_FORCE_MIN_S of the last answer: that answer stands
    await m.shutdown()


def _row(i, **kw):
    return {"ts": ALERT_AT + i, "priority": 2, "message": f"m{i}", "id": f"id{i}", **kw}


def test_a_prompt_alert_starts_the_look_and_others_do_not(tmp_path):
    log = tmp_path / "alerts.jsonl"
    log.write_text("")
    looked = []
    feed = pa.AlertFeed(log, broadcast=lambda ev: None, clock=lambda: ALERT_AT + 10, on_prompt=looked.append)
    feed.poll()
    with log.open("a") as f:
        f.write(json.dumps(_row(1, sid=SID, kind="prompt", quiet=False)) + "\n")
        f.write(json.dumps(_row(2, sid="other", quiet=False)) + "\n")  # "Moving inkbot to goldmac": no look
    feed.poll()
    assert looked == [SID]
