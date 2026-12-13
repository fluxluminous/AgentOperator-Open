"""fleet.py join: the list of agents to open is read from the fleet at run time (Casey,
2026-12-10). Pure plan building (fleet/join.py) plus the fleet.py glue with a fake tmux and
fake remote answers; nothing is opened and no ssh is run."""
import shlex
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import join  # noqa: E402

TMUX = "/opt/homebrew/bin/tmux"


def mac(name, rows, sessions=None, pins=None):
    d = {"machine": name, "tmux": TMUX, "rows": rows,
         "sessions": sessions if sessions is not None else [r["session"] for r in rows if r.get("session")]}
    if pins:
        d["pins"] = pins
    return d


def up(name, session=None):
    return {"name": name, "session": session or f"so-{name}", "running": True}


def down(name):
    return {"name": name, "session": "", "running": False, "why": "not running (its pane is gone)"}


HERE = mac("redmac", [up("operator"), up("PrintBot"), up("OperatorLab")])
OP = {"machine": "redmac", "persona": "operator"}


def remote(host, ssh, answer):
    return {"host": host, "ssh": ssh, "answer": answer}


def names(plan):
    return [r["name"] for r in plan["open"]]


def test_local_agents_attach_locally_without_ssh():
    plan = join.build(HERE, [], operator=OP)
    com = next(r for r in plan["open"] if r["name"] == "PrintBot")
    assert com["local"] and "ssh" not in com["command"]
    assert com["command"].startswith("exec /bin/bash -c ")
    assert f"{TMUX} -u attach -t =so-PrintBot" in com["command"]
    assert " -d" not in com["command"] and "attach -r" not in com["command"]  # never detaches others


def test_remote_agents_attach_over_ssh_to_the_registry_target():
    dbl = mac("goldmac", [up("okrbot", "aims"), up("2DBot")])
    plan = join.build(HERE, [remote("goldmac", "goldmac@goldmac", dbl)], operator=OP)
    aims = next(r for r in plan["open"] if r["name"] == "okrbot")
    assert aims["session"] == "aims" and aims["machine"] == "goldmac"
    argv = shlex.split(aims["command"])
    assert argv[:4] == ["exec", "ssh", "-t", "goldmac@goldmac"]
    assert argv[4].startswith("bash -lc ") and f"{TMUX} -u attach -t =aims" in argv[4]


def test_not_running_agents_are_listed_and_skipped_not_started():
    dbl = mac("goldmac", [up("2DBot"), down("PromoBot")])
    plan = join.build(HERE, [remote("goldmac", "goldmac@goldmac", dbl)], operator=OP)
    assert "PromoBot" not in names(plan)
    sk = [r for r in plan["skipped"] if r["name"] == "PromoBot"]
    assert sk and "not running" in sk[0]["why"] and "command" not in sk[0]
    assert not any("revive" in r["command"] for r in plan["open"] if r["name"] != "operator")


def test_config_skip_leaves_an_agent_out_unless_asked_for_by_name():
    bby = mac("greenmac", [up("FelixBot"), up("TeamClip")])
    rem = [remote("greenmac", "greenmac", bby)]
    plan = join.build(HERE, rem, cfg={"skip": ["felixbot"]}, operator=OP)
    assert "FelixBot" not in names(plan) and "TeamClip" in names(plan)
    assert any(r["name"] == "FelixBot" and "join.skip" in r["why"] for r in plan["skipped"])
    plan = join.build(HERE, rem, cfg={"skip": ["FelixBot"]}, operator=OP, only=["FelixBot"])
    assert names(plan) == ["FelixBot"]


def test_order_operator_first_then_pins_then_name():
    dbl = mac("goldmac", [up("zeta"), up("Alpha"), up("TempBot")])
    plan = join.build(HERE, [remote("goldmac", "d@d", dbl)], operator=OP, pins=["OperatorLab", "zeta"])
    assert names(plan) == ["operator", "OperatorLab", "zeta", "Alpha", "PrintBot", "TempBot"]


def test_order_falls_back_to_config_order_then_name():
    plan = join.build(HERE, [], cfg={"order": ["OperatorLab"]}, operator=OP)
    assert names(plan) == ["operator", "OperatorLab", "PrintBot"]


