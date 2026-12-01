"""Agent Outputs sync (outputs_sync.py) against a LOCAL temp "remote": a fake ssh that runs
the remote command through sh in a temp home, so the macOS rsync client, the remote
inspection script, the quoting of "My Drive" and every rule run for real with no network.
Plus the dashboard heartbeat hook."""
import io
import json
import os
import socket
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import outputs_sync as osync  # noqa: E402

FAKE_SSH = """#!/bin/sh
echo "$*" >> "{log}"
[ -f "{down}" ] && {{ echo "ssh: connect to host workmac port 22: Operation timed out" >&2; exit 255; }}
while [ $# -gt 0 ]; do case "$1" in -o|-l|-p|-i) shift 2;; -*) shift;; *) shift; break;; esac; done
cd "{home}" && exec /bin/sh -c "$*"
"""
DAY = datetime.now().strftime("%Y-%m-%d")
T0 = time.time() - 7200


@pytest.fixture
def env(tmp_path):
    home = tmp_path / "remotehome"
    drive = home / "Library/CloudStorage/GoogleDrive-x/My Drive"
    drive.mkdir(parents=True)
    root = tmp_path / "for-owner"
    (root / "Operator").mkdir(parents=True)
    put(root, ".README.txt", "how to use this folder")
    ssh = tmp_path / "fake-ssh"
    ssh.write_text(FAKE_SSH.format(log=tmp_path / "ssh.log", down=tmp_path / "DOWN", home=home))
    ssh.chmod(0o755)
    cfg = {
        "enabled": True, "remote_host": "workmac", "ssh": str(ssh),
        "remote_base": "~/Library/CloudStorage/GoogleDrive-x/My Drive/Agent Outputs",
        "source_root": str(root), "max_file_mb": 1, "timeout_s": 60,
    }
    cfg_path = tmp_path / "outputs-sync.json"
    cfg_path.write_text(json.dumps(cfg))

    class E:
        pass
    e = E()
    e.tmp, e.home, e.root, e.cfg_path, e.cfg = tmp_path, home, root, cfg_path, cfg
    e.src = root / "Operator"
    e.log = tmp_path / "state" / "outputs-sync.log"
    e.ledger = tmp_path / "state" / "outputs-sync-ledger.json"
    e.base = drive / "Agent Outputs"
    e.dest = e.base / "Operator"
    e.down = tmp_path / "DOWN"
    e.ssh_log = tmp_path / "ssh.log"

    def run(*args):
        out = io.StringIO()
        rc = osync.main(["--config", str(cfg_path), "--log", str(e.log), *args], out=out)
        return rc, out.getvalue()
    e.run = run

    def save(**kw):
        cfg.update(kw)
        cfg_path.write_text(json.dumps(cfg))
    e.save = save

    def calls():
        return len(e.ssh_log.read_text().splitlines()) if e.ssh_log.exists() else 0
    e.calls = calls

    def led():
        return json.loads(e.ledger.read_text())
    e.led = led

    def files():
        return sorted(str(p.relative_to(e.base)) for p in e.base.rglob("*") if p.is_file())
    e.files = files
    return e


def put(root: Path, rel: str, text="x", mtime=None) -> Path:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text)
    if mtime is not None:
        os.utime(p, (mtime, mtime))
    return p


# ---------------------------------------------------------------- rules (local list)

@pytest.mark.parametrize("name,is_dir,why", [
    (".DS_Store", False, "dotfile"), (".git", True, "dot folder"), (".cache", True, "dot folder"),
    (".env.local", False, "secret-looking name"), ("server.PEM", False, "secret-looking name"),
    ("deck.key", False, "secret-looking name"), ("cert.p12", False, "secret-looking name"),
    ("login.keychain-db", False, "secret-looking name"), ("id_rsa.pub", False, "secret-looking name"),
    ("id_ed25519", False, "secret-looking name"), ("My_Secret_plan.md", False, "secret-looking name"),
    ("API-TOKEN.txt", False, "secret-looking name"), ("credentials", True, "secret-looking name"),
    ("Passwords.csv", False, "secret-looking name"), ("x.mobileprovision", False, "secret-looking name"),
    ("node_modules", True, "build or dependency folder"),
    ("__pycache__", True, "build or dependency folder"), ("venv", True, "build or dependency folder"),
    ("build", True, "build or dependency folder"), ("x.pyc", False, "build artifact"),
    ("a\nb", False, "control character in name"),
    ("notes.md", False, ""), ("build.md", False, ""), ("drafts", True, ""),
])
def test_name_rules(name, is_dir, why):
    assert osync.name_reason(name, is_dir) == why


