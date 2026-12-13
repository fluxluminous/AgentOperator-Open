"""The fleet clock's one reader of "when" (whenparse.py, Dec 8, 2026).

Casey, Dec 8: [the owner's words, omitted]

Every "now" here is pinned and every zone is named: nothing reads the wall
clock or this Mac's own zone."""
from datetime import datetime

import pytest

import whenparse as W
from zoneinfo import ZoneInfo

DEN = "America/Boise"
TUE_2PM = datetime(2026, 12, 8, 14, 0, tzinfo=ZoneInfo(DEN)).timestamp()   # Tuesday, Dec 8, 2 PM
TUE_1AM = datetime(2026, 12, 8, 1, 10, tzinfo=ZoneInfo(DEN)).timestamp()   # after midnight


def at(text, now=TUE_2PM, tz=DEN, day_start=W.DAY_START_OWNER):
    r = W.resolve(text, now, tz, day_start)
    assert r["ok"], r
    return r


def refused(text, now=TUE_2PM, tz=DEN, day_start=W.DAY_START_OWNER):
    r = W.resolve(text, now, tz, day_start)
    assert not r["ok"], r
    assert r["why"] and r["examples"]
    return r["why"]


@pytest.mark.parametrize("text,local,words", [
    ("tomorrow", "2026-12-09T09:00:00-07:00", "Wednesday, December 9"),
    ("Tomorrow 3 PM", "2026-12-09T15:00:00-07:00", "Wednesday, December 9 at 3:00 PM"),
    ("tomorrow at 3pm", "2026-12-09T15:00:00-07:00", "Wednesday, December 9 at 3:00 PM"),
    ("until tomorrow at 3:30 p.m.", "2026-12-09T15:30:00-07:00", "Wednesday, December 9 at 3:30 PM"),
    ("in two hours", "2026-12-08T16:00:00-07:00", "Tuesday, December 8 at 4:00 PM"),
    ("in 2 hours", "2026-12-08T16:00:00-07:00", "Tuesday, December 8 at 4:00 PM"),
    ("in 2h", "2026-12-08T16:00:00-07:00", "Tuesday, December 8 at 4:00 PM"),
    ("2 hours from now", "2026-12-08T16:00:00-07:00", "Tuesday, December 8 at 4:00 PM"),
    ("in 30 minutes", "2026-12-08T14:30:00-07:00", "Tuesday, December 8 at 2:30 PM"),
    ("in 90 min", "2026-12-08T15:30:00-07:00", "Tuesday, December 8 at 3:30 PM"),
    ("in half an hour", "2026-12-08T14:30:00-07:00", "Tuesday, December 8 at 2:30 PM"),
    ("in an hour and a half", "2026-12-08T15:30:00-07:00", "Tuesday, December 8 at 3:30 PM"),
    ("in 3 days", "2026-12-11T14:00:00-07:00", "Friday, December 11 at 2:00 PM"),
    ("in a week", "2026-12-15T14:00:00-07:00", "Tuesday, December 15 at 2:00 PM"),
    ("Friday", "2026-12-11T09:00:00-07:00", "Friday, December 11"),
    ("fri", "2026-12-11T09:00:00-07:00", "Friday, December 11"),
    ("this Friday 9 AM", "2026-12-11T09:00:00-07:00", "Friday, December 11 at 9:00 AM"),
    ("on Friday at 9:30 a.m.", "2026-12-11T09:30:00-07:00", "Friday, December 11 at 9:30 AM"),
    ("tuesday 5pm", "2026-12-08T17:00:00-07:00", "Tuesday, December 8 at 5:00 PM"),
    ("next week", "2026-12-14T09:00:00-07:00", "Monday, December 14"),
    ("next week 10 AM", "2026-12-14T10:00:00-07:00", "Monday, December 14 at 10:00 AM"),
    ("tonight", "2026-12-08T20:00:00-07:00", "Tuesday, December 8 at 8:00 PM"),
    ("tonight 9:30 PM", "2026-12-08T21:30:00-07:00", "Tuesday, December 8 at 9:30 PM"),
    ("3 PM", "2026-12-08T15:00:00-07:00", "Tuesday, December 8 at 3:00 PM"),
    ("15:00", "2026-12-08T15:00:00-07:00", "Tuesday, December 8 at 3:00 PM"),
    ("today 4:15 PM", "2026-12-08T16:15:00-07:00", "Tuesday, December 8 at 4:15 PM"),
    ("Dec 12 9:30 AM", "2026-12-12T09:30:00-07:00", "Saturday, December 12 at 9:30 AM"),
    ("December 12th", "2026-12-12T09:00:00-07:00", "Saturday, December 12"),
    ("12 December", "2026-12-12T09:00:00-07:00", "Saturday, December 12"),
    ("Dec. 12, 2026 3 PM", "2026-12-12T15:00:00-07:00", "Saturday, December 12 at 3:00 PM"),
    ("dec 12 3 pm", "2026-12-12T15:00:00-07:00", "Saturday, December 12 at 3:00 PM"),
    ("Jan 5", "2027-01-05T09:00:00-07:00", "Tuesday, January 5, 2027"),
    ("2026-12-12", "2026-12-12T09:00:00-07:00", "Saturday, December 12"),
    ("2026-12-12 3 PM", "2026-12-12T15:00:00-07:00", "Saturday, December 12 at 3:00 PM"),
    ("2026-12-12T15:00", "2026-12-12T15:00:00-07:00", "Saturday, December 12 at 3:00 PM"),
    ("2026-12-12 15:00:30", "2026-12-12T15:00:30-07:00", "Saturday, December 12 at 3:00 PM"),
    ("2026-12-12T15:00:00Z", "2026-12-12T08:00:00-07:00", "Saturday, December 12 at 8:00 AM"),
    ("2026-12-12T15:00-05:00", "2026-12-12T13:00:00-07:00", "Saturday, December 12 at 1:00 PM"),
    ("Friday, December 11 at 3:00 PM", "2026-12-11T15:00:00-07:00", "Friday, December 11 at 3:00 PM"),
    ("Tuesday, January 5, 2027 at 9:00 AM", "2027-01-05T09:00:00-07:00",
     "Tuesday, January 5, 2027 at 9:00 AM"),
])
def test_accepted_forms(text, local, words):
    r = at(text)
    assert r["local"] == local
    assert r["words"] == words
    assert r["zone"] == DEN
    assert r["from"] == " ".join(text.split())
    assert r["at"] == datetime.fromisoformat(local).timestamp()


