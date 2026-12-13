"""The automatic screenshot of a feedback note and the customer's copy to the makers (fbscreen.py,
Dec 12, 2026). His answers: kept 30 days; the thumbnail with an x ([the owner's words, omitted]); a
customer's copy to the makers off unless chosen each time, words and app state only ("Yes, please.")."""
import json
import os
import stat
import time

from app import fbscreen as FS
from app import feedback as F
from app import site
from test_feedback import T, body, put  # noqa: F401  (fixture and helpers)
from test_feedback_state import planted

CONVO = "Theo wrote: the invoice is late again"
SHOT = ("<!doctype html><html><head><meta charset=\"utf-8\"><style>.x{color:red}</style></head>"
        "<body class=\"dark\"><div id=\"transcript\"><div class=\"msg reply\">" + CONVO + "</div></div>"
        "<script>alert(1)</script><img src=\"x\" onerror=\"alert(2)\"><a href=\"javascript:alert(3)\">a</a>"
        "<iframe src=\"https://evil.test\"></iframe></body></html>")


def screen():
    return {"html": SHOT, "w": 390, "h": 844, "at": 1796700000000}


def test_clean_html_removes_what_could_run_and_puts_a_policy_first():
    h = FS.clean_html(SHOT)
    assert "<script" not in h and "alert(1)" not in h and "onerror" not in h and "javascript:" not in h
    assert "<iframe" not in h and "evil.test" not in h
    assert h.index("Content-Security-Policy") < h.index("<style>")
    assert CONVO in h and ".x{color:red}" in h
    assert FS.clean_html("") == "" and FS.clean_html(None) == "" and FS.clean_html(42) == ""


def test_a_note_with_a_screenshot_stores_it_beside_the_note_and_names_it(T):
    put(T, "OperatorLab")
    r = T.c.post("/api/feedback", json=body(state=planted(), screen=screen())).json()
    assert r["ok"] and r["sent"]
    p = T.path.parent / "feedback" / r["id"] / "screen.html"
    assert p.is_file() and stat.S_IMODE(p.stat().st_mode) == 0o600
    assert stat.S_IMODE(p.parent.stat().st_mode) == 0o700
    assert "<script" not in p.read_text()
    lines = T.m.sends[-1]["text"].split("\n")
    assert lines[2].startswith(F.STATE_LINE)
    assert lines[3] == FS.SCREEN_LINE + str(p)
    line = json.loads(T.path.read_text().splitlines()[0])
    assert line["screen"] == str(p) and SHOT not in T.path.read_text()  # the jsonl names the file only


def test_removed_with_the_x_the_note_is_exactly_as_without_one(T):
    put(T, "OperatorLab")
    r = T.c.post("/api/feedback", json=body()).json()
    assert not (T.path.parent / "feedback" / r["id"]).exists()
    assert T.m.sends[-1]["text"] == F.note_text(F.bounded(body()), r["id"], F.owner_name())
    for bad in ("just a string", [1, 2], {"html": ""}, {"html": 5}, 7):
        r = T.c.post("/api/feedback", json=body(screen=bad))
        assert r.status_code == 200 and r.json()["sent"]  # never a reason to refuse the note


def test_screenshots_are_deleted_after_30_days_words_and_state_kept(tmp_path):
    root = tmp_path / "feedback"
    now = time.time()
    for fid, age_days in (("fb-old", 31), ("fb-new", 29), ("fb-fixed-late", 40)):
        d = root / fid
        d.mkdir(parents=True)
        (d / "screen.html").write_text("x")
        (d / "state.json").write_text("{}")
        t = now - age_days * 86400
        os.utime(d / "screen.html", (t, t))
    # fixed 10 days ago: its 30 days run from the fix
    (tmp_path / "feedback.jsonl").write_text(
        json.dumps({"id": "fb-old", "words": "w"}) + "\n"
        + json.dumps({"id": "fb-fixed-late", "ts": now - 10 * 86400, "outcome": "fixed"}) + "\n")
    assert FS.prune(tmp_path, now=now) == 1
    assert not (root / "fb-old" / "screen.html").exists()
    assert (root / "fb-old" / "state.json").exists()  # the state record is kept
    assert (root / "fb-new" / "screen.html").exists()
    assert (root / "fb-fixed-late" / "screen.html").exists()
    assert "fb-old" in (tmp_path / "feedback.jsonl").read_text()  # his words are kept
    assert FS.prune(tmp_path, now=now + 21 * 86400) == 2  # later both are past their 30 days
    assert FS.prune(tmp_path / "nothing-here") == 0


def test_a_new_note_prunes_old_screenshots(T):
    put(T, "OperatorLab")
    old = T.path.parent / "feedback" / "fb-ancient"
    old.mkdir(parents=True)
    (old / "screen.html").write_text("x")
    t = time.time() - 31 * 86400
    os.utime(old / "screen.html", (t, t))
    T.c.post("/api/feedback", json=body())
    assert not (old / "screen.html").exists()


def test_makers_copy_is_not_offered_on_an_install_without_a_makers_address(T, monkeypatch):
    monkeypatch.setattr(site, "SITE", {})
    assert T.c.get("/api/feedback/options").json() == {"makers": False}
    put(T, "OperatorLab")
    posted = []
    T.c.app.state.makers_poster = lambda url, b, t: posted.append(b) or (True, "HTTP 200")
    r = T.c.post("/api/feedback", json=body(makers=True, state=planted(), screen=screen())).json()
    assert r["sent"] and posted == []
    assert F.MAKERS_LINE not in T.m.sends[-1]["text"]


def test_makers_copy_off_by_default_and_words_and_state_only_when_chosen(T, monkeypatch):
    monkeypatch.setattr(site, "SITE", {"makers_feedback_url": "https://makers.example/feedback"})
    assert T.c.get("/api/feedback/options").json() == {"makers": True}
    put(T, "OperatorLab")
    posted = []
    T.c.app.state.makers_poster = lambda url, b, t: posted.append((url, b)) or (True, "HTTP 200")
    T.c.post("/api/feedback", json=body(state=planted(), screen=screen()))  # not chosen: nothing goes
    T.c.post("/api/feedback", json=body(makers="yes", state=planted()))  # only a real true counts
    assert posted == []
    r = T.c.post("/api/feedback", json=body(makers=True, state=planted(), screen=screen(),
                                            attachments=[])).json()
    for _ in range(50):
        if posted:
            break
        time.sleep(0.02)
    assert len(posted) == 1
    url, copy = posted[0]
    assert url == "https://makers.example/feedback"
    assert set(copy) <= {"id", "at", "words", "build", "state"}
    assert copy["words"] == body()["words"] and copy["id"] == r["id"] and copy["state"]["screen"]["open"] == ["loopsSheet"]
    blob = json.dumps(copy)
    for never in (CONVO, "<html", "Log my swim", "Logged a 30 minute swim", "barge-pause", "screen.html"):
        assert never not in blob, never
    out = T.path.parent / "feedback" / FS.OUTBOX
    assert stat.S_IMODE(out.stat().st_mode) == 0o600 and json.loads(out.read_text().splitlines()[0])["id"] == r["id"]
    assert F.MAKERS_LINE in T.m.sends[-1]["text"]
    for _ in range(50):
        if '"makers":"sent"' in T.path.read_text():
            break
        time.sleep(0.02)
    assert '"makers":"sent"' in T.path.read_text()


def test_makers_url_must_be_https(monkeypatch):
    monkeypatch.setattr(site, "SITE", {"makers_feedback_url": "http://plain.example/x"})
    assert FS.makers_url() == ""
