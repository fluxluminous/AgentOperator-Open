"""Add a Mac from the app (app/addmac.py). No test reaches a Mac, runs an installer, gh or a
real command here: a fake Mac (transport), a fake "here" and a fake key pusher stand in. The
password key exchange is driven through a real pseudo terminal against a fake ssh."""

import asyncio
import base64
import json
import logging
import sys
import textwrap

import pytest

from app import addmac as am
from app import remote as remote_mod

from test_sessions import client  # noqa: F401  (fixture)

BLOB = base64.b64encode(b"\x00\x00\x00\x0bssh-ed25519" + bytes(range(36))).decode()
ORIGIN = "git@github.com:someone/AgentOperator.git"
PASSWORD = "correct horse 7"
CODE = "abcDEF123#state-xyz"
TOKEN = "sk-ant-oat01-" + "Q" * 60 + "_x-Y"
URL = "https://claude.ai/oauth/authorize?code=true&client_id=abc&state=s1"


def paired(c, name="iPhone"):
    dev, token = c.app.state.devices.add(name)
    return dev, {"Authorization": f"Device {token}"}


class Mac:
    """The Mac being added: answers each script by what it does. Records every script, its
    target (None: run here) and its stdin."""

    def __init__(self, **kw):
        self.calls = []
        self.o = {"reach": "ok", "clt": "/Library/Developer/CommandLineTools", "git": "git version 2.50.1",
                  "py": "3.9.6", "claude": "/Users/x/.local/bin/claude", "tmux": "/opt/homebrew/bin/tmux",
                  "repo": "", "mark": "", "github": "Hi someone! You've successfully authenticated",
                  "auth": {"login_usable": True}, "screen": "", "install_rc": 0, "ghkey": ""}
        self.o.update(kw)

    def __call__(self, target):
        mac = self

        class T:
            async def run(self, script, timeout=30, stdin=None):
                mac.calls.append((target, script, stdin))
                return mac.answer(script, stdin)
        return T()

    def scripts(self, word):
        return [s for _, s, _ in self.calls if word in s]

    def answer(self, s, stdin):
        o = self.o
        if "AO_REACH" in s:
            if o["reach"] == "ok":
                return 0, "AO_REACH\nStudio Mac\nstudio\n", ""
            return 255, "", o["reach"]
        if "@@MARK" in s:
            parts = ["@@MARK", o["mark"], "@@CLT", o["clt"] or "none"]
            if o["clt"]:
                parts += ["@@GIT", o["git"], "@@PY", o["py"]]
            parts += ["@@CLAUDE", o["claude"], "@@TMUX", o["tmux"], "@@REPO", o["repo"], "@@GHKEY", o["ghkey"], "@@END"]
            return 0, "\n".join(parts) + "\n", ""
        if "curl -fsSL" in s:
            o["claude"] = "/Users/x/.local/bin/claude"
            return 0, "/Users/x/.local/bin/claude\n", ""
        if "git clone" in s:
            return 0, "AO_OK\n", ""
        if "git@github.com" in s:
            return 0, o["github"] + "\n", ""
        if "--dry-run" in s or "install.sh" in s or "install_updater.sh" in s:
            return o["install_rc"], "hooks: wired\nmcp: fleet registered\n", ""
        if "hosts add" in s:
            return 0, "added\nAO_OK\n", ""
        if "fleet.py auth" in s or "claude auth status" in s:
            return 0, json.dumps(o["auth"]), ""
        if "new-session -d -s ao-signin" in s:
            return 0, "AO_OK\n", ""
        if "capture-pane" in s:
            return 0, o["screen"], ""
        if "load-buffer" in s:
            if self.o.get("after_code"):
                self.o["screen"] = self.o["after_code"]
            return 0, "AO_OK\n", ""
        if "kill-session" in s:
            return 0, "", ""
        if "security -i" in s:
            return 0, "AO_OK\n", ""
        if "ssh-keygen -q" in s:
            return 0, "ssh-ed25519 AAAAnewkey agentoperator studio\n", ""
        return 0, "", ""


