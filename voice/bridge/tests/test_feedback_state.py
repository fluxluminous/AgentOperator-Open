"""The state record of a feedback note (fbstate.py, Dec 12, 2026; his yes to the design: "That
sounds perfect."). The page sends `state`; the bridge scrubs it again, stores it beside the note as
config/feedback/<fid>/state.json (folder 700, file 600) and gives the agent one line naming the file.
An old page (no state) and any failure while keeping it leave the note exactly as before."""
import asyncio
import json
import stat
import time

import pytest

from app import fbstate as FS
from app import feedback as F
from test_feedback import T, body, put  # noqa: F401  (fixture and helpers)

# Planted secrets: none of these may reach state.json, feedback.jsonl or the note.
JWT = "eyJhbGciOiJIUzI1NiJ9." + "eyJzdWIiOiJicmlhbiJ9.c2lnbmF0dXJlLWhlcmU"
SK = "sk-" + "ant-api03-" + "PLANTEDsecretVALUE1234567890"
GH = "ghp_" + "PLANTEDgithubTOKEN1234567890"
HEX = "a3f9c1d2e4b5a6f7980123456789abcdef012345"
B64 = "Zm9vYmFyQmF6UXV4MTIz" + "NDU2Nzg5MEFCQ0RFRkdISUpL"
DEVTOK = "devtok-PLANTED-7a7a7a"
PW = "miles2-PLANTED"
EMAIL = "theo.planted@example.com"
PHONE = "(415) " + "555-0142"
COORDS = "37.774929, -122.419416"
LAT = 37.774929
OTHER = "Theo wrote: the PLANTED invoice is late again and I am not happy"


def planted():
    return {
        "v": 1, "at": 1796700000000,
        "screen": {"agent": {"id": "11111111-aaaa-4bbb-8ccc-000000000001", "name": "FitBot", "machine": "redmac"},
                   "open": ["loopsSheet"], "body": ["roster-open"], "focus": "typeInput",
                   "scroll": {"top": 120, "height": 900, "view": 600, "atBottom": False}},
        "view": {"items": [{"kind": "his message", "ref": "t-1", "len": 11},
                           {"kind": "reply", "ref": "t-2", "len": 7, "text": OTHER}],
                 "status": "Paused", "mic": "Hold to talk.", "preview": OTHER},
        "voice": {"state": "paused", "turn": "t-2", "at_s": 1.4, "words": OTHER},
        "doing": {"presses": [{"t": 1796699990000, "on": "#activeName", "how": "touch"}]},
        "errors": [{"t": 1796699995000, "ev": "ui-error", "where": "send", "status": 502,
                    "err": f"Bearer {JWT} refused for {EMAIL}"}],
        "versions": {"page": "abc123", "native": 261212, "device": "iphone"},
        "log": [{"t": 1796699999000, "ev": "push-registered", "deviceToken": DEVTOK, "url": f"https://x.test/cb?token={SK}&a=1"},
                {"t": 1796699999100, "ev": "place", "lat": LAT, "lon": -122.4, "where": COORDS},
                {"t": 1796699999200, "ev": "pair", "pairingCode": "123456", "password": PW, "note": OTHER},
                {"t": 1796699999300, "ev": "call", "to": PHONE, "id": HEX, "blob": B64, "gh": GH},
                {"t": 1796699999400, "ev": "said", "detail": OTHER + " " + OTHER}],
        "extra_top_level_key": {"apiKey": SK},
    }


SECRETS = [JWT, SK, GH, HEX, B64, DEVTOK, PW, EMAIL, PHONE, COORDS, "37.774929", "PLANTED", "123456", "miles2"]


def assert_clean(blob: str):
    for s in SECRETS:
        assert s not in blob, s


def test_scrub_removes_every_planted_secret_and_keeps_the_ids():
    rec = FS.clean(planted(), settings={}, now_ms=1)
    blob = json.dumps(rec)
    assert_clean(blob)
    assert "extra_top_level_key" not in rec
    assert rec["view"]["items"][0] == {"kind": "his message", "ref": "t-1", "len": 11}
    assert rec["view"]["items"][1]["text"] == f"[text {len(OTHER)} chars]"
    assert rec["screen"]["agent"]["id"] == "11111111-aaaa-4bbb-8ccc-000000000001"
    assert rec["screen"]["open"] == ["loopsSheet"] and rec["view"]["status"] == "Paused"
    assert rec["versions"]["page"] == "abc123" and "bridge" in rec["versions"]
    assert rec["errors"][0]["status"] == 502 and rec["errors"][0]["err"] == "Bearer [jwt] refused for [email]"
    assert "deviceToken" not in rec["log"][0] and "lat" not in rec["log"][1] and "password" not in rec["log"][2]
    assert rec["log"][1]["where"] == "[place]" and rec["log"][3]["to"] == "[phone]"


