"""Human files (fleet standard): the CLAUDE.md block, INDEX.md entries, the publish copy
(own folder only, never overwrites), the ~/Agent Outputs shortcut, and the fleet glue.

Everything runs in temp folders (conftest makes HOME a temp folder).

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_humanfiles.py -q
"""
import json
import os
import sys
import threading
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import handoff  # noqa: E402
import humanfiles as H  # noqa: E402

# The block with the owner "Casey": approved 2026-11-29, narrowed 2026-12-01 to requested or
# must-see files only (a conversation beats a published page). Never reword it.
ANNOUNCED = """## Human files (fleet standard)
- Files for Casey (finished exports, media, visuals, and drafts awaiting Casey's approval) go only through the fleet `publish_file(path, title, description, draft)` tool or `fleet.py publish <file> <title> [description] [--draft]`. It copies the file into your own folder (Casey opens it at `~/Agent Outputs/<your fleet name>/`), never overwrites, and adds a line to that folder's `INDEX.md`.
- Publish only when Casey asked for a file or must see what a conversation cannot carry: something visual, a file to open or pass on, or a draft awaiting approval. Anything a conversation covers (recommendations, summaries, status, findings, options) goes in your reply and notes for a later talk stay under `.agent/`; when unsure, do not publish, and offer the file in a few words instead.
- Anything awaiting Casey's approval is published with `draft=true` (`--draft`) and lands in `drafts/`; publish the approved version again without it.
- Never put working files there. Your memory, state, handoffs, logs and scratch belong under `.agent/` in your own project folder; existing ones stay where they are (link them, never move them), and `HANDOFF.md` and `OPEN_LOOPS.md` stay at your folder root.
"""


def test_block_names_the_owner_from_settings():
    assert H.block("Casey") == ANNOUNCED
    assert "Files for the owner (" in H.block("") and "Casey" not in H.block("")
    assert H.block("Casey").count("\n- ") == 4 and "\u2014" not in H.block("Casey")
    assert "Publish only when the owner asked for a file" in H.block("")


def test_index_entries_newest_first_and_other_bytes_kept():
    a = H.add_entry("", "DemoBot", H.index_line("2026-11-28", "Plan", "the plan", "plan.md"))
    assert a.startswith("# Files from DemoBot\n\n") and a.endswith(
        "- 2026-11-28 · Plan · the plan · plan.md\n")
    b = H.add_entry(a, "DemoBot", H.index_line("2026-11-29", "Report", "", "drafts/r.md"))
    lines = [ln for ln in b.splitlines() if ln.startswith("- ")]
    assert lines == ["- 2026-11-29 · Report · drafts/r.md", "- 2026-11-28 · Plan · the plan · plan.md"]
    assert b.replace("- 2026-11-29 · Report · drafts/r.md\n", "") == a
    hand = "My own notes\nno entries yet"
    assert H.add_entry(hand, "X", "- d · t · f\n") == hand + "\n\n- d · t · f\n"
    assert H.indexed(b, "drafts/r.md") and not H.indexed(b, "r.md")


def test_index_line_is_one_line():
    ln = H.index_line("2026-11-29", "A\ntitle", "multi\n line\tdesc", "a.md")
    assert ln == "- 2026-11-29 · A title · multi line desc · a.md\n"


def test_free_name(tmp_path):
    assert H.free_name(tmp_path, "r.md") == "r.md"
    (tmp_path / "r.md").write_text("x")
    (tmp_path / "r 2.md").write_text("x")
    assert H.free_name(tmp_path, "r.md") == "r 3.md"
    (tmp_path / "README").write_text("x")
    assert H.free_name(tmp_path, "README") == "README 2"


@pytest.mark.parametrize("name", ["", ".", "..", ".hidden", "a/b", "x" * 61, "a\x01b"])
def test_safe_agent_refuses(name):
    with pytest.raises(ValueError):
        H.safe_agent(name)


@pytest.mark.parametrize("name", ["api_token.txt", "prod.env", "id_rsa", "x.pyc"])
def test_secret_and_build_names_are_refused(name):
    with pytest.raises(ValueError):
        H.safe_file_name(name)
    assert H.safe_file_name(".notes.md") == "notes.md"


def test_agent_folder_reuses_an_existing_folder_case_insensitively(tmp_path):
    (tmp_path / "Operator").mkdir()
    assert H.agent_folder(tmp_path, "operator", {}) == tmp_path / "Operator"
    assert H.agent_folder(tmp_path, "DemoBot", {}) == tmp_path / "DemoBot"