class Here:
    def __init__(self, resolve=None):
        self.calls = []
        self.resolve = resolve or {}

    async def __call__(self, argv, timeout=30):
        self.calls.append(list(argv))
        if argv[:2] == [am.SSH_BIN, "-G"]:
            return 0, f"user x\nhostname {self.resolve.get(argv[2], argv[2].split('@')[-1])}\nport 22\n", ""
        if argv[:2] == ["ssh-keygen", "-F"]:
            return 0, f"# Host github.com found: line 4\ngithub.com ssh-ed25519 {BLOB}\n", ""
        if argv[:2] == ["ssh-keygen", "-lF"]:
            return 0, "studiomac ED25519 SHA256:abcdefIdentity\n", ""
        if "remote" in argv and "get-url" in argv:
            return 0, ORIGIN + "\n", ""
        return 0, "ok\n", ""


@pytest.fixture
def rig(client, monkeypatch, tmp_path):  # noqa: F811
    c, _m = client
    monkeypatch.setattr(am, "GITHUB_FP", {"ssh-ed25519": am.fingerprint(BLOB)})
    hosts = tmp_path / "hosts.json"
    hosts.write_text(json.dumps({"sparemac": {"ssh": "sparemac"}, "workmac": {"ssh": "workmac@workmac"}}))
    monkeypatch.setattr(remote_mod, "HOSTS", hosts)
    monkeypatch.setattr(am, "our_public_key", lambda: "ssh-ed25519 AAAAlittle studiomac")
    mac, here = Mac(), Here()
    pushed = []

    async def pusher(target, password, key):
        pushed.append((target, password, key))
        return "ok" if password == PASSWORD else "wrong_password"
    c.app.state.addmac_transport = mac
    c.app.state.addmac_here = here
    c.app.state.addmac_pusher = pusher
    dev, auth = paired(c)
    yield c, mac, here, pushed, auth
    for k in ("addmac", "addmac_transport", "addmac_here", "addmac_pusher"):
        if hasattr(c.app.state, k):
            delattr(c.app.state, k)


def wait(c, jid, auth, until=("done", "failed", "needs", "cancelled")):
    for _ in range(300):
        j = c.get(f"/api/macs/add/{jid}", headers=auth).json()
        if j["state"] in until:
            return j
        c.portal.call(asyncio.sleep, 0.01)
    raise AssertionError("the add never settled")


def start(c, auth, name="studio", target="studio@studiomac", dry=False):
    r = c.post("/api/macs/add", json={"name": name, "target": target, "dry_run": dry}, headers=auth)
    assert r.status_code == 202, r.text
    return wait(c, r.json()["id"], auth)


def states(j):
    return {s["id"]: s["state"] for s in j["steps"]}


def log_rows(c):
    p = am.APPROVALS_LOG
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


# -- the gate and the guards -------------------------------------------------------------
def test_every_route_needs_a_paired_device(rig):
    c, mac, here, pushed, auth = rig
    assert c.get("/api/macs/add").status_code == 401
    assert c.post("/api/macs/add", json={"name": "studio", "target": "studio"}).status_code == 401
    assert c.get("/api/macs/add/abc").status_code == 401
    assert c.post("/api/macs/add/abc/answer", json={"kind": "retry"}).status_code == 401
    assert c.delete("/api/macs/add/abc").status_code == 401
    assert mac.calls == [] and here.calls == []


@pytest.mark.parametrize("name,target,why", [
    ("sparemac", "travelmac@sparemac", "already in the fleet as sparemac"),
    ("bakery", "sparemac", "already in the fleet as sparemac"),
    ("bakery", "travelmac@100.64.0.10", "already in the fleet as sparemac"),  # same Mac by its address
    ("kiosk", "kiosk@readingroom", "marked as a live installation"),
])
def test_installations_and_members_are_refused_before_anything_is_reached(rig, tmp_path, name, target, why):
    c, mac, here, pushed, auth = rig
    am.INSTALLATIONS.write_text(json.dumps({"names": ["readingroom"]}))
    here.resolve = {"sparemac": "100.64.0.10", "travelmac@100.64.0.10": "100.64.0.10"}
    j = start(c, auth, name, target)
    assert j["state"] == "failed" and why in j["steps"][0]["say"]
    assert mac.calls == []  # not one command ran on that Mac


