"""An approved clear either happens or says plainly what it waits for (Casey, Dec 9, 2026).

[the owner's words, omitted]
(about 6:09
AM) and [the owner's words, omitted]
(about 6:17 AM). The live case: PromoBot asked at 6:07:44 AM, he
approved at 6:07:51 AM, the clear waited for a download, nobody told him why, and at 6:10 AM
PromoBot told him it still waited for his approval (it had only ever been told "waiting for
permission").

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_clear_feedback.py -q
"""
import json
import time

import pytest

import selfclear
from test_self_clear import OP, SID, approved, fl, inbox, log, me, stop, write_handoff  # noqa: F401

DOWNLOAD = {"id": "b53boqug5", "kind": "command", "name": "Fetch full metadata for all channel...",
            "command": "yt-dlp -j -a ids.txt", "class": "job",
            "why": "its command looks like a job (download)", "started": time.time() - 600}


@pytest.fixture(autouse=True)
def _owner_casey(monkeypatch):
    """The owner's name comes from settings (selfclear.py reads it): a neutral one here."""
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")


@pytest.fixture()
def told(fl, monkeypatch):
    out = []
    monkeypatch.setattr(fl, "_revive_tell_operator", lambda text, pri, **k: out.append((text, pri)) or {"to": OP})
    return out


def owner_lines(fl):
    return [r["line"] for r in log(fl) if r["event"] == "owner_told"]


def test_a_held_clear_tells_the_agent_quietly_and_owner_once_in_plain_words(fl, told):
    approved(fl)
    # 1. right after his yes the agent's turn is still running: a quiet note, nothing for Casey yet
    assert fl._self_clear_try("Bot")["why"] == "its turn has not ended"
    notes = inbox(fl)
    assert len(notes) == 1 and notes[0]["quiet"] is True and notes[0]["self_clear_notice"]
    assert "Casey approved your clear" in notes[0]["text"]
    assert "never say it waits for his approval" in notes[0]["text"]
    assert "as soon as your turn has ended" in notes[0]["text"]
    assert SID not in fl._s["woken"], "a wake would start a turn and hold its own clear"
    assert fl._inbox_stats(SID) == {}, "the note is not unread mail that holds the clear"
    assert told == []
    # 2. the turn ends, a download holds it: Casey hears it once, the agent gets one more note
    stop(fl)
    fl._s["held"] = ([], [dict(DOWNLOAD)])
    assert fl._self_clear_try("Bot")["state"] == "waiting"
    fl._self_clear_try("Bot")
    assert len(told) == 1 and told[0][1] == 2
    line = "Approved. Bot clears as soon as its download finishes (up to an hour)."
    assert f'"{line}"' in told[0][0] and "b53boqug5" not in told[0][0]
    assert len(inbox(fl)) == 2 and "held by background work" in inbox(fl)[1]["text"]
    hold = fl._json_file(fl.SELF_CLEAR)["Bot"]["hold"]
    # what it waits for, plain; its reply (the first hold) is ticked off
    assert [(x["what"], x["done"]) for x in hold["items"]] == [
        ("Bot is still finishing its reply", True),
        ("a download Bot started: Fetch full metadata for all channel...", False)]
    assert hold["gives_up"] - hold["since"] == 3600
    # 3. the download ends: it clears, and he hears the end of what he was told
    fl._s["held"] = ([], [])
    assert fl._self_clear_try("Bot")["state"] == "cleared"
    assert len(told) == 2 and "Bot cleared, after waiting" in told[1][0]


def test_notes_about_a_finished_clear_are_never_delivered(fl, told, monkeypatch, capsys):
    approved(fl)
    fl._self_clear_try("Bot")  # quiet "approved" note
    stop(fl)
    assert fl._self_clear_try("Bot")["state"] == "cleared"
    monkeypatch.setattr(fl, "_predecessors", lambda sid, succ=None: [])
    fl._deliver_inbox(SID)
    assert "Casey approved your clear" not in capsys.readouterr().out


def test_a_note_about_an_open_clear_is_delivered_with_the_next_turn(fl, told, monkeypatch, capsys):
    approved(fl)
    fl._self_clear_try("Bot")
    monkeypatch.setattr(fl, "_predecessors", lambda sid, succ=None: [])
    fl._deliver_inbox(SID)
    assert "Casey approved your clear" in capsys.readouterr().out


