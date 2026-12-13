"""In-app approvals and device pairing (app/approvals.py, app/devices.py).

Who may answer: only a paired device (Authorization: Device <token>). Fleet reads the answer
and closes the request with a nonce only it knows. Late answers get 409. Pairing hands the
token out once and stores only its sha256.
"""

import asyncio
import hashlib
import json
import time

import pytest

from app import approvals as approvals_mod
from app.approvals import ApprovalBook
from app.devices import DeviceStore

from test_sessions import client  # noqa: F401  (fixture)

NONCE = "n" * 64


def reg(c, aid="appr-0001", timeout=60, **kw):
    body = {"id": aid, "nonce": NONCE, "kind": "create_persona", "title": "create persona X",
            "question": "Create persona 'X' on redmac?", "machine": "redmac",
            "requested_by": "operator", "timeout": timeout, **kw}
    return c.post("/api/approvals/register", json=body)


def paired(c, name="iPhone"):
    dev, token = c.app.state.devices.add(name)
    return dev, {"Authorization": f"Device {token}"}


def drain(q):
    out = []
    while not q.empty():
        out.append(q.get_nowait())
    return out


def test_register_lists_without_the_nonce(client):  # noqa: F811
    c, m = client
    assert reg(c).status_code == 201
    r = c.get("/api/approvals")
    assert r.status_code == 200
    (a,) = r.json()["approvals"]
    assert a["id"] == "appr-0001" and a["title"] == "create persona X" and a["state"] == "pending"
    assert 55 < a["remaining"] <= 60
    text = r.text
    assert NONCE not in text and hashlib.sha256(NONCE.encode()).hexdigest() not in text
    assert reg(c).status_code == 409  # the same id twice


def test_answer_needs_a_paired_device(client):  # noqa: F811
    c, m = client
    reg(c)
    assert c.post("/api/approvals/appr-0001/answer", json={"decision": "allow"}).status_code == 401
    bad = {"Authorization": "Device not-a-real-token"}
    assert c.post("/api/approvals/appr-0001/answer", json={"decision": "allow"}, headers=bad).status_code == 401
    assert c.post("/api/approvals/appr-0001/answer", json={"decision": "allow"},
                  headers={"Authorization": "Bearer x"}).status_code == 401
    _, h = paired(c)
    token = h["Authorization"].split()[1]
    # A token in the URL is not a credential.
    assert c.post(f"/api/approvals/appr-0001/answer?token={token}", json={"decision": "allow"}).status_code == 401
    # Nothing was decided by the refused calls.
    assert c.get("/api/approvals").json()["approvals"][0]["state"] == "pending"
    assert c.post("/api/approvals/appr-0001/answer", json={"decision": "yes"}, headers=h).status_code == 422
    r = c.post("/api/approvals/appr-0001/answer", json={"decision": "deny"}, headers=h)
    assert r.status_code == 200 and r.json()["outcome"] == "deny" and r.json()["via"] == "app"
    assert c.get("/api/approvals").json()["approvals"] == []


def test_first_answer_wins_and_late_answers_get_409(client):  # noqa: F811
    c, m = client
    _, h = paired(c)
    _, h2 = paired(c, "Mac app")
    reg(c)
    assert c.post("/api/approvals/appr-0001/answer", json={"decision": "allow"}, headers=h).status_code == 200
    assert c.post("/api/approvals/appr-0001/answer", json={"decision": "deny"}, headers=h2).status_code == 409
    assert c.post("/api/approvals/nope-0001/answer", json={"decision": "deny"}, headers=h).status_code == 404


def test_expired_request_refuses_answers(client):  # noqa: F811
    c, m = client
    _, h = paired(c)
    book = c.app.state.approvals
    t = [1000.0]
    book.clock = lambda: t[0]
    q = m.subscribe("s")
    reg(c, timeout=30)
    t[0] += 31
    r = c.post("/api/approvals/appr-0001/answer", json={"decision": "allow"}, headers=h)
    assert r.status_code == 409
    evs = [e for e in drain(q) if e["type"] == "approval_resolved"]
    assert evs == [{"type": "approval_resolved", "id": "appr-0001", "outcome": "no_answer",
                    "via": "expired", "device": None, "machine": "redmac"}]
    # After fleet resolves (dialog click), an answer is also refused.
    reg(c, aid="appr-0002")
    assert c.post("/api/approvals/appr-0002/resolved", json={"outcome": "deny", "via": "dialog"},
                  headers={"X-Approval-Nonce": NONCE}).status_code == 200
    assert c.post("/api/approvals/appr-0002/answer", json={"decision": "allow"}, headers=h).status_code == 409


