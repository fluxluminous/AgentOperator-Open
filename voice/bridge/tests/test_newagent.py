"""Create a new agent from the app (app/newagent.py).

Only a paired device may browse folders or create; the tap is the approval, logged with the
device; the right fleet command runs on this Mac or over ssh on another; a launch that fails
returns what the agent's screen showed. No test runs fleet.py or ssh: a fake stands in.
"""

import json

from app import newagent
from app import remote as remote_mod

from test_sessions import client  # noqa: F401  (fixture)


def paired(c, name="iPhone"):
    dev, token = c.app.state.devices.add(name)
    return dev, {"Authorization": f"Device {token}"}


NEW = ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"]  # claude 2.1.3xx
OLD = ["acceptEdits", "bypassPermissions", "default", "plan"]                     # an older CLI


def info(modes=NEW, default="manual", **suggested):
    """What fleet.py permission-modes prints on a Mac."""
    return {"machine": "x", "modes": list(modes), "default": default,
            "suggested": suggested or {"mode": default, "source": "launcher_default"}}


class FakeFleet:
    """Stands in for fleet.py. `modes` answers `permission-modes`: one answer for every Mac, a
    dict of answers by Mac name, or a string (a fleet too old to know the command). Those
    reads are kept in `asked`, everything else in `calls`."""

    def __init__(self, c, reply=None, rc=0, modes=None):
        self.calls, self.asked, self.reply, self.rc = [], [], reply or {}, rc
        self.modes = info() if modes is None else modes
        c.app.state.fleet_exec = self

    async def __call__(self, target, machine, args, timeout):
        if args[0] == "permission-modes":
            self.asked.append({"target": target, "machine": machine})
            r = self.modes
            if isinstance(r, dict) and "modes" not in r:
                r = r[machine]
            return (0, json.dumps(r)) if isinstance(r, dict) else (2, r)
        self.calls.append({"target": target, "machine": machine, "args": list(args), "timeout": timeout})
        r = self.reply(args) if callable(self.reply) else self.reply
        return self.rc, r if isinstance(r, str) else json.dumps(r)


def cleanup(c):
    if hasattr(c.app.state, "fleet_exec"):
        del c.app.state.fleet_exec


BODY = {"name": "Pantry", "cwd": "/Users/me/code/pantry", "model": "claude-new-9", "prompt": "Say hello"}


def test_unpaired_devices_are_refused_everywhere(client):  # noqa: F811
    c, m = client
    f = FakeFleet(c, {"path": "/Users/me/code", "parent": "/Users/me", "dirs": ["a"]})
    try:
        for hdr in ({}, {"Authorization": "Device not-a-token"}, {"Authorization": "Bearer x"}):
            assert c.get("/api/dirs", headers=hdr).status_code == 401
            assert c.post("/api/dirs", json={"path": "/Users/me", "name": "x"}, headers=hdr).status_code == 401
            assert c.get("/api/personas/modes", headers=hdr).status_code == 401
            r = c.post("/api/personas", json=BODY, headers=hdr)
            assert r.status_code == 401 and "not paired" in r.json()["detail"]
        assert f.calls == [] and f.asked == []  # nothing ran, nothing was even read
        assert not newagent.APPROVALS_LOG.exists() and not newagent.NEWAGENT_LAST.exists()
    finally:
        cleanup(c)


def test_paired_create_runs_fleet_here_and_logs_the_device(client):  # noqa: F811
    c, m = client
    dev, hdr = paired(c)
    f = FakeFleet(c, {"created": "Pantry", "session_id": "sid-123", "pane": "%4",
                      "cwd": "/Users/me/code/pantry", "harness": "claude", "model": "claude-new-9",
                      "first_prompt": "sent"})
    try:
        r = c.post("/api/personas", json=BODY, headers=hdr)
    finally:
        cleanup(c)
    assert r.status_code == 201, r.text
    assert r.json() == {"created": "Pantry", "session_id": "sid-123", "machine": m.machine,
                        "cwd": "/Users/me/code/pantry", "model": "claude-new-9",
                        "permission_mode": "manual", "first_prompt": "sent"}
    (call,) = f.calls
    assert call["target"] is None  # this Mac: no ssh
    # no mode in the request and no agent before it: what a plain launch gives on that Mac
    assert call["args"] == ["create", "Pantry", "/Users/me/code/pantry", "Say hello", "--model", "claude-new-9",
                            "--permission-mode", "manual"]
    (row,) = [json.loads(x) for x in newagent.APPROVALS_LOG.read_text().splitlines()]
    assert row["kind"] == "create_persona" and row["outcome"] == "allow"
    assert row["answered_via"] == "app" and row["device"] == {"id": dev["id"], "name": "iPhone"}
    assert "Pantry" in row["question"] and "asking before risky actions (permission mode manual)" in row["question"]
    assert row["permission_mode"] == "manual"
    assert hdr["Authorization"].split()[1] not in newagent.APPROVALS_LOG.read_text()


