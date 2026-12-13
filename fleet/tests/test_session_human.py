"""Who works in a session (L-203 build step 1, F-150, Dec 12, 2026). A persona's "human" names the
person who works in that session when it is not the owner (a contractor); missing means the owner,
exactly as before. In such a session the owner-quote check never yields his words (grade
"not_the_owner"), except a turn the voice bridge recorded sending from a PAIRED device (that is
the owner himself, F-149); its prompts never become his words for the ask ledger nor "the owner
prompted it". Setting the field needs nothing; clearing it needs his confirmed words. Fixtures are
made up, never real messages, and nothing here touches a real file under ~/.agentoperator.

Run: PYTHONPATH=<a site-packages with mcp<2> voice/bridge/.venv/bin/python -m pytest fleet/tests/test_session_human.py -q
"""
import io
import json
import time

import fleet
import pytest

from test_owner_quote import NOW, _check, _send, _transcript, bridge_delivery, owner, reply, tool_result
from test_owner_quote import fx as _fx  # noqa: F401
from test_secret_argv import fl  # noqa: F401  (fixture)

SAID = "Yes, send Sam the text exactly as written."
NOT_OWNER = "not the owner: Felix works in this session"


@pytest.fixture()
def fx(_fx, monkeypatch):
    _fx["personas"] = {"sid-dev": {"name": "OperatorLab"}, "sid-demo": {"name": "DemoBot"}}
    monkeypatch.setattr(fleet, "_personas", lambda: _fx["personas"])
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    return _fx


def _mark(fx, value):
    fx["personas"]["sid-dev"]["human"] = value


def _sent(fx, paired, text=SAID, ago=60, k=0):
    led = bridge_delivery.DeliveryLedger(fx["d"].parent / "bridge" / "delivery.json", now=lambda: NOW - ago - 2)
    origin = None if paired is None else {"paired": paired, "device": "dev1" if paired else None,
                                          "via": "paired device iPhone" if paired else "curl"}
    led.add("sid-dev", f"t{k}", text, f"m{k}", origin=origin)
    led.now = lambda: NOW - ago
    led.update(f"t{k}", state="delivered")


# Every kind of grade today: (name, transcript entries, bridge record (paired) or "none", quote).
SCENES = [
    ("transcript only", [reply("Send it?"), owner(SAID)], "none", SAID),
    ("app record, old", [reply("Send it?"), owner(SAID)], None, SAID),
    ("app record, paired", [reply("Send it?"), owner(SAID)], True, SAID),
    ("app record, unpaired", [reply("Send it?"), owner(SAID)], False, SAID),
    ("short whole turn", [reply("Shall I send Sam the text?"), owner("Yeah.")], "none", "Yeah"),
    ("too short", [reply("Send it?"), owner(SAID)], "none", "y"),
    ("too old", [reply("Send it?"), owner(SAID, ago=3 * 3600)], "none", SAID),
    ("not found", [reply("Send it?"), owner("Something else entirely here.")], "none", SAID),
    ("only in a tool result", [reply("Send it?"), tool_result(SAID)], "none", SAID),
    ("part of a longer turn", [reply("Send it?"), owner("Okay. " + SAID + " Thanks.")], "none", SAID),
]


def _grade_scene(fx, entries, rec, quote):
    (fx["d"].parent / "bridge" / "delivery.json").unlink(missing_ok=True)
    if rec != "none":
        _sent(fx, rec)
    _transcript(fx, *entries)
    c = _check(fx, quote)
    return c, fleet._owner_quote_result(c), fleet._owner_quote_line(c)


# ---- absent field: every grade exactly as today

@pytest.mark.parametrize("blank", ["", "   ", None, 5, False, [], {"name": "x"}])
def test_an_absent_or_blank_field_grades_every_scene_exactly_as_without_it(fx, blank):
    for name, entries, rec, quote in SCENES:
        fx["personas"]["sid-dev"].pop("human", None)
        before = _grade_scene(fx, entries, rec, quote)
        _mark(fx, blank)
        after = _grade_scene(fx, entries, rec, quote)
        assert after == before, name
    assert fleet._session_human("sid-dev") == ""


def test_the_scenes_cover_every_grade_of_today(fx):
    seen = {_grade_scene(fx, e, r, q)[0]["status"] for _, e, r, q in SCENES}
    assert seen == {"confirmed", "found_in_transcript", "not_found"}


# ---- marked: never his words, except a paired device's own record