def test_scan_skips_and_reasons(env):
    s = env.src
    put(s, "keep.md")
    put(s, "sub dir/ünï ćode/it's \"quoted\".md")
    put(s, ".hidden")
    put(s, "drafts/.env")
    put(s, "repo/.git/HEAD")
    put(s, "repo/code.py")
    put(s, "web/node_modules/x.js")
    put(s, "my token.txt")
    put(s, "extra/skip-me.tmp")
    (s / "big.bin").write_bytes(b"0" * (2 * 1024 * 1024))
    os.symlink("/etc/hosts", s / "link-out")
    os.symlink(s / "nowhere", s / "broken")
    sock = socket.socket(socket.AF_UNIX)
    sock_path = s / "sock"
    try:
        sock.bind(str(sock_path))
    except OSError:
        sock_path = None  # path too long on this machine; the other cases still run
    cands, skipped = osync.scan(str(s), 1024 * 1024, ["*.tmp"])
    names = [c[0] for c in cands]
    assert names == ["keep.md", "sub dir/ünï ćode/it's \"quoted\".md"]
    why = dict(skipped)
    assert why[".hidden"] == "dotfile"
    assert why["drafts/.env"] == "secret-looking name"
    assert why["repo/"] == "code repo (holds .git)"
    assert why["web/node_modules/"] == "build or dependency folder"
    assert why["my token.txt"] == "secret-looking name"
    assert why["extra/skip-me.tmp"] == "excluded by config"
    assert why["big.bin"].startswith("too large")
    assert why["link-out"] == "symlink (not followed)"
    assert why["broken"] == "broken symlink"
    if sock_path:
        assert why["sock"].startswith("not a regular file")
    sock.close()


def test_scan_root_agents_loose_files_and_repo_agent(env):
    put(env.root, "AtlasBot/a.md")
    put(env.root, "Repoish/.git/HEAD")
    put(env.root, "Repoish/b.md")
    put(env.root, "loose.md")
    os.symlink(env.tmp, env.root / "Linked")
    agents, files, skipped, loose = osync.scan_root(str(env.root), 1 << 20)
    assert agents == ["AtlasBot", "Operator", "Repoish"]
    assert [f[0] for f in files] == ["AtlasBot/a.md"]
    why = dict(skipped)
    assert why["Repoish/"] == "source is a code repo (holds .git)"
    assert why[".README.txt"] == "dotfile" and why["Linked"] == "symlink (not followed)"
    assert loose == ["loose.md"]


def test_rsync_filters_catch_bad_names_even_if_listed(tmp_path):
    """Second layer: hand rsync a list that wrongly names bad files; its filters drop them."""
    src, dst = tmp_path / "s", tmp_path / "d"
    bad = [".env", "Secret.md", "a/.hidden", "x.KEY", "node_modules/m.js", "TOKENS.txt", "c.pyc",
           "deep/__pycache__/z.py", "big.bin"]
    for b in bad + ["ok.md"]:
        put(src, b)
    (src / "big.bin").write_bytes(b"0" * 3000)
    dst.mkdir()
    lf = tmp_path / "list"
    lf.write_bytes(b"".join(x.encode() + b"\0" for x in bad + ["ok.md"]))
    subprocess.run(["/usr/bin/rsync", "--times", "--from0", f"--files-from={lf}",
                    *osync.rsync_filters([], 2000), f"{src}/", f"{dst}/"],
                   check=True, capture_output=True)
    got = sorted(str(p.relative_to(dst)) for p in dst.rglob("*") if p.is_file())
    assert got == ["ok.md"]


@pytest.mark.parametrize("rel,n,want", [
    ("Op/report.pdf", 1, f"Op/report (agent update {DAY}).pdf"),
    ("Op/report.final.pdf", 1, f"Op/report.final (agent update {DAY}).pdf"),
    ("Op/README", 1, f"Op/README (agent update {DAY})"),
    ("Op/v1.2/README", 3, f"Op/v1.2/README (agent update {DAY}) 3"),
    ("Op/a.md", 2, f"Op/a (agent update {DAY}) 2.md"),
])
def test_beside_names(rel, n, want):
    assert osync.beside_name(rel, DAY, n) == want


