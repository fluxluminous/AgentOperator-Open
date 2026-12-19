"""Mac system dialogs as cards (app/macdialogs.py, F-091), stage 2 (Dec 9): looks only, an
agent's description, and the owner's tap pressing exactly that button; and their phone alert
(phonealerts.AlertFeed.add). No Mac, no fleet-helper, no fleet.py: reports are posted by hand
and the press runner is faked."""

import asyncio

import json
import re
import time
from datetime import datetime

from app import macdialogs as mdb
from app import phonealerts as pa
from app.macdialogs import MacDialogBook

from test_sessions import client  # noqa: F401  (fixture)

CARD = {"badge": "redmac · Privacy", "title": '"python3.13" wants your Downloads folder',
        "sections": [{"label": "What this is", "text": "A program on redmac asks to open files in your Downloads folder."}],
        "at_mac": "Answer it at redmac. The phone cannot answer it yet.",
        "say": "A dialog is waiting on redmac.", "words_label": "The Mac's own words", "buttons_label": "Its buttons"}


def item(fp="a" * 16, kind="files_folders", **over):
    d = {"fp": fp, "owner": "UserNotificationCenter", "kind": kind, "app": "python3.13", "card": CARD,
         "words": ["“python3.13” would like to access files in your Downloads folder."],
         "buttons": ["Don’t Allow", "Allow"], "password_field": False, "readable": True}
    d.update(over)
    return d


def drain(q):
    out = []
    while not q.empty():
        out.append(q.get_nowait())
    return out


def book(on=True, clock=None, press=True, presser=None, journal=None):
    evs, alerts = [], []
    b = MacDialogBook(broadcast=evs.append, alert=alerts.append, enabled=lambda: on,
                      clock=clock or time.time, press_enabled=lambda: press, presser=presser, journal=journal)
    return b, evs, alerts


def look(b, machine, dialogs, cause=None):
    return b.report(machine, dialogs, True, "look", cause or {})


def test_setting_off_keeps_and_shows_nothing_and_both_are_on_by_default():
    b, evs, alerts = book(on=False)
    assert look(b, "redmac", [item()]) == {"enabled": False, "have": 0, "new": []}
    assert b.pending() == [] and evs == [] and alerts == []
    assert mdb.SETTING == "macDialogCards" and mdb.PRESS_SETTING == "macDialogPress"
    from app.settings import SCHEMA
    assert SCHEMA["macDialogCards"]["default"] is True and SCHEMA["macDialogCards"]["scope"] == "global"
    assert SCHEMA["macDialogPress"]["default"] is True and SCHEMA["macDialogPress"]["scope"] == "global"


def test_a_stage_1_watcher_on_old_code_is_kept_idle():
    """Its reports carry no mode: answered off, so it never starts its 5 s scan."""
    b, evs, _ = book()
    assert b.report("redmac", [item()]) == {"enabled": False, "have": 0}
    assert b.report("redmac", [], scanned=False) == {"enabled": False, "have": 0}
    assert evs == [] and b.records == {}


def test_appear_then_go_answered_at_the_mac():
    b, evs, alerts = book()
    out = look(b, "redmac", [item()])
    assert out["enabled"] is True and out["have"] == 1 and out["new"] == [evs[0]["id"]]
    (ev,) = evs
    assert ev["type"] == "mac_dialog" and ev["machine"] == "redmac" and ev["card"]["title"] == CARD["title"]
    assert re.fullmatch(r"[0-9a-f]{20}", ev["id"])
    (a,) = alerts
    assert a["approval"] == ev["id"] and a["priority"] == 2 and a["message"] == CARD["title"]
    assert look(b, "redmac", [item()])["new"] == []  # same dialog again: nothing new
    assert len(evs) == 1 and len(alerts) == 1
    look(b, "redmac", [])
    assert evs[-1] == {"type": "mac_dialog_resolved", "id": ev["id"], "machine": "redmac", "why": "gone"}
    assert b.pending() == []