def test_wait_needs_the_nonce(client):  # noqa: F811
    c, m = client
    _, h = paired(c)
    reg(c)
    c.post("/api/approvals/appr-0001/answer", json={"decision": "allow"}, headers=h)
    for hdr in ({}, {"X-Approval-Nonce": "x" * 64}):
        r = c.get("/api/approvals/appr-0001/wait?timeout=0.1", headers=hdr)
        assert r.status_code == 404 and "allow" not in r.text
    assert c.get("/api/approvals/unknown-1/wait?timeout=0.1",
                 headers={"X-Approval-Nonce": NONCE}).status_code == 404
    r = c.get("/api/approvals/appr-0001/wait?timeout=0.1", headers={"X-Approval-Nonce": NONCE})
    assert r.status_code == 200
    assert r.json() == {"state": "answered", "decision": "allow",
                        "device": {"id": r.json()["device"]["id"], "name": "iPhone"}}


def test_wait_returns_pending_after_its_chunk(client):  # noqa: F811
    c, m = client
    reg(c)
    t0 = time.time()
    r = c.get("/api/approvals/appr-0001/wait?timeout=0.3", headers={"X-Approval-Nonce": NONCE})
    assert r.json() == {"state": "pending"} and 0.25 < time.time() - t0 < 3


def test_resolved_needs_the_nonce(client):  # noqa: F811
    c, m = client
    reg(c)
    r = c.post("/api/approvals/appr-0001/resolved", json={"outcome": "allow", "via": "dialog"},
               headers={"X-Approval-Nonce": "y" * 64})
    assert r.status_code == 404
    assert c.get("/api/approvals").json()["approvals"][0]["state"] == "pending"


def test_broadcasts_on_register_answer_and_resolve(client):  # noqa: F811
    c, m = client
    q = m.subscribe("s1")
    q2 = m.subscribe("s2")
    _, h = paired(c)
    reg(c)
    (ev,) = drain(q)
    assert ev["type"] == "approval" and ev["id"] == "appr-0001" and ev["title"] == "create persona X"
    assert "nonce" not in json.dumps(ev) and NONCE not in json.dumps(ev)
    assert [e["type"] for e in drain(q2)] == ["approval"]
    c.post("/api/approvals/appr-0001/answer", json={"decision": "allow"}, headers=h)
    (ev,) = drain(q)
    assert ev["type"] == "approval_resolved" and ev["outcome"] == "allow" and ev["via"] == "app"
    assert ev["device"]["name"] == "iPhone"
    # Fleet confirming the same answer is quiet; fleet saying the dialog won rebroadcasts.
    c.post("/api/approvals/appr-0001/resolved", json={"outcome": "allow", "via": "app", "device": ev["device"]},
           headers={"X-Approval-Nonce": NONCE})
    assert drain(q) == []
    c.post("/api/approvals/appr-0001/resolved", json={"outcome": "deny", "via": "dialog"},
           headers={"X-Approval-Nonce": NONCE})
    (ev,) = drain(q)
    assert ev["outcome"] == "deny" and ev["via"] == "dialog" and ev["device"] is None
    reg(c, aid="appr-0002")
    drain(q)
    c.post("/api/approvals/appr-0002/resolved", json={"outcome": "no_answer", "via": "timeout"},
           headers={"X-Approval-Nonce": NONCE})
    (ev,) = drain(q)
    assert ev["type"] == "approval_resolved" and ev["outcome"] == "no_answer"


def test_register_flood_is_capped(client, monkeypatch):  # noqa: F811
    c, m = client
    monkeypatch.setattr(approvals_mod, "MAX_PENDING", 3)
    for i in range(3):
        assert reg(c, aid=f"appr-000{i}").status_code == 201
    assert reg(c, aid="appr-0009").status_code == 429
    assert reg(c, aid="short").status_code == 422
    assert c.post("/api/approvals/register", json={"id": "appr-0010", "nonce": "short",
                                                   "question": "q"}).status_code == 422


