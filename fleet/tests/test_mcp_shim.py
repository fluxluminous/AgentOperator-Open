"""The stable MCP shim: new code is picked up without restarting the shim process, broken
new code falls back to the last good version, and a changed tool list is announced."""
import asyncio
import json
import os
import sys
import textwrap
from pathlib import Path

import pytest

pytest.importorskip("mcp.server.fastmcp")  # mcp 1.x; 2.x renamed FastMCP
from mcp import ClientSession, StdioServerParameters, types  # noqa: E402
from mcp.client.stdio import stdio_client  # noqa: E402

FLEET = Path(__file__).resolve().parents[1]
SHIM = FLEET / "mcp_shim.py"


def fake_fleet(path: Path, answer: str, extra_tool: bool = False, broken: bool = False) -> None:
    body = textwrap.dedent(f"""
        import helper
        def build_mcp():
            from mcp.server.fastmcp import FastMCP
            m = FastMCP("fleet")
            @m.tool()
            def ping(x: str = "") -> str:
                return "{answer} " + helper.SUFFIX + " " + str(__import__("os").getpid())
            {"@m.tool()" if extra_tool else ""}
            {"def pong() -> str: return 'new tool'" if extra_tool else ""}
            return m
    """)
    if broken:
        body += "\nthis is not python(\n"
    path.write_text(body)


def text(res) -> str:
    return "".join(getattr(c, "text", "") for c in res.content)


async def _session(tmp_path, steps):
    src = tmp_path / "fleet.py"
    (tmp_path / "helper.py").write_text("SUFFIX = 'h1'\n")
    fake_fleet(src, "v1")
    seen = []

    async def on_message(msg):
        if isinstance(msg, types.ServerNotification):
            seen.append(msg.root.method)

    env = dict(os.environ, FLEET_SHIM_SOURCE=str(src), FLEET_SHIM_WATCH="0.2")
    params = StdioServerParameters(command=sys.executable, args=[str(SHIM)], env=env)
    async with stdio_client(params) as (r, w):
        async with ClientSession(r, w, message_handler=on_message) as s:
            init = await s.initialize()
            await steps(s, src, tmp_path, seen, init)


def run(tmp_path, steps):
    asyncio.run(_session(tmp_path, steps))


def test_code_change_is_used_on_the_next_call_without_restarting(tmp_path):
    async def steps(s, src, d, seen, init):
        assert init.capabilities.tools.listChanged is True
        assert [t.name for t in (await s.list_tools()).tools] == ["ping"]
        first = text(await s.call_tool("ping", {}))
        assert first.startswith("v1 h1")
        fake_fleet(src, "v2")
        (d / "helper.py").write_text("SUFFIX = 'h2'\n")  # a sibling module reloads too
        second = text(await s.call_tool("ping", {}))
        assert second.startswith("v2 h2")
        assert first.split()[-1] == second.split()[-1]  # same shim process
    run(tmp_path, steps)


def test_same_size_edit_in_the_same_second_is_not_served_stale(tmp_path):
    """A .pyc is matched to its source by whole-second mtime and size: an edit that keeps both
    (here forced, so the case is exercised on every run, not only on a fast one) must still be
    loaded from source. Before the shim compiled from source this failed whenever the test ran
    in under a second and passed on a loaded Mac, which read as a flake."""
    def same_second(p: Path, like_ns: int) -> None:
        ns = like_ns + 1 if like_ns % 10**9 < 10**9 - 1 else like_ns - 1
        os.utime(p, ns=(ns, ns))

    async def steps(s, src, d, seen, init):
        assert text(await s.call_tool("ping", {})).startswith("v1 h1")
        m_src, m_help = src.stat().st_mtime_ns, (d / "helper.py").stat().st_mtime_ns
        fake_fleet(src, "v2")
        (d / "helper.py").write_text("SUFFIX = 'h2'\n")
        same_second(src, m_src)
        same_second(d / "helper.py", m_help)
        assert text(await s.call_tool("ping", {})).startswith("v2 h2")
    run(tmp_path, steps)


def test_broken_new_code_falls_back_to_last_good(tmp_path):
    async def steps(s, src, d, seen, init):
        await s.list_tools()
        fake_fleet(src, "v2", broken=True)
        res = await s.call_tool("ping", {})
        assert not res.isError
        out = text(res)
        assert out.startswith("v1 h1")
        assert "failed to load" in out and "SyntaxError" in out
        fake_fleet(src, "v3")  # fixed: back to the newest, note gone
        out = text(await s.call_tool("ping", {}))
        assert out.startswith("v3") and "failed to load" not in out
    run(tmp_path, steps)


def test_new_tool_is_announced_with_list_changed(tmp_path):
    async def steps(s, src, d, seen, init):
        await s.list_tools()
        fake_fleet(src, "v1", extra_tool=True)
        for _ in range(200):  # generous: a loaded Mac (iOS simulator) is slow
            if "notifications/tools/list_changed" in seen:
                break
            await asyncio.sleep(0.1)
        assert "notifications/tools/list_changed" in seen
        names = sorted(t.name for t in (await s.list_tools()).tools)
        assert names == ["ping", "pong"]
        assert text(await s.call_tool("pong", {})) == "new tool"
    run(tmp_path, steps)


def test_real_fleet_tools_load_through_the_shim():
    """The real fleet.py builds under the shim (the same check the updater runs)."""
    import subprocess
    out = subprocess.run([sys.executable, str(SHIM), "--selftest"], capture_output=True, text=True, timeout=200)
    res = json.loads(out.stdout.strip().splitlines()[-1])
    assert res["ok"], res
    assert res["tools"] >= 10


def test_a_stuck_tool_does_not_block_the_next_call(tmp_path):
    """goldmac, Dec 9 2026: publish_file waited on a macOS iCloud Drive dialog, and since
    FastMCP runs a plain function inline on the event loop, every later fleet tool of that
    session hung too (message_session three times). Each call now runs on its own thread."""
    gate = tmp_path / "release"

    async def steps(s, src, d, seen, init):
        src.write_text(textwrap.dedent(f"""
            import time
            from pathlib import Path
            def build_mcp():
                from mcp.server.fastmcp import FastMCP
                m = FastMCP("fleet")
                @m.tool()
                def stall() -> str:
                    end = time.time() + 60
                    while not Path({str(gate)!r}).exists() and time.time() < end:
                        time.sleep(0.05)
                    return "released"
                @m.tool()
                def ping() -> str:
                    return "pong"
                return m
        """))
        stuck = asyncio.ensure_future(s.call_tool("stall", {}))
        await asyncio.sleep(0.3)
        assert not stuck.done()
        t0 = asyncio.get_running_loop().time()
        assert text(await asyncio.wait_for(s.call_tool("ping", {}), 20)) == "pong"
        assert asyncio.get_running_loop().time() - t0 < 10
        assert not stuck.done()  # still waiting, on its own thread
        gate.write_text("go")
        assert text(await asyncio.wait_for(stuck, 20)) == "released"
    run(tmp_path, steps)