def test_paired_create_on_another_mac_goes_over_ssh(client, monkeypatch):  # noqa: F811
    c, m = client
    m.hosts_loader = lambda: {"workmac": "workmac@workmac"}
    m.remote_cache["workmac"] = {"ts": 9e12}
    _, hdr = paired(c)
    f = FakeFleet(c, {"created": "Pantry", "session_id": "sid-r1", "cwd": "/Users/alex/pantry"})
    try:
        r = c.post("/api/personas", json={**BODY, "machine": "workmac", "permission_mode": "bypassPermissions", "prompt": ""},
                   headers=hdr)
        assert r.status_code == 201 and r.json()["machine"] == "workmac" and r.json()["permission_mode"] == "bypassPermissions"
        (call,) = f.calls
        assert call["target"] == "workmac@workmac" and call["machine"] == "workmac"
        assert f.asked == [{"target": "workmac@workmac", "machine": "workmac"}]  # that Mac's own list
        # The empty prompt keeps its positional slot; the mode is an explicit flag.
        assert call["args"] == ["create", "Pantry", "/Users/me/code/pantry", "", "--model", "claude-new-9",
                                "--permission-mode", "bypassPermissions"]
        assert "workmac" not in m.remote_cache  # the next roster asks workmac again
        assert c.post("/api/personas", json={**BODY, "machine": "nomac"}, headers=hdr).status_code == 404
        assert len(f.calls) == 1
    finally:
        cleanup(c)
    row = json.loads(newagent.APPROVALS_LOG.read_text().splitlines()[0])
    assert row["target_machine"] == "workmac" and "working without asking (permission mode bypassPermissions)" in row["question"]


async def test_the_remote_command_is_quoted(monkeypatch):
    seen = {}

    async def fake_ssh(target, script, timeout=10, deadline=None):
        seen.update(target=target, script=script, timeout=timeout)
        return 0, "{}"
    monkeypatch.setattr(remote_mod, "ssh", fake_ssh)
    rc, out = await REAL_EXEC("workmac@workmac", "workmac", ["create", "A", "/x y", "it's; rm -rf ~", "--skip-permissions"], 30)
    assert seen["target"] == "workmac@workmac" and seen["timeout"] == 30
    assert seen["script"] == ("python3 ~/code/AgentOperator/fleet/fleet.py create A '/x y' "
                              "'it'\"'\"'s; rm -rf ~' --skip-permissions")


REAL_EXEC = newagent.fleet_exec  # captured at import, before conftest swaps in the refusing fake


def test_bad_input_is_refused_in_plain_words(client):  # noqa: F811
    c, m = client
    _, hdr = paired(c)
    f = FakeFleet(c, {"created": "x", "session_id": "s"})
    try:
        for patch, word in (({"name": "has space"}, "Name"), ({"name": ""}, "Name"), ({"cwd": " "}, "folder"),
                            ({"model": "bad model;"}, "model"), ({"permissions": "yolo"}, "permissions"),
                            ({"permission_mode": "yolo"}, "permission mode"),
                            ({"permission_mode": "default"}, "permission mode"),  # not this CLI's name for it
                            ({"permission_mode": "plan --dangerously-skip-permissions"}, "permission mode"),
                            ({"permission_mode": "--dangerously-skip-permissions"}, "permission mode")):
            r = c.post("/api/personas", json={**BODY, **patch}, headers=hdr)
            assert r.status_code == 422 and word in r.json()["detail"], patch
        assert f.calls == [] and not newagent.APPROVALS_LOG.exists()
    finally:
        cleanup(c)