def test_bad_names_and_this_mac(rig):
    c, mac, here, pushed, auth = rig
    assert "Name:" in start(c, auth, "no spaces please", "x")["steps"][0]["say"]
    assert "How to reach it" in start(c, auth, "ok", "-oProxyCommand=evil")["steps"][0]["say"]
    me = c.app.state.mgr.machine
    j = start(c, auth, "again", f"me@{me}")
    assert j["state"] == "failed" and "this Mac" in j["steps"][0]["say"] and mac.calls == []


# -- a whole add --------------------------------------------------------------------------
def test_a_mac_this_mac_can_reach_is_added_step_by_step(rig, monkeypatch):
    c, mac, here, pushed, auth = rig
    monkeypatch.setitem(am.site.SITE, "bridge_url", "https://studiomac.example.ts.net:8444")
    j = start(c, auth)
    assert j["state"] == "done", [s for s in j["steps"] if s["state"] != "ok"]
    assert set(states(j).values()) == {"ok"}
    assert "Its identity: SHA256:abcdefIdentity" in j["steps"][1]["say"]
    targets = {t for t, _, _ in mac.calls}
    assert targets == {"studio@studiomac"}
    gh = mac.calls[[i for i, (_, s, _) in enumerate(mac.calls) if "git@github.com" in s][0]]
    assert f"github.com ssh-ed25519 {BLOB}" in gh[2].decode()  # GitHub's verified key, handed on
    clone = mac.scripts("git clone")[0]
    assert "core.sshCommand" in clone and ORIGIN in clone
    assert mac.scripts("fleet/install.sh") and mac.scripts("fleet/install_updater.sh")
    assert not [s for s in mac.scripts("--dry-run")]
    reg = mac.scripts("hosts add")[0]
    assert f"hosts add {c.app.state.mgr.machine}" in reg and "approvals_url" in reg
    assert any(a[-4:] == ["hosts", "add", "studio", "studio@studiomac"] for a in here.calls)
    assert log_rows(c)[-1]["state"] == "done" and log_rows(c)[-1]["mac"] == "studio"
    for word in ("reboot", "shutdown", "logout", "tailscale", "systemsetup", "sudo ", "sshd_config", "launchctl unload"):
        assert not any(word in s for _, s, _ in mac.calls), word


def test_only_one_add_at_a_time(rig):
    c, mac, here, pushed, auth = rig
    mac.o["reach"] = "Permission denied (publickey,password,keyboard-interactive)."
    j = start(c, auth)
    assert j["state"] == "needs"
    r = c.post("/api/macs/add", json={"name": "other", "target": "other"}, headers=auth)
    assert r.status_code == 409 and "still being added" in r.json()["detail"]
    assert c.delete(f"/api/macs/add/{j['id']}", headers=auth).json()["state"] == "cancelled"
    assert c.post("/api/macs/add", json={"name": "other", "target": "other"}, headers=auth).status_code == 202


# -- the first key exchange --------------------------------------------------------------
def test_no_key_yet_asks_for_the_password_once_and_never_keeps_it(rig, caplog):
    c, mac, here, pushed, auth = rig
    caplog.set_level(logging.DEBUG)
    mac.o["reach"] = "Permission denied (publickey,password,keyboard-interactive)."
    j = start(c, auth)
    assert j["state"] == "needs" and j["need"]["kind"] == "password" and j["need"]["account"] == "studio"
    assert j["need"]["key"] == "ssh-ed25519 AAAAlittle studiomac"
    r = c.post(f"/api/macs/add/{j['id']}/answer", json={"kind": "password", "password": "wrong"}, headers=auth).json()
    assert r["ok"] is False and "not accepted" in r["why"]
    mac.o["reach"] = "ok"
    r = c.post(f"/api/macs/add/{j['id']}/answer", json={"kind": "password", "password": PASSWORD}, headers=auth)
    assert r.status_code == 200 and r.json()["ok"] is True
    j = wait(c, j["id"], auth)
    assert j["state"] == "done"
    assert pushed[-1] == ("studio@studiomac", PASSWORD, "ssh-ed25519 AAAAlittle studiomac")
    assert j["steps"][1]["say"].startswith("Added this Mac's key there. Reached Studio Mac as studio.")
    seen = json.dumps(j) + caplog.text + am.APPROVALS_LOG.read_text() + json.dumps(mac.calls, default=str)
    assert PASSWORD not in seen and "wrong" not in json.dumps(j)


