"""The fleet MCP server builds on the Python that serves it.

Dec 7, 2026: `from __future__ import annotations` (7800ec43, for the Python 3.9 dashboards) turned
every tool annotation into a string that FastMCP evaluates in fleet.py's globals; `Union` was
imported only inside build_mcp, so build_mcp raised InvalidSignature on `ask_owner` and a new
session's fleet server could not start. The suite's own Python has mcp 2.x (no FastMCP, so
test_asks_tools' build check fails there for an unrelated reason and hid this). This builds the
tools in a fresh process on every Python here that can serve them: the one running the tests, and
the backend venv the installer registers (`fleet/install.sh`), found from this checkout or the main
checkout it is a worktree of. HOME is a temp folder.
"""
import json
import subprocess
import sys
from pathlib import Path

import pytest

FLEET = Path(__file__).resolve().parents[1]

PROBE = r"""
import asyncio, json, fleet
tools = {t.name: t for t in asyncio.run(fleet.build_mcp().list_tools())}
print(json.dumps({"n": len(tools), "ask_owner_required": sorted(tools["ask_owner"].inputSchema.get("required", [])),
                  "names": sorted(tools)}))
"""


def _servers():
    found = [sys.executable]
    for parent in FLEET.parents:
        py = parent / "backend" / ".venv" / "bin" / "python"
        if py.exists():
            found.append(str(py))
    usable = []
    for py in dict.fromkeys(found):
        r = subprocess.run([py, "-c", "from mcp.server.fastmcp import FastMCP"], capture_output=True, timeout=60)
        if r.returncode == 0:
            usable.append(py)
    return usable


SERVERS = _servers()


@pytest.mark.skipif(not SERVERS, reason="no Python with FastMCP (mcp 1.x) here")
@pytest.mark.parametrize("python", SERVERS)
def test_every_tool_builds(python, tmp_path):
    env = {"HOME": str(tmp_path), "PATH": "/usr/bin:/bin", "PYTHONDONTWRITEBYTECODE": "1"}
    r = subprocess.run([python, "-c", PROBE], cwd=FLEET, env=env, capture_output=True, text=True, timeout=180)
    assert r.returncode == 0, f"build_mcp fails on {python}:\n{r.stderr[-2000:]}"
    got = json.loads(r.stdout.strip().splitlines()[-1])
    assert got["ask_owner_required"] == ["ask", "checked"]
    # the tools asked for on Dec 6 and 7 are served
    assert {"create_repo", "loop_confirm", "consult", "ask_owner", "message_session"} <= set(got["names"])
    assert "spoken_log" in got["names"]  # every line the voice app said (Dec 10)
    assert "set_outside_text" in got["names"]  # the outside-text guard's marking (F-148, Dec 12)
    assert "set_session_human" in got["names"]  # who works in a session (F-150, Dec 12)
    assert "set_session_kind" in got["names"]  # sidebar sections (Dec 17)
    assert {"move_to_project", "create_project", "set_project_leader"} <= set(got["names"])  # project members (Dec 17)
    assert {"report_owner_event", "owner_events"} <= set(got["names"])  # owner events (F-155, Dec 12)
    # the fleet clock's tools (Dec 8)
    assert {"gate_create", "gate_open", "gates", "gate_cancel", "schedule_talk", "clock_entries",
            "clock_cancel", "loop_defer", "appointments", "appointment_calendar"} <= set(got["names"])