# ------------------------------------------------------------------ pairing

def _set_ask(c, outcome, calls=None):
    async def ask(kind, title, question, requested_by, timeout):
        if calls is not None:
            calls.append({"kind": kind, "title": title, "question": question,
                          "requested_by": requested_by, "timeout": timeout})
        await asyncio.sleep(0)
        return {"outcome": outcome, "detail": "x"}
    c.app.state.pairing.ask = ask


def _settle(c, pid, claim, want="pending"):
    for _ in range(50):
        r = c.get(f"/api/devices/pair/{pid}", headers={"X-Pair-Claim": claim})
        if r.status_code != 200 or r.json()["state"] != want:
            return r
        time.sleep(0.02)
    return r


def test_pairing_issues_the_token_once_and_stores_only_a_hash(client):  # noqa: F811
    c, m = client
    calls = []
    _set_ask(c, "allow", calls)
    r = c.post("/api/devices/pair", json={"name": "Casey's iPhone"})
    assert r.status_code == 202
    p = r.json()
    assert len(p["code"]) == 4 and p["claim"] and p["name"] == "Casey's iPhone"
    assert p["first"] is True and p["machine"] == m.machine  # the phone says which Mac to walk to
    assert c.get(f"/api/devices/pair/{p['pair_id']}").status_code == 404  # no claim
    assert c.get(f"/api/devices/pair/{p['pair_id']}", headers={"X-Pair-Claim": "wrong"}).status_code == 404
    r = _settle(c, p["pair_id"], p["claim"])
    assert r.status_code == 200 and r.json()["state"] == "paired"
    token = r.json()["token"]
    assert token and len(token) >= 40
    assert calls[0]["kind"] == "pair_device" and p["code"] in calls[0]["question"]
    assert calls[0]["question"].startswith(f"Pair Casey's iPhone with code {p['code']}?")
    assert p["code"] in calls[0]["title"] and calls[0]["requested_by"] == "device:Casey's iPhone"
    again = c.get(f"/api/devices/pair/{p['pair_id']}", headers={"X-Pair-Claim": p["claim"]})
    assert again.json() == {"state": "paired", "code": p["code"]}  # no second token
    raw = (m.config_dir / "devices.json").read_text()
    assert token not in raw and hashlib.sha256(token.encode()).hexdigest() in raw
    assert (m.config_dir / "devices.json").stat().st_mode & 0o077 == 0
    r = c.get("/api/devices", headers={"Authorization": f"Device {token}"})
    assert r.status_code == 200 and [d["name"] for d in r.json()["devices"]] == ["Casey's iPhone"]
    assert "token_sha256" not in r.text
    # The new token answers approvals.
    reg(c)
    assert c.post("/api/approvals/appr-0001/answer", json={"decision": "allow"},
                  headers={"Authorization": f"Device {token}"}).status_code == 200


@pytest.mark.parametrize("outcome,state", [("deny", "deny"), ("no_answer", "no_answer"),
                                            ("error", "error"), ("weird", "error")])
def test_pairing_without_allow_issues_nothing(client, outcome, state):  # noqa: F811
    c, m = client
    _set_ask(c, outcome)
    p = c.post("/api/devices/pair", json={"name": "x"}).json()
    r = _settle(c, p["pair_id"], p["claim"])
    assert r.json()["state"] == state and "token" not in r.json()
    assert c.app.state.devices.devices == []


def test_pairing_failure_never_pairs(client):  # noqa: F811
    c, m = client

    async def boom(*a):
        raise RuntimeError("fleet missing")
    c.app.state.pairing.ask = boom
    p = c.post("/api/devices/pair", json={"name": "x"}).json()
    r = _settle(c, p["pair_id"], p["claim"])
    assert r.json()["state"] == "error" and "token" not in r.json()


