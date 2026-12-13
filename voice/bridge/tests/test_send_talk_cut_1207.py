"""The send cut starts when his talk for his latest message began (Dec 7, 2026).

Casey, Dec 7, about 5:35 PM: [the owner's words, omitted]




DeskBot (cdb52da8), Dec 7: his talk began 4:00:53.4 PM, he let go at 4:00:56.1 and the round moved him
on at 4:00:57.1; ext-5d2aeddc3b ([needs you], "type your 6-digit library card PIN") started 4:00:56.8;
his own turn 55ac99fd4470 started 4:01:09.6 (the agent was busy with that reply). The old cut (his
turn's t0) put the PIN step before his message for good; the phone now sends talk_at with the
message (receipts.py note_talk) and the cut starts there.
    cd voice/bridge && python -m pytest tests/test_send_talk_cut_1207.py -q
"""

import time

from app import main, pilesum
from app.receipts import ReceiptStore

D7 = 1796626800  # Dec 7, 2026, 00:00 MST (seconds)


def at(hms: str) -> float:
    h, m, s = hms.split(":")
    return D7 + int(h) * 3600 + int(m) * 60 + float(s)


def row(tid, t0, texts, **kw):
    return {"turn_id": tid, "t0": t0, "ts": t0, "sentences": list(texts), "heard": [], "unheard": [], "seen": None,
            "ended": True, "reported": False, **kw}


def deskbot_rows(talk_at=None):
    his = row("55ac99fd4470", at("16:01:09.609"), ["Starting the encrypted-history login."], declared="ack", reported=True)
    if talk_at:
        his["talk_at"] = talk_at
    return [
        row("52b3d87f04ce", at("15:58:06.783"), ["Saving the Chris note."], declared="needs", heard=[0]),
        row("ext-1666c584f5", at("16:00:32.351"), ["Your note for Chris is saved.", "Both showed."], declared="news", origin="result", seen=True),
        row("ext-5d2aeddc3b", at("16:00:56.839"), ["Got the cookie.", "Step 2 is open on Blue Mac now: type your 6-digit library card PIN."], declared="needs", origin="result"),
        his,
        row("ext-f46d7c2c3a", at("16:01:26.156"), [], quiet=True, origin="result", qtexts=["Your PIN is saved."]),
        row("ext-4a082b9b09", at("16:17:34.472"), ["The library account is fully connected.", "Your PIN worked."], declared="news", origin="result"),
    ]


def test_deskbot_before_the_fix_the_pin_step_was_cut_for_good():
    u = pilesum.unheard(deskbot_rows(), "Casey")
    assert [t["turn_id"] for t in u["turns"]] == ["ext-4a082b9b09"]
    assert u["cut"] == at("16:01:09.609")


def test_deskbot_the_cut_starts_with_his_talk_so_the_pin_step_is_in_u():
    u = pilesum.unheard(deskbot_rows(talk_at=at("16:00:53.369")), "Casey")
    assert [t["turn_id"] for t in u["turns"]] == ["ext-5d2aeddc3b", "ext-4a082b9b09"], "oldest first; the [ack] and the quiet one never"
    assert u["cut"] == at("16:00:53.369")
    assert "ext-1666c584f5" not in [t["turn_id"] for t in u["turns"]], "a reply from before his talk stays history"


def test_talk_at_never_moves_the_cut_later():
    rows = deskbot_rows(talk_at=at("16:01:30"))  # a nonsense later start: the turn's own start wins
    assert pilesum.sent_cut(rows) == at("16:01:09.609")


def test_note_talk_before_and_after_the_turn_row_exists(tmp_path):
    st = ReceiptStore(tmp_path / "r.json")
    st.note_talk("s1", "t-his", 1000.0)  # sent: no row yet (the agent is busy)
    st.on_event("s1", {"type": "sentence", "turn_id": "t-his", "index": 0, "text": "On it."})
    assert st.raw("s1")[0]["talk_at"] == 1000.0
    st.on_event("s1", {"type": "sentence", "turn_id": "t-2", "index": 0, "text": "Done."})
    st.note_talk("s1", "t-2", 2000.0)  # the row exists already: set on it
    assert [r.get("talk_at") for r in st.raw("s1")] == [1000.0, 2000.0]
    st.note_talk("s1", "", 1.0)
    st.note_talk("s1", "t-3", 0)
    assert "t-3" not in st._talk


class _M:
    def __init__(self, st):
        self.receipts = st

    def resolve(self, sid):
        return sid


def test_send_notes_talk_at_only_when_plausible(tmp_path):
    st = ReceiptStore(tmp_path / "r.json")
    m = _M(st)
    now = time.time()
    main._note_talk(m, "s1", "a", (now - 3) * 1000)
    main._note_talk(m, "s1", "b", (now - 3600) * 1000)  # an hour before: not this message's talk
    main._note_talk(m, "s1", "c", (now + 60) * 1000)  # in the future
    main._note_talk(m, "s1", "d", None)
    assert set(st._talk) == {"a"}
    assert abs(st._talk["a"] - (now - 3)) < 0.01


def test_send_request_accepts_talk_at():
    assert main.SendReq(text="hi", talk_at=1.5e12).talk_at == 1.5e12
    assert main.SendReq(text="hi").talk_at is None
