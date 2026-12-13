"""Every fleet/*.py must import on the Macs' system Python 3.9.

graymac and silvermac run the fleet dashboard on /usr/bin/python3 (3.9.6). On
2026-12-06 `def start_question(screen: str) -> dict | None:` in fleet.py was a
TypeError at import there, and the dashboard stayed down for ten hours (see
docs/wiki/LESSONS.md, 2026-12-07). Byte-compiling does not catch that (the
annotation is evaluated at `def` time, not at compile time), so this test really
imports each module under the system Python, in a child process with a temp HOME.

The system python3 is found through `xcode-select -p` rather than by running the
/usr/bin/python3 shim, because the shim raises the "install developer tools"
dialog on a Mac without them. Skipped when there is none, or when it is 3.10+
(then it cannot see 3.9-only faults).
"""
import json
import subprocess
from pathlib import Path

import pytest

FLEET = Path(__file__).resolve().parents[1]

_IMPORT_ALL = r"""
import importlib, json, sys, traceback
sys.path.insert(0, sys.argv[1])
bad = {}
for name in sys.argv[2:]:
    try:
        importlib.import_module(name)
    except BaseException:
        bad[name] = traceback.format_exc().strip().splitlines()[-1]
print(json.dumps(bad))
"""


def _system_python():
    try:
        dev = subprocess.run(["/usr/bin/xcode-select", "-p"], capture_output=True,
                             text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    if dev.returncode != 0:
        return None
    py = Path(dev.stdout.strip()) / "usr" / "bin" / "python3"
    return py if py.is_file() else None


def import_failures(python, fleet_dir, home):
    """{module: last traceback line} for every fleet_dir/*.py that fails to import."""
    names = sorted(p.stem for p in Path(fleet_dir).glob("*.py"))
    out = subprocess.run(
        [str(python), "-I", "-c", _IMPORT_ALL, str(fleet_dir), *names],
        capture_output=True, text=True, timeout=180, cwd=str(home),
        env={"HOME": str(home), "PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"})
    assert out.returncode == 0, out.stderr[-2000:]
    return json.loads(out.stdout.strip().splitlines()[-1])


def test_every_fleet_module_imports_on_system_python_39(tmp_path):
    py = _system_python()
    if py is None:
        pytest.skip("no system python3 (developer tools not installed); cannot check 3.9 imports")
    ver = subprocess.run([str(py), "-c", "import sys; print(sys.version_info[:2])"],
                         capture_output=True, text=True, timeout=30).stdout.strip()
    if ver != "(3, 9)":
        pytest.skip(f"system python3 is {ver}, not 3.9; it cannot see 3.9-only import faults")
    bad = import_failures(py, FLEET, tmp_path)
    assert not bad, (
        "these fleet modules do not import on Python 3.9 (graymac and silvermac run the "
        "dashboard on it; add `from __future__ import annotations` or avoid 3.10+ syntax): "
        + json.dumps(bad, indent=1))