def test_pairing_requests_are_capped(client):  # noqa: F811
    c, m = client

    async def never(*a):
        await asyncio.sleep(30)
    c.app.state.pairing.ask = never
    assert c.post("/api/devices/pair", json={"name": "a"}).status_code == 202
    assert c.post("/api/devices/pair", json={"name": "b"}).status_code == 202
    assert c.post("/api/devices/pair", json={"name": "c"}).status_code == 429


def test_revoke_works(client):  # noqa: F811
    c, m = client
    a, ha = paired(c, "iPhone")
    b, hb = paired(c, "old Mac")
    assert c.get("/api/devices").status_code == 401
    assert c.delete(f"/api/devices/{b['id']}").status_code == 401
    assert c.delete(f"/api/devices/{b['id']}", headers=ha).status_code == 200
    assert c.get("/api/devices", headers=hb).status_code == 401
    reg(c)
    assert c.post("/api/approvals/appr-0001/answer", json={"decision": "allow"}, headers=hb).status_code == 401
    assert c.delete("/api/devices/nope", headers=ha).status_code == 404
    assert [d["name"] for d in c.get("/api/devices", headers=ha).json()["devices"]] == ["iPhone"]


def test_devices_file_changed_outside_pairing_alerts_owner(tmp_path):
    alerts = []
    s = DeviceStore(tmp_path / "devices.json", on_tamper=alerts.append)
    dev, token = s.add("iPhone")
    assert s.verify(token)["id"] == dev["id"] and alerts == []
    forged = "forged-token"
    rows = json.loads((tmp_path / "devices.json").read_text())
    rows.append({"id": "evil", "name": "x", "created": 0,
                 "token_sha256": hashlib.sha256(forged.encode()).hexdigest()})
    time.sleep(0.01)
    (tmp_path / "devices.json").write_text(json.dumps(rows))
    s.verify(forged)
    assert len(alerts) == 1 and "evil" in alerts[0]


def test_book_wait_wakes_on_answer():
    async def run():
        book = ApprovalBook()
        book.register("appr-1234", NONCE, "grant", "", "q?", "redmac", "a", 60)
        w = asyncio.create_task(book.wait("appr-1234", NONCE, 10))
        await asyncio.sleep(0.05)
        t0 = time.monotonic()
        book.answer("appr-1234", "deny", {"id": "d", "name": "n"})
        out = await w
        assert out["decision"] == "deny" and time.monotonic() - t0 < 1
    asyncio.run(run())


def test_fleet_ask_runs_fleet_ask_approval_and_parses(monkeypatch):
    from app import main
    seen = {}

    async def fake(args, timeout):
        seen["args"], seen["timeout"] = args, timeout
        return 'noise line\n{"outcome": "allow", "detail": "allowed", "via": "dialog"}\n'
    monkeypatch.setattr(main, "_fleet", fake)
    out = asyncio.run(main.fleet_ask("pair_device", "pair device x, code 0042", "Pair?", "device:x", 300))
    assert out["outcome"] == "allow"
    a = seen["args"]
    assert a[0] == "ask-approval" and a[a.index("--kind") + 1] == "pair_device"
    assert a[a.index("--timeout") + 1] == "300" and a[-1] == "Pair?" and seen["timeout"] > 300

    async def garbage(args, timeout):
        return "Traceback ...\n"
    monkeypatch.setattr(main, "_fleet", garbage)
    assert asyncio.run(main.fleet_ask("pair_device", "t", "q", "r", 300))["outcome"] == "error"


