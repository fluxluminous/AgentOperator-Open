"""The launch lines of a fixed set of agents, with every Mac and login variation the launch
builder reads. Shared by test_outside_text_guard.py; nothing here starts a session."""
import itertools

ENTRIES = {
    "new": None,
    "plain": {"name": "Plain", "cwd": "/tmp/p"},
    "plan": {"name": "Planner", "permission_mode": "plan"},
    "skip": {"name": "Skipper", "skip_permissions": True},
    "bypass": {"name": "Bypass", "permission_mode": "bypassPermissions"},
    "manual_old": {"name": "Asker", "permission_mode": "default"},
    "adopted": {"name": "Adopted", "adopted": True},
    "adopted_auto": {"name": "AdoptedAuto", "adopted": True, "permission_mode": "auto"},
    "chan": {"name": "Chatty", "permission_mode": "bypassPermissions",
             "channels": ["plugin:telegram@claude-plugins-official"]},
    "not_reader": {"name": "Quiet", "outside_text": False, "permission_mode": "bypassPermissions"},
    "reader": {"name": "Reader", "outside_text": True},
    "external": {"name": "Outside", "external": True, "permission_mode": "bypassPermissions"},
}
MAC_MODES = ("", "bypassPermissions", "manual")
AUTHS = ("login", "token")
RESUMES = ("", "11111111-2222-3333-4444-555555555555")


def fake_auth(kind):
    def launch_auth(name, entry=None, mode=""):
        if kind == "login":
            return {"prefix": "env -u CLAUDE_CODE_OAUTH_TOKEN ", "auth": "login", "remote_control": True}
        return {"prefix": "TOKEN_PREFIX ", "auth": "token", "remote_control": False}
    return launch_auth


def lines(fl, monkeypatch):
    """{key: launch line} over the whole matrix, the fleet folder written as <FLEET>."""
    monkeypatch.setattr(fl, "_has_user_title", lambda sid: False)
    monkeypatch.setattr(fl, "_permission_modes",
                        lambda binary="": ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"])
    out = {}
    for (ek, entry), mac, auth, resume in itertools.product(ENTRIES.items(), MAC_MODES, AUTHS, RESUMES):
        monkeypatch.setattr(fl, "_mac_permission_mode", lambda m=mac: m)
        monkeypatch.setattr(fl, "_launch_auth", fake_auth(auth))
        name = (entry or {}).get("name") or "NewOne"
        line, _ = fl._claude_launch(name, "/opt/bin/claude", resume=resume,
                                    entry=dict(entry) if entry is not None else None)
        out[f"{ek}|{mac or '-'}|{auth}|{'resume' if resume else 'new'}"] = line.replace(str(fl.FLEET_DIR), "<FLEET>")
    return out
