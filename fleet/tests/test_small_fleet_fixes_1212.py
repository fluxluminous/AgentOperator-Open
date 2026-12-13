"""Three small fleet fixes (Dec 12, 2026), names neutral.

1. A reply that says nothing is waiting on the owner was listed as waiting on him: "nothing is
   waiting on you" matched the ask phrase "waiting on you". A phrase said in the negative asks
   nothing.
2. The estimate catcher counted the owner's quoted words, said again in another agent's fleet
   message ("any ask he could settle in under two minutes"), as that agent's estimate.
3. estimate_result refused an answer because the estimate was recorded under the session's title
   and the answer came under its fleet name.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_small_fleet_fixes_1212.py -q
"""
from datetime import datetime

import pytest

import estimates as E
import fleet

NOW = datetime(2026, 12, 12, 21, 30).timestamp()
SID = "11111111-2222-3333-4444-555555555555"


@pytest.mark.parametrize("text", [
    "The handoff stays in place for when a clear is next needed, and nothing is waiting on you.",
    "Done and live. Nothing is waiting on you.",
    "Merged. I don't need your approval for this one.",
    "The deploy is no longer blocked on you; it went out at 9 PM.",
    "All set, nothing’s waiting on you now.",
])
def test_a_reply_that_asks_nothing_is_not_waiting(text):
    assert fleet._owner_ask(text)[0] == "no"


@pytest.mark.parametrize("text", [
    "Built and tested. Waiting on you to approve the payment.",
    "If not, let me know which one you want.",
    "Nothing else is left on my side. Should I merge it?",
])
def test_real_asks_still_wait(text):
    assert fleet._owner_ask(text)[0] == "yes"


def test_quoted_owner_words_in_a_fleet_message_are_not_the_senders_estimate():
    msg = ("Addendum, the owner's words a minute later: \"Also surface anything I could settle in "
           "under two minutes.\" So also surface: any ask he could settle in under two minutes, "
           "as a quick ask (Shape: quick, three lines).")
    assert E.detect(msg, NOW, owner="Sam", audience="agent") == []
    rows = E.scan([], msg, NOW, agent="operator", source="fleet-message", to="builder",
                  owner="Sam")
    assert [r for r in rows if r["type"] == "estimate"] == []


def test_the_owners_own_time_unquoted_is_not_an_estimate():
    assert E.detect("Any ask he could settle in under two minutes goes in as quick.", NOW,
                    owner="Sam") == []
    assert E.detect("Any ask Sam could answer in two minutes is a quick ask.", NOW,
                    owner="Sam") == []


def test_the_senders_own_estimate_next_to_a_quote_is_kept():
    msg = ("He said \"under two minutes\" for the quick ones. The rebuild will take about "
           "fifteen minutes.")
    found = E.detect(msg, NOW, owner="Sam", audience="agent")
    assert [f["phrase"] for f in found] == ["about fifteen minutes"] or \
        [f["high_min"] for f in found] == [15.0]


@pytest.fixture
def F(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "ESTIMATES", tmp_path / "estimates.jsonl")
    monkeypatch.setattr(fleet, "_ble_hub", lambda: ("m1", None))
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"persona": "operator"})
    reg = {SID: {"name": "DevAgent", "title": "The Builder"},
           "99999999-2222-3333-4444-555555555555": {"name": "Other"}}
    monkeypatch.setattr(fleet, "_personas", lambda: reg)
    monkeypatch.setattr(fleet, "_bridge_config_dir", lambda: tmp_path)
    return fleet


def _est(i, agent):
    return {"type": "estimate", "id": f"E-{i}", "ts": NOW - 3600, "agent": agent,
            "machine": "m1", "session": "s1", "turn": f"t{i}", "source": "reply",
            "to": "owner", "text": "x", "phrase": "a minute", "low_min": 1, "high_min": 1,
            "subject": "the list", "kind": "other", "confidence": 0.9}


def test_estimate_result_takes_the_title_or_the_fleet_name(F):
    E.add(F.ESTIMATES, [_est(1, "The Builder"), _est(2, "DevAgent"), _est(3, "The Builder")])
    assert F._estimate_result_local("DevAgent", "E-1", done=True, finished_at="now",
                                    now=NOW)["ok"] is True
    assert F._estimate_result_local("the builder", "E-2", wrong=True, why="past", now=NOW)["ok"]
    r = F._estimate_result_local("Other", "E-3", done=True, finished_at="now", now=NOW)
    assert r["ok"] is False and "not Other's" in r["error"]
    assert F._same_agent("The Builder", "DevAgent") and F._same_agent("devagent", "DevAgent")
    assert not F._same_agent("Other", "DevAgent") and not F._same_agent("", "DevAgent")
