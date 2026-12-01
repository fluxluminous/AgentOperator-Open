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

# The approved block, with a sample owner name. Never reword it.
ANNOUNCED = """## Human files (fleet standard)
- Files for Jordan (finished reports, plans, exports, media, and drafts awaiting Jordan's approval) go only through the fleet `publish_file(path, title, description, draft)` tool or `fleet.py publish <file> <title> [description] [--draft]`. It copies the file into your own folder (Jordan opens it at `~/Agent Outputs/<your fleet name>/`), never overwrites, and adds a line to that folder's `INDEX.md`.
- Anything awaiting Jordan's approval is published with `draft=true` (`--draft`) and lands in `drafts/`; publish the approved version again without it.
- Never put working files there. Your memory, state, handoffs, logs and scratch belong under `.agent/` in your own project folder; existing ones stay where they are (link them, never move them), and `HANDOFF.md` and `OPEN_LOOPS.md` stay at your folder root.
"""


def test_block_names_the_owner_from_settings():
    assert H.block("Jordan") == ANNOUNCED
    assert "Files for the owner (" in H.block("") and "Jordan" not in H.block("")
    assert H.block("Jordan").count("\n- ") == 3 and "\u2014" not in H.block("Jordan")


def test_index_entries_newest_first_and_other_bytes_kept():
    a = H.add_entry("", "MailBot", H.index_line("2026-11-28", "Plan", "the plan", "plan.md"))
    assert a.startswith("# Files from MailBot\n\n") and a.endswith(
        "- 2026-11-28 · Plan · the plan · plan.md\n")
    b = H.add_entry(a, "MailBot", H.index_line("2026-11-29", "Report", "", "drafts/r.md"))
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
    assert H.agent_folder(tmp_path, "MailBot", {}) == tmp_path / "MailBot"


def test_agent_folder_ignores_case_and_punctuation_exact_wins(tmp_path):
    for n in ("Mabel-Bot", "Atlas_Bot", "notes bot", "NotesBot"):
        (tmp_path / n).mkdir()
    assert H.agent_folder(tmp_path, "mabelbot", {}) == tmp_path / "Mabel-Bot"
    assert H.agent_folder(tmp_path, "atlasbot", {}) == tmp_path / "Atlas_Bot"
    assert H.agent_folder(tmp_path, "notesbot", {}) == tmp_path / "NotesBot"  # exact beats loose


def test_alias_maps_a_different_name_to_its_existing_folder(tmp_path):
    (tmp_path / "PosterStudio").mkdir()
    assert H.agent_folder(tmp_path, "designbot", {}) == tmp_path / "designbot"  # no alias
    f = tmp_path / "human-folders.json"
    f.write_text(json.dumps({"_comment": "x", "DesignBot": "posterstudio", "bad": "../x"}))
    al = H.load_aliases(f)
    assert al == {"designbot": "posterstudio"}
    assert H.agent_folder(tmp_path, "designbot", al) == tmp_path / "PosterStudio"
    assert H.load_aliases(tmp_path / "missing.json") == {}


def test_publish_uses_the_alias_file_in_fleet_state(tmp_path, src, monkeypatch):
    f = tmp_path / "human-folders.json"
    f.write_text(json.dumps({"designbot": "DesignBot"}))
    monkeypatch.setattr(H, "ALIASES", f)
    root = tmp_path / "root"
    (root / "DesignBot").mkdir(parents=True)
    r = H.publish(str(src), "designbot", "Card", root=root)
    assert r["ok"] and r["agent"] == "DesignBot"
    assert sorted(p.name for p in root.iterdir()) == ["DesignBot"]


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
    r = H.publish(str(src), "MailBot", "Report", "what it says", root=root, today="2026-11-29")
    assert r["ok"] and r["path"] == str(root / "MailBot" / "report.md") and r["action"] == "copied"
    assert src.read_text() == "hello\n"  # copied, not moved
    again = H.publish(str(src), "MailBot", "Report", root=root, today="2026-11-29")
    assert again["ok"] and again["action"] == "already there" and again["file"] == "report.md"
    src.write_text("changed\n")
    third = H.publish(str(src), "MailBot", "Report v2", root=root, today="2026-11-30")
    assert third["file"] == "report 2.md"
    assert (root / "MailBot" / "report.md").read_text() == "hello\n"
    idx = (root / "MailBot" / "INDEX.md").read_text()
    entries = [ln for ln in idx.splitlines() if ln.startswith("- ")]
    assert entries == ["- 2026-11-30 · Report v2 · report 2.md",
                       "- 2026-11-29 · Report · what it says · report.md"]
    assert not any(p.name.endswith(".tmp") for p in (root / "MailBot").iterdir())


