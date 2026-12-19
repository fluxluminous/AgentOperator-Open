"""L-299, Dec 17, 4:28 PM: agents the fleet says wait on him were not offered (PromoBot, 6 hours)."""
import json

from tests.test_sessions import client  # noqa: F401  the bridge app over a test SessionManager


def _log(tmp_path, lines, cache):
    log = tmp_path / "status.jsonl"
    log.write_text("\n".join(json.dumps(x) for x in lines) + "\n")
    c = tmp_path / "attn.json"
    c.write_text(json.dumps(cache))
    return log, c


def test_a_stop_that_waits_on_him_is_blocked_though_the_triage_cache_says_expired(tmp_path):
    """PromoBot's case: its Stop said wait=yes; the triage cache
    called the turn "expired" (unclear), so the roster said idle and the page had no verdict."""
    from app.sessions import attention_state, fleet_states
    ask = "May I go ahead with AudD?"
    log, cache = _log(tmp_path, [
        {"ts": 100, "event": "UserPromptSubmit", "session_id": "mb", "origin": "human"},
        {"ts": 110, "event": "Stop", "session_id": "mb", "wait": "yes", "ask": ask},
        {"ts": 120, "event": "UserPromptSubmit", "session_id": "mb", "hint": "<task-notification> done", "origin": "fleet"},
        {"ts": 130, "event": "Stop", "session_id": "mb", "wait": "no"},
    ], {"mb": {"since": 131, "verdict": "expired", "summary": "unclear; the message is cut off"}})
    hooks = fleet_states(log, cache)
    r = {"session_id": "mb", "live": True, "status": "idle", "last_active": 0}
    attention_state(r, hooks.get("mb"))
    assert r["state"] == "blocked" and r["need"] == ask and r["verdict_at"] == 130
    assert r["fleet_waits"] == {"since": 110.0, "ask": ask}


def test_a_done_verdict_does_not_end_the_fleets_wait_but_his_prompt_does(tmp_path):
    from app.sessions import attention_state, fleet_states
    log, cache = _log(tmp_path, [
        {"ts": 10, "event": "Stop", "session_id": "au", "wait": "yes", "ask": "Which screen first?"},
        {"ts": 20, "event": "Stop", "session_id": "an", "wait": "yes", "ask": "Shall I?"},
        {"ts": 30, "event": "UserPromptSubmit", "session_id": "an", "hint": "yes go ahead"},  # no origin: his words
        {"ts": 40, "event": "Stop", "session_id": "an", "wait": "no"},
        {"ts": 50, "event": "Stop", "session_id": "nw", "wait": "no"},
    ], {"au": {"since": 11, "verdict": "done", "summary": "Copied the drawings"}})
    hooks = fleet_states(log, cache)
    got = {}
    for sid in ("au", "an", "nw"):
        r = {"session_id": sid, "live": True, "status": "idle", "last_active": 0}
        attention_state(r, hooks.get(sid))
        got[sid] = (r["state"], r.get("need"), bool(r.get("fleet_waits")))
    assert got == {"au": ("blocked", "Which screen first?", True), "an": ("idle", None, False), "nw": ("idle", None, False)}
    # a prompt or a running turn is not overridden
    log, cache = _log(tmp_path, [
        {"ts": 10, "event": "Stop", "session_id": "p", "wait": "yes", "ask": "Go?"},
        {"ts": 20, "event": "Notification", "session_id": "p", "hint": "Claude needs your permission to use Bash"},
    ], {})
    r = {"session_id": "p", "live": True, "status": "idle", "last_active": 0}
    attention_state(r, fleet_states(log, cache).get("p"))
    assert r["state"] == "needs_attention"


def test_waiters_table_says_per_agent_fleet_and_bridge(tmp_path):
    from app import waiters
    now = 1_797_550_000.0
    rows = [
        {"session_id": "mb", "name": "PromoBot", "machine": "goldmac", "state": "blocked", "need": "May I go ahead with AudD?",
         "verdict_at": now - 60, "last_user_active": (now - 600) * 1000, "attachable": True, "live": True,
         "fleet_waits": {"since": now - 60, "ask": "May I go ahead with AudD?"}},
        {"session_id": "hb", "name": "FitBot", "machine": "goldmac", "state": "idle", "last_user_active": (now - 30) * 1000, "attachable": True},
        {"session_id": "fx", "name": "ZESTFX", "machine": "bluemac", "state": "working", "last_user_active": 0, "attachable": True},
    ]
    rec = {"hb": [{"turn_id": "t1", "t0": now - 20, "ended": True, "declared": "needs", "texts": ["Which slice?"], "sentences": 1, "heard": 0, "seen": True}],
           "fx": [{"turn_id": "t2", "t0": now - 20, "ended": True, "declared": "news", "texts": ["A helper runs."], "sentences": 1}]}
    ledger = {"asks": {"A-704": {"sid": "fx", "state": "open", "text": "For the ceiling pieces, anything you remember?"}}}
    got = {e["name"]: e for e in waiters.table(rows, rec, ledger, [], now)}
    assert got["PromoBot"]["fleet"] and got["PromoBot"]["offers"] and got["PromoBot"]["kinds"] == ["verdict"]
    assert got["ZESTFX"]["fleet"] and not got["ZESTFX"]["offers"] and "asks nothing" in got["ZESTFX"]["why"]
    assert not got["FitBot"]["fleet"] and not got["FitBot"]["offers"]
    txt = waiters.as_text(list(got.values()))
    assert "PromoBot (goldmac): fleet says waiting yes · bridge offers yes (verdict)" in txt
    assert "ZESTFX (bluemac): fleet says waiting yes · bridge offers no" in txt


def test_waiters_route_answers_read_only(client):
    c, _m = client
    r = c.get("/api/waiters")
    assert r.status_code == 200 and "agents" in r.json()
    assert c.get("/api/waiters?text=1").status_code == 200