def test_operator_tab_brings_it_back_when_down():
    here = mac("redmac", [down("operator"), up("PrintBot")])
    plan = join.build(here, [], operator=OP)
    op = plan["open"][0]
    assert op["name"] == "operator" and op["session"] == "so-operator"
    assert "fleet.py revive" in op["command"] and "has-session -t =so-operator" in op["command"]
    plan = join.build(here, [], cfg={"ensure_operator": False}, operator=OP)
    assert "operator" not in names(plan)


def test_operator_on_another_mac_is_reached_over_ssh():
    big_here = mac("bluemac", [up("TideOS")])
    lm = mac("redmac", [up("operator"), up("PrintBot")])
    plan = join.build(big_here, [remote("redmac", "redmac@redmac", lm)], operator=OP)
    op = plan["open"][0]
    assert op["name"] == "operator" and not op["local"]
    assert shlex.split(op["command"])[3] == "redmac@redmac"


def test_one_mac_under_two_registry_names_is_listed_once():
    bby = mac("greenmac", [up("TeamClip")])
    plan = join.build(HERE, [remote("greenmac", "greenmac", bby), remote("greenmac2", "b@b", bby)], operator=OP)
    assert names(plan).count("TeamClip") == 1


def test_this_mac_in_the_registry_is_not_joined_twice():
    plan = join.build(HERE, [remote("redmac", "redmac", HERE)], operator=OP)
    assert names(plan).count("PrintBot") == 1 and all(r["local"] for r in plan["open"])


def test_unreachable_mac_is_reported_and_the_rest_still_open():
    plan = join.build(HERE, [remote("graymac", "graymac", {"error": "ssh timeout", "offline": True})], operator=OP)
    assert plan["unreachable"] == [{"host": "graymac", "error": "ssh timeout"}]
    assert "PrintBot" in names(plan)


def test_machine_filter_and_only_filter():
    dbl = mac("goldmac", [up("2DBot"), up("DeskBot", "deskbot")])
    rem = [remote("goldmac", "d@d", dbl)]
    plan = join.build(HERE, rem, operator=OP, machine="goldmac")
    assert names(plan) == ["2DBot", "DeskBot"]
    plan = join.build(HERE, rem, operator=OP, only=["deskbot,printbot"])
    assert names(plan) == ["DeskBot", "PrintBot"]


def test_same_name_on_two_macs_gets_the_mac_in_its_title():
    big = mac("bluemac", [up("ZestFX")])
    dbl = mac("goldmac", [up("ZestFX", "zestfx")])
    plan = join.build(HERE, [remote("bluemac", "b", big), remote("goldmac", "d", dbl)], operator=OP)
    titles = sorted(r["title"] for r in plan["open"] if r["name"] == "ZestFX")
    assert titles == ["ZestFX · bluemac", "ZestFX · goldmac"]
    # the same name on this Mac and another: the other Mac's suffix already tells them apart
    here = mac("redmac", [up("operator"), up("ZestFX")])
    plan = join.build(here, [remote("bluemac", "b", big)], operator=OP)
    titles = sorted(r["title"] for r in plan["open"] if r["name"] == "ZestFX")
    assert titles == ["ZestFX", "ZestFX · bluemac"]


def test_config_extra_sessions_join_when_running():
    inf = mac("silvermac", [], sessions=["thecompass"])
    plan = join.build(HERE, [remote("silvermac", "silvermac", inf)], operator=OP,
                      cfg={"extra": ["silvermac:thecompass", "silvermac:dellyviewer"]})
    assert "thecompass" in names(plan)
    assert any(r["name"] == "dellyviewer" and r["why"] == "not running" for r in plan["skipped"])


def test_tab_lines_fit_the_tty_line_limit():
    lm = mac("redmac", [up("operator"), up("A-very-long-agent-name-for-the-test")])
    plan = join.build(mac("bluemac", []), [remote("redmac", "redmac@redmac", lm)], operator=OP)
    assert all(len(r["command"]) < 1024 for r in plan["open"])