# ---------------------------------------------------------------- config

def test_config_parsing(tmp_path):
    p = tmp_path / "c.json"
    p.write_text(json.dumps({"remote_base": "/x"}))
    c = osync.load_config(p)
    assert c["enabled"] is False and c["max_file_mb"] == 50
    assert c["source_root"] == "~/.agentoperator/for-owner"
    for bad in ({}, {"remote_base": "/x", "max_file_mb": -1},
                {"remote_base": "/x", "excludes": "nope"},
                {"remote_base": "/x", "source_root": "~/Documents/x"},
                {"remote_base": "/x", "source_root": "~/Desktop"},
                {"remote_base": "/x", "source_root": "~/Downloads/a/b"}):
        p.write_text(json.dumps(bad))
        with pytest.raises(osync.ConfigError):
            osync.load_config(p)
    p.write_text("{not json")
    with pytest.raises(osync.ConfigError):
        osync.load_config(p)


def test_example_config_parses_and_is_safe():
    p = Path(__file__).resolve().parents[1] / "outputs-sync.example.json"
    c = osync.load_config(p)
    assert c["enabled"] is False
    assert osync.placeholder_base(c)
    assert c["source_root"] == "~/.agentoperator/for-owner"
    assert "@" not in c["remote_base"] and "pairs" not in json.loads(p.read_text())


# ---------------------------------------------------------------- the ledger rules

def test_new_file_sent_once_then_idle_makes_no_network_call(env, monkeypatch):
    put(env.src, "a b.md", "one", mtime=T0)
    rc, _ = env.run()
    assert rc == 0 and (env.dest / "a b.md").read_text() == "one"
    assert int((env.dest / "a b.md").stat().st_mtime) == int(T0)
    e = env.led()["files"]["Operator/a b.md"]
    assert e["dest"] == "Operator/a b.md" and e["size"] == 3 and len(e["sha256"]) == 64
    assert "sent new Operator/a b.md" in env.log.read_text()
    ssh_log = env.ssh_log.read_text()
    assert "BatchMode=yes" in ssh_log and "ConnectTimeout=5" in ssh_log
    assert "--delete" not in ssh_log and "remove-source" not in ssh_log and "--backup" not in ssh_log
    # idle: no subprocess at all, no log line
    before_calls, before_log = env.calls(), env.log.read_text()

    def no_network(*a, **k):
        raise AssertionError(f"idle run started a process: {a}")
    monkeypatch.setattr(osync.subprocess, "run", no_network)
    monkeypatch.setattr(osync.subprocess, "Popen", no_network)
    for _ in range(3):
        assert env.run("--scheduled") == (0, "")
    assert env.calls() == before_calls and env.log.read_text() == before_log


def test_touched_but_identical_source_is_not_resent(env, monkeypatch):
    p = put(env.src, "a.md", "same", mtime=T0)
    env.run()
    os.utime(p, (T0 + 500, T0 + 500))
    n = env.calls()
    env.run()
    assert env.calls() == n
    assert env.led()["files"]["Operator/a.md"]["seen_mtime"] == T0 + 500
    env.run()
    assert env.calls() == n


@pytest.mark.parametrize("what", ["delete", "rename", "move"])
def test_unchanged_file_never_resent_after_he_removes_it(env, what):
    put(env.src, "doc.md", "agent", mtime=T0)
    env.run()
    d = env.dest / "doc.md"
    if what == "delete":
        d.unlink()
    elif what == "rename":
        d.rename(env.dest / "my name.md")
    else:
        (env.base / "Archive").mkdir()
        d.rename(env.base / "Archive" / "doc.md")
    n = env.calls()
    for _ in range(2):
        assert env.run()[0] == 0
    assert not d.exists() and env.calls() == n


