"""The voice launchd jobs run as ProcessType Interactive, so heavy work
elsewhere on the Mac never starves the bridge and the phone never shows Reconnecting. Templates and voice/scripts/apply-priority.sh,
run against a temp LaunchAgents folder with a fake launchctl that must never be called."""

import os
import plistlib
import subprocess
from pathlib import Path

import pytest

VOICE = Path(__file__).resolve().parents[2]
SCRIPT = VOICE / "scripts" / "apply-priority.sh"
TEMPLATES = {
    "bridge": VOICE / "bridge" / "com.agentoperator.bridge.plist",
    "voice": VOICE / "voice-service" / "com.agentoperator.voice.plist",
    "link": VOICE / "link" / "com.agentoperator.link.plist",
}


def load(path):
    """Through plutil, as launchd does: the link template's comment holds "--", which
    plutil accepts and a strict XML parser does not."""
    return plistlib.loads(subprocess.run(["plutil", "-convert", "xml1", "-o", "-", str(path)],
                                         capture_output=True, check=True, timeout=30).stdout)


@pytest.mark.parametrize("short", sorted(TEMPLATES))
def test_template_is_interactive_without_root_keys(short):
    d = load(TEMPLATES[short])
    assert d["Label"] == f"com.agentoperator.{short}"
    assert d["ProcessType"] == "Interactive"
    assert "Nice" not in d  # a negative nice needs root; a user agent cannot set it


@pytest.fixture()
def agents(tmp_path):
    d = tmp_path / "LaunchAgents"
    d.mkdir()
    for short, src in TEMPLATES.items():
        p = load(src)
        p.pop("ProcessType", None)  # an install from before this change
        if short == "link":
            p["ProcessType"] = "Background"
        (d / src.name).write_bytes(plistlib.dumps(p))
    fake = tmp_path / "bin"
    fake.mkdir()
    marker = tmp_path / "launchctl-called"
    (fake / "launchctl").write_text(f"#!/bin/sh\ntouch '{marker}'\nexit 1\n")
    (fake / "launchctl").chmod(0o755)
    env = dict(os.environ, LAUNCH_AGENTS_DIR=str(d), PATH=f"{fake}:{os.environ['PATH']}")
    return d, env, marker


def run(env, *args):
    return subprocess.run(["bash", str(SCRIPT), *args], env=env, capture_output=True, text=True,
                          timeout=60)


def ptype(d, short):
    return load(d / TEMPLATES[short].name).get("ProcessType")


def test_dry_run_changes_nothing(agents):
    d, env, marker = agents
    before = {p.name: p.read_bytes() for p in d.iterdir()}
    r = run(env, "--dry-run")
    assert r.returncode == 0, r.stderr
    assert r.stdout.count("would set ProcessType Interactive") == 3
    assert "(now Background)" in r.stdout and "(now none)" in r.stdout
    assert {p.name: p.read_bytes() for p in d.iterdir()} == before
    assert not marker.exists()


def test_apply_edits_with_backup_and_never_reloads_by_default(agents):
    d, env, marker = agents
    original = (d / TEMPLATES["bridge"].name).read_bytes()
    r = run(env, "bridge", "link")
    assert r.returncode == 0, r.stderr
    assert ptype(d, "bridge") == ptype(d, "link") == "Interactive"
    assert ptype(d, "voice") is None  # not asked for
    baks = sorted(p.name for p in d.glob("*.bak-*"))
    assert len(baks) == 2
    bridge_bak = next(p for p in d.glob("*bridge.plist.bak-*"))
    assert bridge_bak.read_bytes() == original
    assert "not reloaded" in r.stdout and "launchctl bootstrap" in r.stdout
    assert not marker.exists()
    again = run(env)
    assert "bridge: already Interactive" in again.stdout and "link: already Interactive" in again.stdout
    assert ptype(d, "voice") == "Interactive"
    assert not marker.exists()


def test_missing_plist_is_skipped(agents):
    d, env, marker = agents
    (d / TEMPLATES["link"].name).unlink()
    r = run(env, "--dry-run", "link")
    assert r.returncode == 0 and "link: not installed" in r.stdout


def test_bad_argument(agents):
    _, env, _ = agents
    assert run(env, "--now").returncode == 2