@pytest.mark.parametrize("name,entries,rec,quote", [s for s in SCENES if s[0] != "app record, paired"])
def test_a_marked_session_never_yields_owner_words(fx, name, entries, rec, quote):
    _mark(fx, "Felix")
    c, res, line = _grade_scene(fx, entries, rec, quote)
    assert c["status"] == "not_the_owner" and c["why_text"] == NOT_OWNER and c["human"] == "Felix"
    assert res == {"grade": "not_the_owner", "why": NOT_OWNER}
    assert "Felix, not the owner, works in that session" in line and "approve nothing" in line


def test_a_paired_device_record_is_still_the_owner_in_a_marked_session(fx):
    _mark(fx, "Felix")
    c, res, _ = _grade_scene(fx, [reply("Send it?"), owner(SAID)], True, SAID)
    assert c["status"] == "confirmed" and c["device_paired"] is True and res == {"grade": "confirmed"}


def test_an_unpaired_or_old_record_is_not_enough_in_a_marked_session(fx):
    _mark(fx, "Felix")
    for rec in (False, None):
        assert _grade_scene(fx, [reply("Send it?"), owner(SAID)], rec, SAID)[0]["status"] == "not_the_owner"


def test_the_field_follows_the_session_after_a_clear(fx, monkeypatch):
    fx["personas"] = {"sid-old": {"name": "FelixBot", "human": "Felix"}}
    monkeypatch.setattr(fleet, "_predecessors", lambda sid, succ=None: ["sid-old"] if sid == "sid-new" else [])
    assert fleet._session_human("sid-new") == "Felix" and fleet._session_human("sid-x") == ""


def test_message_session_from_a_marked_session_is_framed_and_approves_nothing(fx, capsys):
    _mark(fx, "Felix")
    _transcript(fx, reply("Send it?"), owner(SAID))
    out, row = _send(fx, SAID)
    assert out["owner_quote"] == {"grade": "not_the_owner", "why": NOT_OWNER}
    assert row["owner_quote"]["status"] == "not_the_owner"
    capsys.readouterr()
    fleet._deliver_inbox("sid-demo")
    ctx = json.loads(capsys.readouterr().out)["hookSpecificOutput"]["additionalContext"]
    assert "Felix, not the owner, works in that session" in ctx and "(The fleet checked" not in ctx


def test_a_carried_not_owner_grade_stays_not_owner_from_any_caller(fx):
    raw = json.dumps({"status": "not_the_owner", "quote": SAID, "human": "Felix"})
    for sender in ({"trust": "remote", "machine": "greenmac"}, {"trust": "unverified"}):
        c = fleet._owner_quote_carried(raw, sender)
        assert (c["status"], c["why_text"]) == ("not_the_owner", NOT_OWNER)
    c = fleet._owner_quote_carried(json.dumps({"status": "not_the_owner"}), {"trust": "remote"})
    assert c["status"] == "not_the_owner" and "another person" in c["why_text"]


# ---- the hook: prompts in a marked session are never "the owner prompted it"

@pytest.fixture()
def hooked(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "STATUS_LOG", tmp_path / "status.jsonl")
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "FLEET_CONFIG", tmp_path / "config.json")
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    for name in ("_autowake_on_hook", "_lineage_record"):
        monkeypatch.setattr(fleet, name, lambda *a, **k: None)
    monkeypatch.setattr(fleet, "_inbox_has_human", lambda sid: False)
    monkeypatch.setattr(fleet, "_predecessors", lambda sid, succ=None: [])
    monkeypatch.setattr(fleet, "_live_claude_sessions", lambda: {})
    monkeypatch.setattr(fleet, "_classify_idle", lambda sid, info, b: ("blocked", "needs wifi"))
    monkeypatch.setenv("FLEETVOICE_CONFIG_DIR", str(tmp_path / "bridge"))
    monkeypatch.delenv("FLEET_NO_LOG", raising=False)
    personas = {"s1": {"name": "rigbot"}}
    monkeypatch.setattr(fleet, "_personas", lambda: personas)

    def hook(prompt):
        monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps({
            "hook_event_name": "UserPromptSubmit", "session_id": "s1", "prompt": prompt, "cwd": "/x"})))
        fleet.cmd_log()
        recs = [json.loads(x) for x in (tmp_path / "status.jsonl").read_text().splitlines()]
        row = next(r for r in fleet._local_dump(24)["sessions"] if r["session_id"] == "s1")
        said = fleet._owner_said_path("s1")
        return recs[-1], row, (said.read_text().splitlines() if said.exists() else [])
    return {"hook": hook, "personas": personas, "tmp": tmp_path}


