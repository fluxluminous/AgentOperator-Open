"""The wake trace (2026-11-27): first three words of a "hey"-like clip, the deciding stage and the
two best agents; and its capped log (wakelog.py). Cases from his real misses, Nov 26."""

import json

from app import wakelog
from app.wake import match_wake, wake_trace

from test_wake import TARGETS

ZYNK = {"id": "kb", "names": ["zynkbot"], "label": "zynkbot", "machine": "bluemac"}  # made up, one sound off
PLANNER = {"id": "pb", "names": ["PlannerBot"], "label": "PlannerBot", "machine": "redmac"}


def trace(text, targets):
    return wake_trace(text, targets, match_wake(text, targets), None)


def test_agent_missing_from_targets_shows_as_name_low():
    # 11:21 PM: a "Hey <agent>." said twice, dropped as "hey" with no candidate. The page had not
    # offered that agent (nt counts the agents it did): the matcher itself scores it 0.95.
    t = trace("Hey, zinkbot.", TARGETS)
    assert t["heyish"] and t["stage"] == "name-low" and t["w3"] == "Hey zinkbot" and t["nt"] == len(TARGETS)
    assert all(x["score"] < 0.75 for x in t["top"])
    t = trace("Hey, zinkbot.", TARGETS + [ZYNK])
    assert t["stage"] == "match" and t["top"][0] == {"name": "zynkbot", "score": 0.95}


def test_guarded_a_with_a_close_name_is_name_low():
    # 12:39 PM: a close name after "A" scored 0.79 (needs 0.82), woken by the near-miss net.
    t = trace("A plan a spot.", TARGETS + [PLANNER])
    assert t["heyish"] and t["stage"] == "name-low" and t["top"][0]["name"] == "PlannerBot"


def test_only_three_words_ever():
    t = trace("Hey operator I need you to look at the private logs", TARGETS)
    assert t["w3"] == "Hey operator I" and t["n"] == 11 and "private" not in json.dumps(t)


def test_ordinary_sentence_is_no_hey_and_two_tops():
    t = trace("I was telling her about the thing", TARGETS)
    assert not t["heyish"] and t["stage"] == "no-hey" and len(t["top"]) == 2


def test_hey_alone_and_a_guarded_rejection():
    assert trace("Hey.", TARGETS)["stage"] == "hey-only"
    t = trace("A operator check the logs", TARGETS)  # "A" + a name that does not end the wake
    assert t["stage"] == "rejected" and t["top"][0] == {"name": "Operator", "score": 1.0}


def test_wakelog_keeps_three_words_caps_per_device_and_ages_out(tmp_path):
    p = tmp_path / "wake-trace.jsonl"
    assert wakelog.record(p, [{"ev": "speech-end"}], "1.2.3.4") == 0 and not p.exists()
    wakelog.record(p, [{"ev": "wake-trace", "w3": "Hey operator please check", "stage": "match", "text": "x"}],
                   "1.2.3.4", now=1000.0)
    r = json.loads(p.read_text())
    assert r["w3"] == "Hey operator please" and "text" not in r and r["device"] == "1.2.3.4"
    for i in range(wakelog.KEEP + 5):
        wakelog.record(p, [{"ev": "wake-trace", "w3": "Hey", "device": "dev-a", "stage": "hey-only"}], now=2000.0 + i)
    wakelog.record(p, [{"ev": "wake-trace", "w3": "Hey", "device": "dev-b"}], now=3000.0)
    rows = [json.loads(x) for x in p.read_text().splitlines()]
    assert sum(r["device"] == "dev-a" for r in rows) == wakelog.KEEP
    assert {r["device"] for r in rows} == {"1.2.3.4", "dev-a", "dev-b"}
    wakelog.record(p, [{"ev": "wake-trace", "w3": "Hey", "device": "dev-b"}], now=3000.0 + wakelog.MAX_AGE_S + 1)
    rows = [json.loads(x) for x in p.read_text().splitlines()]
    assert len(rows) == 1