def test_dry_run_lines_one_per_agent_with_mac_session_and_command():
    dbl = mac("goldmac", [up("okrbot", "aims"), down("PromoBot")])
    plan = join.build(HERE, [remote("goldmac", "d@d", dbl)], operator=OP)
    lines = join.dry_run_lines(plan, "iTerm", "tabs")
    aims = next(ln for ln in lines if "okrbot" in ln)
    assert "goldmac" in aims and " aims " in aims and "exec ssh -t d@d" in aims
    assert any(ln.strip().startswith("skip PromoBot") for ln in lines)


def test_applescript_iterm_tabs_and_terminal_windows_need_no_system_events():
    plan = join.build(HERE, [], operator=OP)
    it = join.applescript(plan["open"], "iTerm", "tabs")
    assert it.count("create window") == 1 and it.count("create tab") == 2
    assert "System Events" not in it
    itw = join.applescript(plan["open"], "iTerm", "windows")
    assert itw.count("create window") == 3 and "create tab" not in itw
    tw = join.applescript(plan["open"], "Terminal", "windows")
    assert "System Events" not in tw and tw.count("do script") == 3
    tt = join.applescript(plan["open"], "Terminal", "tabs")
    assert tt.count("System Events") == 2  # the keystroke per extra tab: Automation + Accessibility


# ------------------------------------------------------------------ fleet.py glue

def test_join_rows_finds_a_moved_agent_under_its_launcher_session(monkeypatch):
    reg = {"sid-a": {"name": "okrbot", "pane": "%41", "cwd": "/u/OKRbot"},
           "sid-m": {"name": "PromoBot", "pane": "%4", "cwd": "/u/PromoBot"},
           "sid-s": {"name": "TempBot", "pane": "%9", "cwd": "/u/TempBot"}}
    panes = {"%41": {"pid": 1, "session": "aims", "path": "/u/OKRbot", "server": "1"},
             "%25": {"pid": 2, "session": "marketing-desk", "path": "/u/PromoBot", "server": "1"},
             "%7": {"pid": 3, "session": "so-TempBot", "path": "/u/TempBot", "server": "1"}}
    monkeypatch.setattr(fleet, "_personas", lambda: reg)
    monkeypatch.setattr(fleet, "_successors", lambda: {})
    monkeypatch.setattr(fleet, "_tmux_panes", lambda: panes)
    monkeypatch.setattr(fleet, "_live_procs", lambda: ([], {}))
    monkeypatch.setattr(fleet, "_this_machine", lambda: "goldmac")
    monkeypatch.setattr(fleet, "JOIN_PINS", Path("/nonexistent/pins.json"))
    out = fleet._join_rows()
    rows = {r["name"]: r for r in out["rows"]}
    assert rows["okrbot"] == {"name": "okrbot", "session": "aims", "running": True}
    assert rows["PromoBot"]["running"] is False  # marketing-desk is a service, not the agent
    assert rows["TempBot"]["session"] == "so-TempBot"  # its pane moved; its so- session stands
    assert out["machine"] == "goldmac" and "marketing-desk" in out["sessions"]


def test_cmd_join_dry_run_reads_every_mac_and_opens_nothing(monkeypatch, capsys):
    here = mac("redmac", [up("operator"), up("PrintBot")], pins=["PrintBot"])
    answers = {"goldmac@goldmac": mac("goldmac", [up("okrbot", "aims")]),
               "graymac": {"error": "usage: fleet.py {log|serve|...}"}}
    monkeypatch.setattr(fleet, "_join_rows", lambda: here)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_hosts", lambda: {"goldmac": {"ssh": "goldmac@goldmac"},
                                                  "graymac": {"ssh": "graymac"}})
    monkeypatch.setattr(fleet, "_remote", lambda e, args, timeout=30, cached=True: answers[e["ssh"]])
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: OP)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    monkeypatch.setattr(fleet, "_join_app_rows", lambda: [
        {"live": True, "persona": "okrbot", "machine": "goldmac", "name": "OKRbot"}])

    def no_run(*a, **k):
        raise AssertionError("dry run must not open anything")
    monkeypatch.setattr(fleet, "_join_app", lambda choice="": "iTerm")
    import subprocess
    monkeypatch.setattr(subprocess, "run", no_run)
    fleet.cmd_join(["--dry-run"])
    out = capsys.readouterr().out
    lines = out.splitlines()
    assert lines[0] == "Would open 3 tab(s) in iTerm:"
    assert lines[1].split()[:5] == ["Agent", "Mac", "Session", "Title", "Command"]
    assert [ln.split()[0] for ln in lines[2:5]] == ["operator", "PrintBot", "okrbot"]
    assert "OKRbot · goldmac" in lines[4]  # the app's name, then the Mac
    assert "unreachable graymac: its fleet code is older than `join`" in out
    assert lines[-1] == "(dry run) opened nothing."


