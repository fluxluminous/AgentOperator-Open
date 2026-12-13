#!/usr/bin/env python3
"""Stable MCP entry point for the fleet tools. Keep this file small and rarely changed.

Each Claude Code session starts one of these (`fleet.py serve` execs it). The tools
themselves live in fleet.py (`build_mcp()`), and this shim loads them afresh whenever a
fleet/*.py file changes on disk, so a `git pull` reaches every running session on its
next tool call, with no /mcp reconnect:

- changed behavior of an existing tool: picked up on the next call;
- a tool added, removed or re-shaped: the shim sends tools/list_changed (checked every
  few seconds), which Claude Code honors in interactive sessions (code.claude.com/docs/en/mcp,
  "list_changed"), so the new list appears without a reconnect;
- freshly loaded code that fails to import or build: the last good version keeps serving
  and each tool result carries a one-line note saying the new code failed and why.

No state lives here; everything the tools keep is in files under ~/.agentoperator.
`python mcp_shim.py --selftest` starts a shim over stdio, lists the tools and calls one
(the updater's health check). FLEET_SHIM_SOURCE points at another fleet.py (tests).
"""

from __future__ import annotations

import asyncio
import importlib.machinery
import importlib.util
import json
import os
import sys
import threading
import time
import traceback
from pathlib import Path

HERE = Path(__file__).resolve().parent
SOURCE = Path(os.environ.get("FLEET_SHIM_SOURCE") or HERE / "fleet.py").resolve()
WATCH_SECONDS = float(os.environ.get("FLEET_SHIM_WATCH", "5"))


class _Fresh(importlib.machinery.SourceFileLoader):
    """Compile the fleet's own files from source, never from __pycache__: a .pyc is matched to
    its source by whole-second mtime and size, so an edit that keeps the size within the same
    second (one changed character, a quick git checkout) would serve the old code."""

    def get_code(self, fullname):
        path = self.get_filename(fullname)
        return self.source_to_code(self.get_data(path), path)


class _FreshFinder:
    """Top-level modules that are files in the fleet folder load through _Fresh."""

    def __init__(self, folder: Path):
        self.folder = folder

    def find_spec(self, name, path=None, target=None):
        f = self.folder / f"{name}.py"
        if "." in name or not f.is_file():
            return None
        return importlib.util.spec_from_file_location(name, f, loader=_Fresh(name, str(f)))


class Live:
    """The currently loaded fleet tools, reloaded when the source files change."""

    def __init__(self, source: Path = SOURCE):
        self.source = source
        self.sig = None        # signature of the files the good version was built from
        self.tried = None      # signature last attempted (good or not)
        self.mcp = None        # last good FastMCP instance
        self.module = None
        self.error = ""        # why the newest code is not in use ("" when it is)
        self.loads = 0

    def signature(self):
        out = []
        for p in sorted(self.source.parent.glob("*.py")):
            try:
                st = p.stat()
                out.append((p.name, st.st_mtime_ns, st.st_size))
            except OSError:
                pass
        return tuple(out)

    def refresh(self) -> bool:
        """Load the newest code if the files changed. True when a new version went live."""
        sig = self.signature()
        if sig == self.tried:
            return False
        self.tried = sig
        d = str(self.source.parent)
        if d not in sys.path:
            sys.path.insert(0, d)
        if not any(isinstance(f, _FreshFinder) and f.folder == self.source.parent for f in sys.meta_path):
            # after the builtin and frozen importers, before the path finder (sys.path order)
            at = next((i for i, f in enumerate(sys.meta_path) if getattr(f, "__name__", "") == "PathFinder"), 0)
            sys.meta_path.insert(at, _FreshFinder(self.source.parent))
        # fleet.py imports siblings (panesend) lazily; drop the cached ones so they reload too.
        for name, mod in list(sys.modules.items()):
            f = getattr(mod, "__file__", None) or ""
            if f and Path(f).resolve().parent == self.source.parent and name != __name__:
                del sys.modules[name]
        try:
            self.loads += 1
            name = f"fleet_live_{self.loads}"
            spec = importlib.util.spec_from_file_location(name, self.source, loader=_Fresh(name, str(self.source)))
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            built = mod.build_mcp()
        except BaseException as e:  # noqa: BLE001  a SyntaxError or SystemExit must not kill the shim
            last = traceback.extract_tb(e.__traceback__)[-1:] if e.__traceback__ else []
            where = f" ({Path(last[0].filename).name}:{last[0].lineno})" if last else ""
            self.error = f"{type(e).__name__}: {e}{where}"
            sys.stderr.write(f"fleet shim: new code failed to load, keeping the last good version: {self.error}\n")
            return False
        self.mcp, self.module, self.sig, self.error = built, mod, sig, ""
        return True

    def note(self) -> str:
        if not self.error:
            return ""
        if self.mcp is None:
            return f"fleet tools failed to load: {self.error}"
        return f"[fleet: the newest fleet code failed to load ({self.error}); this answer came from the last good version]"


