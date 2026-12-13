"""The prompt card after Casey used it live (Dec 9, 2026, 4:43 and 4:45 AM): the account menu under
the fleet's wake nudge is known (plain title, one sentence of facts, a line under every option, no
"permission"), the auto mode screen's switches are never answers, and the Sessions list's need line
is the card's own plain title. Fixtures: fleet/tests/fixtures/panes (live panes, read only)."""
from pathlib import Path

from app import menuwatch as mw
from app import paneprompts as ppm
from test_paneprompts import Pane, SID, rig, fp  # noqa: F401  (fixture)
from test_sessions import client  # noqa: F401  (fixture)

FIX = Path(__file__).resolve().parents[3] / "fleet" / "tests" / "fixtures" / "panes"


def test_the_account_menu_under_the_nudge_reaches_the_card_in_plain_words(rig):
    c, m, pane, auth, _ = rig
    pane.name = "menu_account_nudge"
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert v["screen_id"] == "account_mismatch" and v["phone"] == "choice" and v["about"] is None
    assert v["help"]["title"] == "this agent was started under a different Claude account"
    assert v["help"]["text"].startswith("It was started as owner@example.com;")
    assert all(v["help"]["options"]) and v["help"]["usual"] == [False, False, False, True]
    assert "Please read and act on them" not in " ".join([v["title"], v["question"], *v["context"], *v["body"]])
    assert v["screen_say"] == "was started under a different Claude account"


def test_a_switch_is_never_answered_and_continue_is_walked_to(rig):
    c, m, pane, auth, _ = rig
    pane.name = "menu_auto_mode_teach"
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert [bool(o["toggle"]) for o in v["options"]] == [True, True, True, False] and v["can_cancel"]
    f = v["fingerprint"]
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 2}, headers=auth)
    assert r.status_code == 400 and r.json()["code"] == "toggle"
    assert pane.keys == []  # nothing pressed for a switch


def test_the_need_line_is_the_cards_plain_title():
    v = ppm.pp.read((FIX / "menu_account_nudge.txt").read_text(), pane_width=80)
    assert mw.need_words(v) == "This agent was started under a different Claude account"
    t = ppm.pp.read((FIX / "menu_auto_mode_teach.txt").read_text(), pane_width=80)
    assert mw.need_words(t) == "Teach auto mode about your environment?"  # no plain title: the screen's own