# ------------------------------------------------------------------ tab names (Dec 10)
# Casey, 2026-12-10: [the owner's words, omitted]
# . Neutral names (scripts/mirror/NAMES.md).

RED = mac("redmac", [up("operator"), up("OperatorLab")])
OPR = {"machine": "redmac", "persona": "operator"}


def app(persona, machine, name, nicknames=None, live=True, main=True):
    return {"live": live, "persona": persona, "machine": machine, "name": name,
            "nicknames": nicknames or [], "persona_main": main}


def title_of(plan, name):
    return next(r["title"] for r in plan["open"] + plan["skipped"] if r["name"] == name)


def test_tab_title_is_the_name_the_app_shows():
    gold = mac("goldmac", [up("coinbot", "coin"), up("ProChat")])
    rows = [app("OperatorLab", "redmac", "The Surveyor", ["Surveyor"]),
            app("coinbot", "goldmac", "CoinBot"), app("ProChat", "goldmac", "✳ AntiChat")]
    plan = join.build(RED, [remote("goldmac", "lee@goldmac", gold)], operator=OPR, app_rows=rows)
    assert title_of(plan, "OperatorLab") == "The Surveyor"          # app name over persona
    assert title_of(plan, "coinbot") == "CoinBot · goldmac"     # not the tmux name "coin"
    assert title_of(plan, "ProChat") == "AntiChat · goldmac"    # spinner mark dropped
    assert next(r for r in plan["open"] if r["name"] == "OperatorLab")["title_from"] == "app"


def test_tab_title_falls_back_to_the_macs_name_map_then_nickname_then_persona():
    gold = mac("goldmac", [dict(up("okrbot", "okr"), display="OKRbot"), up("fitbot", "fit"),
                           up("sproutbot", "sprout")])
    rows = [app("fitbot", "goldmac", "", ["Fit Bot"]),
            app("okrbot", "bluemac", "Wrong Mac")]  # another Mac's row never names this one
    plan = join.build(RED, [remote("goldmac", "g", gold)], operator=OPR, app_rows=rows)
    by = {r["name"]: (r["title"], r["title_from"]) for r in plan["open"]}
    assert by["okrbot"] == ("OKRbot · goldmac", "mac")       # name map / registry title
    assert by["fitbot"] == ("Fit Bot · goldmac", "nickname")
    assert by["sproutbot"] == ("sproutbot · goldmac", "persona")
    # the app cannot be reached at all: each Mac's own expected names
    plan = join.build(RED, [remote("goldmac", "g", gold)], operator=OPR, app_rows=[])
    assert title_of(plan, "okrbot") == "OKRbot · goldmac"


def test_closed_app_rows_and_helper_sessions_do_not_name_the_tab():
    gold = mac("goldmac", [up("deskbot", "desk")])
    rows = [app("deskbot", "goldmac", "Old Name", live=False),
            app("deskbot", "goldmac", "a headless job", main=False), app("deskbot", "goldmac", "DeskBot")]
    plan = join.build(RED, [remote("goldmac", "g", gold)], operator=OPR, app_rows=rows)
    assert title_of(plan, "deskbot") == "DeskBot · goldmac"