def test_a_failed_launch_returns_the_screen_text(client):  # noqa: F811
    c, m = client
    _, hdr = paired(c)
    screen = "Do you trust the files in this folder?\n> 1. Yes, proceed\n  2. No, exit"
    f = FakeFleet(c, {"error": "The agent did not start. Its screen is below.", "screen": screen})
    try:
        r = c.post("/api/personas", json=BODY, headers=hdr)
        assert r.status_code == 502
        assert r.json() == {"detail": "The agent did not start. Its screen is below.", "screen": screen}
        assert "tmux" not in r.text
        f.reply = {"error": "persona 'Pantry' already exists"}
        r = c.post("/api/personas", json=BODY, headers=hdr)
        assert r.status_code == 409 and "already exists" in r.json()["detail"]
        f.reply = {"error": "no such directory: /Users/me/code/pantry"}
        assert c.post("/api/personas", json=BODY, headers=hdr).status_code == 422
        f.reply, f.rc = "ssh: connect to host workmac port 22: Operation timed out", 255
        r = c.post("/api/personas", json=BODY, headers=hdr)
        assert r.status_code == 502 and "Could not reach" in r.json()["detail"]
        f.reply, f.rc = "timeout", 124
        assert "too long" in c.post("/api/personas", json=BODY, headers=hdr).json()["detail"]
    finally:
        cleanup(c)


def test_folder_listing_and_recent_folders(client):  # noqa: F811
    c, m = client
    m.hosts_loader = lambda: {"workmac": "workmac@workmac"}
    _, hdr = paired(c)
    f = FakeFleet(c, lambda args: {"path": args[1] if len(args) > 1 else "/Users/me/code",
                                   "parent": "/Users/me", "dirs": ["pantry", "Zeta"]})
    m._last_rows = [
        {"machine": m.machine, "cwd": "/Users/me/code/old", "last_active": 10},
        {"machine": m.machine, "cwd": "/Users/me/code/new", "last_active": 99},
        {"machine": m.machine, "cwd": "/Users/me/code/new", "last_active": 50},
        {"machine": m.machine, "cwd": str(m.scratch_root / "x"), "last_active": 100, "scratch": True},
        {"machine": m.machine, "cwd": "/Users/me/.agentoperator/fleet", "last_active": 100, "internal": True},
        {"machine": "workmac", "cwd": "/Users/alex/proj", "last_active": 70},
    ]
    try:
        r = c.get("/api/dirs", headers=hdr)
        assert r.status_code == 200
        assert r.json() == {"machine": m.machine, "path": "/Users/me/code", "parent": "/Users/me",
                            "dirs": ["pantry", "Zeta"], "recent": ["/Users/me/code/new", "/Users/me/code/old"]}
        assert f.calls[-1]["args"] == ["dirs"] and f.calls[-1]["target"] is None
        r = c.get("/api/dirs", params={"machine": "workmac", "path": "/Users/alex"}, headers=hdr)
        assert r.json()["path"] == "/Users/alex" and r.json()["recent"] == []  # recents only at the top
        assert f.calls[-1] == {"target": "workmac@workmac", "machine": "workmac", "args": ["dirs", "/Users/alex"], "timeout": 20}
        assert c.get("/api/dirs", params={"machine": "workmac"}, headers=hdr).json()["recent"] == ["/Users/alex/proj"]
        assert c.get("/api/dirs", params={"machine": "nomac"}, headers=hdr).status_code == 404
        # New folder
        f.reply = {"path": "/Users/me/code/Fresh", "parent": "/Users/me/code", "dirs": []}
        r = c.post("/api/dirs", json={"path": "/Users/me/code", "name": " Fresh "}, headers=hdr)
        assert r.status_code == 201 and r.json()["path"] == "/Users/me/code/Fresh"
        assert f.calls[-1]["args"] == ["mkdir", "/Users/me/code", "Fresh"]
        f.reply = {"error": "'Fresh' already exists there."}
        r = c.post("/api/dirs", json={"path": "/Users/me/code", "name": "Fresh"}, headers=hdr)
        assert r.status_code == 400 and "already exists" in r.json()["detail"]
    finally:
        cleanup(c)


