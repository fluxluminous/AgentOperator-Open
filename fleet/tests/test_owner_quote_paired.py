"""L-203 step 2 (Dec 12, 2026), log-only: the voice bridge's record of each send says whether a
paired device sent it (voice/bridge/app/sendorigin.py). The fleet's grading reads it but, with
fleet/config.json owner_quote_needs_paired_device off (the default), grades exactly as before, paired
or not. On, a record no paired device made no longer confirms. `fleet.py unpaired-sends` lists the
unpaired ones. Fixtures are made up, never real messages."""
import json

import fleet
import pytest

from test_owner_quote import NOW, _check, _transcript, bridge_delivery, owner, reply
from test_owner_quote import fx as _fx  # noqa: F401


@pytest.fixture()
def fx(_fx, monkeypatch):
    _fx["cfg"] = _fx["d"] / "config.json"  # this test's own fleet/config.json
    monkeypatch.setattr(fleet, "FLEET_CONFIG", _fx["cfg"])
    return _fx

SAID = "Yes, send Sam the text exactly as written."


def _sent(fx, paired, text=SAID, ago=60, k=0):
    led = bridge_delivery.DeliveryLedger(fx["d"].parent / "bridge" / "delivery.json", now=lambda: NOW - ago - 2)
    origin = None if paired is None else {"paired": paired, "device": "dev1" if paired else None,
                                          "via": "paired device iPhone" if paired else "curl"}
    led.add("sid-dev", f"t{k}", text, f"m{k}", origin=origin)
    led.now = lambda: NOW - ago
    led.update(f"t{k}", state="delivered")


def _switch(fx, on):
    fx["cfg"].write_text(json.dumps({"owner_quote_needs_paired_device": on}))


def _grade(fx):
    _transcript(fx, reply("Shall I send Sam 'see you at 6'?"), owner(SAID))
    return _check(fx, SAID)


def test_the_switch_is_off_by_default(fx):
    assert not fx["cfg"].exists() and fleet._owner_quote_needs_paired() is False


def test_switch_off_grades_are_exactly_as_today_paired_or_not(fx):
    graded = {}
    for paired in (True, False, None):
        (fx["d"].parent / "bridge" / "delivery.json").unlink(missing_ok=True)
        _sent(fx, paired)
        c = _grade(fx)
        graded[paired] = (c["status"], c["why_text"])
    assert set(graded.values()) == {("confirmed", "")}
    for v in ("x", 1, "true", None):  # only a literal true turns it on
        _switch(fx, v)
        assert fleet._owner_quote_needs_paired() is False
        assert _grade(fx)["status"] == "confirmed"


def test_a_confirmed_quote_carries_whether_a_paired_device_sent_it(fx):
    _sent(fx, True)
    assert _grade(fx)["device_paired"] is True
    (fx["d"].parent / "bridge" / "delivery.json").unlink()
    _sent(fx, False)
    assert _grade(fx)["device_paired"] is False
    assert "device_paired" not in fleet._owner_quote_result(_grade(fx))  # the sender sees only the grade


def test_switch_on_an_unpaired_record_no_longer_confirms(fx):
    _switch(fx, True)
    _sent(fx, False)
    c = _grade(fx)
    assert c["status"] == "found_in_transcript" and c["why_text"] == fleet.OWNER_QUOTE_PAIRED_WHY
    (fx["d"].parent / "bridge" / "delivery.json").unlink()
    _sent(fx, None)  # a record from before the field existed counts as unpaired
    assert _grade(fx)["status"] == "found_in_transcript"
    (fx["d"].parent / "bridge" / "delivery.json").unlink()
    _sent(fx, True)
    assert _grade(fx)["status"] == "confirmed"


def test_bridge_sent_keeps_its_shape(fx):
    _sent(fx, False)
    _sent(fx, True, text="other words here", k=1)
    assert len(fleet._bridge_sent("sid-dev")) == 2 and all(len(t) == 3 for t in fleet._bridge_sent("sid-dev"))
    assert len(fleet._bridge_sent("sid-dev", paired_only=True)) == 1


def test_unpaired_sends_lists_them_without_words(fx, capsys):
    p = fx["d"].parent / "bridge" / "send_origins.jsonl"
    p.parent.mkdir(parents=True, exist_ok=True)
    rows = [{"ts": NOW - 60, "key": "a", "sid": "sid-dev", "paired": True, "via": "paired device iPhone",
             "route": "/api/sessions/sid-dev/send"},
            {"ts": NOW - 50, "key": "b", "sid": "sid-dev", "paired": False, "via": "phone Push to Talk (native)",
             "route": "/api/sessions/sid-dev/send", "peer": "127.0.0.1"},
            {"ts": NOW - 40, "key": "c", "sid": "sid-x", "paired": False, "via": "phone Push to Talk (native)",
             "route": "/api/sessions/sid-x/send"},
            {"ts": NOW - 9 * 86400, "key": "old", "paired": False, "via": "curl", "route": "/api/feedback"}]
    p.write_text("".join(json.dumps(r) + "\n" for r in rows) + "not json\n")
    r = fleet._unpaired_sends(3, now=NOW)
    assert (r["paired"], r["unpaired"]) == (1, 2)
    assert r["by"] == [{"via": "phone Push to Talk (native)", "route": "/api/sessions/{sid}/send", "n": 2, "last": NOW - 40}]
    assert [x["key"] for x in r["items"]] == ["c", "b"]
    assert fleet._unpaired_sends(10, now=NOW)["unpaired"] == 3
    fleet.cmd_unpaired_sends(["3"])
    out = capsys.readouterr().out
    assert "1 sends from a paired device, 2 from none (requiring a paired device is off)" in out


def test_unpaired_sends_without_a_bridge_is_empty(fx):
    assert fleet._unpaired_sends(3)["unpaired"] == 0