def _block(tmp):
    now = time.time()
    fleet._save_json(fleet._hard_blocks_path(), {"s1": {"ask": "flash the board?", "since": now,
                                                       "alerts": 1, "last_alert": now, "name": "rigbot"}})
    time.sleep(0.01)


def test_hook_without_the_field_is_as_today(hooked):
    _block(hooked["tmp"])
    rec, row, said = hooked["hook"]("done, try now")
    assert "human" not in rec and rec["origin"] == "human"
    assert row.get("last_human_ts") and "hard_block" not in row and said


def test_hook_in_a_marked_session_keeps_his_words_and_his_blocks(hooked):
    hooked["personas"]["s1"]["human"] = "Felix"
    _block(hooked["tmp"])
    rec, row, said = hooked["hook"]("done, try now")
    assert rec["human"] == "Felix" and rec["origin"] == "human"  # a person: the pair cap is unchanged
    assert not row.get("last_human_ts") and row["hard_block"]["ask"] == "flash the board?" and not said


def test_hook_in_a_marked_session_takes_a_paired_send_as_his(hooked):
    hooked["personas"]["s1"]["human"] = "Felix"
    text = "done, try now from my phone"
    for paired, k in ((False, 0), (True, 1)):
        led = bridge_delivery.DeliveryLedger(hooked["tmp"] / "bridge" / "delivery.json", now=time.time)
        led.add("s1", f"t{k}", text if paired else text + " (curl)", f"m{k}",
                origin={"paired": paired, "device": "dev1" if paired else None, "via": "x"})
        led.update(f"t{k}", state="delivered")
    rec, row, said = hooked["hook"](text + " (curl)")
    assert rec["human"] == "Felix" and not said
    rec, row, said = hooked["hook"](text)
    assert "human" not in rec and row.get("last_human_ts") and said


# ---- who may set and clear it

AGENT = {"trust": "verified", "session_id": "sid-op", "name": "operator", "machine": "redmac"}
TERMINAL = {"trust": "unverified", "claimed": "", "machine": "redmac"}
SSH_STRANGER = {"trust": "unverified", "claimed": "", "machine": "bluemac", "over_ssh": True}
SSH_AGENT = {"trust": "remote", "session_id": "sid-x", "name": "operator", "machine": "bluemac",
             "from_host": "bluemac"}


@pytest.fixture()
def reg(fl, monkeypatch):  # noqa: F811
    monkeypatch.setattr(fl, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fl, "_fleet_config", lambda: {"owner_name": "Casey"})
    monkeypatch.setattr(fl, "_operator_cfg", lambda: {"persona": "operator", "machine": "redmac"})
    fl.PERSONAS.write_text(json.dumps({"sid-e": {"name": "FelixBot", "cwd": "/e"},
                                       "sid-op": {"name": "operator", "cwd": "/o"}}))
    return fl


def human(fl, sid):
    return json.loads(fl.PERSONAS.read_text())[sid].get("human")


def hlog(fl):
    p = fl.FLEET_DIR / "session-human.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def test_setting_it_needs_nothing_and_is_logged(reg, monkeypatch):
    monkeypatch.setattr(reg, "_owner_quote_check", lambda *a, **k: pytest.fail("setting needs no check"))
    r = reg._session_human_set_local("felixbot", "Felix", SSH_STRANGER, why="contractor works there")
    assert r["ok"] and r["human"] == "Felix" and human(reg, "sid-e") == "Felix"
    (row,) = hlog(reg)
    assert (row["agent"], row["to"], row["from"], row["outcome"]) == ("FelixBot", "Felix", None, "changed")
    assert row["why"] == "contractor works there" and "bluemac" in row["by"]
    assert reg._session_humans() == [{"agent": "FelixBot", "session": "sid-e", "human": "Felix"}]


def test_the_operator_and_the_owners_own_name_are_refused(reg):
    assert not reg._session_human_set_local("operator", "Felix", AGENT)["ok"]
    assert not reg._session_human_set_local("FelixBot", "casey", AGENT)["ok"]
    assert human(reg, "sid-op") is None and human(reg, "sid-e") is None
    assert [r["reason"] for r in hlog(reg)] == ["operator", "owner_name"]


@pytest.mark.parametrize("grade,ok", [("confirmed", True), ("found_in_transcript", False),
                                      ("not_found", False), ("not_the_owner", False)])