def test_macs_are_kept_apart_and_a_card_nobody_looks_at_again_goes_after_hours():
    clock = [1000.0]
    b, evs, _ = book(clock=lambda: clock[0])
    look(b, "redmac", [item("1" * 16)])
    look(b, "bluemac", [item("1" * 16)])
    assert len({e["id"] for e in evs}) == 2  # same fingerprint, different Macs
    look(b, "bluemac", [])
    assert [r["machine"] for r in b.pending()] == ["redmac"]
    clock[0] += 3 * 60 * 60  # no watcher heartbeat any more: hours without a look keep it
    assert [r["machine"] for r in b.pending()] == ["redmac"]
    clock[0] += mdb.MAX_AGE_S
    assert b.pending() == [] and evs[-1]["why"] == "stale"


def test_an_unscanned_report_keeps_cards_and_turning_off_clears_them():
    on = [True]
    b = MacDialogBook(enabled=lambda: on[0])
    look(b, "redmac", [item()])
    assert b.report("redmac", [], False, "look") == {"enabled": True, "have": 1, "new": []}
    on[0] = False
    assert look(b, "redmac", [item()]) == {"enabled": False, "have": 0, "new": []}
    assert b.records == {}


def test_words_are_capped_and_the_only_routes(client):  # noqa: F811
    c, m = client
    routes = {(r.path, tuple(sorted(r.methods or []))) for r in mdb.router.routes}
    assert routes == {("/api/macdialogs/report", ("POST",)), ("/api/macdialogs", ("GET",)),
                      ("/api/macdialogs/{rid}/describe", ("POST",)), ("/api/macdialogs/{rid}/press", ("POST",))}
    b = MacDialogBook(enabled=lambda: True)
    look(b, "m", [item(words=["x" * 5000] * 40, card=dict(CARD, title="t" * 999))])
    (r,) = b.pending()
    assert len(r["words"]) == 12 and all(len(w) <= 600 for w in r["words"]) and len(r["card"]["title"]) <= 300


def at(hour, minute=0, second=0):
    """A fixed local time on a fixed day. The alert's quiet hours (11 PM to 8 AM) follow the
    local hour of its time, so a test on the wall clock failed every night (2026-12-08)."""
    return datetime(2026, 6, 15, hour, minute, second).timestamp()


def pin_clock(c, monkeypatch, tmp_path, now):
    """The app's dialog book and alert feed on the clock `now[0]`, the feed on an empty log."""
    monkeypatch.setattr(c.app.state.macdialogs, "clock", lambda: now[0])
    monkeypatch.setattr(c.app.state.phone_alerts, "clock", lambda: now[0])
    monkeypatch.setattr(c.app.state.phone_alerts, "path", tmp_path / "alerts.jsonl")


def test_over_http_follows_the_setting(client, monkeypatch, tmp_path):  # noqa: F811
    c, m = client
    pin_clock(c, monkeypatch, tmp_path, [at(12)])  # midday: outside quiet hours at any real hour
    q = m.subscribe("s")
    body = {"machine": "redmac", "scanned": True, "mode": "look", "dialogs": [item()]}
    r = c.put("/api/settings", json={"scope": "global", "values": {"macDialogCards": False}, "by": "test"})
    assert r.status_code == 200
    assert c.post("/api/macdialogs/report", json=body).json() == {"enabled": False, "have": 0, "new": []}
    assert c.get("/api/macdialogs").json() == {"dialogs": []}
    assert [e for e in drain(q) if e["type"].startswith("mac_dialog")] == []
    r = c.put("/api/settings", json={"scope": "global", "values": {"macDialogCards": True}, "by": "test"})
    assert r.status_code == 200
    got = c.post("/api/macdialogs/report", json=body).json()
    assert got["enabled"] is True and got["have"] == 1 and len(got["new"]) == 1
    (d,) = c.get("/api/macdialogs").json()["dialogs"]
    assert d["kind"] == "files_folders" and d["card"]["at_mac"].startswith("Answer it at redmac")
    evs = [e for e in drain(q) if e["type"] in ("mac_dialog", "phone_alert")]
    assert [e["type"] for e in evs] == ["mac_dialog", "phone_alert"]
    assert evs[1]["approval"] == d["id"]
    alerts = c.get("/api/alerts").json()["alerts"]
    assert [a["approval"] for a in alerts if a.get("approval")] == [d["id"]]
    c.post("/api/macdialogs/report", json=dict(body, dialogs=[]))
    assert [e["type"] for e in drain(q) if e["type"].startswith("mac_dialog")] == ["mac_dialog_resolved"]
    assert c.get("/api/macdialogs").json() == {"dialogs": []}


