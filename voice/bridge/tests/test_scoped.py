"""Scoped clients (app/scoped.py): CompanionApp chats with the fitbot persona's session only.

Minted only by Casey's answer to a fleet approval; held to four routes by the gate (403
elsewhere) and to its persona's session (403 for others); removal is immediate; the session
follows the persona; tokens and claims never reach a log."""
import hashlib
import json
import logging
import time

import pytest
from starlette.websockets import WebSocketDisconnect

from app import scoped

from test_approvals import paired
from test_sessions import client  # noqa: F401  (fixture)

HB = "hb-sess-1"


@pytest.fixture
def hb(client, monkeypatch, tmp_path):  # noqa: F811
    c, m = client
    reg = {"rows": [{"session_id": HB, "name": "fitbot", "pane": "%4", "cwd": str(tmp_path)},
                    {"session_id": "op-sess", "name": "operator", "pane": "%1", "cwd": str(tmp_path)}]}
    m.persona_loader = lambda: reg["rows"]
    sent = []

    async def fake_send(sid, text, utterance_id=None, message_id=None):
        sent.append({"sid": sid, "text": text, "message_id": message_id})
        return f"turn{len(sent)}"
    monkeypatch.setattr(m, "send", fake_send)
    monkeypatch.setattr(scoped, "RECHECK_S", 0.05)
    c.app.state.scoped_clients = None
    return c, m, reg, sent


def _ask(c, outcome, calls=None):
    async def ask(kind, title, question, requested_by, timeout):
        if calls is not None:
            calls.append({"kind": kind, "title": title, "question": question, "requested_by": requested_by})
        return {"outcome": outcome}
    scoped.book(c.app).pairing.ask = ask


def _settle(c, pid, claim):
    for _ in range(100):
        r = c.get(f"/api/client/pair/{pid}", headers={"X-Pair-Claim": claim})
        if r.json().get("state") != "pending":
            return r
        time.sleep(0.02)
    return r


def connect(c, outcome="allow", calls=None, body=None):
    _ask(c, outcome, calls)
    r = c.post("/api/client/pair", json=body or {"client": "companionapp"})
    assert r.status_code == 202, r.text
    p = r.json()
    return p, _settle(c, p["pair_id"], p["claim"])


def token_for(c):
    p, r = connect(c)
    assert r.json()["state"] == "paired"
    return r.json()["token"], {"Authorization": f"Client {r.json()['token']}"}


# -- minting -------------------------------------------------------------------------
def test_pairing_is_a_fleet_approval_and_issues_the_token_once(hb):
    c, m, _, _ = hb
    calls = []
    p, r = connect(c, "allow", calls)
    assert p["persona"] == "FitBot" and len(p["code"]) == 4
    j = r.json()
    assert j["state"] == "paired" and len(j["token"]) >= 40 and j["client"]["personas"] == ["fitbot"]
    assert calls[0]["kind"] == "pair_client" and calls[0]["requested_by"] == "client:companionapp"
    assert calls[0]["title"] == f"CompanionApp wants to chat with FitBot, code {p['code']}"
    again = c.get(f"/api/client/pair/{p['pair_id']}", headers={"X-Pair-Claim": p["claim"]}).json()
    assert "token" not in again
    raw = (m.config_dir / "scoped_clients.json").read_text()
    assert j["token"] not in raw and hashlib.sha256(j["token"].encode()).hexdigest() in raw
    assert (m.config_dir / "scoped_clients.json").stat().st_mode & 0o077 == 0


@pytest.mark.parametrize("outcome", ["deny", "no_answer", "error", None])
def test_nothing_but_allow_mints(hb, outcome):
    c, m, _, _ = hb
    _, r = connect(c, outcome)
    assert "token" not in r.json() and scoped.book(c.app).store.devices == []