def test_a_note_with_a_state_record_stores_it_beside_the_note_and_names_it_in_one_line(T):
    put(T, "OperatorLab")
    T.store().put("global", {"showTest": True, "userName": "Testname Notdefault"}, by="test")
    r = T.c.post("/api/feedback", json=body(state=planted())).json()
    assert r["ok"] and r["sent"]
    p = T.path.parent / "feedback" / r["id"] / "state.json"
    assert p.is_file()
    assert stat.S_IMODE(p.stat().st_mode) == 0o600
    assert stat.S_IMODE(p.parent.stat().st_mode) == 0o700 and stat.S_IMODE(p.parent.parent.stat().st_mode) == 0o700
    rec = json.loads(p.read_text())
    assert_clean(p.read_text())
    assert rec["settings"]["showTest"] is True and rec["settings"]["userName"] == "(set)"
    assert rec["settings"]["feedbackSession"] == "(set)"
    text = T.m.sends[-1]["text"]
    lines = text.split("\n")
    assert lines[2] == F.STATE_LINE + str(p) + " (open: loopsSheet; 1 error)"
    # the rest of the note is exactly what it was without a state record
    plain = F.note_text(F.bounded(body()), r["id"], F.owner_name())
    assert "\n".join(lines[:2] + lines[3:]) == plain
    assert_clean(text.split("(Feedback context", 1)[1].split("- Lightning")[0])
    a = json.loads(T.path.read_text().splitlines()[0])
    assert a["state"] == str(p) and "screen" not in json.dumps(a)  # the jsonl names the file, never holds it
    assert_clean(T.path.read_text())


def test_an_old_page_without_state_gets_exactly_the_note_as_before(T):
    put(T, "OperatorLab")
    r = T.c.post("/api/feedback", json=body()).json()
    assert r["sent"]
    assert T.m.sends[-1]["text"] == F.note_text(F.bounded(body()), r["id"], F.owner_name())
    assert F.STATE_LINE not in T.m.sends[-1]["text"]
    assert not (T.path.parent / "feedback").exists()
    assert "state" not in json.loads(T.path.read_text().splitlines()[0])


@pytest.mark.parametrize("bad", ["a string", [1, 2, 3], 42, None, {}, {"log": "x" * 200000},
                                 {"screen": {"a": {"b": {"c": {"d": {"e": {"f": {"g": {"h": {"i": {"j": 1}}}}}}}}}}}])
def test_a_malformed_state_never_refuses_the_note(T, bad):
    put(T, "OperatorLab")
    r = T.c.post("/api/feedback", json=body(state=bad))
    assert r.status_code == 200 and r.json()["sent"]
    assert T.m.sends[-1]["text"].startswith("[feedback on FitBot] The round moved me")


def test_a_failure_while_keeping_the_record_never_blocks_the_note(T, monkeypatch):
    put(T, "OperatorLab")

    def boom(*a, **k):
        raise RuntimeError("disk full")
    for name in ("clean", "save", "settings_changed"):
        with monkeypatch.context() as mp:
            mp.setattr(FS, name, boom)
            t0 = time.monotonic()
            r = T.c.post("/api/feedback", json=body(state=planted()))
            assert time.monotonic() - t0 < 2.0
            assert r.status_code == 200 and r.json()["sent"], name
            text = T.m.sends[-1]["text"]
            if name == "settings_changed":  # the record is still kept, without settings
                assert F.STATE_LINE in text
            else:
                assert F.STATE_LINE not in text
                assert text == F.note_text(F.bounded(body()), r.json()["id"], F.owner_name())


def test_an_unwritable_folder_leaves_the_note_as_before(T):
    put(T, "OperatorLab")
    (T.path.parent / "feedback").write_text("not a folder")
    r = T.c.post("/api/feedback", json=body(state=planted())).json()
    assert r["sent"] and F.STATE_LINE not in T.m.sends[-1]["text"]


def test_the_record_is_capped_log_first():
    big = planted()
    big["log"] = [{"t": i, "ev": "tick", "n": i, **{f"k{j}": "v" * 150 for j in range(5)}} for i in range(2000)]
    rec = FS.clean(big, settings={})
    assert FS.size(rec) <= FS.MAX_BYTES and "log" in rec["cut"] and rec["log"][-1]["n"] == 1999
    assert rec["screen"]["open"] == ["loopsSheet"]


def test_a_recipient_on_another_mac_gets_a_copy_in_its_own_folder(T):
    put(T, "OperatorLab")
    T.m.remote_index = {"99999999-0000": {"machine": "goldmac", "target": "goldmac", "cwd": "/Users/x/code/AgentOperator"}}
    seen = []

    async def ok(target, tar, script, timeout):
        seen.append((target, timeout))
        return True, "/Users/x/code/AgentOperator/.agent/uploads"
    T.c.app.state.feedback_copier = ok
    r = T.c.post("/api/feedback", json=body(state=planted())).json()
    assert seen == [("goldmac", F.STATE_COPY_TIMEOUT)]
    assert T.m.sends[-1]["text"].split("\n")[2].startswith(
        F.STATE_LINE + f"/Users/x/code/AgentOperator/.agent/uploads/feedback/{r['id']}/state.json")

    async def slow(target, tar, script, timeout):
        await asyncio.sleep(0)
        return False, f"timed out after {timeout:.0f} s"
    T.c.app.state.feedback_copier = slow
    r = T.c.post("/api/feedback", json=body(state=planted())).json()
    line = T.m.sends[-1]["text"].split("\n")[2]
    assert r["sent"] and "on redmac (the copy to goldmac failed: timed out after 4 s)" in line