def test_changed_source_with_untouched_drive_copy_is_replaced_in_place(env):
    put(env.src, "n.md", "v1", mtime=T0)
    env.run()
    put(env.src, "n.md", "v2 longer", mtime=T0 + 60)
    env.run()
    assert (env.dest / "n.md").read_text() == "v2 longer"
    assert env.files() == ["Operator/n.md"]
    assert "replaced Operator/n.md" in env.log.read_text()
    e = env.led()["files"]["Operator/n.md"]
    assert e["dest"] == "Operator/n.md" and e["size"] == len("v2 longer")


def test_drive_rewrote_mtime_but_content_is_ours_replaced_in_place(env):
    """Size equal, mtime moved: the remote sha256 decides it is still our version."""
    put(env.src, "n.md", "v1", mtime=T0)
    env.run()
    os.utime(env.dest / "n.md", (T0 + 9999, T0 + 9999))
    put(env.src, "n.md", "v2", mtime=T0 + 60)
    env.run()
    assert (env.dest / "n.md").read_text() == "v2" and env.files() == ["Operator/n.md"]


@pytest.mark.parametrize("edit", ["size", "mtime"])
def test_his_edit_is_kept_and_new_version_written_beside(env, edit):
    put(env.src, "plan.md", "agent v1", mtime=T0)
    env.run()
    mine = env.dest / "plan.md"
    if edit == "size":
        mine.write_text("owner rewrote this on workmac")
    else:
        mine.write_text("agent V1")                 # same size, different bytes
        os.utime(mine, (T0 + 100, T0 + 100))
    his = mine.read_bytes()
    his_mtime = mine.stat().st_mtime
    put(env.src, "plan.md", "agent v2", mtime=T0 + 60)
    env.run()
    assert mine.read_bytes() == his and mine.stat().st_mtime == his_mtime
    beside = env.dest / f"plan (agent update {DAY}).md"
    assert beside.read_text() == "agent v2"
    led = env.led()
    assert led["files"]["Operator/plan.md"]["dest"] == f"Operator/plan (agent update {DAY}).md"
    assert led["beside_count"] == 1
    assert f"wrote beside Operator/plan (agent update {DAY}).md (their edit kept" in env.log.read_text()
    # the agent changes it again: the beside copy (untouched) is replaced in place
    put(env.src, "plan.md", "agent v3", mtime=T0 + 120)
    env.run()
    assert beside.read_text() == "agent v3" and mine.read_bytes() == his
    assert len(env.files()) == 2
    _, out = env.run("--status")
    assert "written beside (their edit kept, or a different file already there): 1" in out


def test_changed_source_after_he_deleted_it_is_written_at_the_same_name(env):
    put(env.src, "r.md", "v1", mtime=T0)
    env.run()
    (env.dest / "r.md").unlink()
    put(env.src, "r.md", "v2", mtime=T0 + 60)
    env.run()
    assert (env.dest / "r.md").read_text() == "v2"
    assert "sent changed Operator/r.md (the Drive copy had been removed)" in env.log.read_text()


def test_beside_suffix_collisions(env):
    put(env.src, "a.md", "v1", mtime=T0)
    env.run()
    (env.dest / "a.md").write_text("his edit")
    put(env.dest, f"a (agent update {DAY}).md", "something of his")
    put(env.dest, f"a (agent update {DAY}) 2.md", "something else of his")
    put(env.src, "a.md", "v2", mtime=T0 + 60)
    env.run()
    assert (env.dest / f"a (agent update {DAY}) 3.md").read_text() == "v2"
    assert (env.dest / f"a (agent update {DAY}).md").read_text() == "something of his"
    assert (env.dest / f"a (agent update {DAY}) 2.md").read_text() == "something else of his"


@pytest.mark.parametrize("name,beside", [
    ("NOTES", f"NOTES (agent update {DAY})"),
    ("report.final.pdf", f"report.final (agent update {DAY}).pdf"),
    ("v1.2/README", f"v1.2/README (agent update {DAY})"),
])
def test_new_file_colliding_with_his_file_is_written_beside(env, name, beside):
    put(env.dest, name, "his own file")
    put(env.src, name, "agent file", mtime=T0)
    env.run()
    assert (env.dest / name).read_text() == "his own file"
    assert (env.dest / beside).read_text() == "agent file"
    assert env.led()["files"][f"Operator/{name}"]["dest"] == f"Operator/{beside}"
    assert "a different file was already there" in env.log.read_text()