def test_agents_cannot_ask_and_the_scope_cannot_be_widened(hb):
    c, m, _, _ = hb
    calls = []
    _ask(c, "allow", calls)
    r = c.post("/api/client/pair", json={"client": "companionapp", "by": "agent:operator"})
    assert r.status_code == 403 and calls == []
    assert c.post("/api/client/pair", json={"client": "operator"}).status_code == 404
    # Extra fields asking for more are ignored: the scope is the catalogue's.
    _, r = connect(c, body={"client": "companionapp", "personas": ["operator"], "routes": ["*"]})
    assert r.json()["client"]["personas"] == ["fitbot"]
    # A hand edit of the file cannot widen it either (and Casey is told).
    path = m.config_dir / "scoped_clients.json"
    recs = json.loads(path.read_text())
    recs[0]["personas"] = ["fitbot", "operator"]
    path.write_text(json.dumps(recs))
    tok = r.json()["token"]
    assert scoped.book(c.app).store.verify(tok)["personas"] == ["fitbot"]


def test_approving_needs_owners_device(hb):
    c, m, _, _ = hb
    tok, h = token_for(c)
    body = {"id": "appr-pair-client-1", "nonce": "n" * 40, "kind": "pair_client",
            "title": "CompanionApp wants to chat with FitBot, code 1234", "question": "allow?"}
    assert c.post("/api/approvals/register", json=body).status_code == 201
    ans = "/api/approvals/appr-pair-client-1/answer"
    assert c.post(ans, json={"decision": "allow"}).status_code == 401  # no device
    assert c.post(ans, json={"decision": "allow"}, headers={"Authorization": "Device agent-guess"}).status_code == 401
    assert c.post(ans, json={"decision": "allow"}, headers=h).status_code == 403  # a client token: out of scope
    _, dh = paired(c)
    assert c.post(ans, json={"decision": "allow"}, headers=dh).status_code == 200


# -- scope -----------------------------------------------------------------------------
def test_the_allowed_routes_work(hb, monkeypatch, tmp_path):
    c, m, _, sent = hb
    tok, h = token_for(c)
    r = c.get("/api/client/session", headers=h)
    assert r.status_code == 200 and r.json()["session_id"] == HB and r.json()["persona"] == "fitbot"
    r = c.post(f"/api/client/sessions/{HB}/send", json={"text": "log my walk", "message_id": "m1"}, headers=h)
    assert r.status_code == 202 and r.json()["turn_id"] == "turn1" and r.json()["message_id"] == "m1"
    assert sent[0]["sid"] == HB and sent[0]["text"] == "log my walk\n[sent from CompanionApp]"
    assert sent[0]["message_id"].endswith("-m1") and sent[0]["message_id"] != "m1"
    f = tmp_path / "t.jsonl"
    f.write_text("\n".join(json.dumps(x) for x in [
        {"type": "user", "message": {"role": "user", "content": "log my walk\n[sent from CompanionApp]"},
         "timestamp": "2026-11-23T10:00:00Z", "uuid": "u1"},
        {"type": "user", "message": {"role": "user", "content": "typed at the Mac"},
         "timestamp": "2026-11-23T10:00:05Z", "uuid": "u2"},
        {"type": "assistant", "message": {"id": "a1", "role": "assistant", "content": [{"type": "text", "text": "Logged."}]},
         "timestamp": "2026-11-23T10:00:09Z", "uuid": "a1"}]) + "\n")
    monkeypatch.setattr("app.main.find_session_file", lambda sid, cwd: f if sid == HB else None)
    r = c.get(f"/api/client/sessions/{HB}/transcript", headers=h)
    assert r.status_code == 200, r.text
    items = r.json()["items"]
    assert items[0] == {"role": "user", "text": "log my walk", "ts": "2026-11-23T10:00:00Z", "via": "CompanionApp"}
    assert "via" not in items[1] and items[-1]["text"] == "Logged."
    with c.websocket_connect(f"/api/client/sessions/{HB}/stream", headers=h) as ws:
        assert ws.receive_json() == {"type": "hello", "session_id": HB, "persona": "fitbot"}
        c.portal.call(m.broadcast_all, {"type": "approval", "id": "x", "title": "secret thing"})
        c.portal.call(m.broadcast_all, {"type": "settings_changed", "keys": ["a"]})
        c.portal.call(m.broadcast, HB, {"type": "delivery", "id": "phone-msg", "state": "delivered"})
        mid = sent[0]["message_id"]
        c.portal.call(m.broadcast, HB, {"type": "delivery", "id": mid, "state": "delivered", "turn_id": "turn1"})
        c.portal.call(m.broadcast, HB, {"type": "turn_start", "turn_id": "turn1"})
        c.portal.call(m.broadcast, HB, {"type": "pane_prompt", "question": "1. yes"})
        c.portal.call(m.broadcast, HB, {"type": "sentence", "turn_id": "turn1", "index": 0, "text": "Logged."})
        got = [ws.receive_json() for _ in range(3)]
        assert got == [{"type": "delivery", "id": "m1", "state": "delivered", "turn_id": "turn1"},
                       {"type": "turn_start", "turn_id": "turn1"},
                       {"type": "sentence", "turn_id": "turn1", "index": 0, "text": "Logged."}]
        ws.send_text("ping")
        assert ws.receive_json() == {"type": "pong"}