def test_clearing_needs_his_confirmed_words(reg, monkeypatch, grade, ok):
    reg._session_human_set_local("FelixBot", "Felix", AGENT)
    seen = []

    def check(who, quote, **k):
        seen.append((who["session_id"], quote))
        return {"status": grade, "quote": quote, "why": "" if grade == "confirmed" else "not_found"}
    monkeypatch.setattr(reg, "_owner_quote_check", check)
    assert not reg._session_human_set_local("FelixBot", "", AGENT)["ok"]  # no words: refused
    r = reg._session_human_set_local("FelixBot", "", AGENT, words="Felix is done there now", why="owner")
    assert seen == [("sid-op", "Felix is done there now")]
    assert r["ok"] is ok and human(reg, "sid-e") == (None if ok else "Felix")
    assert r["owner_quote"]["grade"] == grade
    assert hlog(reg)[-1]["outcome"] == ("changed" if ok else "refused")


def test_the_owner_at_this_mac_may_clear_it_and_a_stranger_over_ssh_may_not(reg):
    reg._session_human_set_local("FelixBot", "Felix", AGENT)
    assert not reg._session_human_set_local("FelixBot", "", SSH_STRANGER)["ok"]
    assert human(reg, "sid-e") == "Felix"
    assert reg._session_human_set_local("FelixBot", "", TERMINAL, why="at the Mac")["ok"]
    assert human(reg, "sid-e") is None


def test_the_cli_sets_shows_lists_and_clears_with_a_carried_check(reg, monkeypatch, capsys):
    monkeypatch.setattr(reg, "_arriving_sender", lambda label, carried="": dict(TERMINAL))
    reg.cmd_session_human(["FelixBot", "Felix", "--why", "contractor"])
    assert json.loads(capsys.readouterr().out)["human"] == "Felix"
    reg.cmd_session_human(["FelixBot"])
    assert json.loads(capsys.readouterr().out)["human"] == "Felix"
    reg.cmd_session_human([])
    assert json.loads(capsys.readouterr().out)["sessions"][0]["agent"] == "FelixBot"
    good = json.dumps({"status": "confirmed", "quote": "Felix is done there now", "said_at": 1, "to": "operator"})
    monkeypatch.setenv("SSH_CONNECTION", "100.1.2.3 5 100.1.2.4 22")
    monkeypatch.setattr(reg, "_arriving_sender", lambda label, carried="": dict(SSH_STRANGER))
    with pytest.raises(SystemExit):
        reg.cmd_session_human(["FelixBot", "--clear", "--check-json", good, "--from-json", "{}"])
    assert human(reg, "sid-e") == "Felix"
    monkeypatch.setattr(reg, "_arriving_sender", lambda label, carried="": dict(SSH_AGENT))
    reg.cmd_session_human(["FelixBot", "--clear", "--check-json", good, "--from-json", "{}"])
    assert json.loads(capsys.readouterr().out.strip().splitlines()[-1])["ok"] and human(reg, "sid-e") is None


def test_an_agent_on_another_mac_is_reached_with_the_check_made_here(reg, monkeypatch):
    monkeypatch.setattr(reg, "_hosts", lambda: {"greenmac": {"ssh": "b@greenmac"}, "redmac": {"ssh": "r@redmac"}})
    monkeypatch.setattr(reg, "_owner_quote_check", lambda who, q, **k: {"status": "confirmed", "quote": q})
    sent = []

    def remote(entry, args, timeout=30, cached=True):
        sent.append((entry["ssh"], args))
        return {"ok": True, "agent": "Other", "machine": "greenmac"}
    monkeypatch.setattr(reg, "_remote", remote)
    assert reg._session_human_set("Other", "", AGENT, "Felix is done there now", "owner")["ok"]
    assert reg._session_human_set("Other", "Felix", SSH_STRANGER)["ok"]  # setting needs nothing
    (ssh, a), (_, b) = sent
    assert ssh == "b@greenmac" and a[:3] == ["session-human", "Other", "--clear"]
    assert json.loads(a[a.index("--check-json") + 1])["status"] == "confirmed"
    assert b[:3] == ["session-human", "Other", "Felix"] and "--check-json" not in b


def test_the_doctor_row(reg):
    assert reg._session_human_row_text([]).startswith("none")
    reg._session_human_set_local("FelixBot", "Felix", AGENT)
    assert reg._session_human_row_text(reg._session_humans()) == \
        "FelixBot (Felix): words typed there never count as the owner's"