async def in_thread(fn, label: str = "fleet tool"):
    """Run fn() on its own thread and await its result. The fleet's tools are plain
    functions, and FastMCP runs a plain function inline on the event loop, so one call
    that never returns (goldmac, Dec 9 2026: publish_file waiting on a macOS iCloud
    Drive dialog) froze the whole shim and every later fleet tool of that session hung
    too. On its own thread a stuck call blocks only itself. One thread per call, not a
    pool: a stuck one never uses up a slot."""
    loop = asyncio.get_running_loop()
    fut = loop.create_future()

    def settle(ok, value):
        if not fut.done():
            fut.set_result(value) if ok else fut.set_exception(value)

    def run():
        try:
            out = (True, fn())
        except BaseException as e:  # noqa: BLE001  handed to the awaiting call
            out = (False, e)
        try:
            loop.call_soon_threadsafe(settle, *out)
        except RuntimeError:
            pass  # the loop is gone (the session ended)

    threading.Thread(target=run, name=label, daemon=True).start()
    return await fut


def tool_key(tools) -> list:
    return sorted(json.dumps(t.model_dump(mode="json"), sort_keys=True) for t in tools)


def make_server(live: Live):
    from mcp import types
    from mcp.server.lowlevel import NotificationOptions, Server

    server = Server("fleet")
    state = {"session": None, "advertised": None}

    @server.list_tools()
    async def _list_tools():
        try:
            state["session"] = server.request_context.session
        except LookupError:
            pass
        live.refresh()
        if live.mcp is None:
            return []
        tools = await live.mcp.list_tools()
        state["advertised"] = tool_key(tools)
        return tools

    @server.call_tool(validate_input=False)  # the loaded FastMCP validates against its own schema
    async def _call_tool(name, arguments):
        live.refresh()
        if live.mcp is None:
            return types.CallToolResult(content=[types.TextContent(type="text", text=live.note())], isError=True)
        mcp = live.mcp
        result = await in_thread(lambda: asyncio.run(mcp.call_tool(name, arguments or {})),
                                 f"fleet tool {name}")
        note = live.note()
        if note:
            content = list(result[0] if isinstance(result, tuple) else result)
            content.append(types.TextContent(type="text", text=note))
            return types.CallToolResult(content=content,
                                        structuredContent=result[1] if isinstance(result, tuple) else None)
        return result

    async def watch():
        """Tell the client when the tool list changed (it then asks for the list again)."""
        while True:
            await asyncio.sleep(WATCH_SECONDS)
            try:
                live.refresh()
                if live.mcp is None or state["session"] is None or state["advertised"] is None:
                    continue
                if tool_key(await live.mcp.list_tools()) != state["advertised"]:
                    state["advertised"] = None  # sent once per change; reset by the next list
                    await state["session"].send_tool_list_changed()
            except Exception as e:  # noqa: BLE001
                sys.stderr.write(f"fleet shim: watch: {e}\n")

    opts = server.create_initialization_options(NotificationOptions(tools_changed=True))
    return server, opts, watch


async def serve() -> None:
    from mcp.server.stdio import stdio_server

    live = Live()
    live.refresh()
    server, opts, watch = make_server(live)
    async with stdio_server() as (read, write):
        task = asyncio.create_task(watch())
        try:
            await server.run(read, write, opts)
        finally:
            task.cancel()


async def selftest(timeout: float = 60) -> dict:
    """Start a shim over stdio, list the tools and call list_personas for this Mac."""
    import platform

    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    t0 = time.monotonic()
    params = StdioServerParameters(command=sys.executable, args=[str(Path(__file__).resolve())],
                                   env=dict(os.environ))
    async with stdio_client(params) as (r, w):
        async with ClientSession(r, w) as s:
            await asyncio.wait_for(s.initialize(), timeout)
            tools = await asyncio.wait_for(s.list_tools(), timeout)
            names = [t.name for t in tools.tools]
            if "list_personas" not in names:
                return {"ok": False, "error": f"list_personas missing; tools: {names}"}
            res = await asyncio.wait_for(s.call_tool("list_personas", {"machine": platform.node().split(".")[0].lower()}), timeout)
            text = "".join(getattr(c, "text", "") for c in res.content)
            if res.isError or "failed to load" in text:
                return {"ok": False, "error": text[:300]}
            return {"ok": True, "tools": len(names), "ms": int((time.monotonic() - t0) * 1000)}


if __name__ == "__main__":
    if sys.argv[1:2] == ["--selftest"]:
        try:
            out = asyncio.run(selftest())
        except BaseException as e:  # noqa: BLE001
            while getattr(e, "exceptions", None):  # a TaskGroup error: report the real one
                e = e.exceptions[0]
            out = {"ok": False, "error": f"{type(e).__name__}: {e}"[:300]}
        print(json.dumps(out))
        sys.exit(0 if out.get("ok") else 1)
    asyncio.run(serve())
