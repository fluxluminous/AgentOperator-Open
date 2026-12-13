"""An approved self clear that still waits shows on its agent's row (Casey, Dec 9, 2026: [the owner's words, omitted]
)."""
import json

from app import clearhold
from app.remote import parse_probe

SID = "a1a7e4fc-0000-c3b6-9e23-3ac26535cb50"
REQ = {"id": "9b91c2d0f9a2", "name": "PromoBot", "sid": SID, "state": "approved",
       "approved": 1000.0, "last_why": "it is waiting for background work it started to finish (x, task id b53boqug5)",
       "hold": {"since": 1000.0, "gives_up": 4600.0, "updated": 1300.0, "items": [
           {"key": "reply", "what": "PromoBot is still finishing its reply", "job": False, "done": True},
           {"key": "b53boqug5", "what": "a download PromoBot started: Fetch full metadata", "job": True,
            "done": False}]}}


def test_the_row_gets_the_plain_hold_and_never_the_task_id():
    rows = [{"machine": "goldmac", "session_id": SID}, {"machine": "redmac", "session_id": SID}]
    clearhold.annotate(rows, {"goldmac": ({"PromoBot": REQ}, 2.0)})
    c = rows[0]["clearing"]
    assert c == {"items": [{"what": "PromoBot is still finishing its reply", "done": True},
                           {"what": "a download PromoBot started: Fetch full metadata", "done": False}],
                 "since": 1_002_000, "gives_up": 4_602_000, "updated": 1_302_000}
    assert "b53boqug5" not in json.dumps(c)
    assert "clearing" not in rows[1], "same id on another Mac: not this request"


def test_asking_or_gone_shows_nothing_and_an_old_mark_is_removed():
    rows = [{"machine": "m", "session_id": SID, "clearing": {"items": []}}]
    clearhold.annotate(rows, {"m": ({"PromoBot": dict(REQ, state="asking")}, 0.0)})
    assert "clearing" not in rows[0]
    rows = [{"machine": "m", "session_id": SID}]
    clearhold.annotate(rows, {"m": ({"PromoBot": {k: v for k, v in REQ.items() if k != "hold"}}, 0.0)})
    assert rows[0]["clearing"] == {"items": [], "since": 1_000_000, "gives_up": None, "updated": None}


def test_the_probe_carries_another_macs_open_clears():
    out = ("@@SESSIONS\n\n@@STARTS\n@@NOW\n1000\n@@PERSONAS\n{}\n@@SELFCLEAR\n"
           + json.dumps({"PromoBot": REQ}, indent=2) + "\n@@HOME\n/Users/x\n")
    r = parse_probe("goldmac", out)
    assert r["selfclear"]["PromoBot"]["hold"]["gives_up"] == 4600.0
    assert parse_probe("goldmac", "@@SESSIONS\n\n@@HOME\n/x\n")["selfclear"] == {}  # an older fleet


def test_load_tolerates_a_missing_or_broken_file(tmp_path):
    assert clearhold.load(tmp_path / "none.json") == {}
    (tmp_path / "bad.json").write_text("{")
    assert clearhold.load(tmp_path / "bad.json") == {}