@pytest.mark.parametrize("damage", ["lost", "corrupt"])
def test_lost_or_corrupt_ledger_never_overwrites(env, damage):
    put(env.src, "same.md", "sent before", mtime=T0)
    put(env.src, "edited.md", "sent before", mtime=T0)
    env.run()
    (env.dest / "edited.md").write_text("his edit")
    if damage == "lost":
        env.ledger.unlink()
    else:
        env.ledger.write_text("{garbage")
    env.run()
    # same version already there: recorded, not copied again, no beside copy
    assert (env.dest / "same.md").read_text() == "sent before"
    assert not (env.dest / f"same (agent update {DAY}).md").exists()
    # the owner's edit: untouched, ours beside it
    assert (env.dest / "edited.md").read_text() == "his edit"
    assert (env.dest / f"edited (agent update {DAY}).md").read_text() == "sent before"
    led = env.led()
    assert set(led["files"]) == {"Operator/same.md", "Operator/edited.md"}
    if damage == "corrupt":
        assert list(env.ledger.parent.glob("outputs-sync-ledger.json.corrupt-*"))


def test_interrupted_transfer_is_not_recorded_and_retry_does_not_duplicate(env):
    put(env.src, "big.md", "payload", mtime=T0)
    broken = env.tmp / "broken-rsync"
    broken.write_text("#!/bin/sh\necho 'rsync: connection unexpectedly closed' >&2\nexit 12\n")
    broken.chmod(0o755)
    env.save(rsync=str(broken))
    assert env.run()[0] == 1
    assert not env.ledger.exists() or "Operator/big.md" not in env.led()["files"]
    assert "rsync rc 12" in env.log.read_text()
    env.save(rsync="/usr/bin/rsync")
    env.run()
    assert env.files() == ["Operator/big.md"]
    assert env.led()["files"]["Operator/big.md"]["dest"] == "Operator/big.md"


def test_transfer_done_but_not_recorded_is_adopted_not_duplicated(env):
    """A crash between rsync and the ledger write: next run finds our version there."""
    put(env.src, "c.md", "v1", mtime=T0)
    env.run()
    led_before = env.ledger.read_text()
    put(env.src, "c.md", "v2", mtime=T0 + 60)
    put(env.dest, "c.md", "v2", mtime=T0 + 60)       # what rsync --times would have left
    env.ledger.write_text(led_before)
    env.run()
    assert env.files() == ["Operator/c.md"]
    assert env.led()["files"]["Operator/c.md"]["size"] == 2
    assert "recorded Operator/c.md" in env.log.read_text()


def test_new_agent_folder_is_picked_up_and_root_files_ignored(env):
    put(env.root, "loose in root.md", "x")
    put(env.root, "NotesBot/first.md", "hi", mtime=T0)
    env.run()
    assert (env.base / "NotesBot" / "first.md").read_text() == "hi"
    assert not (env.base / "loose in root.md").exists()
    assert not (env.base / ".README.txt").exists()
    _, out = env.run("--status")
    assert "ignored (directly in the root, not in an agent folder): loose in root.md" in out
    assert "agents: NotesBot, Operator" in out


def test_exclusions_and_size_cap_enforced(env):
    put(env.src, "ok.md")
    put(env.src, ".env")
    put(env.src, "api token.txt")
    put(env.src, "repo/.git/HEAD")
    put(env.src, "repo/x.md")
    put(env.src, "web/node_modules/m.js")
    (env.src / "big.bin").write_bytes(b"0" * (2 * 1024 * 1024))
    env.run()
    assert env.files() == ["Operator/ok.md"]
    assert list(env.led()["files"]) == ["Operator/ok.md"]


def test_unicode_spaces_quotes_and_source_untouched(env):
    names = ["a b.md", "sub dir/ünï/it's \"q\".md", "日本語 ファイル.txt"]
    for i, n in enumerate(names):
        put(env.src, n, f"v{i}", mtime=T0)
    before = {n: ((env.src / n).read_bytes(), (env.src / n).stat().st_mtime_ns) for n in names}
    env.run()
    for i, n in enumerate(names):
        assert (env.dest / n).read_text() == f"v{i}"
    assert sorted(env.led()["files"]) == sorted(f"Operator/{n}" for n in names)
    n_calls = env.calls()
    env.run()
    assert env.calls() == n_calls                  # recorded correctly, so idle now
    (env.dest / names[1]).write_text("his")
    put(env.src, names[1], "agent v2", mtime=T0 + 60)
    env.run()
    assert (env.dest / names[1]).read_text() == "his"
    assert (env.dest / f"sub dir/ünï/it's \"q\" (agent update {DAY}).md").read_text() == "agent v2"
    assert {n: ((env.src / n).read_bytes(), (env.src / n).stat().st_mtime_ns)
            for n in names if n != names[1]} == {k: v for k, v in before.items() if k != names[1]}