def test_over_http_in_quiet_hours_the_alert_waits_for_8_am(client, monkeypatch, tmp_path):  # noqa: F811
    c, m = client
    now = [at(2)]  # 2 AM: inside quiet hours at any real hour
    pin_clock(c, monkeypatch, tmp_path, now)
    feed = c.app.state.phone_alerts
    q = m.subscribe("s")
    assert c.put("/api/settings", json={"scope": "global", "values": {"macDialogCards": True},
                                        "by": "test"}).status_code == 200
    body = {"machine": "redmac", "scanned": True, "mode": "look", "dialogs": [item("b" * 16)]}
    assert c.post("/api/macdialogs/report", json=body).json()["have"] == 1
    (d,) = c.get("/api/macdialogs").json()["dialogs"]  # the card shows at once
    assert [e["type"] for e in drain(q) if e["type"] in ("mac_dialog", "phone_alert")] == ["mac_dialog"]
    assert c.get("/api/alerts").json()["alerts"] == []  # the pop-up is held
    (held,) = feed.held.values()
    assert held["approval"] == d["id"] and held["held"] and held["raised"] == at(2)
    assert at(8) <= held["ts"] < at(8, 0, 1)
    now[0] = at(8, 0, 5)  # 8 AM: it pops up
    (a,) = feed.poll()
    assert a["approval"] == d["id"] and feed.held == {}
    assert [e["approval"] for e in drain(q) if e["type"] == "phone_alert"] == [d["id"]]
    assert [x["approval"] for x in c.get("/api/alerts").json()["alerts"]] == [d["id"]]
    c.post("/api/macdialogs/report", json=dict(body, dialogs=[]))


def test_report_is_validated(client):  # noqa: F811
    c, _ = client
    assert c.post("/api/macdialogs/report", json={"machine": "", "dialogs": []}).status_code == 422
    assert c.post("/api/macdialogs/report", json={"machine": "m", "dialogs": [{}] * 41}).status_code == 422


def test_alert_feed_add_live_and_quiet_hours(tmp_path):
    now = [1_800_000_000.0]
    sent = []
    feed = pa.AlertFeed(path=tmp_path / "none.jsonl", broadcast=sent.append, clock=lambda: now[0])
    a = feed.add({"ts": now[0], "priority": 2, "id": "macdialog-x", "message": "m", "from": "redmac",
                  "approval": "ab" * 10, "quiet": False})
    assert a and sent[-1]["type"] == "phone_alert" and sent[-1]["approval"] == "ab" * 10
    assert feed.add({"ts": now[0], "priority": 2, "id": "macdialog-x", "message": "m", "quiet": False}) is None
    assert [x["id"] for x in feed.recent(0)] == ["macdialog-x"]
    held = feed.add({"ts": now[0], "priority": 2, "id": "macdialog-y", "message": "m", "quiet": True})
    assert held["held"] and len(sent) == 1
    assert [x["id"] for x in feed.recent(0)] == ["macdialog-x"]  # not before 8 AM
    assert json.dumps(feed.recent(0))


# ---- stage 2: cause, description, press ------------------------------------------------------

