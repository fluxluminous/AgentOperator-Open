"""Project agents (2026-12-17): persona kinds, the project agent template, `create --project`,
`fleet.py projects`, and the Projects (fleet standard) block for every agent.

Run: cd fleet && nice -n 19 python -m pytest -q tests/test_projects_1217.py
"""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import projects as P  # noqa: E402

NAMES = ("2DBot", "Sketch2CNC", "DeskBot", "Taskmaster", "Thistle", "CoinBot")


def test_block_is_the_projects_rule_and_names_no_agent():
    b = P.block("Casey")
    assert b.startswith("## Projects (fleet standard)\n") and b.endswith("\n")
    for must in ("Projects have a leader Casey talks to", "kind project", "projects`",
                 "direction, scope, priorities, client, money or schedule goes to that project's "
                 "leader by fleet message, not straight to Casey",
                 "Hands-on detail stays direct", "send the leader one or two lines",
                 "Never relay word for word", "keeps its context high level"):
        assert must in b, must
    assert "\u2014" not in b and "OWNER" not in b and "FLEET" not in b
    for n in NAMES:
        assert n.casefold() not in b.casefold(), n
    assert "not straight to the owner" in P.block("")


def test_kinds_and_links():
    assert P.KINDS == ("project", "codebase", "specialist", "service")
    assert P.clean_kind(" CodeBase ") == "codebase" and P.clean_kind("bot") == ""
    ps = {"a": {"name": "ThistleAlley", "title": "Thistle Alley", "kind": "project", "cwd": "/x/T"},
          "b": {"name": "ThistleViewer", "kind": "codebase", "project": "ThistleAlley", "cwd": "/x/V"},
          "c": {"name": "2DBot", "kind": "specialist"},
          "d": {"name": "BeaconProject", "kind": "Project", "cwd": "/x/R"},
          "e": {"name": "Old"}}
    rows = P.listing(ps, "goldmac")
    assert [r["name"] for r in rows] == ["BeaconProject", "ThistleAlley"]
    t = rows[1]
    assert t["title"] == "Thistle Alley" and t["machine"] == "goldmac" and t["session_id"] == "a"
    assert t["codebases"] == [{"name": "ThistleViewer", "kind": "codebase", "cwd": "/x/V"}]
    assert rows[0]["codebases"] == []
    assert P.kind_of(ps["e"]) == "" and P.kind_of(ps["c"]) == "specialist"
    assert P.is_project_folder(ps, "/x/T") and not P.is_project_folder(ps, "/x/V")


def test_template_fills_every_placeholder_and_carries_the_role():
    t = P.template("Beacon Project", "BeaconProject", "/u/code/BeaconProject", "2026-12-17", "Casey")
    assert "{{" not in t and "—" not in t
    assert t.startswith("# Beacon Project\n") and "`BeaconProject`" in t and "2026-12-17" in t
    for must in ("You are the voice of the project Beacon Project", "memory vault", "by fleet message",
                 "tight brief", "`ask_owner`", ".agent/field-notes/", "The Curator", "OPEN_LOOPS.md",
                 "commit only files inside this folder", "Parachute vault",
                 "Never edit a specialist's or a code base's repository", "source and date",
                 "becomes a question for him", "code base sessions", "`fleet.py projects`",
                 "human sources only"):
        assert must in t, must
    for n in NAMES:
        assert n.casefold() not in t.casefold(), n


@pytest.fixture
def fleetdir(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "PERSONAS", tmp_path / "personas.json")
    monkeypatch.setattr(fleet, "_hosts", lambda: {})  # no other Mac is ever asked
    (tmp_path / "personas.json").write_text("{}")
    return tmp_path


def test_root_and_fleet_name():
    assert P.root({}) == str(Path("~/code/Projects").expanduser())
    assert P.root({"projects": {"root": "/tmp/P"}}) == "/tmp/P"
    assert P.fleet_name("Thistle Alley") == "ThistleAlley"
    assert P.fleet_name(" beacon  project! ") == "BeaconProject" and P.fleet_name("  ") == ""


@pytest.fixture
def projroot(fleetdir, tmp_path, monkeypatch):
    root = tmp_path / "Projects"
    monkeypatch.setattr(fleet, "_projects_root", lambda: str(root))
    made = []

    def fake_repo(name, desc, private, directory, push, caller=None, **k):
        made.append({"name": name, "private": private, "directory": directory})
        return {"ok": True, "ssh_url": "git@github.com:me/Projects.git"}

    monkeypatch.setattr(fleet, "_repo_create", fake_repo)
    monkeypatch.setattr(fleet, "_repo_caller", lambda *a: {"owner": False, "project": "/elsewhere"})
    return root, made


def _fake_create(fleetdir, seen):
    def fake(name, cwd, prompt="", *a, **k):
        seen.update(name=name, cwd=cwd, prompt=prompt, title=k.get("title"))
        r = json.loads((fleetdir / "personas.json").read_text())
        r["sid-" + name] = {"name": name, "cwd": cwd}
        (fleetdir / "personas.json").write_text(json.dumps(r))
        return {"session_id": "sid-" + name, "name": name}
    return fake