def test_mac_suffix_only_for_another_mac_and_never_twice():
    blue = mac("bluemac", [up("TideOS"), up("OTTERS-BLUEMAC")])
    rows = [app("TideOS", "bluemac", "TideOS (Blue Mac)"), app("OTTERS-BLUEMAC", "bluemac", "OTTERS bluemac"),
            app("operator", "redmac", "OPERATOR")]
    plan = join.build(RED, [remote("bluemac", "alex@bluemac", blue)], operator=OPR, app_rows=rows)
    assert title_of(plan, "operator") == "OPERATOR"                  # on this Mac: no suffix
    assert title_of(plan, "TideOS") == "TideOS (Blue Mac)"           # already says its Mac
    assert title_of(plan, "OTTERS-BLUEMAC") == "OTTERS bluemac"
    # run from bluemac instead: its own agents lose the suffix, redmac's gain it
    here = mac("bluemac", [up("TideOS")])
    red = mac("redmac", [up("operator")])
    plan = join.build(here, [remote("redmac", "sam@redmac", red)], operator=OPR,
                      app_rows=[app("TideOS", "bluemac", "TideOS"), app("operator", "redmac", "OPERATOR")])
    assert title_of(plan, "TideOS") == "TideOS"
    assert title_of(plan, "operator") == "OPERATOR · redmac"


def test_titles_have_no_tmux_ssh_shell_or_path_and_are_one_short_line():
    assert join.clean_title("✳  The\tSurveyor\n") == "The Surveyor"
    assert join.clean_title("a\\(x)b") == "a(x)b"   # no iTerm interpolation
    assert len(join.clean_title("x" * 99)) == join.TITLE_MAX
    gold = mac("goldmac", [up("coinbot", "coin")])
    plan = join.build(RED, [remote("goldmac", "lee@goldmac", gold)], operator=OPR,
                      app_rows=[app("coinbot", "goldmac", "CoinBot")])
    for r in plan["open"]:
        assert not any(w in r["title"].lower() for w in ("tmux", "ssh", "bash", "/"))


def test_tmux_title_options_are_per_session_every_time_and_nothing_else():
    s = join.titles_script(TMUX, "coin", "CoinBot · goldmac")
    assert s == (f"{TMUX} set -q -t =coin: set-titles on 2>/dev/null; "
                 f"{TMUX} set -q -t =coin: set-titles-string 'CoinBot · goldmac' 2>/dev/null")
    assert " -g" not in s and "rename-window" not in s and "show" not in s  # no global, no window name
    assert "'No ##1 Bot'" in join.titles_script(TMUX, "x", "No #1 Bot")  # literal, not a tmux format
    gold = mac("goldmac", [up("coinbot", "coin")])
    plan = join.build(RED, [remote("goldmac", "g", gold)], operator=OPR,
                      app_rows=[app("coinbot", "goldmac", "CoinBot")])
    inner = shlex.split(shlex.split(next(r for r in plan["open"] if r["name"] == "coinbot")["command"])[4])[2]
    assert inner.index("set-titles-string 'CoinBot · goldmac'") < inner.index("-u attach -t =coin")
    assert "show -t" not in inner  # set every time, not only when unset


def test_operator_tab_keeps_its_title_across_restarts():
    plan = join.build(RED, [], operator=OPR, app_rows=[app("operator", "redmac", "OPERATOR")])
    op = plan["open"][0]
    assert op["title"] == "OPERATOR" and "set-titles-string OPERATOR" in op["command"]
    assert "join: OPERATOR not running, starting it..." in op["command"]


def test_osascript_sets_the_name_in_every_place_the_app_may_show():
    rows = [app("OperatorLab", "redmac", 'The "Surveyor"')]
    plan = join.build(RED, [], operator=OPR, app_rows=rows)
    it = join.applescript(plan["open"], "iTerm", "tabs")
    assert 'set name to "The \\"Surveyor\\""' in it
    assert 'set title of current tab of w to "The \\"Surveyor\\""' in it
    assert it.count("set title of current tab of w") == len(plan["open"])
    assert it.count("    try") == it.count("    end try") == len(plan["open"])
    tw = join.applescript(plan["open"], "Terminal", "windows")
    assert 'set custom title of t to "The \\"Surveyor\\""' in tw
    for prop, val in (("custom title", "true"), ("shell path", "false"), ("device name", "false"),
                      ("window size", "false"), ("settings name", "false")):
        assert tw.count(f"set title displays {prop} of t to {val}") == len(plan["open"])