@pytest.mark.parametrize("text,part", [
    ("", "no time given"),
    ("now", "that is now"),
    ("at 3", "no AM or PM"),
    ("Friday at 3", "no AM or PM"),
    ("9:30", "morning or evening"),
    ("next friday", "this coming Friday or the one after"),
    ("tomorrow morning", "'morning' is not a time"),
    ("this afternoon", "'afternoon' is not a time"),
    ("later", "'later' is not a time"),
    ("end of day", "is not a time"),
    ("this weekend", "is not a time"),
    ("12/11", "two ways"),
    ("midnight", "between two days"),
    ("Dec 1", "has passed"),
    ("noon", "has passed"),
    ("1 PM", "has passed"),
    ("today", "has started"),
    ("Tuesday", "today is Tuesday"),
    ("Thursday, December 11", "is a Friday, not a Thursday"),
    ("2026-02-30", "not a real date"),
    ("Feb 30", "not a real date"),
    ("in 0 hours", "above zero"),
    ("in several hours", "as a time from now"),
    ("in 500 days", "more than a year"),
    ("whenever", "is not a time"),
    ("blue", "could not read"),
    ("3 PM 4 PM", "two times"),
    ("25:00", "not a clock time"),
])
def test_refused_with_a_reason_and_examples(text, part):
    assert part in refused(text)


def test_small_hours_tomorrow_and_tonight_are_ambiguous():
    assert "after midnight" in refused("tomorrow", TUE_1AM)
    assert "after midnight" in refused("tomorrow 3 PM", TUE_1AM)
    assert "after midnight" in refused("tonight", TUE_1AM)
    # the calendar day is unambiguous: today means Tuesday
    assert at("today 3 PM", TUE_1AM)["local"] == "2026-12-08T15:00:00-07:00"
    assert at("Wednesday", TUE_1AM)["local"] == "2026-12-09T09:00:00-07:00"


def test_tonight_after_eight_is_refused():
    late = datetime(2026, 12, 8, 21, 0, tzinfo=ZoneInfo(DEN)).timestamp()
    assert "already 9:00 PM" in refused("tonight", late)
    assert "not tonight" in refused("tonight 9 AM")


def test_loop_day_start_for_a_date_alone():
    r = at("Friday", day_start=W.DAY_START_LOOP)
    assert r["local"] == "2026-12-11T04:00:00-07:00" and r["date_only"] and r["time"] == ""
    assert r["words"] == "Friday, December 11" and r["words_at"] == "Friday, December 11 at 4:00 AM"
    assert W.loop_value(r) == "2026-12-11"
    # after midnight, a loop deferred "today" comes back at 4 AM the same morning
    assert at("today", TUE_1AM, day_start=W.DAY_START_LOOP)["local"] == "2026-12-08T04:00:00-07:00"