def test_agent_folder_ignores_case_and_punctuation_exact_wins(tmp_path):
    for n in ("Coin-Bot", "Fit_Bot", "ink bot", "InkBot"):
        (tmp_path / n).mkdir()
    assert H.agent_folder(tmp_path, "coinbot", {}) == tmp_path / "Coin-Bot"
    assert H.agent_folder(tmp_path, "fitbot", {}) == tmp_path / "Fit_Bot"
    assert H.agent_folder(tmp_path, "inkbot", {}) == tmp_path / "InkBot"  # exact beats loose


def test_alias_maps_a_different_name_to_its_existing_folder(tmp_path):
    (tmp_path / "SketchtoCNC").mkdir()
    assert H.agent_folder(tmp_path, "sketch2cnc", {}) == tmp_path / "sketch2cnc"  # no alias
    f = tmp_path / "human-folders.json"
    f.write_text(json.dumps({"_comment": "x", "Sketch2CNC": "sketchtocnc", "bad": "../x"}))
    al = H.load_aliases(f)
    assert al == {"sketch2cnc": "sketchtocnc"}
    assert H.agent_folder(tmp_path, "sketch2cnc", al) == tmp_path / "SketchtoCNC"
    assert H.load_aliases(tmp_path / "missing.json") == {}


def test_publish_uses_the_alias_file_in_fleet_state(tmp_path, src, monkeypatch):
    f = tmp_path / "human-folders.json"
    f.write_text(json.dumps({"sketch2cnc": "SketchtoCNC"}))
    monkeypatch.setattr(H, "ALIASES", f)
    root = tmp_path / "root"
    (root / "SketchtoCNC").mkdir(parents=True)
    r = H.publish(str(src), "sketch2cnc", "Card", root=root)
    assert r["ok"] and r["agent"] == "SketchtoCNC"
    assert sorted(p.name for p in root.iterdir()) == ["SketchtoCNC"]


def test_resolve_root_follows_the_sync_config(tmp_path, monkeypatch):
    cfg = tmp_path / "outputs-sync.json"
    monkeypatch.setenv("AGENT_OUTPUTS_SYNC_CONFIG", str(cfg))
    assert H.resolve_root() == Path(os.path.expanduser("~/.agentoperator/for-owner"))
    cfg.write_text(json.dumps({"source_root": str(tmp_path / "human")}))
    assert H.resolve_root() == tmp_path / "human"
    cfg.write_text(json.dumps({"source_root": "~/Documents/out"}))
    with pytest.raises(ValueError):
        H.resolve_root()


@pytest.fixture()
def src(tmp_path):
    d = tmp_path / "work"
    d.mkdir()
    f = d / "report.md"
    f.write_text("hello\n")
    return f


def test_publish_copies_indexes_and_never_overwrites(tmp_path, src):
    root = tmp_path / "root"
    r = H.publish(str(src), "DemoBot", "Report", "what it says", root=root, today="2026-11-29")
    assert r["ok"] and r["path"] == str(root / "DemoBot" / "report.md") and r["action"] == "copied"
    assert src.read_text() == "hello\n"  # copied, not moved
    again = H.publish(str(src), "DemoBot", "Report", root=root, today="2026-11-29")
    assert again["ok"] and again["action"] == "already there" and again["file"] == "report.md"
    src.write_text("changed\n")
    third = H.publish(str(src), "DemoBot", "Report v2", root=root, today="2026-11-30")
    assert third["file"] == "report 2.md"
    assert (root / "DemoBot" / "report.md").read_text() == "hello\n"
    idx = (root / "DemoBot" / "INDEX.md").read_text()
    entries = [ln for ln in idx.splitlines() if ln.startswith("- ")]
    assert entries == ["- 2026-11-30 · Report v2 · report 2.md",
                       "- 2026-11-29 · Report · what it says · report.md"]
    assert not any(p.name.endswith(".tmp") for p in (root / "DemoBot").iterdir())


def test_publish_draft_goes_to_drafts(tmp_path, src):
    r = H.publish(str(src), "DemoBot", "Copy", draft=True, root=tmp_path / "root")
    assert r["ok"] and r["file"] == "drafts/report.md" and r["draft"]
    assert (tmp_path / "root" / "DemoBot" / "drafts" / "report.md").is_file()


def test_publish_indexes_a_file_already_in_the_folder_in_place(tmp_path):
    folder = tmp_path / "root" / "DemoBot" / "sub"
    folder.mkdir(parents=True)
    f = folder / "a.pdf"
    f.write_bytes(b"%PDF")
    r = H.publish(str(f), "DemoBot", "A", root=tmp_path / "root", today="2026-11-29")
    assert r["ok"] and r["action"] == "indexed in place" and r["file"] == "sub/a.pdf"
    assert sorted(p.name for p in folder.iterdir()) == ["a.pdf"]