OTHER_ROUTES = [
    ("GET", "/api/sessions"), ("GET", "/api/settings"), ("PUT", "/api/settings"), ("GET", "/api/devices"),
    ("GET", "/api/clients"), ("GET", "/api/places"), ("GET", "/api/approvals"), ("POST", "/api/upload"),
    ("GET", "/api/uploads/hb-sess-1/x.jpg"), ("GET", f"/api/sessions/{HB}/transcript"),
    ("POST", f"/api/sessions/{HB}/send"), ("POST", f"/api/sessions/{HB}/control"), ("GET", "/"),
    ("GET", "/api/health"), ("POST", "/api/devices/pair"), ("GET", f"/api/client/sessions/{HB}/../../sessions"),
    ("GET", f"/v/abcdef1234/api/sessions"), ("POST", "/api/client/session"), ("GET", f"/api/client/sessions/{HB}/send"),
    ("GET", f"/api/sessions/{HB}/images/tok"), ("DELETE", "/api/clients/x"), ("POST", "/api/personas"),
]


@pytest.mark.parametrize("method,path", OTHER_ROUTES)
def test_every_other_route_is_403(hb, method, path):
    c, m, _, sent = hb
    _, h = token_for(c)
    r = c.request(method, path, headers=h, json={} if method in ("POST", "PUT") else None)
    assert r.status_code == 403, (method, path, r.status_code)
    assert sent == []


def test_other_sessions_are_403(hb):
    c, m, _, sent = hb
    _, h = token_for(c)
    for sid in ("op-sess", "anything", "sess-scratch"):
        assert c.post(f"/api/client/sessions/{sid}/send", json={"text": "hi"}, headers=h).status_code == 403
        assert c.get(f"/api/client/sessions/{sid}/transcript", headers=h).status_code == 403
        with pytest.raises(WebSocketDisconnect):
            with c.websocket_connect(f"/api/client/sessions/{sid}/stream", headers=h) as ws:
                ws.receive_json()
    # The plain session stream with a client token: refused by the gate.
    with pytest.raises(WebSocketDisconnect):
        with c.websocket_connect(f"/api/sessions/{HB}/stream", headers=h) as ws:
            ws.receive_json()
    assert sent == []


def test_no_or_bad_credential_is_401(hb):
    c, m, _, _ = hb
    assert c.get("/api/client/session").status_code == 401
    assert c.get("/api/client/session", headers={"Authorization": "Client nope"}).status_code == 401
    _, dh = paired(c)
    assert c.get("/api/client/session", headers=dh).status_code == 401  # a device token is not a client token
    assert c.post(f"/api/client/sessions/{HB}/send", json={"text": "x"}).status_code == 401


def test_commands_and_floods_are_refused(hb):
    c, m, _, sent = hb
    _, h = token_for(c)
    for t in ("/clear", "!rm -rf x", "  /model opus"):
        r = c.post(f"/api/client/sessions/{HB}/send", json={"text": t}, headers=h)
        assert r.status_code == 422 and r.json()["code"] == "command"
    codes = [c.post(f"/api/client/sessions/{HB}/send", json={"text": f"m{i}"}, headers=h).status_code
             for i in range(scoped.SEND_PER_MIN + 2)]
    assert codes.count(202) == scoped.SEND_PER_MIN and codes[-1] == 429