@pytest.mark.parametrize("err,words", [
    ("ssh: connect to host studiomac port 22: Connection refused", "Remote Login is off"),
    ("ssh: Could not resolve hostname studiomac: nodename nor servname provided", "No Mac by that name"),
    ("ssh: connect to host studiomac port 22: Operation timed out", "Is it awake and on Tailscale"),
    ("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@", "identity is not the one"),
])
def test_ssh_failures_are_said_plainly_and_settings_are_never_touched(rig, err, words):
    c, mac, here, pushed, auth = rig
    mac.o["reach"] = err
    j = start(c, auth)
    assert j["state"] == "failed" and words in j["steps"][1]["say"] and len(mac.calls) == 1


FAKE_SSH = textwrap.dedent("""
    import sys, termios, tty
    sys.stdout.write("studio@studiomac's password: "); sys.stdout.flush()
    fd = sys.stdin.fileno(); old = termios.tcgetattr(fd)
    new = termios.tcgetattr(fd); new[3] &= ~termios.ECHO; termios.tcsetattr(fd, termios.TCSANOW, new)
    pw = sys.stdin.readline().rstrip("\\n")
    termios.tcsetattr(fd, termios.TCSANOW, old)
    if pw == sys.argv[1]:
        print("\\nAO_KEY_OK")
    else:
        sys.stdout.write("\\nPermission denied, please try again.\\nstudio@studiomac's password: "); sys.stdout.flush()
        sys.stdin.readline()
""")


def test_the_password_is_typed_into_the_ssh_prompt_through_a_pseudo_terminal(tmp_path):
    fake = tmp_path / "fake_ssh.py"
    fake.write_text(FAKE_SSH)
    argv = [sys.executable, str(fake), "s3cret"]
    assert am._push_key_blocking(argv, "s3cret", 10) == "ok"
    assert am._push_key_blocking(argv, "nope", 10) == "wrong_password"
    script = am.key_script("ssh-ed25519 AAAA x@y")
    assert "authorized_keys" in script and "grep -qxF" in script and "s3cret" not in script
    assert ">> ~/.ssh/authorized_keys" in script and "> ~/.ssh/authorized_keys" not in script.replace(">>", "")


# -- what that Mac lacks -------------------------------------------------------------------
@pytest.mark.parametrize("over,words", [
    ({"mark": "yes"}, "live installation"),
    ({"clt": ""}, "command line tools are not on that Mac"),
    ({"git": "You have not agreed to the Xcode license agreements."}, "Xcode license"),
    ({"repo": "git@github.com:other/Thing.git"}, "is something else"),
])
def test_what_that_mac_lacks_stops_the_add_in_plain_words(rig, over, words):
    c, mac, here, pushed, auth = rig
    mac.o.update(over)
    j = start(c, auth)
    assert j["state"] == "failed" and words in j["steps"][2]["say"]
    assert not mac.scripts("git clone") and not mac.scripts("install.sh")


def test_git_and_python_are_never_run_without_apples_tools():
    # Without the command line tools, /usr/bin/git pops an install window on that Mac's screen.
    mac = Mac()
    asyncio.run(am.AddMac(None, transport=mac)._run(am.Job("s", "s", False, {}, "here"), "true"))
    j = am.Job("s", "s@s", False, {}, "here")
    b = am.AddMac(type("M", (), {"machine": "here", "remote_cache": {}})(), transport=mac, here_cmd=Here())
    asyncio.run(b.s_inspect(j))
    script = mac.scripts("@@MARK")[0]
    assert script.index("if xcode-select -p") < script.index("git --version") < script.index("python3 -c")