def test_loop_value_with_a_time():
    assert W.loop_value(at("Friday 3 PM")) == "2026-12-11 3:00 PM"
    assert W.loop_value(at("tomorrow 9:05 AM")) == "2026-12-09 9:05 AM"
    assert W.loop_value({"ok": False}) == ""


@pytest.mark.parametrize("tz,local", [
    ("America/Phoenix", "2026-12-09T15:00:00-07:00"),
    ("America/New_York", "2026-12-09T15:00:00-05:00"),
    ("Europe/London", "2026-12-09T15:00:00+00:00"),
    ("Asia/Tokyo", "2026-12-09T15:00:00+09:00"),
])
def test_zones(tz, local):
    now = datetime(2026, 12, 8, 14, 0, tzinfo=ZoneInfo(tz)).timestamp()
    r = at("tomorrow 3 PM", now, tz)
    assert r["local"] == local and r["zone"] == tz


def test_dst_spring_forward():
    sat = datetime(2027, 3, 13, 12, 0, tzinfo=ZoneInfo(DEN)).timestamp()
    assert "does not exist" in refused("tomorrow 2:30 AM", sat)
    assert at("tomorrow 3:30 AM", sat)["local"] == "2027-03-14T03:30:00-06:00"
    # a day keeps the clock time; 24 hours is real time
    assert at("in 1 day", sat)["local"] == "2027-03-14T12:00:00-06:00"
    assert at("in 24 hours", sat)["local"] == "2027-03-14T13:00:00-06:00"
    assert at("tomorrow 9 AM", sat)["at"] - sat == 20 * 3600  # 21 wall hours, one of them skipped


def test_dst_fall_back():
    sat = datetime(2027, 11, 6, 12, 0, tzinfo=ZoneInfo(DEN)).timestamp()
    assert "happens twice" in refused("tomorrow 1:30 AM", sat)
    assert at("tomorrow 2:30 AM", sat)["local"] == "2027-11-07T02:30:00-07:00"
    assert at("in 24 hours", sat)["local"] == "2027-11-07T11:00:00-07:00"


def test_no_dst_in_phoenix():
    sat = datetime(2027, 3, 13, 12, 0, tzinfo=ZoneInfo("America/Phoenix")).timestamp()
    assert at("tomorrow 2:30 AM", sat, "America/Phoenix")["local"] == "2027-03-14T02:30:00-07:00"


def test_words_and_now_words():
    assert W.now_words(TUE_2PM, DEN) == "Tuesday, December 8, 2026, 2:00 PM MST"
    assert W.words(TUE_2PM, DEN) == "Tuesday, December 8 at 2:00 PM"
    assert W.words(TUE_2PM, DEN, True) == "Tuesday, December 8"
    summer = datetime(2027, 7, 4, 9, 5, tzinfo=ZoneInfo(DEN)).timestamp()
    assert W.now_words(summer, DEN) == "Sunday, July 4, 2027, 9:05 AM MDT"
    assert W.words(summer, DEN, now=TUE_2PM) == "Sunday, July 4, 2027 at 9:05 AM"


def test_explicit_in_free_words():
    e = W.explicit_in("ok, let's do it Friday at 3 PM please", TUE_2PM, DEN)
    assert e and e["local"] == "2026-12-11T15:00:00-07:00"
    assert W.explicit_in("ask me again on December 14", TUE_2PM, DEN)["local"] == "2026-12-14T09:00:00-07:00"
    assert W.explicit_in("hold off until 2026-12-20", TUE_2PM, DEN)["local"] == "2026-12-20T09:00:00-07:00"
    assert W.explicit_in("remind me at 5 pm", TUE_2PM, DEN)["local"] == "2026-12-08T17:00:00-07:00"
    # vague words are not explicit: the 3-day cap keeps applying to them
    for vague in ("later", "not now", "remind me tomorrow", "next week", "after the board arrives", ""):
        assert W.explicit_in(vague, TUE_2PM, DEN) is None
    # two different times named: no guess
    assert W.explicit_in("Friday or maybe Monday", TUE_2PM, DEN) is None


def test_nothing_reads_the_wall_clock_when_now_is_given(monkeypatch):
    import time as _t
    monkeypatch.setattr(_t, "time", lambda: pytest.fail("read the wall clock"))
    assert at("tomorrow 3 PM")["ok"]
    assert W.explicit_in("Friday at 3 PM", TUE_2PM, DEN)