CAUSE = {"session_id": "54feedb7-aaaa-bbbb-cccc-111122223333", "agent": "Sketch2CNC", "machine": "goldmac",
         "tool": "publish_file", "summary": "publish_file: diagram.png, Board diagram", "since": 1.0}
ICLOUD = dict(CARD, seen_while="Seen while {agent} was waiting on {summary}.",
              press_hint="Tap its answer below, or answer it at goldmac.")


def test_the_stalled_call_is_on_the_card_and_a_cause_learned_later_updates_it():
    b, evs, _ = book()
    look(b, "goldmac", [item(card=ICLOUD, pressable=True)])
    (r,) = b.pending()
    assert r["seen_while"] == "" and r["cause"]["tool"] == ""
    look(b, "goldmac", [item(card=ICLOUD, pressable=True)], CAUSE)
    (r,) = b.pending()
    assert r["seen_while"] == "Seen while Sketch2CNC was waiting on publish_file: diagram.png, Board diagram."
    assert evs[-1]["type"] == "mac_dialog_update" and evs[-1]["seen_while"] == r["seen_while"]
    assert r["pressable"] is True and r["description"] is None


def test_a_description_fills_in_later_and_is_logged(tmp_path):
    j = tmp_path / "macdialogs.jsonl"
    b, evs, _ = book(journal=j)
    look(b, "goldmac", [item(card=ICLOUD)], CAUSE)
    rid = evs[0]["id"]
    assert evs[0]["description"] is None  # the card shows at once, without it
    assert b.describe("f" * 20, "x", "", "a")["ok"] is False
    assert b.describe(rid, "", "", "a")["ok"] is False
    out = b.describe(rid, "tmux asks to open files in iCloud Drive. Allow lets it; Don't Allow stops the publish.",
                     "Sketch2CNC is publishing a diagram to Agent Outputs, which is in iCloud Drive here.", "Sketch2CNC")
    assert out == {"ok": True, "id": rid}
    ev = evs[-1]
    assert ev["type"] == "mac_dialog_update" and ev["description"]["by"] == "Sketch2CNC"
    assert ev["description"]["why"].startswith("Sketch2CNC is publishing")
    rows = [json.loads(x) for x in j.read_text().splitlines()]
    assert [x["event"] for x in rows] == ["seen", "described"]
    assert rows[1]["meaning"].startswith("tmux asks") and "words" not in rows[0]
    assert "would like to access" not in j.read_text()  # never the dialog's own words


def test_press_runs_only_for_a_known_button_and_resolves_when_pressed(tmp_path):
    calls = []

    async def presser(machine, fp, button, by):
        calls.append((machine, fp, button, by))
        return {"ok": True, "state": "pressed"}
    j = tmp_path / "macdialogs.jsonl"
    b, evs, _ = book(presser=presser, journal=j)
    look(b, "goldmac", [item(card=ICLOUD, pressable=True)], CAUSE)
    rid = evs[0]["id"]
    dev = {"id": "dev1", "name": "iPhone"}
    out = asyncio.run(b.press(rid, "Allow ", dev))
    assert out["state"] == "changed" and calls == []  # never a label the dialog does not have
    out = asyncio.run(b.press(rid, "Allow", dev))
    assert out == {"ok": True, "state": "pressed"}
    # the session whose work raised it goes along, so the fleet tells it what his tap did
    assert calls == [("goldmac", "a" * 16, "Allow", {"device": "iPhone", "id": "dev1",
                                                     "session": CAUSE["session_id"]})]
    assert evs[-1] == {"type": "mac_dialog_resolved", "id": rid, "machine": "goldmac", "why": "pressed"}
    assert b.pending() == []
    press_row = [json.loads(x) for x in j.read_text().splitlines()][-2]
    assert press_row["event"] == "press" and press_row["button"] == "Allow" and press_row["device"]["name"] == "iPhone"
    assert asyncio.run(b.press(rid, "Allow", dev))["state"] == "gone"