def test_never_deletes_either_side(env):
    put(env.src, "a.md", "a", mtime=T0)
    env.run()
    put(env.dest, "only-on-drive.md", "his")
    (env.src / "a.md").unlink()
    put(env.src, "b.md", "b", mtime=T0)
    assert env.run()[0] == 0
    assert (env.dest / "only-on-drive.md").read_text() == "his"
    assert (env.dest / "a.md").read_text() == "a"       # gone from source, kept on the drive
    assert (env.dest / "b.md").exists()
    assert "Operator/a.md" in env.led()["files"]        # kept, so a return is not resent
    put(env.src, "a.md", "a", mtime=T0)
    n = env.calls()
    env.run()
    assert env.calls() == n


def test_rename_on_this_mac_sends_new_path_and_keeps_old(env):
    put(env.src, "old.md", "x", mtime=T0)
    env.run()
    (env.src / "old.md").rename(env.src / "new.md")
    env.run()
    assert env.files() == ["Operator/new.md", "Operator/old.md"]


def test_missing_drive_parent_is_not_created(env):
    put(env.src, "a.md")
    env.save(remote_base="~/Library/CloudStorage/GoogleDrive-typo/My Drive/Agent Outputs")
    assert env.run()[0] == 1
    assert not (env.home / "Library/CloudStorage/GoogleDrive-typo").exists()


# ---------------------------------------------------------------- run plumbing

def test_unreachable_is_quiet(env):
    put(env.src, "a.md")
    env.down.write_text("1")
    for _ in range(3):
        rc, out = env.run("--scheduled")
        assert rc == 0 and out == ""
    lines = [ln for ln in env.log.read_text().splitlines() if "unreachable" in ln]
    assert len(lines) == 1
    assert env.calls() == 3  # one short attempt per run
    assert not env.ledger.exists() or not env.led()["files"]
    env.down.unlink()
    assert env.run()[0] == 0 and (env.dest / "a.md").exists()


def test_lock_held_exits_quietly(env):
    put(env.src, "a.md")
    fd = osync._lock(env.log.with_name("outputs-sync.lock"))
    assert fd is not None
    try:
        rc, out = env.run()
        assert rc == 0 and out == ""
        assert not (env.dest / "a.md").exists()
    finally:
        os.close(fd)
    env.run()
    assert (env.dest / "a.md").exists()


def test_disabled_config_and_placeholder_copy_nothing(env):
    put(env.src, "a.md")
    env.save(enabled=False)
    assert env.run()[0] == 0 and not env.base.exists()
    env.save(enabled=True, remote_base="~/Library/CloudStorage/GoogleDrive-ACCOUNT/My Drive/Agent Outputs")
    assert env.run()[0] == 0
    assert not env.base.exists() and not env.ssh_log.exists()


def test_local_dry_run_lists_actions_without_contacting(env):
    put(env.src, "sent.md", "s", mtime=T0)
    env.run()
    n = env.calls()
    put(env.src, "sent.md", "changed", mtime=T0 + 60)
    put(env.src, "a b.md", "hello")
    put(env.src, ".env")
    led_before = env.ledger.read_text()
    rc, out = env.run("--local-dry-run")
    assert rc == 0
    assert "send new (written beside if a file is already at that name)  Operator/a b.md" in out
    assert "send changed (replace in place, or write beside if the owner edited it)  Operator/sent.md" in out
    assert "skip (excluded: dotfile)  .README.txt" in out
    assert "skip (excluded: secret-looking name)  Operator/.env" in out
    assert "hello" not in out
    assert env.calls() == n and env.ledger.read_text() == led_before
    assert not (env.dest / "a b.md").exists()