def test_a_phone_that_gives_up_cancels_its_pairing_everywhere(client):  # noqa: F811
    c, m = client
    asked, cancelled = [], []

    async def ask(kind, title, question, requested_by, timeout):
        # What fleet does: register the request so paired devices see a card, then wait.
        c.app.state.approvals.register("pair-appr-01", NONCE, kind, title, question, "redmac",
                                       requested_by, timeout)
        asked.append(title)
        try:
            await asyncio.sleep(60)
        except asyncio.CancelledError:
            cancelled.append(title)
            raise
        return {"outcome": "allow"}
    p0 = c.app.state.pairing
    c.app.state.pairing = type(p0)(c.app.state.devices, ask, machine="redmac",
                                   macs=lambda: ["redmac", "bluemac"],
                                   on_cancel=lambda rec: c.app.state.approvals.cancel(
                                       lambda r: r["kind"] == "pair_device" and f"code {rec['code']}" in r["title"]))
    try:
        p = c.post("/api/devices/pair", json={"name": "iPhone"}).json()
        assert p["macs"] == ["redmac", "bluemac"]
        hdr = {"X-Pair-Claim": p["claim"]}
        for _ in range(50):
            if c.get("/api/approvals").json()["approvals"]:
                break
            time.sleep(0.02)
        assert len(c.get("/api/approvals").json()["approvals"]) == 1
        assert c.delete(f"/api/devices/pair/{p['pair_id']}").status_code == 404  # needs the claim
        assert c.delete(f"/api/devices/pair/{p['pair_id']}", headers={"X-Pair-Claim": "x"}).status_code == 404
        assert c.delete(f"/api/devices/pair/{p['pair_id']}", headers=hdr).status_code == 200
        assert c.get("/api/approvals").json()["approvals"] == []  # the card is gone on every device
        r = c.get(f"/api/devices/pair/{p['pair_id']}", headers=hdr)
        assert r.json()["state"] == "cancelled" and "token" not in r.json()
        for _ in range(50):
            if cancelled:
                break
            c.get("/api/health")
            time.sleep(0.02)
        assert cancelled == asked and c.app.state.devices.devices == []
        # A late answer to the cancelled request is refused.
        _, h = paired(c)
        assert c.post("/api/approvals/pair-appr-01/answer", json={"decision": "allow"}, headers=h).status_code == 409
    finally:
        c.app.state.pairing = p0


def test_every_request_expires_by_itself(client):  # noqa: F811
    """Nothing waits forever: a request leaves the pending list when its time is up, and the
    list carries the seconds left (`remaining`), which the cards count down."""
    c, m = client
    now = [1000.0]
    book = c.app.state.approvals
    old = book.clock
    book.clock = lambda: now[0]
    try:
        assert reg(c, "appr-exp-01", timeout=30).status_code == 201
        (a,) = c.get("/api/approvals").json()["approvals"]
        assert a["remaining"] == 30 and a["timeout"] == 30
        now[0] += 31
        assert c.get("/api/approvals").json()["approvals"] == []
        _, h = paired(c)
        assert c.post("/api/approvals/appr-exp-01/answer", json={"decision": "allow"}, headers=h).status_code == 409
    finally:
        book.clock = old


def test_an_app_only_request_says_no_dialog_and_older_fleets_mean_one(client):  # noqa: F811
    """2026-11-30: a self clear card said [the owner's words, omitted] though no dialog was open."""
    c, m = client
    reg(c, aid="appr-0101", screen=False)
    reg(c, aid="appr-0102")  # an older fleet sends no "screen": it did open a dialog
    by = {a["id"]: a for a in c.get("/api/approvals").json()["approvals"]}
    assert by["appr-0101"]["screen"] is False and by["appr-0102"]["screen"] is True


def test_a_voice_answer_resolves_the_card_everywhere(client):  # noqa: F811
    c, m = client
    q = m.subscribe("s1")
    reg(c, aid="appr-0103", screen=False)
    drain(q)
    r = c.post("/api/approvals/appr-0103/resolved", json={"outcome": "deny", "via": "voice"},
               headers={"X-Approval-Nonce": NONCE})
    assert r.status_code == 200
    (ev,) = drain(q)
    assert ev["type"] == "approval_resolved" and ev["via"] == "voice" and ev["outcome"] == "deny"
    assert c.get("/api/approvals").json()["approvals"] == []


def test_after_a_restart_the_same_request_can_be_registered_again(client):  # noqa: F811
    """Fleet re-registers (same id and nonce, the time left) when /wait says 404."""
    c, m = client
    reg(c, aid="appr-0104", timeout=1800)
    c.app.state.approvals.records.clear()  # what a bridge restart does to the book
    assert c.get("/api/approvals/appr-0104/wait?timeout=0",
                 headers={"X-Approval-Nonce": NONCE}).status_code == 404
    assert reg(c, aid="appr-0104", timeout=200).status_code == 201
    (a,) = c.get("/api/approvals").json()["approvals"]
    assert a["id"] == "appr-0104" and a["remaining"] <= 200
