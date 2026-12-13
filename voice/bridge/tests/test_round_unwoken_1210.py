"""An agent its Mac could not wake is not waited for (Dec 10, 2026, 3:34 PM; app/liveround.py).

Casey: [the owner's words, omitted] and
[the owner's words, omitted]. PromoBot's
prepare messages all landed in its inbox, but its Mac's automatic-wake loop guard refused every wake, so
each prepare timed out 75 s later while the round waited with the thinking sound. Now the fleet's
round-prepare names the agents another Mac could not wake ("unwoken"), the book marks them so at once
(the page then does not wait for them), asks them again at the timeout's pace, and still takes a late
round_ready. The fleet run is a stub: no session, inbox or ssh is touched.
"""
from app import liveround as R

from test_liveround import Clock, stop, book, events


def test_an_unwoken_agent_is_marked_at_once_and_logged(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    ask = b.start([stop("s1", "PromoBot", "goldmac", ids=("L-33",)), stop("s2", "CoinBot", "goldmac")], fresh=True)
    b.sent({"ok": True, "asked": ["PromoBot", "CoinBot"], "failed": {},
            "unwoken": {"PromoBot": {"status": "queued_rate_limited",
                                     "why": "8 automatic wakes in a row with no person writing to it (loop guard)"}}}, ask)
    v = {a["session_id"]: a for a in b.view()["agents"]}
    assert v["s1"]["status"] == "unwoken" and v["s1"]["why"].startswith("queued_rate_limited: 8 automatic")
    assert v["s2"]["status"] == "asked" and "why" not in v["s2"]
    ev = [e for e in events(tmp_path) if e.get("sid") == "s1"]
    assert [e["event"] for e in ev] == ["round-asked", "round-unwoken"] and ev[-1]["wake"] == "queued_rate_limited"
    assert "unwoken" in R.STATUSES


def test_an_unwoken_agent_is_asked_again_at_the_timeout_pace_and_not_while_busy(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    ask = b.start([stop("s1", "PromoBot", "goldmac", ids=("L-33",))], fresh=True)
    b.sent({"unwoken": {"PromoBot": {"status": "queued_cannot_wake", "why": "no pane"}}}, ask)
    c.t += 30
    assert b.start([stop("s1", "PromoBot", "goldmac", ids=("L-33",))]) == []  # too soon: kept
    c.t += R.TIMEOUT_AGAIN_S
    assert b.start([stop("s1", "PromoBot", "goldmac", ids=("L-33",))], busy=lambda sid: True) == []  # in a turn
    assert [s["agent"] for s in b.start([stop("s1", "PromoBot", "goldmac", ids=("L-33",))])] == ["PromoBot"]


def test_a_late_opening_from_an_unwoken_agent_is_still_taken(tmp_path):
    b = book(tmp_path)
    ask = b.start([stop("s1", "PromoBot", "goldmac", ids=("L-33",))], fresh=True)
    b.sent({"unwoken": {"PromoBot": {"status": "queued_rate_limited", "why": "x"}}}, ask)
    code, out = b.ready({"session_id": "s1"}, opening="Can you answer the folder dialog on Gold Mac?", loop="L-33")
    assert code == 200 and out["status"] == "ready"
    assert events(tmp_path)[-1]["late"] is True


def test_an_older_fleet_without_unwoken_keeps_the_ask(tmp_path):
    b = book(tmp_path)
    ask = b.start([stop("s1", "PromoBot", "goldmac", ids=("L-33",))], fresh=True)
    b.sent({"ok": True, "asked": ["PromoBot"], "failed": {}}, ask)
    assert b.view()["agents"][0]["status"] == "asked"