@pytest.mark.parametrize("path,title,why", [
    ("relative.md", "T", "absolute"),
    ("{missing}", "T", "no such file"),
    ("{dir}", "T", "not a regular file"),
    ("{src}", "  ", "title"),
    ("~/Documents/x.md", "T", "Documents"),
    ("{secret}", "T", "secret"),
])
def test_publish_refusals(tmp_path, src, path, title, why):
    secret = src.parent / "api-token.txt"
    secret.write_text("x")
    p = path.format(missing=src.parent / "nope.md", dir=src.parent, src=src, secret=secret)
    r = H.publish(p, "DemoBot", title, root=tmp_path / "root")
    assert not r["ok"] and why in r["error"]
    assert not (tmp_path / "root" / "DemoBot" / "INDEX.md").exists()


def test_concurrent_publishes_all_land(tmp_path, src):
    root = tmp_path / "root"
    out = []

    def go(i):
        f = src.parent / f"f{i}.md"
        f.write_text(str(i))
        out.append(H.publish(str(f), "DemoBot", f"T{i}", root=root))

    ts = [threading.Thread(target=go, args=(i,)) for i in range(8)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    assert all(r["ok"] for r in out)
    idx = (root / "DemoBot" / "INDEX.md").read_text()
    assert sum(1 for ln in idx.splitlines() if ln.startswith("- ")) == 8


def test_shortcut_made_once_and_never_replaces(tmp_path):
    root = tmp_path / "root"
    root.mkdir()
    home = tmp_path / "home"
    home.mkdir()
    assert H.ensure_shortcut(root, home) == "created"
    assert os.readlink(home / "Agent Outputs") == str(root)
    assert H.ensure_shortcut(root, home) == "present"
    other = tmp_path / "home2"
    (other / "Agent Outputs").mkdir(parents=True)
    assert H.ensure_shortcut(root, other) == "left alone (a folder)"
    h4 = tmp_path / "home4"
    h4.mkdir()
    os.symlink("/elsewhere", h4 / "Agent Outputs")
    assert H.ensure_shortcut(root, h4).startswith("left alone (a link to /elsewhere")


# ~/Agent Outputs in each state a Mac can be in (bluemac 2026-12-06: a real folder made by
# hand on 11-30, holding a real DeskBot folder, so FernOS's publishes were nowhere in it).
# HOME is a temp folder (conftest), so publish works on Path.home() as it does live.

def _ao():
    return Path.home() / "Agent Outputs"


def _fresh_home():
    ao = _ao()
    if os.path.islink(ao) or ao.is_file():
        ao.unlink()
    elif ao.exists():
        import shutil
        shutil.rmtree(ao)


@pytest.fixture()
def ao_state():
    """~/Agent Outputs (in the temp HOME) absent before and after the test."""
    _fresh_home()
    yield _ao()
    _fresh_home()


def test_where_shortcut_is_the_link_nothing_changes(tmp_path, src, ao_state):
    root = tmp_path / "root"
    root.mkdir()
    os.symlink(str(root), str(_ao()))
    r = H.publish(str(src), "FernOS", "Zip", root=root, owner="Casey")
    assert r["ok"] and r["shortcut"] == "present" and "entries" not in r
    assert r["open_at"] == str(_ao() / "FernOS" / "report.md")
    assert r["where"] == f"Casey finds it at {_ao() / 'FernOS' / 'report.md'}"
    assert os.readlink(_ao()) == str(root)  # still the same link, nothing added through it
    assert sorted(p.name for p in root.iterdir()) == ["FernOS"]


def test_shortcut_into_icloud_drive_is_never_followed(tmp_path, src, ao_state, monkeypatch):
    """goldmac, Dec 9 2026: no hub set and ~/Agent Outputs a link into iCloud Drive.
    Following it (realpath, isdir) from an agent's process raised the macOS dialog '"tmux"
    wants to access files managed by "iCloud Drive"' and publish_file hung until answered.
    The link is now judged by readlink alone; the file is published in the store."""
    root = tmp_path / "root"
    cloud = Path.home() / "Library" / "Mobile Documents" / "com~apple~CloudDocs" / "Agent Outputs"
    os.symlink(str(cloud), str(_ao()))
    ao = str(_ao())

    def guard(fn, follows):
        def inner(p, *a, **k):
            q = os.fspath(p) if not isinstance(p, int) else ""
            assert "Mobile Documents" not in q, f"looked into iCloud Drive: {q}"
            if follows:  # stat, isdir and realpath follow the link itself
                assert not (q == ao or q.startswith(ao + os.sep)), f"followed {q}"
            return fn(p, *a, **k)
        return inner
    monkeypatch.setattr(os.path, "realpath", guard(os.path.realpath, True))
    monkeypatch.setattr(os.path, "isdir", guard(os.path.isdir, True))
    monkeypatch.setattr(os, "stat", guard(os.stat, True))
    monkeypatch.setattr(os, "lstat", guard(os.lstat, False))
    assert H.leads_into_icloud(_ao()) and H.leads_into_icloud(ao)
    r = H.publish(str(src), "FernOS", "Zip", root=root, owner="Casey")
    assert r["ok"], r
    assert r["shortcut"].startswith("left alone (a link into iCloud Drive")
    assert r["open_at"] == str(root / "FernOS" / "report.md")
    assert "leads into iCloud Drive" in r["where"]
    assert os.readlink(_ao()) == str(cloud)  # left as it was


def test_leads_into_icloud_reads_the_link_only(tmp_path):
    a = tmp_path / "a"
    os.symlink("/Users/x/Library/Mobile Documents/com~apple~CloudDocs/AO", a)
    b = tmp_path / "b"
    os.symlink(str(tmp_path / "store"), b)
    c = tmp_path / "c"
    c.mkdir()
    assert H.leads_into_icloud(a) is True
    assert H.leads_into_icloud(b) is False
    assert H.leads_into_icloud(c) is False  # not a link
    assert H.leads_into_icloud(tmp_path / "missing") is False


def test_where_shortcut_is_missing_it_is_made(tmp_path, src, ao_state):
    root = tmp_path / "root"
    r = H.publish(str(src), "FernOS", "Zip", root=root)
    assert r["ok"] and r["shortcut"] == "created" and os.readlink(_ao()) == str(root)
    assert r["open_at"] == str(_ao() / "FernOS" / "report.md")
    assert r["where"].startswith("The owner finds it at ")


def test_real_folder_gets_a_link_per_agent_and_keeps_its_own(tmp_path, src, ao_state):
    root = tmp_path / "root"
    (root / "DemoBot").mkdir(parents=True)  # another agent already in the store
    (_ao() / "Notes").mkdir(parents=True)  # his own folder, unrelated
    (_ao() / "Notes" / "mine.txt").write_text("keep")
    (_ao() / ".DS_Store").write_text("x")
    r = H.publish(str(src), "FernOS", "Zip", root=root, owner="Casey")
    assert r["ok"] and r["shortcut"] == "left alone (a folder)"
    assert r["entries"] == {"DemoBot": "created", "FernOS": "created"}
    assert os.readlink(_ao() / "FernOS") == str(root / "FernOS")
    assert os.readlink(_ao() / "DemoBot") == str(root / "DemoBot")
    assert r["open_at"] == str(_ao() / "FernOS" / "report.md")
    assert (_ao() / "FernOS" / "report.md").read_text() == "hello\n"
    assert r["where"] == f"Casey finds it at {_ao() / 'FernOS' / 'report.md'}"
    assert (_ao() / "Notes" / "mine.txt").read_text() == "keep" and not os.path.islink(_ao())
    assert sorted(p.name for p in _ao().iterdir()) == [".DS_Store", "DemoBot", "FernOS", "Notes"]
    again = H.publish(str(src), "FernOS", "Zip", root=root)  # idempotent
    assert again["entries"] == {"DemoBot": "present", "FernOS": "present"}


def test_real_folder_with_a_real_agent_folder_is_left_alone(tmp_path, src, ao_state):
    root = tmp_path / "root"
    hand = _ao() / "DeskBot" / "cyber-monday-2026"
    hand.mkdir(parents=True)
    (hand / "post.md").write_text("by hand")
    r = H.publish(str(src), "deskbot", "Plan", root=root, owner="Casey")
    assert r["ok"] and r["agent"] == "deskbot"
    assert r["entries"] == {"deskbot": "left alone (a folder)"}  # matched ignoring case
    store = root / "deskbot" / "report.md"
    assert r["open_at"] == str(store)
    assert r["where"] == (f"{_ao() / 'DeskBot'} is a separate folder (left alone, not this "
                          f"agent's published files), so Casey finds it at {store}")
    assert not os.path.islink(_ao() / "DeskBot")
    assert sorted(p.name for p in (_ao() / "DeskBot").iterdir()) == ["cyber-monday-2026"]
    assert (hand / "post.md").read_text() == "by hand"


def test_shortcut_elsewhere_or_a_file_names_the_store_path(tmp_path, src, ao_state):
    root = tmp_path / "root"
    _ao().write_text("not a folder")
    r = H.publish(str(src), "FernOS", "Zip", root=root)
    assert r["shortcut"] == "left alone (a file)" and "entries" not in r
    assert r["open_at"] == str(root / "FernOS" / "report.md")
    assert "is not a folder, so the owner finds it at" in r["where"]
    assert _ao().read_text() == "not a folder"
    _fresh_home()
    other = tmp_path / "other"
    other.mkdir()
    os.symlink(str(other), str(_ao()))
    r = H.publish(str(src), "FernOS", "Zip", root=root)
    assert r["open_at"] == str(root / "FernOS" / "report.md")
    assert "does not reach this agent's folder" in r["where"] and list(other.iterdir()) == []


# ------------------------------------------------------------------ fleet glue

@pytest.fixture()
def fl(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    for name, path in {"FLEET_DIR": d, "PERSONAS": d / "personas.json",
                       "MESSAGES_LOG": d / "messages.jsonl", "HOSTS": d / "hosts.json"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "testmac")
    cfg = tmp_path / "outputs-sync.json"
    cfg.write_text(json.dumps({"source_root": str(tmp_path / "human")}))
    monkeypatch.setenv("AGENT_OUTPUTS_SYNC_CONFIG", str(cfg))
    proj = tmp_path / "DemoBot"
    proj.mkdir()
    reg = {"s2": {"name": "DemoBot", "cwd": str(proj)},
           "s5": {"name": "DemoBot-twin", "cwd": str(proj)}}
    (d / "personas.json").write_text(json.dumps(reg))
    fleet._proj = proj
    return fleet


VERIFIED = {"trust": "verified", "session_id": "s2", "name": "DemoBot", "machine": "testmac"}


def test_publish_local_uses_the_verified_name_and_logs(fl, tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    (fl._proj / "out.md").write_text("x")
    r = fl._publish_local("out.md", "Out", "", False, VERIFIED)  # relative to its own folder
    assert r["ok"] and r["path"] == str(tmp_path / "human" / "DemoBot" / "out.md")
    assert r["where"].startswith("Casey finds it at ") and r["where"].endswith(r["open_at"])
    row = json.loads(fl.MESSAGES_LOG.read_text().splitlines()[-1])
    assert row["kind"] == "publish" and row["target"] == "DemoBot" and row["outcome"] == "copied"


def test_publish_local_shared_folder_uses_the_first_persona(fl, tmp_path):
    (fl._proj / "out.md").write_text("x")
    who = dict(VERIFIED, session_id="s5", name="DemoBot-twin")
    assert fl._publish_local("out.md", "Out", "", False, who)["agent"] == "DemoBot"


@pytest.mark.parametrize("who,why", [
    ({"trust": "unverified", "claimed": "DemoBot"}, "verify"),
    ({"trust": "remote", "name": "DemoBot", "session_id": "s2"}, "verify"),
    ({"trust": "verified", "session_id": "x", "name": ""}, "persona"),
])
def test_publish_local_refuses_unverified_or_nameless(fl, tmp_path, who, why):
    (fl._proj / "out.md").write_text("x")
    r = fl._publish_local(str(fl._proj / "out.md"), "Out", "", False, who)
    assert not r["ok"] and why in r["error"]
    assert not (tmp_path / "human").exists()


def test_cli_publish(fl, tmp_path, monkeypatch, capsys):
    (fl._proj / "out.md").write_text("x")
    monkeypatch.setattr(fl, "_arriving_sender", lambda label, carried: VERIFIED)
    fl.cmd_publish([str(fl._proj / "out.md"), "Out", "desc", "--draft"])
    r = json.loads(capsys.readouterr().out)
    assert r["ok"] and r["file"] == "drafts/out.md"


# ------------------------------------------------------------------ the hub (2026-12-06)
# One home for published files, bluemac's iCloud Drive "Agent Outputs": every publish lands in
# this Mac's store, then goes straight to the hub (a child process there, ssh from elsewhere).

HUMANFILES_PY = str(Path(H.__file__).resolve())
HUB_ROOT = "~/Library/Mobile Documents/com~apple~CloudDocs/Agent Outputs"


@pytest.fixture()
def hub(fl, tmp_path, monkeypatch):
    """fl with a hub set to bluemac; ssh is faked: the remote command runs here under sh with
    HOME = a fake bluemac home. hub.calls holds every argv; hub.down makes ssh fail (255)."""
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({"human_files": {
        "hub": "bluemac", "hub_root": HUB_ROOT, "hub_python": sys.executable,
        "hub_script": HUMANFILES_PY}}))
    monkeypatch.setattr(fl, "FLEET_CONFIG", cfg)
    fl.HOSTS.write_text(json.dumps({"bluemac": {"ssh": "bluemac@bluemac"}}))
    monkeypatch.setattr(H, "PENDING", tmp_path / "fleet" / "hub-pending.json")
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    big = tmp_path / "bluemac-home"
    big.mkdir()
    real = H._run

    class S:
        calls = []
        down = False
        home = big
        root = big / "Library/Mobile Documents/com~apple~CloudDocs/Agent Outputs"

    def fake(cmd, **kw):
        S.calls.append(cmd)
        if cmd[0] != "ssh":
            return real(cmd, **kw)
        assert "BatchMode=yes" in cmd and cmd[-2] == "bluemac@bluemac"
        if S.down:
            return subprocess.CompletedProcess(cmd, 255, b"", b"ssh: connect to host bluemac "
                                                            b"port 22: Operation timed out\n")
        return real(["/bin/sh", "-c", cmd[-1]], env=dict(os.environ, HOME=str(big)), **kw)

    monkeypatch.setattr(H, "_run", fake)
    return S


import subprocess  # noqa: E402


def test_hub_command_leaves_a_tilde_script_to_the_remote_home():
    argv = H.hub_command({"ssh": "b", "script": "~/code/AgentOperator/fleet/humanfiles.py",
                          "python": "python3"}, {"agent": "X"})
    assert argv[:5] == ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5"]
    assert argv[-1].startswith('python3 "$HOME"/code/AgentOperator/fleet/humanfiles.py '
                               "receive '{")


def test_hub_publish_from_another_mac_goes_straight_to_bluemac(hub, fl, tmp_path):
    (fl._proj / "out.md").write_text("x")
    r = fl._publish_local("out.md", "Out", "the file", False, VERIFIED)
    assert r["ok"] and r["hub"]["delivered"] and r["hub"]["machine"] == "bluemac"
    assert (tmp_path / "human" / "DemoBot" / "out.md").is_file()  # the store keeps a copy
    landed = hub.root / "DemoBot" / "out.md"
    assert landed.read_text() == "x"
    idx = (hub.root / "DemoBot" / "INDEX.md").read_text()
    assert "· Out · the file · out.md" in idx
    seen = hub.home / "Agent Outputs" / "DemoBot" / "out.md"  # ~/Agent Outputs made there
    assert r["open_at"] == str(seen)
    assert r["where"] == f"Casey finds it at {seen} on bluemac"
    again = fl._publish_local("out.md", "Out", "the file", False, VERIFIED)
    assert again["hub"]["delivered"]
    assert sorted(p.name for p in (hub.root / "DemoBot").iterdir()) == [
        ".index.lock", "INDEX.md", "out.md"]  # never doubled, never overwritten
    d = fl._publish_local("out.md", "Out draft", "", True, VERIFIED)
    assert (hub.root / "DemoBot" / "drafts" / "out.md").is_file() and d["hub"]["delivered"]
    assert not H.PENDING.exists() or json.loads(H.PENDING.read_text()) == []


def test_hub_unreachable_keeps_it_here_and_sends_it_with_the_next_publish(hub, fl, tmp_path,
                                                                        ao_state):
    (fl._proj / "a.md").write_text("a")
    (fl._proj / "b.md").write_text("b")
    hub.down = True
    r = fl._publish_local("a.md", "A", "", False, VERIFIED)
    store = tmp_path / "human" / "DemoBot" / "a.md"
    assert r["ok"] and not r["hub"]["delivered"] and r["hub"]["pending"] == 1
    assert store.is_file() and r["open_at"] == str(store)  # ~/Agent Outputs never touched
    assert not os.path.lexists(ao_state)
    assert "It is not on bluemac yet (ssh: connect to host bluemac port 22: Operation timed " \
           "out)" in r["where"] and "next publish from this Mac" in r["where"]
    assert not hub.root.exists()
    assert [x["src"] for x in json.loads(H.PENDING.read_text())] == [str(store)]
    hub.down = False
    r2 = fl._publish_local("b.md", "B", "", False, VERIFIED)
    assert r2["hub"]["delivered"] and r2["hub"]["also_delivered"] == ["a.md"]
    assert "pending" not in r2["hub"] and json.loads(H.PENDING.read_text()) == []
    assert (hub.root / "DemoBot" / "a.md").read_text() == "a"
    idx = (hub.root / "DemoBot" / "INDEX.md").read_text()
    assert "· A · a.md" in idx and "· B · b.md" in idx


def test_publish_on_the_hub_itself_is_a_local_copy(hub, fl, tmp_path, monkeypatch, ao_state):
    monkeypatch.setattr(fl, "_this_machine", lambda: "bluemac")
    root = tmp_path / "icloud" / "Agent Outputs"
    cfg = json.loads(fl.FLEET_CONFIG.read_text())
    cfg["human_files"]["hub_root"] = str(root)
    fl.FLEET_CONFIG.write_text(json.dumps(cfg))
    (fl._proj / "out.md").write_text("x")
    r = fl._publish_local("out.md", "Out", "", False, VERIFIED)
    assert r["ok"] and r["hub"]["delivered"] and "shortcut" not in r
    assert all(c[0] != "ssh" for c in hub.calls) and hub.calls[-1][2] == "receive"
    assert (root / "DemoBot" / "out.md").read_text() == "x"
    assert os.readlink(ao_state) == str(root)  # ~/Agent Outputs on the hub leads to the hub root
    assert r["open_at"] == str(ao_state / "DemoBot" / "out.md")


def test_hub_not_in_hosts_says_so_and_queues(hub, fl, tmp_path):
    fl.HOSTS.write_text("{}")
    (fl._proj / "out.md").write_text("x")
    r = fl._publish_local("out.md", "Out", "", False, VERIFIED)
    assert r["ok"] and not r["hub"]["delivered"] and "hosts.json" in r["where"]
    assert hub.calls == []


def test_hub_error_with_an_older_item_pending_queues_both_and_never_crashes(hub, fl, tmp_path):
    """2026-12-06: with the hub in error and an older item pending, the retry loop called
    deliver() -> hub_command() -> hub["script"] and raised KeyError after the store copy."""
    (fl._proj / "a.md").write_text("a")
    (fl._proj / "b.md").write_text("b")
    hub.down = True
    assert fl._publish_local("a.md", "A", "", False, VERIFIED)["hub"]["pending"] == 1
    hub.down = False
    fl.HOSTS.write_text("{}")  # now the hub itself is in error
    r = fl._publish_local("b.md", "B", "", False, VERIFIED)
    assert r["ok"] and not r["hub"]["delivered"] and r["hub"]["pending"] == 2
    assert "hosts.json" in r["where"]
    assert sorted(Path(x["src"]).name for x in json.loads(H.PENDING.read_text())) == [
        "a.md", "b.md"]


# 2026-12-06: on bluemac ~/Agent Outputs is a link into iCloud Drive, and an agent's own process
# (tmux, claude) may not hold the iCloud Drive grant, so touching it can raise a macOS dialog.
# With a hub set, the publishing process makes no file system call on ~/Agent Outputs (not
# even an lstat of the link) or anything under ~/Library/Mobile Documents.

_SPIED = ("stat", "lstat", "scandir", "listdir", "readlink", "open", "mkdir", "makedirs",
          "symlink", "link", "unlink", "rename", "replace", "chmod", "access", "rmdir")


@pytest.fixture()
def icloud_spy(ao_state):
    """~/Agent Outputs (temp HOME) -> a fake iCloud Drive folder under the temp HOME's
    Library/Mobile Documents, as on bluemac. on() turns on a guard that records (and with
    refuse, refuses) every os / open call on either; hits lists them; off() ends it."""
    import builtins
    import io
    import posixpath
    icloud = Path.home() / "Library/Mobile Documents/com~apple~CloudDocs/Agent Outputs"
    icloud.mkdir(parents=True, exist_ok=True)
    os.symlink(str(icloud), str(ao_state))
    banned = [posixpath.normpath(str(ao_state)).casefold(),
              posixpath.normpath(str(Path.home() / "Library/Mobile Documents")).casefold()]
    hits = []

    def bad(a):
        if isinstance(a, (str, bytes, os.PathLike)):
            s = os.fsdecode(os.fspath(a))
            s = posixpath.normpath(s).casefold()
            return any(s == b or s.startswith(b + "/") for b in banned)
        return False

    refusing = [True]

    def wrap(fn, name):
        def guarded(*a, **k):
            if a and bad(a[0]) or len(a) > 1 and bad(a[1]):
                hits.append((name, str(a[0])))
                if refusing[0]:
                    raise PermissionError(f"spy: {name} {a[0]}")
            return fn(*a, **k)
        return guarded

    class Spy:
        pass

    saved = [(os, n, getattr(os, n)) for n in _SPIED if hasattr(os, n)]
    saved += [(builtins, "open", builtins.open), (io, "open", io.open)]

    def on(refuse=True):
        refusing[0] = refuse
        for mod, n, fn in saved:
            setattr(mod, n, wrap(fn, f"{mod.__name__}.{n}"))

    def off():
        for mod, n, fn in saved:
            setattr(mod, n, fn)

    Spy.on, Spy.off, Spy.hits, Spy.ao, Spy.icloud = on, off, hits, ao_state, icloud
    try:
        yield Spy
    finally:
        off()


def test_hub_publish_never_touches_icloud_from_this_process(hub, fl, tmp_path, icloud_spy):
    cfg = json.loads(fl.FLEET_CONFIG.read_text())
    cfg["human_files"]["hub_ssh"] = "bluemac@bluemac"  # as on bluemac (there bluemac@localhost)
    fl.FLEET_CONFIG.write_text(json.dumps(cfg))
    (fl._proj / "a.md").write_text("a")
    (fl._proj / "b.md").write_text("b")
    icloud_spy.on()
    r = fl._publish_local("a.md", "A", "", False, VERIFIED)
    assert r["ok"] and r["hub"]["delivered"] and "shortcut" not in r and "entries" not in r
    assert r["open_at"] == str(hub.home / "Agent Outputs" / "DemoBot" / "a.md")
    hub.down = True  # undelivered: the answer names the store, still without looking
    r2 = fl._publish_local("b.md", "B", "", True, VERIFIED)
    store = tmp_path / "human" / "DemoBot" / "drafts" / "b.md"
    assert r2["ok"] and not r2["hub"]["delivered"] and r2["open_at"] == str(store)
    assert r2["where"].startswith(f"Casey finds it at {store} on this Mac. It is not on bluemac")
    bad = fl._publish_local(str(icloud_spy.ao / "DemoBot" / "x.md"), "X", "", False, VERIFIED)
    assert not bad["ok"] and "~/Agent Outputs are not touched here" in bad["error"]
    bad = fl._publish_local(str(icloud_spy.icloud / "x.md"), "X", "", False, VERIFIED)
    assert not bad["ok"] and "~/Library/Mobile Documents" in bad["error"]
    icloud_spy.off()
    assert icloud_spy.hits == []
    assert list(icloud_spy.icloud.iterdir()) == []


def test_without_a_hub_the_shortcut_is_still_checked(fl, tmp_path, icloud_spy):
    """The guard is real: without a hub, publish still looks at ~/Agent Outputs (as before)."""
    (fl._proj / "a.md").write_text("a")
    icloud_spy.on(refuse=False)
    r = fl._publish_local("a.md", "A", "", False, VERIFIED)
    icloud_spy.off()
    assert r["ok"] and ("os.lstat", str(icloud_spy.ao)) in icloud_spy.hits


@pytest.mark.parametrize("path,hit", [
    ("~/Agent Outputs", "~/Agent Outputs"), ("~/agent outputs/X/y.md", "~/Agent Outputs"),
    ("~/Library/Mobile Documents/com~apple~CloudDocs/a", "~/Library/Mobile Documents"),
    ("~/Agent Outputs (old)/a", ""), ("~/.agentoperator/for-owner/X/a", ""),
    ("/elsewhere/Agent Outputs/a", "")])
def test_hands_off_is_by_name_only(path, hit):
    assert H.hands_off(path, "/Users/x") == hit


@pytest.mark.skipif(not os.path.exists("/usr/bin/python3"), reason="no system python")
def test_receive_runs_under_the_system_python_ssh_uses(tmp_path):
    """Over ssh the hub runs `python3` from a bare PATH: /usr/bin/python3 (3.9 on macOS)."""
    home = tmp_path / "home"
    home.mkdir()
    args = {"root": HUB_ROOT, "agent": "FernOS", "name": "f.zip", "title": "Zip",
            "description": "", "draft": False, "today": "2026-12-06", "owner": "Casey"}
    r = subprocess.run(["/usr/bin/python3", HUMANFILES_PY, "receive", json.dumps(args)],
                       input=b"PK", capture_output=True, env=dict(os.environ, HOME=str(home)))
    out = json.loads(r.stdout.decode().strip().splitlines()[-1])
    assert r.returncode == 0 and out["ok"], r.stderr
    root = home / "Library/Mobile Documents/com~apple~CloudDocs/Agent Outputs"
    assert (root / "FernOS" / "f.zip").read_bytes() == b"PK"
    assert out["open_at"] == str(home / "Agent Outputs" / "FernOS" / "f.zip")


def test_standard_rules_add_the_human_files_block(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    assert fleet._ensure_standard_rules(str(tmp_path))["human_files"] == "added"
    assert fleet._ensure_standard_rules(str(tmp_path))["human_files"] == "present"
    text = (tmp_path / "CLAUDE.md").read_text()
    assert ("\n\n" + ANNOUNCED) in text and text.count(H.RULE_HEADING) == 1
    assert handoff.ensure_block(tmp_path, H.block("Casey")) == "present"


def test_standard_rules_update_the_2026_11_29_block_in_place(tmp_path, monkeypatch):
    old = ANNOUNCED.replace(
        "finished exports, media, visuals, and drafts",
        "finished reports, plans, exports, media, and drafts"
    ).split("\n- Publish only")[0] + "\n- Anything awaiting" + ANNOUNCED.split("\n- Anything awaiting")[1]
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + old + "\n## After\nkept\n")
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    assert fleet._ensure_standard_rules(str(tmp_path))["human_files"] == "updated"
    assert (tmp_path / "CLAUDE.md").read_text().startswith(
        "# Mine\n\n" + ANNOUNCED + "\n## After\nkept\n")  # every other byte kept
    assert fleet._ensure_standard_rules(str(tmp_path))["human_files"] == "present"