def test_publish_draft_goes_to_drafts(tmp_path, src):
    r = H.publish(str(src), "MailBot", "Copy", draft=True, root=tmp_path / "root")
    assert r["ok"] and r["file"] == "drafts/report.md" and r["draft"]
    assert (tmp_path / "root" / "MailBot" / "drafts" / "report.md").is_file()


def test_publish_indexes_a_file_already_in_the_folder_in_place(tmp_path):
    folder = tmp_path / "root" / "MailBot" / "sub"
    folder.mkdir(parents=True)
    f = folder / "a.pdf"
    f.write_bytes(b"%PDF")
    r = H.publish(str(f), "MailBot", "A", root=tmp_path / "root", today="2026-11-29")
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
    r = H.publish(p, "MailBot", title, root=tmp_path / "root")
    assert not r["ok"] and why in r["error"]
    assert not (tmp_path / "root" / "MailBot" / "INDEX.md").exists()


def test_concurrent_publishes_all_land(tmp_path, src):
    root = tmp_path / "root"
    out = []

    def go(i):
        f = src.parent / f"f{i}.md"
        f.write_text(str(i))
        out.append(H.publish(str(f), "MailBot", f"T{i}", root=root))

    ts = [threading.Thread(target=go, args=(i,)) for i in range(8)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    assert all(r["ok"] for r in out)
    idx = (root / "MailBot" / "INDEX.md").read_text()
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
    proj = tmp_path / "MailBot"
    proj.mkdir()
    reg = {"s2": {"name": "MailBot", "cwd": str(proj)},
           "s5": {"name": "MailBot-codex", "cwd": str(proj), "harness": "codex"}}
    (d / "personas.json").write_text(json.dumps(reg))
    fleet._proj = proj
    return fleet


VERIFIED = {"trust": "verified", "session_id": "s2", "name": "MailBot", "machine": "testmac"}


def test_publish_local_uses_the_verified_name_and_logs(fl, tmp_path):
    (fl._proj / "out.md").write_text("x")
    r = fl._publish_local("out.md", "Out", "", False, VERIFIED)  # relative to its own folder
    assert r["ok"] and r["path"] == str(tmp_path / "human" / "MailBot" / "out.md")
    row = json.loads(fl.MESSAGES_LOG.read_text().splitlines()[-1])
    assert row["kind"] == "publish" and row["target"] == "MailBot" and row["outcome"] == "copied"


def test_publish_local_codex_twin_uses_the_original_folder(fl, tmp_path):
    (fl._proj / "out.md").write_text("x")
    who = dict(VERIFIED, session_id="s5", name="MailBot-codex")
    assert fl._publish_local("out.md", "Out", "", False, who)["agent"] == "MailBot"


@pytest.mark.parametrize("who,why", [
    ({"trust": "unverified", "claimed": "MailBot"}, "verify"),
    ({"trust": "remote", "name": "MailBot", "session_id": "s2"}, "verify"),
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


def test_standard_rules_add_the_human_files_block(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Jordan")
    assert fleet._ensure_standard_rules(str(tmp_path))["human_files"] == "added"
    assert fleet._ensure_standard_rules(str(tmp_path))["human_files"] == "present"
    text = (tmp_path / "CLAUDE.md").read_text()
    assert text.endswith("\n\n" + ANNOUNCED) and text.count(H.RULE_HEADING) == 1
    assert handoff.ensure_block(tmp_path, H.block("Jordan")) == "present"