# -- removal and succession -------------------------------------------------------------------
def test_owner_sees_and_removes_a_client_at_once(hb):
    c, m, _, _ = hb
    tok, h = token_for(c)
    assert c.get("/api/clients").status_code == 401
    _, dh = paired(c)
    lst = c.get("/api/clients", headers=dh).json()["clients"]
    assert [(x["name"], x["persona_display"]) for x in lst] == [("CompanionApp", "FitBot")]
    assert "token_sha256" not in json.dumps(lst)
    with c.websocket_connect(f"/api/client/sessions/{HB}/stream", headers=h) as ws:
        ws.receive_json()  # hello
        assert c.delete(f"/api/clients/{lst[0]['id']}", headers=dh).json() == {"revoked": lst[0]["id"]}
        with pytest.raises(WebSocketDisconnect) as e:
            ws.receive_json()
        assert e.value.code == 4401
    assert c.get("/api/client/session", headers=h).status_code == 401
    assert c.post(f"/api/client/sessions/{HB}/send", json={"text": "x"}, headers=h).status_code == 401


def test_the_session_follows_the_persona(hb):
    c, m, reg, sent = hb
    _, h = token_for(c)
    # /clear in the same pane: the bridge aliases the old id to the new one.
    m.aliases[HB] = "hb-sess-2"
    assert c.get("/api/client/session", headers=h).json()["session_id"] == "hb-sess-2"
    assert c.post(f"/api/client/sessions/{HB}/send", json={"text": "old id"}, headers=h).status_code == 202
    assert sent[-1]["sid"] == "hb-sess-2"
    # The fleet relaunched it: the registry names a new session; the old ids are out of scope now.
    with c.websocket_connect("/api/client/sessions/hb-sess-2/stream", headers=h) as ws:
        ws.receive_json()
        reg["rows"][0] = {**reg["rows"][0], "session_id": "hb-sess-3"}
        assert ws.receive_json() == {"type": "session_moved", "session_id": "hb-sess-3"}
    assert c.get("/api/client/session", headers=h).json()["session_id"] == "hb-sess-3"
    assert c.post("/api/client/sessions/hb-sess-2/send", json={"text": "x"}, headers=h).status_code == 403
    assert c.post("/api/client/sessions/hb-sess-3/send", json={"text": "x"}, headers=h).status_code == 202


def test_secrets_never_reach_a_log(hb, caplog):
    c, m, _, _ = hb
    caplog.set_level(logging.DEBUG)
    p, r = connect(c)
    tok = r.json()["token"]
    h = {"Authorization": f"Client {tok}"}
    c.get("/api/client/session", headers=h)
    c.post(f"/api/client/sessions/{HB}/send", json={"text": "my private words"}, headers=h)
    c.get("/api/sessions", headers=h)
    _, dh = paired(c)
    c.delete(f"/api/clients/{r.json()['client']['id']}", headers=dh)
    audit = (m.config_dir / "scoped_clients_log.jsonl").read_text()
    events = [json.loads(x)["event"] for x in audit.splitlines()]
    assert events[:2] == ["pair_requested", "created"] and "revoked" in events and "use" in events
    for text in (caplog.text, audit):
        assert tok not in text and p["claim"] not in text and "my private words" not in text
        assert hashlib.sha256(tok.encode()).hexdigest() not in text


# -- both directions over every route the bridge has (added at the 2026-12-07 merge) -----------
def _concrete(path: str) -> str:
    """A route's path with each {param} (or {param:path}) filled with a plain id."""
    import re
    return re.sub(r"\{[^}]+\}", "x1", path)


