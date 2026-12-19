"""L-299, Dec 17, 5:07 PM: PromoBot's ask open in the fleet's ledger, its later reply news: fleet
said waiting yes, the bridge offered no. The ledger's open ask now rides on the row (ledger_ask), the
page makes it an "ask" stop, and GET api/waiters reads the same field."""
import json

from app import waiters
from app.sessions import attention_state, fleet_states, ledger_open


def test_an_open_ledger_ask_rides_on_its_row_whatever_the_later_replies(tmp_path):
    log = tmp_path / "status.jsonl"
    log.write_text("\n".join(json.dumps(x) for x in [
        {"ts": 100, "event": "Stop", "session_id": "mb", "wait": "no"},
        {"ts": 200, "event": "Stop", "session_id": "au", "wait": "no"},
    ]) + "\n")
    (tmp_path / "asks.json").write_text(json.dumps({"asks": {
        "A-629": {"id": "A-629", "sid": "mb", "state": "open", "text": "May I go ahead with AudD?", "created": 90},
        "A-1": {"id": "A-1", "sid": "au", "state": "answered", "text": "Old?", "created": 50},
        "A-2": {"id": "A-2", "sid": "au", "state": "deferred", "text": "Later?", "created": 60},
    }}))
    hooks = fleet_states(log, tmp_path / "none.json")
    r = {"session_id": "mb", "live": True, "status": "idle", "last_active": 0}
    attention_state(r, hooks.get("mb"))
    assert r["state"] == "idle" and r["ledger_ask"] == {"id": "A-629", "text": "May I go ahead with AudD?", "at": 90.0}
    a = {"session_id": "au", "live": True, "status": "idle", "last_active": 0}
    attention_state(a, hooks.get("au"))
    assert "ledger_ask" not in a
    assert ledger_open(tmp_path / "missing.json") == {}


def test_waiters_offers_the_ledger_ask_and_shows_the_page_line(tmp_path):
    rows = [{"session_id": "mb", "name": "PromoBot", "machine": "goldmac", "state": "idle", "attachable": True,
             "ledger_ask": {"id": "A-629", "text": "May I go ahead with AudD?", "at": 90}},
            {"session_id": "au", "name": "The Examiner", "machine": "goldmac", "state": "blocked", "attachable": True,
             "need": "Is that fine for now?", "verdict_at": 200, "last_user_active": 100_000}]
    ledger = {"asks": {"A-629": {"id": "A-629", "sid": "mb", "state": "open", "text": "May I go ahead with AudD?"}}}
    (tmp_path / "client.log").write_text(json.dumps({"ts": 300, "ip": "100.64.0.10", "events": [
        {"t": 300_000, "ev": "open-items", "list": [{"sid": "au", "kind": "verdict"}]}]}) + "\n")
    line = waiters.page_line(tmp_path)
    assert line["ip"] == "100.64.0.10" and line["sids"] == {"au"}
    entries = {e["sid"]: e for e in waiters.table(rows, {}, ledger, [], now=400, line=line)}
    assert entries["mb"]["fleet"] and entries["mb"]["offers"] and entries["mb"]["kinds"] == ["ask"]
    assert entries["mb"]["page"] is False and entries["au"]["page"] is True
    text = waiters.as_text(list(entries.values()))
    assert "PromoBot (goldmac): fleet says waiting yes · bridge offers yes (ask) · page line no" in text


def test_a_triage_verdict_without_the_fleets_wait_names_its_reason():
    rows = [{"session_id": "vp", "name": "Sketch2CNC", "machine": "goldmac", "state": "blocked", "attachable": True,
             "need": "Which board first?", "verdict_at": 500}]
    e = waiters.table(rows, {}, {}, [], now=600)[0]
    assert e["fleet"] is False and e["offers"] is True
    assert "triage" in e["why"] and "wait=yes" in e["why"]