def test_dry_run_has_a_title_column():
    gold = mac("goldmac", [up("coinbot", "coin"), down("PromoBot")])
    plan = join.build(RED, [remote("goldmac", "g", gold)], operator=OPR,
                      app_rows=[app("coinbot", "goldmac", "CoinBot"), app("OperatorLab", "redmac", "The Surveyor")])
    lines = join.dry_run_lines(plan, "iTerm", "tabs")
    col = lines[1].index("Title")
    coin = next(ln for ln in lines if ln.lstrip().startswith("coinbot"))
    assert coin[col:].startswith("CoinBot · goldmac ")
    lab = next(ln for ln in lines if ln.lstrip().startswith("OperatorLab"))
    assert lab[col:].startswith("The Surveyor ")
    skip = next(ln for ln in lines if ln.strip().startswith("skip PromoBot"))
    assert "PromoBot · goldmac" in skip


def test_join_rows_carries_the_macs_expected_name(monkeypatch):
    reg = {"sid-1": {"name": "OperatorLab", "pane": "%1", "title": "OperatorLab"},
           "sid-2": {"name": "coinbot", "pane": "%2", "title": "CoinBot"},
           "sid-3": {"name": "inkbot", "pane": "%3", "title": "[fleet] You have 1 unread message"},
           "sid-4": {"name": "fitbot", "pane": "%4"}}
    panes = {"%1": {"pid": 1, "session": "so-OperatorLab", "path": "/u/a", "server": "1"},
             "%2": {"pid": 2, "session": "coin", "path": "/u/b", "server": "1"},
             "%3": {"pid": 3, "session": "ink", "path": "/u/c", "server": "1"},
             "%4": {"pid": 4, "session": "fit", "path": "/u/d", "server": "1"}}
    monkeypatch.setattr(fleet, "_personas", lambda: reg)
    monkeypatch.setattr(fleet, "_successors", lambda: {})
    monkeypatch.setattr(fleet, "_tmux_panes", lambda: panes)
    monkeypatch.setattr(fleet, "_live_procs", lambda: ([], {}))
    monkeypatch.setattr(fleet, "_verified_pane", lambda sid, e, reg, panes, live: (e["pane"], ""))
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "JOIN_PINS", Path("/nonexistent/pins.json"))
    monkeypatch.setattr(fleet, "_account_names", lambda: {"operatorlab": "The Surveyor"})
    rows = {r["name"]: r for r in fleet._join_rows()["rows"]}
    assert rows["OperatorLab"]["display"] == "The Surveyor"   # the name map wins
    assert rows["coinbot"]["display"] == "CoinBot"            # the registry title
    assert "display" not in rows["inkbot"]                    # a garbled title is not a name
    assert "display" not in rows["fitbot"]


def test_app_names_come_over_loopback_on_the_bridge_mac_and_over_ssh_elsewhere(monkeypatch):
    calls = []

    def http(method, path, body=None, timeout=30, headers=None, relay=True):
        calls.append(("http", path, relay))
        return [1]

    def ssh(method, path, body, timeout):
        calls.append(("ssh", path))
        return [2]
    monkeypatch.setattr(fleet, "_ble", http)
    monkeypatch.setattr(fleet, "_ble_relay", ssh)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_ble_hub", lambda: ("redmac", None))
    assert fleet._join_app_rows() == [1] and calls[-1] == ("http", "/api/sessions", False)
    monkeypatch.setattr(fleet, "_ble_hub", lambda: ("bluemac", {"ssh": "alex@bluemac"}))
    assert fleet._join_app_rows() == [2] and calls[-1] == ("ssh", "/api/sessions")
    monkeypatch.setattr(fleet, "_ble_relay", lambda m, p, b, t: {"ok": False, "code": "bridge_unreachable"})
    assert fleet._join_app_rows() == []                       # tabs still open, Mac names used
    monkeypatch.setattr(fleet, "_ble_hub", lambda: ("", None))
    assert fleet._join_app_rows() == []


def test_the_voice_bridge_does_not_read_terminal_titles():
    """Setting a session's set-titles is safe for the phone: the bridge reads panes and window
    names (#{window_name}, automatic-rename), never #{pane_title} or the set-titles options."""
    app_dir = Path(__file__).resolve().parents[2] / "voice" / "bridge" / "app"
    for f in app_dir.rglob("*.py"):
        text = f.read_text(errors="replace")
        assert "pane_title" not in text and "set-titles" not in text, f