def test_create_project_in_the_one_repository(projroot, fleetdir, monkeypatch, capsys):
    root, made = projroot
    seen = {}
    monkeypatch.setattr(fleet, "_create_persona", _fake_create(fleetdir, seen))
    fleet.cmd_create(["--project", "Thistle Alley", "hello"])
    out = json.loads(capsys.readouterr().out)
    folder = root / "ThistleAlley"
    assert seen == {"name": "ThistleAlley", "cwd": str(folder), "prompt": "hello", "title": "Thistle Alley"}
    assert out["kind"] == "project" and out["folder"] == str(folder)
    assert out["projects_repo"]["repo"] == "created" and out["projects_repo"]["commit"] == "committed"
    assert made == [{"name": "Projects", "private": True, "directory": str(root)}]
    assert (root / ".git").is_dir() and (root / "README.md").is_file()
    md = (folder / "CLAUDE.md").read_text()
    assert md.startswith("# Thistle Alley\n") and "`ThistleAlley`" in md
    assert (folder / ".agent" / "field-notes").is_dir()
    e = json.loads((fleetdir / "personas.json").read_text())["sid-ThistleAlley"]
    assert e["kind"] == "project" and "project" not in e
    # a second project goes in the SAME repository, no new GitHub repository
    import subprocess
    subprocess.run(["git", "-C", str(root), "remote", "add", "origin", "/nonexistent/x.git"], check=True)
    fleet.cmd_create(["--project", "Beacon Project", "--name", "BeaconProject"])
    out = json.loads(capsys.readouterr().out)
    assert out["projects_repo"]["repo"] == "existing" and len(made) == 1
    assert out["projects_repo"]["commit"].startswith("committed (push failed")
    assert (root / "BeaconProject" / "CLAUDE.md").read_text().startswith("# Beacon Project\n")
    log = subprocess.run(["git", "-C", str(root), "log", "--format=%s"], capture_output=True,
                         text=True).stdout.split("\n")
    assert log[:3] == ["Add the Beacon Project project agent", "Add the Thistle Alley project agent",
                       "Start the projects repository"]
    rows = fleet._projects_mod().listing(fleet._personas())
    assert [r["name"] for r in rows] == ["BeaconProject", "ThistleAlley"]
    with pytest.raises(SystemExit):
        fleet.cmd_create(["--project", "Thistle Alley"])  # exists already


def test_mcp_project_path(projroot, fleetdir, monkeypatch):
    seen = {}
    monkeypatch.setattr(fleet, "_create_persona", _fake_create(fleetdir, seen))
    out = fleet._create_project_agent("Beacon Project", "", "", permission_mode="auto")
    assert out["kind"] == "project" and seen["title"] == "Beacon Project"
    assert fleet._personas()["sid-BeaconProject"]["kind"] == "project"


def test_create_keeps_an_existing_claude_md_and_records_a_codebase_link(fleetdir, monkeypatch, capsys):
    def fake_create(name, cwd, prompt="", *a, **k):
        reg = json.loads((fleetdir / "personas.json").read_text())
        reg["sid-2"] = {"name": name, "cwd": cwd}
        (fleetdir / "personas.json").write_text(json.dumps(reg))
        return {"session_id": "sid-2"}

    monkeypatch.setattr(fleet, "_create_persona", fake_create)
    monkeypatch.setattr(fleet, "_hosts", lambda: {})
    folder = fleetdir / "Mine"
    folder.mkdir()
    (folder / "CLAUDE.md").write_text("# mine\n")
    fleet._project_folder_setup("X", str(folder), "X")
    assert (folder / "CLAUDE.md").read_text() == "# mine\n"
    # no project agent named Comets yet: the kind holds, the link is refused with the reason
    fleet.cmd_create(["CometsCode", str(folder), "--kind", "codebase", "--for-project", "Comets"])
    e = json.loads((fleetdir / "personas.json").read_text())["sid-2"]
    assert e["kind"] == "codebase" and "project" not in e
    (fleetdir / "personas.json").write_text(json.dumps({"sid-1": {"name": "Comets", "kind": "project"}}))
    fleet.cmd_create(["CometsCode", str(folder), "--kind", "codebase", "--for-project", "comets"])
    e = json.loads((fleetdir / "personas.json").read_text())["sid-2"]
    assert e["kind"] == "codebase" and e["project"] == "Comets" and e["project_machine"] == fleet._this_machine()
    with pytest.raises(SystemExit):
        fleet.cmd_create(["Y", str(folder), "--kind", "robot"])


def test_projects_block_is_rolled_out_once(fleetdir, tmp_path, monkeypatch):
    spec = tmp_path / "Spec"
    spec.mkdir()
    (spec / "CLAUDE.md").write_text("# Spec\n")
    r = fleet._ensure_standard_rules(str(spec))
    assert r.get("projects") in ("added", "updated", "present", "unchanged"), r
    fleet._ensure_standard_rules(str(spec))
    assert (spec / "CLAUDE.md").read_text().count(P.RULE_HEADING) == 1