def test_a_revoked_device_can_no_longer_create(client):  # noqa: F811
    c, m = client
    dev, hdr = paired(c)
    f = FakeFleet(c, {"created": "Pantry", "session_id": "s1"})
    try:
        assert c.post("/api/personas", json=BODY, headers=hdr).status_code == 201
        assert c.app.state.devices.revoke(dev["id"])
        assert c.post("/api/personas", json=BODY, headers=hdr).status_code == 401
        assert len(f.calls) == 1
    finally:
        cleanup(c)


# ---- the permission mode: that Mac's own list, and "the same as the last agent"

def test_modes_come_from_the_target_mac_and_default_to_its_own(client):  # noqa: F811
    c, m = client
    m.hosts_loader = lambda: {"workmac": "workmac@workmac"}
    _, hdr = paired(c)
    f = FakeFleet(c, modes={m.machine: info(NEW, "bypassPermissions"),  # this Mac's Claude defaults to bypass
                            "workmac": info(OLD, "default", mode="plan", source="last_started", name="Newsletter", at=50)})
    try:
        r = c.get("/api/personas/modes", headers=hdr)
        assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
        assert r.json() == {"machine": m.machine, "modes": NEW, "default": "bypassPermissions",
                            "selected": "bypassPermissions", "source": "launcher_default", "from": "",
                            "from_machine": "", "at": 0}
        r = c.get("/api/personas/modes", params={"machine": "workmac"}, headers=hdr).json()
        assert r["modes"] == OLD and (r["selected"], r["source"], r["from"]) == ("plan", "last_started", "Newsletter")
        assert f.asked[-1] == {"target": "workmac@workmac", "machine": "workmac"}
        assert c.get("/api/personas/modes", params={"machine": "nomac"}, headers=hdr).status_code == 404
        assert f.calls == []  # reading the choices creates nothing
    finally:
        cleanup(c)


def test_the_next_agent_starts_like_the_last_one_made_here(client):  # noqa: F811
    c, m = client
    m.hosts_loader = lambda: {"workmac": "workmac@workmac"}
    _, hdr = paired(c)
    f = FakeFleet(c, {"created": "x", "session_id": "s"},
                  modes={m.machine: info(), "workmac": info(OLD, "default", mode="plan", source="last_started", name="Newsletter", at=50)})
    try:
        assert c.get("/api/personas/modes", headers=hdr).json()["selected"] == "manual"
        r = c.post("/api/personas", json={**BODY, "permission_mode": "acceptEdits"}, headers=hdr)
        assert r.status_code == 201 and r.json()["permission_mode"] == "acceptEdits"
        rec = json.loads(newagent.NEWAGENT_LAST.read_text())
        assert (rec["mode"], rec["name"], rec["machine"], rec["via"]) == ("acceptEdits", "Pantry", m.machine, "app")
        # the sheet now opens on that mode, on every Mac that has it, and says where it came from
        for mach in (m.machine, "workmac"):
            r = c.get("/api/personas/modes", params={"machine": mach}, headers=hdr).json()
            assert (r["selected"], r["source"], r["from"], r["from_machine"]) == ("acceptEdits", "last_created", "Pantry", m.machine)
        # a create that names no mode gets the same default, decided here and not by the page
        r = c.post("/api/personas", json={**BODY, "name": "Two", "machine": "workmac"}, headers=hdr)
        assert r.json()["permission_mode"] == "acceptEdits" and f.calls[-1]["args"][-2:] == ["--permission-mode", "acceptEdits"]
        # the same mode under the other Mac's name for it
        assert c.post("/api/personas", json={**BODY, "name": "Three", "permission_mode": "manual"}, headers=hdr).status_code == 201
        r = c.get("/api/personas/modes", params={"machine": "workmac"}, headers=hdr).json()
        assert (r["selected"], r["source"]) == ("default", "last_created")
        # a last mode the other Mac does not have: that Mac's own answer
        assert c.post("/api/personas", json={**BODY, "name": "Four", "permission_mode": "dontAsk"}, headers=hdr).status_code == 201
        r = c.get("/api/personas/modes", params={"machine": "workmac"}, headers=hdr).json()
        assert (r["selected"], r["source"], r["from"]) == ("plan", "last_started", "Newsletter")
        # an agent's create_persona on that Mac, later than ours, is the last agent there
        f.modes["workmac"] = info(OLD, "default", mode="bypassPermissions", source="last_created", name="Bot", at=9e12)
        r = c.get("/api/personas/modes", params={"machine": "workmac"}, headers=hdr).json()
        assert (r["selected"], r["source"], r["from"]) == ("bypassPermissions", "last_created", "Bot")
    finally:
        cleanup(c)


