"""Codex for a second opinion (A30, 2026-12-06). Casey, Dec 5, 4:31 PM: [the owner's words, omitted]


Since F-081 (Dec 6) `codex_opinion` is a thin alias of consult("codex", mode "read"); the full
behavior is tested in test_consult.py. A fake `codex` stands in; the real one never starts."""
import json
import stat

import pytest

import consult
import fleet

FAKE = r"""#!/bin/sh
printf '%s\n' "$@" > "$FAKE_DIR/args"
cat > "$FAKE_DIR/stdin"
pwd > "$FAKE_DIR/cwd"
out=""; prev=""
for a in "$@"; do
  if [ "$prev" = "--output-last-message" ]; then out="$a"; fi
  prev="$a"
done
printf 'Looks right, but check the off-by-one in the loop.\n' > "$out"
"""


@pytest.fixture
def fake(tmp_path, monkeypatch):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    exe = bin_dir / "codex"
    exe.write_text(FAKE)
    exe.chmod(exe.stat().st_mode | stat.S_IXUSR)
    auth = tmp_path / "auth.json"
    auth.write_text("{}")
    monkeypatch.setitem(consult.PROVIDERS["codex"], "auth_files", [str(auth)])
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path / "fleet")
    monkeypatch.setattr(fleet, "_find_bin", lambda name: str(exe) if name == "codex" else "")
    monkeypatch.setenv("FAKE_DIR", str(tmp_path))
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"codex": {"opinion": True}})
    proj = tmp_path / "proj"
    (proj / "docs").mkdir(parents=True)
    (proj / ".git").mkdir()
    monkeypatch.setattr(fleet, "_consult_caller",
                        lambda: {"caller": "sketch2cnc", "session": "s1", "project": str(proj)})
    return tmp_path


def _opinion(fake, prompt, folder=""):
    return fleet._codex_opinion(prompt, folder)


def test_off_by_default_no_codex_process_starts(fake, monkeypatch):
    for cfg in ({}, {"codex": {}}, {"codex": {"opinion": "yes"}}, {"codex": True}):
        monkeypatch.setattr(fleet, "_fleet_config", lambda cfg=cfg: cfg)
        r = fleet._consult("codex", "Is this right?")
        assert r["code"] == "off" and "no codex call was made" in r["error"]
    assert not (fake / "args").exists()


def test_the_alias_is_a_read_only_codex_consult(fake):
    r = _opinion(fake, "Is this loop right?")
    assert r["answer"] == "Looks right, but check the off-by-one in the loop."
    assert r["provider"] == "codex" and r["mode"] == "read"
    assert (fake / "args").read_text().split("\n")[:3] == ["exec", "--sandbox", "read-only"]
    assert (fake / "stdin").read_text().startswith("Is this loop right?")
    assert (fake / "cwd").read_text().strip().endswith("/proj")


def test_the_alias_folder_is_a_folder_inside_the_project(fake):
    _opinion(fake, "Review the docs.", "docs")
    assert (fake / "cwd").read_text().strip().endswith("/proj/docs")
    assert _opinion(fake, "x", str(fake))["code"] == "outside"