def test_github_refusal_makes_a_read_only_key_and_can_add_it_for_him(rig, monkeypatch):
    c, mac, here, pushed, auth = rig
    monkeypatch.setattr(am.shutil, "which", lambda n: "/opt/homebrew/bin/gh" if n == "gh" else None)
    mac.o["github"] = "git@github.com: Permission denied (publickey)."
    j = start(c, auth)
    n = j["need"]
    assert j["state"] == "needs" and n["kind"] == "github_key" and n["repo"] == "someone/AgentOperator"
    assert n["can_add"] is True and n["link"].endswith("/someone/AgentOperator/settings/keys/new")
    r = c.post(f"/api/macs/add/{j['id']}/answer", json={"kind": "github_key", "action": "make"}, headers=auth).json()
    assert r["job"]["need"]["key"].startswith("ssh-ed25519 AAAAnewkey")
    assert "github_key" in mac.scripts("ssh-keygen -q")[0] and "~/.ssh" not in mac.scripts("ssh-keygen -q")[0]
    mac.o["github"] = "Hi someone! You've successfully authenticated"
    c.post(f"/api/macs/add/{j['id']}/answer", json={"kind": "github_key", "action": "add_for_me"}, headers=auth)
    j = wait(c, j["id"], auth)
    gh = next(a for a in here.calls if a[0] == "gh")
    assert gh[1:3] == ["api", "repos/someone/AgentOperator/keys"] and "read_only=true" in gh
    assert j["state"] == "done" and "-i $HOME/.agentoperator/fleet/github_key" in mac.scripts("git clone")[0]


def test_claude_code_missing_is_installed_on_his_tap(rig):
    c, mac, here, pushed, auth = rig
    mac.o["claude"] = ""
    j = start(c, auth)
    assert j["state"] == "needs" and j["need"]["kind"] == "install_claude" and not mac.scripts("install.sh")
    c.post(f"/api/macs/add/{j['id']}/answer", json={"kind": "install_claude"}, headers=auth)
    assert wait(c, j["id"], auth)["state"] == "done" and mac.scripts("https://claude.ai/install.sh")


def test_a_failed_step_can_be_tried_again(rig):
    c, mac, here, pushed, auth = rig
    mac.o["install_rc"] = 1
    j = start(c, auth)
    assert j["state"] == "failed" and states(j)["install"] == "failed"
    mac.o["install_rc"] = 0
    c.post(f"/api/macs/add/{j['id']}/answer", json={"kind": "retry"}, headers=auth)
    assert wait(c, j["id"], auth)["state"] == "done"


# -- signing that Mac in to Claude -----------------------------------------------------------
def test_sign_in_with_a_long_lived_token_relays_the_link_and_the_code_and_keeps_the_token_secret(rig, caplog):
    c, mac, here, pushed, auth = rig
    caplog.set_level(logging.DEBUG)
    mac.o["auth"] = {"login_usable": False, "token_file": False, "why": "no Claude login is readable"}
    j = start(c, auth)
    assert j["state"] == "needs" and j["need"]["kind"] == "signin"
    mac.o["screen"] = f" Browser didn't open? Use the url below to sign in\n\x1b]8;;{URL}\x1b\\{URL[:40]}\x1b]8;;\x1b\\\n Paste code here if prompted >"
    mac.o["after_code"] = f"Your OAuth token (valid for 1 year):\n\n{TOKEN[:30]}\n{TOKEN[30:]}\n\nStore this token securely."
    r = c.post(f"/api/macs/add/{j['id']}/answer", json={"kind": "signin", "method": "token"}, headers=auth).json()
    n = r["job"]["need"]
    assert n["kind"] == "signin_code" and n["url"] == URL
    start_script = mac.scripts("new-session -d -s ao-signin")[0]
    assert "claude setup-token" in start_script and "BROWSER=true" in start_script
    mac.o["auth"] = {"login_usable": False, "token_file": True, "token_in": "keychain"}
    r = c.post(f"/api/macs/add/{j['id']}/answer", json={"kind": "signin_code", "code": CODE}, headers=auth)
    assert r.status_code == 200 and r.json()["ok"] is True
    j = wait(c, j["id"], auth)
    assert j["state"] == "done" and "long-lived token" in j["steps"][-1]["say"]
    paste = next(x for x in mac.calls if "load-buffer" in x[1])
    assert paste[2] == CODE.encode() and CODE not in paste[1]  # the code goes on stdin, never argv
    store = next(x for x in mac.calls if "security -i" in x[1])
    assert TOKEN not in store[1] and store[2].decode().startswith("add-generic-password -U -s agentoperator-claude-token")
    assert TOKEN in store[2].decode()
    kill = [i for i, x in enumerate(mac.calls) if "kill-session" in x[1]]
    assert kill and kill[-1] < mac.calls.index(store)  # its screen is gone before anything else
    scripts = json.dumps([s for _, s, _ in mac.calls])
    seen = json.dumps(j) + caplog.text + am.APPROVALS_LOG.read_text() + scripts
    assert TOKEN not in seen and TOKEN[:30] not in seen and CODE not in seen