def test_a_short_wait_for_its_reply_is_not_said_but_a_long_one_is(fl, told):
    approved(fl, ago=30)
    fl._self_clear_try("Bot")
    assert told == []
    fl._self_clear_edit(lambda d: d["Bot"].update(approved=time.time() - 130))
    fl._self_clear_try("Bot")
    assert len(told) == 1 and "Bot clears as soon as it finishes its reply (up to 18 minutes)" in told[0][0]


def test_a_cancelled_approved_clear_is_told_to_owner(fl, told):
    approved(fl)
    stop(fl)
    fl._s["succ"][SID] = "SOMEONE-ELSE"
    assert fl._self_clear_try("Bot")["state"] == "cancelled"
    assert owner_lines(fl) == ["Bot's approved clear was dropped: its session had already been "
                               "cleared or restarted another way."]


def test_the_operators_own_held_clear_is_a_phone_pop_up_not_a_wake(fl, told):
    reg = json.loads(fl.PERSONAS.read_text())
    reg[SID]["name"] = "operator"
    fl.PERSONAS.write_text(json.dumps(reg))
    req = {"id": "r1", "name": "operator", "sid": SID}
    fl._self_clear_tell_owner(req, "Approved. operator clears soon.")
    assert told == [] and fl._s["alerts"][-1][0] == "Approved. operator clears soon."


def test_the_same_line_twice_in_ten_minutes_is_said_once(fl, told):
    req = {"id": "", "name": "Bot", "sid": SID}
    fl._self_clear_tell_owner(req, "Bot did not clear: x.")
    fl._self_clear_tell_owner(req, "Bot did not clear: x.")
    assert len(told) == 1


# ---------------------------------------------------------------- refusals he asked for

def test_a_refusal_in_his_own_turn_gives_the_agent_his_line(fl, told, monkeypatch):
    write_handoff(fl)
    fl._s["tokens"] = 119_000
    monkeypatch.setattr(fl, "_turn_origin", lambda sid: "human")
    r = fl._self_clear_request(me(), "Casey asked for a clear")
    line = ("Bot did not clear: its context is only about 119K tokens, under the 120K tokens the "
            "fleet clears at, so it carries on.")
    assert r["ok"] is False and r["say_to_owner"] == line
    assert r["why"].endswith(f'. Tell Casey in your reply, in these words: "{line}"')
    assert told == [], "his own turn: the agent's reply carries it, no second line"


def test_a_refusal_he_asked_for_outside_his_turn_goes_through_the_operator(fl, told):
    write_handoff(fl)
    fl._s["held"] = (["DemoBot 7 am AI review, every day at 7:03 AM"], [])
    r = fl._self_clear_request(me(), "Casey said yes to clearing; handoff written")
    assert r["ok"] is False and r["owner_told"] is True
    assert "Bot did not clear: it has scheduled tasks (DemoBot 7 am AI review)" in told[0][0]


def test_a_refusal_nobody_asked_for_stays_with_the_agent(fl, told):
    write_handoff(fl)
    fl._s["tokens"] = 90_000
    r = fl._self_clear_request(me(), "context note says I am large")
    assert r["ok"] is False and "say_to_owner" not in r and told == []


def test_plain_lines_never_carry_task_ids_or_hook_words():
    items = selfclear.hold_items([], {"ended": True, "record": "shell", "background": ["x"],
                                      "jobs": [dict(DOWNLOAD)], "pane_state": "ready"}, "PromoBot")
    for text in (selfclear.owner_held("PromoBot", items, 3600),
                 selfclear.owner_timed_out("PromoBot", items, 60)):
        assert "b53boqug5" not in text and "Claude Code" not in text and "shell" not in text
    # ticked off as each ends, a deep read at a time
    later = selfclear.hold_items(items, {"ended": False, "record": "busy"}, "PromoBot")
    assert [x["done"] for x in later] == [False, False]  # the job was not looked at this time
    done = selfclear.hold_items(later, {"ended": True, "record": "idle", "background": [], "jobs": [],
                                        "pane_state": "ready"}, "PromoBot")
    assert [x["done"] for x in done] == [True, True]


@pytest.mark.parametrize("detail,words", [
    ("the card ended after 414 s without an answer (of 1800 s)", "the approval card ended after 6 minutes"),
    ("no answer after 1800 s in the app or on testmac", "did not answer within 30 minutes"),
])
def test_an_early_end_of_the_card_is_never_called_30_minutes(fl, monkeypatch, detail, words):
    write_handoff(fl)
    fl._self_clear_request(me())
    monkeypatch.setattr(fl, "_ask_approval", lambda *a, **k: {"outcome": "no_answer", "detail": detail})
    fl._self_clear_ask("Bot")
    assert words in inbox(fl)[-1]["text"]
