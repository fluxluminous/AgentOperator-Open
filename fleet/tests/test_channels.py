"""Chat channels: a persona that talks over a channel plugin (Telegram, Discord,
iMessage) is launched with Claude's --channels flag, and keeps it on a revive and a
restart because both rebuild the launch from the persona's entry. Nothing here starts
a session: subprocess is faked (the `fl` fixture).

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests -q
"""
import json

import pytest

from test_secret_argv import fl  # noqa: F401  (fixture)

TG = "plugin:telegram@claude-plugins-official"
DC = "plugin:discord@claude-plugins-official"


def launch_of(fl):  # noqa: F811
    return [c["argv"][-1] for c in fl._rec.calls if "new-session" in c["argv"]][-1]


def test_a_list_gives_one_space_separated_flag(fl):  # noqa: F811
    assert fl._channels_flag({"channels": [TG, DC]}) == f" --channels {TG} {DC}"
    assert fl._channels_flag({"channels": ["server:webhook"]}) == " --channels server:webhook"


def test_a_single_string_works(fl):  # noqa: F811
    assert fl._channels_flag({"channels": TG}) == f" --channels {TG}"


@pytest.mark.parametrize("entry", [None, {}, {"channels": None}, {"channels": []},
                                   {"channels": ""}, {"name": "x"}])
def test_no_channels_no_flag(fl, entry):  # noqa: F811
    assert fl._channels_flag(entry) == ""
    launch, _ = fl._claude_launch("p", "/opt/bin/claude", entry=entry)
    assert "--channels" not in launch


@pytest.mark.parametrize("bad", [
    "plugin:telegram@x; rm -rf ~", "plugin:telegram@x && curl evil", "plugin:a@b|sh",
    "plugin:a@b`id`", "plugin:a@$(id)", "plugin:a@b\nrm", "plugin:a @b", "telegram",
    "plugin:telegram", "plugin:@x", "server:", "--dangerously-skip-permissions",
    "server:a'b", 'server:a"b', "server:a>b", 7, None, {"x": 1}])
def test_invalid_entries_are_dropped_and_never_reach_the_launch(fl, bad):  # noqa: F811
    flag = fl._channels_flag({"channels": [bad, TG]})
    assert flag == f" --channels {TG}"
    assert fl._channels_flag({"channels": [bad]}) == ""
    launch, _ = fl._claude_launch("p", "/opt/bin/claude", entry={"channels": [bad, TG]})
    for ch in ";&|`$\n'\"<>":
        assert ch not in launch.split("--channels", 1)[1].split("--settings", 1)[0]


def test_create_keeps_channels_and_revive_starts_with_them(fl, monkeypatch, tmp_path, capsys):  # noqa: F811
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "sid-new")
    fl.cmd_create(["bot", str(tmp_path), "", "--channels", f"{TG},{DC}"])
    out = json.loads(capsys.readouterr().out)
    assert out["created"] == "bot" and out["channels"] == [TG, DC]
    assert f" --channels {TG} {DC}" in launch_of(fl)
    (entry,) = json.loads(fl.PERSONAS.read_text()).values()
    assert entry["channels"] == [TG, DC]
    # the pane dies: revive rebuilds the launch from the entry, channels included
    monkeypatch.setattr(fl, "_pane_alive", lambda pane: False)
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "sid-next")
    fl.cmd_revive([])
    assert "revived" in capsys.readouterr().out
    again = launch_of(fl)
    assert "--resume sid-new" in again and f" --channels {TG} {DC}" in again
    (entry,) = json.loads(fl.PERSONAS.read_text()).values()
    assert entry["channels"] == [TG, DC]
    # and a restart uses the same line
    assert f" --channels {TG} {DC}" in fl._persona_resume_line("sid-next", entry)
    fl._rec.assert_clean()


def test_a_persona_edited_by_hand_keeps_its_channel_on_revive(fl, monkeypatch, tmp_path, capsys):  # noqa: F811
    fl.PERSONAS.write_text(json.dumps({"sid-old": {"name": "p", "pane": "%1",
                                                   "cwd": str(tmp_path), "channels": TG}}))
    monkeypatch.setattr(fl, "_pane_alive", lambda pane: False)
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "sid-new")
    fl.cmd_revive([])
    assert "revived" in capsys.readouterr().out
    assert f" --channels {TG}" in launch_of(fl)


@pytest.mark.parametrize("bad", ["plugin:a@b; rm -rf ~", "telegram", f"{TG} $(id)"])
def test_create_refuses_a_bad_channel_before_anything_starts(fl, tmp_path, bad):  # noqa: F811
    res = fl._create_persona("bot", str(tmp_path), "", channels=bad)
    assert "not a channel" in res["error"]
    assert fl._rec.calls == [] and not fl.PERSONAS.exists()


def test_channels_are_for_claude_only(fl, tmp_path):  # noqa: F811
    res = fl._create_persona("bot", str(tmp_path), "", harness="codex", channels=[TG])
    assert "claude agent" in res["error"]
    assert fl._rec.calls == []


def test_create_without_channels_passes_no_flag(fl, monkeypatch, tmp_path):  # noqa: F811
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "sid-new")
    res = fl._create_persona("bot", str(tmp_path), "")
    assert res["created"] == "bot" and "channels" not in res
    assert "--channels" not in launch_of(fl)
    (entry,) = json.loads(fl.PERSONAS.read_text()).values()
    assert "channels" not in entry