def test_remote_dry_run_reports_exact_actions_and_copies_nothing(env):
    for n in ("same.md", "untouched.md", "edited.md"):
        put(env.src, n, "v1", mtime=T0)
    env.run()
    (env.dest / "edited.md").write_text("his edit")
    put(env.src, "untouched.md", "v2", mtime=T0 + 60)
    put(env.src, "edited.md", "v2", mtime=T0 + 60)
    put(env.src, "new.md", "n")
    snapshot = {f: (env.base / f).read_bytes() for f in env.files()}
    led_before = env.ledger.read_text()
    rc, out = env.run("--dry-run")
    assert rc == 0
    assert "skip (already sent)  Operator/same.md" in out
    assert "replace in place  Operator/untouched.md" in out
    assert f"write beside (their edit kept)  Operator/edited.md  ->  Operator/edited (agent update {DAY}).md" in out
    assert "send new  Operator/new.md" in out
    assert {f: (env.base / f).read_bytes() for f in env.files()} == snapshot
    assert env.ledger.read_text() == led_before


def test_status(env):
    put(env.src, "a.md")
    env.run()
    rc, out = env.run("--status")
    assert "ledger: 1 files" in out and "last sent: Operator/a.md" in out
    assert "files sent in the last day: 1" in out and "last success: never" not in out


def test_log_is_capped(env, monkeypatch):
    monkeypatch.setattr(osync, "LOG_CAP_BYTES", 200)
    r = osync.Runner(osync.load_config(env.cfg_path), env.cfg_path, env.log)
    for i in range(40):
        r.log(f"line {i} " + "x" * 20)
    assert env.log.stat().st_size < 400
    assert Path(str(env.log) + ".1").exists()


# ---------------------------------------------------------------- dashboard heartbeat hook

@pytest.fixture
def hook(tmp_path, monkeypatch):
    import fleet
    spawned = []

    class FakeProc:
        def __init__(self, argv, **kw):
            spawned.append(argv)
            self.done = False

        def poll(self):
            return 0 if self.done else None

        def kill(self):
            self.done = True

        def wait(self, timeout=None):
            return 0
    monkeypatch.setattr(subprocess, "Popen", FakeProc)
    monkeypatch.setattr(fleet, "OUTPUTS_SYNC_CONFIG", tmp_path / "outputs-sync.json")
    monkeypatch.setattr(fleet, "_OUTPUTS_SYNC", {"last": 0.0, "proc": None, "warned": False})
    return fleet, spawned, tmp_path / "outputs-sync.json"


def test_hook_does_nothing_without_config(hook):
    fleet, spawned, cfg = hook
    assert fleet._outputs_sync_tick(1000.0) is False
    cfg.write_text(json.dumps({"enabled": False}))
    assert fleet._outputs_sync_tick(2000.0) is False
    cfg.write_text("{broken")
    assert fleet._outputs_sync_tick(3000.0) is False
    cfg.write_text(json.dumps({"enabled": "yes"}))
    assert fleet._outputs_sync_tick(4000.0) is False
    assert spawned == []


def test_hook_spawns_at_most_once_per_interval(hook):
    fleet, spawned, cfg = hook
    cfg.write_text(json.dumps({"enabled": True}))
    t = 10_000.0
    assert fleet._outputs_sync_tick(t) is True
    assert "--scheduled" in spawned[0] and str(cfg) in spawned[0]
    fleet._OUTPUTS_SYNC["proc"].done = True
    for dt in (60, 120, 240, 299):
        assert fleet._outputs_sync_tick(t + dt) is False
    assert fleet._outputs_sync_tick(t + 300) is True
    # still running at the next interval: no second copy
    assert fleet._outputs_sync_tick(t + 600) is False
    assert len(spawned) == 2
    # stuck past the kill limit: stopped, and a fresh one starts
    assert fleet._outputs_sync_tick(t + 300 + fleet.OUTPUTS_SYNC_KILL_AFTER_S) is True
    assert len(spawned) == 3


def test_hook_never_raises(hook, monkeypatch):
    fleet, spawned, cfg = hook
    cfg.write_text(json.dumps({"enabled": True}))

    def boom(*a, **k):
        raise OSError("no python")
    monkeypatch.setattr(subprocess, "Popen", boom)
    assert fleet._outputs_sync_tick(50_000.0) is False
    assert fleet._outputs_sync_tick(60_000.0) is False
