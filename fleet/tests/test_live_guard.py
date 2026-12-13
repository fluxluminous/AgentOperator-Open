"""The test session cannot touch live fleet state (conftest + live_guard.py, 2026-11-25)."""
import os
import subprocess
import sys
from pathlib import Path

import pytest

import fleet

guard = sys.modules["ao_live_guard"]
REAL = Path(guard.REAL_HOME)


def test_home_and_fleet_paths_are_a_temp_folder():
    assert Path.home() != REAL and str(Path.home()) == guard.test_home
    for name in ("FLEET_DIR", "MESSAGES_LOG", "APPROVALS_LOG", "AUTOWAKE_STATE", "STATUS_LOG"):
        assert not str(getattr(fleet, name)).startswith(str(REAL / ".agentoperator")), name


def test_child_processes_inherit_the_temp_home():
    out = subprocess.run([sys.executable, "-c", "import pathlib; print(pathlib.Path.home())"],
                         capture_output=True, text=True, check=True).stdout.strip()
    assert out == guard.test_home


def test_a_write_under_the_real_home_is_refused_and_recorded():
    # A folder that does not exist: if the guard ever failed, open() fails too, creating nothing.
    target = REAL / ".agentoperator" / "fleet" / "no-such-dir-live-guard-test" / "x.jsonl"
    with pytest.raises(PermissionError):
        open(target, "a")
    with pytest.raises(PermissionError):
        os.open(str(target), os.O_WRONLY | os.O_CREAT)
    with pytest.raises(PermissionError):
        os.replace(guard.test_home, str(target))
    assert len(guard.violations) == 3
    with pytest.raises(AssertionError, match="never touch live fleet state"):
        guard.check()
    assert guard.violations == []