def test_sign_in_with_his_own_claude_account(rig):
    c, mac, here, pushed, auth = rig
    mac.o["auth"] = {"login_usable": False}
    j = start(c, auth)
    wrapped = "https://claude.ai/oauth/authorize?code=true&client_id=a\nbc-def&state=s1\n Paste code here if prompted >"
    mac.o["screen"] = " Use the url below to sign in (c to copy)\n" + wrapped
    r = c.post(f"/api/macs/add/{j['id']}/answer", json={"kind": "signin", "method": "login"}, headers=auth).json()
    assert r["job"]["need"]["url"] == "https://claude.ai/oauth/authorize?code=true&client_id=abc-def&state=s1"
    assert "claude auth login --claudeai" in mac.scripts("new-session -d -s ao-signin")[0]
    mac.o["after_code"] = "Login successful."
    mac.o["auth"] = {"login_usable": True}
    c.post(f"/api/macs/add/{j['id']}/answer", json={"kind": "signin_code", "code": CODE}, headers=auth)
    j = wait(c, j["id"], auth)
    assert j["state"] == "done" and "own Claude login" in j["steps"][-1]["say"] and not mac.scripts("security -i")


def test_a_code_that_is_not_a_code_is_refused(rig):
    c, mac, here, pushed, auth = rig
    mac.o["auth"] = {"login_usable": False}
    mac.o["screen"] = URL
    j = start(c, auth)
    c.post(f"/api/macs/add/{j['id']}/answer", json={"kind": "signin", "method": "login"}, headers=auth)
    r = c.post(f"/api/macs/add/{j['id']}/answer", json={"kind": "signin_code", "code": "a; rm -rf ~"}, headers=auth)
    assert r.json()["ok"] is False and not mac.scripts("load-buffer")


# -- dry run ---------------------------------------------------------------------------------
def test_a_dry_run_of_this_mac_runs_here_and_changes_nothing(rig):
    c, mac, here, pushed, auth = rig
    mac.o.update(repo=ORIGIN, auth={"loggedIn": True, "authMethod": "claude.ai"})
    me = c.app.state.mgr.machine
    j = start(c, auth, me, f"me@{me}", dry=True)
    assert j["state"] == "done", [s for s in j["steps"] if s["state"] != "ok"]
    assert {t for t, _, _ in mac.calls} == {None}  # run here, no ssh
    inst = [x for x in mac.calls if "--dry-run" in x[1]]
    assert len(inst) == 2 and inst[0][2].startswith(b"#!/bin/bash") and inst[1][2].startswith(b"#!/bin/bash")
    assert not mac.scripts("git clone") and not mac.scripts("hosts add") and not mac.scripts("fleet.py auth")
    assert not [a for a in here.calls if "hosts" in a]
    assert "Would add" in j["steps"][8]["say"] and "mktemp" in mac.scripts("git@github.com")[0]


# -- the pieces ----------------------------------------------------------------------------
def test_github_host_keys_are_only_handed_on_when_they_match_githubs_fingerprints(monkeypatch):
    monkeypatch.setattr(am, "GITHUB_FP", {"ssh-ed25519": am.fingerprint(BLOB)})
    other = base64.b64encode(b"\x00\x00\x00\x0bssh-ed25519" + bytes(36)).decode()
    text = f"|1|abc=|def= ssh-ed25519 {BLOB}\ngithub.com ssh-ed25519 {other}\n# comment\n"
    assert am.github_known_hosts(text) == f"github.com ssh-ed25519 {BLOB}\n"
    assert am.github_known_hosts(f"github.com ssh-ed25519 {other}\n") == ""


def test_repo_and_ssh_helpers():
    assert am.gh_repo("git@github.com:your-org/AgentOperator.git") == "your-org/AgentOperator"
    assert am.gh_repo("https://github.com/a/b") == "a/b" and am.gh_repo("git@example.com:a/b") == ""
    assert am.signin_token(f"x\n{TOKEN}\n") == TOKEN and am.signin_token("nothing") == ""
    assert am.ssh_failure("Permission denied (publickey).", 255)[0] == "no_key"
    a = am.Answer(kind="password", password=PASSWORD)
    assert PASSWORD not in repr(a) and PASSWORD not in str(a)
