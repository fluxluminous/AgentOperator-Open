"""The errands context, fleet side (L-254, Dec 12, 2026).

Casey, Dec 10: [the owner's words, omitted]
[the owner's words, omitted]
[the owner's words, omitted]

- `Context: errands` is a fifth context (also "errand", and the older "errand: <place>"), with an optional
  `- Where:` line, both read and passed through the feed; ask_owner takes context errands.
- The audit never counts an errands loop in his number unless errands is where he is.
- The round's prepare message takes the bridge's "errands" place.
- errands-note: the to-do agent (fleet/config.json todo_agent, never a built-in name) hears every start
  and end with where he is and the time; an agent that did it itself is not told again.
Neutral names only (owner Sam; the to-do agent OKRbot).
Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_errands_1212.py -q
"""
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import errandstools as E  # noqa: E402
import liveround  # noqa: E402
import loopfeed as F  # noqa: E402
import loops  # noqa: E402

NOW = time.mktime((2026, 12, 12, 14, 0, 0, 0, 0, -1))

FILE = """# Open loops: OKRbot

## Open

### L-1 Drop the car off
- Waits on: Sam
- Since: 2026-12-10
- Closes when: the car is at the garage
- Context: errands
- Where: garage
- Status: open

### L-2 Pick up the solder
- Waits on: Sam
- Since: 2026-12-10
- Closes when: he has it
- Context: errand: hardware store
- Status: open

### L-3 Mail the parcel
- Waits on: Sam
- Since: 2026-12-10
- Closes when: it is mailed
- Context: Errands
- Status: open
- Notes:
  - Where: not a field inside notes
"""


def test_errands_context_and_where_parse():
    by = {lp["id"]: lp for lp in loops.parse(FILE, owner="Sam")["loops"]}
    assert by["L-1"]["context"] == "errands" and by["L-1"]["where"] == "garage"
    assert by["L-2"]["context"] == "errands" and by["L-2"]["where"] == "hardware store"
    assert by["L-3"]["context"] == "errands" and by["L-3"]["where"] == ""
    assert not by["L-1"]["problems"] if "problems" in by["L-1"] else True
    assert loops.gtd_fields(by["L-1"])["where"] == "garage"
    assert loops.context_value("errand")[0] == "errands" and "errands" in loops.contexts_say()


def test_ask_owner_takes_context_errands():
    import asks
    assert not [m for m in asks.clarify_missing(context="errands", shape="quick", did="checked", proposes="go")
                if m[0] == "context"]


def test_where_is_carried_onto_the_feed_rows():
    r = {"ref": "OKRbot/L-1", "machine": "mac1", "title": "Drop the car off", "waits_on": "Sam", "since": "2026-12-10",
         "closes_when": "x", "question": "Drop the car today?", "context": "errands", "where": "garage",
         "fresh": {"touched": "2026-12-11", "confirmed": "", "parked": False, "parked_on": "", "covered_by": None}}
    res = F.classify([r], [], [], {}, NOW, owner="Sam")
    assert res["items"][0]["where"] == "garage" and res["all"][0]["context"] == "errands"
    # the audit: an errands loop is held unless errands is where he is
    a = F.audit(res, now=NOW, contexts=["voice", "screen", "desk"])
    assert a["number"] == 0 and a["counts"] == {"context": 1}
    assert F.audit(res, now=NOW, contexts=None)["number"] == 0
    assert F.audit(res, now=NOW, contexts=["voice", "screen", "errands"])["number"] == 1


def test_prepare_message_says_he_is_on_errands():
    line = ("Where he is now: out running errands (an errands run is on). He can talk, look at and tap his "
            "phone and run errands (the stops on his errands list); he cannot do computer work at a Mac or do "
            "hands-on work at the shop (hardware, the shop Macs).")
    text = liveround.prepare_text("Sam", "OKRbot", [{"id": "L-1", "title": "Drop the car off"}],
                                  where={"place": "errands", "line": line})
    assert line in text and liveround.FIT in text


def test_note_text_start_and_end():
    s = E.note_text("start", "Sam", "voice command", "voice", NOW)
    assert s.startswith("[errands run started] Sam is out on errands now, since 2:00 PM (by his voice command).")
    assert "grouped by stop" in s and "arrives at the shop or home, or after 6 hours" in s
    t = E.note_text("start", "Sam", "DeskBot", "tool", NOW)
    assert "(by an agent he told, DeskBot)" in t
    e = E.note_text("end", "Sam", "phone", "", NOW - 5400, "arrived at shop", NOW)
    assert e.startswith("[errands run ended] Sam's errands run ended at 2:00 PM (his phone arrived at the shop), "
                        "after 1 h 30 min.")
    assert "wrap-up" in e
    assert E.end_words("cap") == "it ran its 6 hours" and E.end_words("ended by voice") == "he ended it by voice"


def test_errands_note_goes_to_the_configured_todo_agent(tmp_path, monkeypatch):
    import fleet
    monkeypatch.setattr(fleet, "_loop_gate_log", lambda row: None)
    monkeypatch.setattr(fleet, "_owner_name_known", lambda: "Sam")
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    sent = []

    def tell(agent, machine, text, wake, kind):
        sent.append((agent, wake, kind, text))
        return {"ok": True}
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    assert fleet._errands_note("start", "voice command", "voice", NOW, tell=tell)["ok"] is False  # none set
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"todo_agent": "OKRbot"})
    assert fleet._errands_note("start", "voice command", "voice", NOW, tell=tell) == {"ok": True, "to": "OKRbot"}
    assert sent[0][:3] == ("OKRbot", True, "errands") and sent[0][3].startswith("[errands run started]")
    assert fleet._errands_note("end", "okrbot", "tool", NOW, "ended by tool", NOW, tell=tell)["skipped"]
    assert len(sent) == 1


def test_the_tools_call_the_bridge():
    calls = []

    class MCP:
        def __init__(self):
            self.tools = {}

        def tool(self):
            def deco(fn):
                self.tools[fn.__name__] = fn
                return fn
            return deco

    def http(method, path, body, timeout):
        calls.append((method, path, body))
        return {"ok": True, "on": bool(body and body.get("on")), "changed": True}
    m = MCP()
    E.register(m, http, lambda s: {"name": "DeskBot"})
    assert set(m.tools) == {"errands_start", "errands_end", "errands_status"}
    import json
    out = json.loads(m.tools["errands_start"]())
    assert calls[-1] == ("POST", "/api/errands", {"on": True, "by": "DeskBot", "how": "tool"}) and out["say"].startswith("Errands run on.")
    json.loads(m.tools["errands_end"]())
    assert calls[-1][2] == {"on": False, "by": "DeskBot", "how": "tool"}
    json.loads(m.tools["errands_status"]())
    assert calls[-1][:2] == ("GET", "/api/errands")


def test_the_todo_agent_falls_back_to_the_list_round_config(tmp_path, monkeypatch):
    """No todo_agent setting: the voice bridge's list round config (list-round.json "todos")."""
    import json
    import fleet
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    assert fleet._todo_agent() == ""
    (tmp_path / "list-round.json").write_text(json.dumps({"todos": {"agent": "okrbot"}}))
    assert fleet._todo_agent() == "okrbot"