def test_a_press_that_did_not_take_leaves_the_card_show_only_with_the_reason():
    async def presser(machine, fp, button, by):
        return {"ok": False, "state": "not_taken", "say": "The Mac did not take the press. Answer this one at the Mac."}
    b, evs, _ = book(presser=presser)
    look(b, "goldmac", [item(card=ICLOUD, pressable=True)], CAUSE)
    rid = evs[0]["id"]
    out = asyncio.run(b.press(rid, "Allow", {"id": "d"}))
    assert out["ok"] is False and out["state"] == "not_taken" and out["say"].endswith("at the Mac.")
    ev = evs[-1]
    assert ev["type"] == "mac_dialog_update" and ev["pressable"] is False and ev["press_failed"] == out["say"]
    assert asyncio.run(b.press(rid, "Allow", {"id": "d"}))["state"] == "show_only"


def test_never_pressable_password_unread_or_with_press_off():
    calls = []

    async def presser(*a):
        calls.append(a)
        return {"ok": True, "state": "pressed"}
    b, evs, _ = book(presser=presser)
    look(b, "redmac", [item("1" * 16, pressable=True, password_field=True), item("2" * 16, pressable=False)])
    for r in b.pending():
        assert r["pressable"] is False
        assert asyncio.run(b.press(r["id"], "Allow", {"id": "d"}))["state"] == "show_only"
    b2, evs2, _ = book(press=False, presser=presser)
    look(b2, "redmac", [item(pressable=True)])
    (r,) = b2.pending()
    assert r["pressable"] is False and asyncio.run(b2.press(r["id"], "Allow", {"id": "d"}))["state"] == "off"
    assert calls == []


def test_press_over_http_needs_a_paired_device(client, monkeypatch):  # noqa: F811
    c, m = client
    calls = []

    async def fake_run(machine, fp, button, by):
        calls.append(button)
        return {"ok": True, "state": "pressed"}
    monkeypatch.setattr(mdb, "run_press", fake_run)
    assert c.put("/api/settings", json={"scope": "global", "values": {"macDialogCards": True}, "by": "test"}).status_code == 200
    body = {"machine": "redmac", "scanned": True, "mode": "look", "dialogs": [item("c" * 16, pressable=True)],
            "cause": CAUSE}
    (rid,) = c.post("/api/macdialogs/report", json=body).json()["new"]
    r = c.post(f"/api/macdialogs/{rid}/press", json={"button": "Allow"})
    assert r.status_code == 401 and calls == []
    monkeypatch.setattr(c.app.state.devices, "verify", lambda tok: {"id": "dev1", "name": "Phone"})
    r = c.post(f"/api/macdialogs/{rid}/press", json={"button": "Allow"}, headers={"Authorization": "Device x"})
    assert r.status_code == 200 and r.json()["state"] == "pressed" and calls == ["Allow"]
    assert c.get("/api/macdialogs").json() == {"dialogs": []}
    d = c.post(f"/api/macdialogs/{rid}/describe", json={"meaning": "m", "why": "", "by": "x"})
    assert d.status_code == 404  # gone: nothing to describe


def test_run_press_passes_the_waiting_session_to_the_fleet(monkeypatch):
    seen = {}

    class P:
        async def communicate(self):
            return b'{"ok": true, "state": "pressed"}', b""

    async def fake_exec(*args, **kw):
        seen["args"] = args
        return P()

    async def fake_comm(p, timeout):
        return await p.communicate()
    import app.procs as procs
    monkeypatch.setattr(asyncio, "create_subprocess_exec", fake_exec)
    monkeypatch.setattr(procs, "communicate", fake_comm)
    out = asyncio.run(mdb.run_press("goldmac", "a" * 16, "Allow", {"device": "iPhone", "id": "d", "session": "54feedb7-x"}))
    assert out == {"ok": True, "state": "pressed"}
    args = list(seen["args"])
    assert args[-2:] == ["--for-session", "54feedb7-x"]
    assert json.loads(args[args.index("--by-json") + 1]) == {"device": "iPhone", "id": "d"}