def _every_route():
    """(method, path) for every HTTP route, ("WS", path) for every websocket route, and a file
    under each static mount: the whole surface, so a route main adds later is covered too."""
    from fastapi.routing import APIRoute, APIWebSocketRoute
    from starlette.routing import Mount, Route, WebSocketRoute
    from app import main
    out = []

    def flat(routes, prefix=""):
        for r in routes:
            inc = getattr(r, "original_router", None)  # FastAPI's lazily included router
            if inc is not None:
                yield from flat(inc.routes, prefix + (r.include_context.prefix or ""))
            else:
                yield prefix, r
    for prefix, r in flat(main.app.routes):
        path = prefix + r.path
        if isinstance(r, Mount):
            out.append(("GET", path.rstrip("/") + "/index.html"))
        elif isinstance(r, (APIWebSocketRoute, WebSocketRoute)):
            out.append(("WS", _concrete(path)))
        elif isinstance(r, (APIRoute, Route)):
            out += [(meth, _concrete(path)) for meth in sorted(r.methods or {"GET"}) if meth != "HEAD"]
    return out


def test_a_client_token_reaches_no_registered_route_but_its_own(hb):
    c, m, _, sent = hb
    _, h = token_for(c)
    routes = _every_route()
    assert len(routes) > 100  # really the whole bridge, not an empty list
    own = sorted((meth, p) for meth, p in routes if scoped.client_route(meth, p))
    assert own == [("GET", "/api/client/session"), ("GET", "/api/client/sessions/x1/transcript"),
                   ("POST", "/api/client/pair"), ("POST", "/api/client/sessions/x1/send"),
                   ("WS", "/api/client/sessions/x1/stream")]  # pair/{pid} needs a hex id: gated too
    for meth, path in routes:
        if scoped.client_route(meth, path):
            continue
        for p in (path, "/v/abcdef1234" + path):  # also behind the version prefix
            if meth == "WS":
                with pytest.raises(WebSocketDisconnect):
                    with c.websocket_connect(p, headers=h) as ws:
                        ws.receive_json()
            else:
                r = c.request(meth, p, headers=h, json={} if meth in ("POST", "PUT", "PATCH") else None)
                assert r.status_code == 403 and r.json()["code"] == "out_of_scope", (meth, p, r.status_code)
    assert sent == []


@pytest.mark.parametrize("auth", [None, "Device sometoken", "Button somekey", "Agent somekey", "Bearer x"])
def test_the_gate_passes_every_other_request_through_untouched(auth):
    """A full client (no header, or any credential that is not Client) reaches every route as
    before: the gate hands the inner app the very same scope, receive and send."""
    import asyncio
    routes = _every_route() + [("GET", "/api/client/session"), ("WS", "/api/client/sessions/x1/stream")]
    for meth, path in routes:
        seen = []

        async def inner(scope, receive, send):
            seen.append((scope, receive, send))
        gate = scoped.ScopedClientGate(inner)
        headers = [(b"authorization", auth.encode())] if auth else []
        scope = {"type": "websocket" if meth == "WS" else "http", "method": None if meth == "WS" else meth,
                 "path": path, "headers": headers}
        recv, snd = object(), object()
        asyncio.run(gate(scope, recv, snd))
        assert seen and seen[0][0] is scope and seen[0][1] is recv and seen[0][2] is snd, (meth, path)


def test_full_clients_behave_as_before(hb):
    """End to end through the real app: without a Client header, nothing about a route changes."""
    c, m, _, _ = hb
    _, h = token_for(c)
    _, dh = paired(c)
    for headers in ({}, dh):
        assert c.get("/api/sessions", headers=headers).status_code == 200
        assert c.get("/api/settings", headers=headers).status_code == 200
        with c.websocket_connect(f"/api/sessions/{HB}/stream", headers=headers) as ws:
            c.portal.call(m.broadcast, HB, {"type": "turn_start", "turn_id": "t9"})
            got = ws.receive_json()
            while got.get("type") != "turn_start":
                got = ws.receive_json()
            assert got["turn_id"] == "t9"
    assert c.get("/api/clients", headers=dh).status_code == 200  # Casey's device still lists them
    assert c.get("/api/sessions", headers=h).status_code == 403  # the same route, the client's token