def test_a_failed_or_refused_create_is_not_remembered(client):  # noqa: F811
    c, m = client
    _, hdr = paired(c)
    FakeFleet(c, {"error": "The agent did not start. Its screen is below.", "screen": "x"})
    try:
        assert c.post("/api/personas", json={**BODY, "permission_mode": "bypassPermissions"}, headers=hdr).status_code == 502
        assert c.post("/api/personas", json={**BODY, "permission_mode": "yolo"}, headers=hdr).status_code == 422
        assert not newagent.NEWAGENT_LAST.exists()
    finally:
        cleanup(c)


def test_a_mac_that_cannot_list_modes_gets_no_mode_flag(client):  # noqa: F811
    c, m = client
    _, hdr = paired(c)
    f = FakeFleet(c, {"created": "Pantry", "session_id": "s1"}, modes="usage: fleet.py <command>")  # an older fleet
    try:
        r = c.get("/api/personas/modes", headers=hdr)
        assert r.status_code == 200 and r.json()["modes"] == [] and r.json()["selected"] == "" and r.json()["note"]
        r = c.post("/api/personas", json=BODY, headers=hdr)
        assert r.status_code == 201 and r.json()["permission_mode"] == ""
        assert f.calls[-1]["args"] == ["create", "Pantry", "/Users/me/code/pantry", "Say hello", "--model", "claude-new-9"]
        assert not newagent.NEWAGENT_LAST.exists()
        # a chosen mode cannot be checked there, so nothing is created
        n = len(f.calls)
        r = c.post("/api/personas", json={**BODY, "permission_mode": "bypassPermissions"}, headers=hdr)
        assert r.status_code == 502 and "nothing was created" in r.json()["detail"] and len(f.calls) == n
        # a Mac whose Claude lists nothing: the same
        f.modes = info([], "")
        newagent._modes_cache.clear()
        assert c.post("/api/personas", json={**BODY, "permission_mode": "manual"}, headers=hdr).status_code == 422
        assert len(f.calls) == n
    finally:
        cleanup(c)


def test_a_page_from_before_modes_still_creates(client):  # noqa: F811
    c, m = client
    _, hdr = paired(c)
    f = FakeFleet(c, {"created": "Pantry", "session_id": "s1"}, modes=info(OLD, "default"))
    try:
        assert c.post("/api/personas", json={**BODY, "permissions": "ask"}, headers=hdr).json()["permission_mode"] == "default"
        assert f.calls[-1]["args"][-2:] == ["--permission-mode", "default"]
        assert c.post("/api/personas", json={**BODY, "permissions": "bypass"}, headers=hdr).json()["permission_mode"] == "bypassPermissions"
        assert f.calls[-1]["args"][-2:] == ["--permission-mode", "bypassPermissions"]
        assert len(f.asked) == 1  # the list read for the first create is trusted for the second
    finally:
        cleanup(c)


def test_suggest_order():
    last = {"mode": "acceptEdits", "name": "Pantry", "machine": "studiomac", "at": 100}
    started = {"mode": "plan", "source": "last_started", "name": "Newsletter", "at": 500}
    assert newagent.suggest(info(NEW, "manual", **started), last)["mode"] == "acceptEdits"  # 1 beats 2 whatever the times
    assert newagent.suggest(info(NEW, "manual", **started), {})["mode"] == "plan"            # 2
    assert newagent.suggest(info(NEW, "manual"), {})["source"] == "launcher_default"         # 3
    assert newagent.suggest(info(NEW, "manual", mode="nope", source="last_started"), {}) == {"mode": "manual", "source": "launcher_default"}
    assert newagent.suggest({"modes": [], "default": "", "suggested": {}}, last)["mode"] == ""
    assert newagent.mode_words("futureMode") == "in permission mode futureMode"
    # a Mac whose default was chosen at setup preselects it, ahead of the last agent made
    mac = info(NEW, "manual", mode="bypassPermissions", source="mac_setting", machine="studiomac")
    assert newagent.suggest(mac, last)["mode"] == "bypassPermissions"
    assert newagent.suggest(mac, last)["source"] == "mac_setting"
