"""Dec 17, 9:11 PM (round ab9f43d9): RETRO_CORE on bluemac had an ask open in this Mac's fleet ledger
and a later news reply that asked nothing.
fleet_states only gives a ledger ask to a session with a hook line on THIS Mac, so a remote session's
open ask never reached its row and GET api/waiters said "bridge offers no". ledger_row now sets it for
every row, whichever Mac it runs on."""
import json

from app import waiters
from app.sessions import attention_state, fleet_states, ledger_open, ledger_row


def test_a_remote_sessions_open_ledger_ask_rides_on_its_row(tmp_path):
    log = tmp_path / "status.jsonl"
    log.write_text(json.dumps({"ts": 100, "event": "Stop", "session_id": "local", "wait": "no"}) + "\n")
    (tmp_path / "asks.json").write_text(json.dumps({"asks": {
        "A-9": {"id": "A-9", "sid": "c1b4ade0", "state": "open", "created": 90,
                "text": "My handoff is written and pushed, so may I be cleared?"},
    }}))
    hooks = fleet_states(log, tmp_path / "none.json")
    assert "c1b4ade0" not in hooks  # no hook line here: the session runs on bluemac
    r = {"session_id": "c1b4ade0", "machine": "bluemac", "live": True, "status": "idle", "last_active": 0}
    attention_state(r, hooks.get("c1b4ade0"))
    assert "ledger_ask" not in r  # the hole: nothing from the hooks
    ledger_row(r, ledger_open(tmp_path / "asks.json"))
    assert r["ledger_ask"]["id"] == "A-9"
    kinds, _ = waiters.offers(r, [{"turn_id": "t1", "t0": 200, "texts": ["Pushed."], "declared": "news"}], set(), 300)
    assert "ask" in kinds


def test_a_closed_row_gets_no_ledger_ask():
    r = {"session_id": "s", "state": "closed"}
    ledger_row(r, {"s": {"id": "A-1", "text": "?", "at": 1}})
    assert "ledger_ask" not in r


def test_a_refused_nothing_restarts_the_prepare_clock(tmp_path):
    """ZestFX, 9:08 to 9:10 PM: asked at 21:08:45, nothing refused at +56 s and +68 s (L-84 still counted
    while it closed it), timed out at +78 s, its honest nothing came at +81 s. A refusal shows it is
    working: its READY_S runs again from the refusal, so it is still preparing when the nothing comes."""
    from app import liveround as R
    from test_liveround import Clock, book, stop
    c = Clock()
    b = book(tmp_path, c)
    b.start([stop("fx", "ZestFX", ids=("L-84",))], fresh=True)
    c.t += 68
    code, _ = b.ready({"session_id": "fx"}, nothing=True, still=[{"id": "L-84"}])
    assert code == 409
    c.t += 13  # 81 s after the ask: past READY_S from the ask, not from the refusal
    a = {x["session_id"]: x for x in b.view()["agents"]}["fx"]
    assert a["status"] == "asked" and a["asked_s"] == 13.0
    code, _ = b.ready({"session_id": "fx"}, nothing=True, still=[])
    assert code == 200


def test_a_refused_agent_that_then_goes_silent_still_times_out(tmp_path):
    from app import liveround as R
    from test_liveround import Clock, book, stop
    c = Clock()
    b = book(tmp_path, c)
    b.start([stop("fx", "ZestFX", ids=("L-84",))], fresh=True)
    c.t += 60
    b.ready({"session_id": "fx"}, nothing=True, still=[{"id": "L-84"}])
    c.t += R.READY_S + 1
    a = {x["session_id"]: x for x in b.view()["agents"]}["fx"]
    assert a["status"] == "timeout"
