"""The bridge survives a page asking for all its modules at once right after a restart.

Dec 9 2026, 7:26 PM: a deploy restarted the bridge; 7 s later a Mac page reloaded into the new
build and asked for its ~190 modules at once. launchd's soft limit of 256 open files was passed
and 24 modules were answered 500 "Too many open files" (bridge.err.log); that page never started.
Three layers: the bridge raises its own soft limit (procs.raise_open_file_limit), page files are
read at most staticgz.MAX_AT_ONCE at a time, and /api/health says "starting" for the first
seconds so a page waits before it reloads (main.bridge_starting)."""

import asyncio
import resource
import subprocess
import sys
from types import SimpleNamespace

import httpx
from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from app import procs, staticgz


# ------------------------------------------------------------------ the soft limit

class FakeRl:
    RLIMIT_NOFILE = resource.RLIMIT_NOFILE
    RLIM_INFINITY = resource.RLIM_INFINITY

    def __init__(self, soft, hard, refuse_above=None):
        self.soft, self.hard, self.refuse_above, self.calls = soft, hard, refuse_above, []

    def getrlimit(self, _):
        return self.soft, self.hard

    def setrlimit(self, _, lim):
        self.calls.append(lim)
        if self.refuse_above is not None and lim[0] > self.refuse_above:
            raise ValueError("not allowed")  # macOS: above kern.maxfilesperproc
        self.soft = lim[0]


def test_raises_launchds_256_to_8192_and_keeps_the_hard_limit():
    rl = FakeRl(256, resource.RLIM_INFINITY)
    assert procs.raise_open_file_limit(rl=rl) == (256, 8192)
    assert rl.calls == [(8192, resource.RLIM_INFINITY)]


def test_never_above_the_hard_limit_and_never_lowers():
    rl = FakeRl(256, 1024)
    assert procs.raise_open_file_limit(rl=rl) == (256, 1024)
    rl = FakeRl(10240, resource.RLIM_INFINITY)
    assert procs.raise_open_file_limit(rl=rl) == (10240, 10240)
    assert rl.calls == []


def test_steps_down_when_the_system_refuses():
    rl = FakeRl(256, resource.RLIM_INFINITY, refuse_above=5000)
    assert procs.raise_open_file_limit(rl=rl) == (256, 4096)
    rl = FakeRl(256, resource.RLIM_INFINITY, refuse_above=100)
    assert procs.raise_open_file_limit(rl=rl) == (256, 256)  # nothing taken: left as it was


def test_real_process_started_at_256_ends_well_above_it():
    """A real child with launchd's soft limit, the way the bridge starts under launchd."""
    code = ("import resource; from app import procs; "
            "resource.setrlimit(resource.RLIMIT_NOFILE, (256, resource.getrlimit(resource.RLIMIT_NOFILE)[1])); "
            "print(procs.raise_open_file_limit()); print(resource.getrlimit(resource.RLIMIT_NOFILE)[0])")
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=30, check=True)
    lines = out.stdout.split()
    assert int(lines[-1]) >= 1024, out.stdout


# ------------------------------------------------------------------ the burst of page files

def _web(tmp_path, n):
    for i in range(n):
        (tmp_path / f"m{i}.js").write_text(f"export const x{i} = " + "'abcdefghij' + " * 300 + "'';\n")
    return tmp_path


def test_a_burst_of_modules_is_read_a_few_at_a_time(tmp_path):
    web = _web(tmp_path, 120)
    app = FastAPI()
    app.mount("/", StaticFiles(directory=str(web)), name="web")
    app.add_middleware(staticgz.StaticGzip)

    async def go():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://t") as c:
            rs = await asyncio.gather(*(c.get(f"/m{i}.js", headers={"Accept-Encoding": "gzip"}) for i in range(120)))
        return rs

    rs = asyncio.run(go())
    assert [r.status_code for r in rs] == [200] * 120
    assert all(r.headers["content-encoding"] == "gzip" for r in rs)
    stack = app.middleware_stack  # built by Starlette on the first call
    while stack is not None and not isinstance(stack, staticgz.StaticGzip):
        stack = getattr(stack, "app", None)
    gz = stack
    assert gz is not None
    assert 1 <= gz.peak <= staticgz.MAX_AT_ONCE, gz.peak
    assert gz.active == 0


def test_a_slow_client_does_not_hold_a_place(tmp_path):
    """The answer is sent after the gate: a client that reads slowly keeps no file and no place."""
    web = _web(tmp_path, 3)
    inner = StaticFiles(directory=str(web))
    gz = staticgz.StaticGzip(inner, max_at_once=1)

    async def go():
        sent = asyncio.Event()

        async def slow_send(msg):
            if msg["type"] == "http.response.body":
                await sent.wait()  # the client is stuck

        never = asyncio.Event()

        async def recv():  # a real server's receive waits until the client goes away
            await never.wait()
            return {"type": "http.disconnect"}

        def scope(i):
            return {"type": "http", "method": "GET", "path": f"/m{i}.js", "raw_path": f"/m{i}.js".encode(),
                    "headers": [(b"accept-encoding", b"gzip")], "query_string": b"", "root_path": ""}
        stuck = asyncio.create_task(gz(scope(0), recv, slow_send))
        await asyncio.sleep(0.2)
        got = []

        async def send(msg):
            got.append(msg)
        await asyncio.wait_for(gz(scope(1), recv, send), 5)  # gets through although the first is stuck
        sent.set()
        await stuck
        return got

    got = asyncio.run(go())
    assert got[0]["status"] == 200


# ------------------------------------------------------------------ "starting" on /api/health

def test_bridge_starting_settles():
    from app import main

    loop = asyncio.new_event_loop()
    try:
        resume = loop.create_future()
        t0 = 1000.0
        app_ = SimpleNamespace(state=SimpleNamespace(startup=(t0, resume)))
        assert main.bridge_starting(app_, t0 + 1) is True
        assert main.bridge_starting(app_, t0 + main.STARTUP_SETTLE_S + 1) is True  # resume still running
        resume.set_result(None)
        assert main.bridge_starting(app_, t0 + main.STARTUP_SETTLE_S + 1) is False
        resume2 = loop.create_future()
        app2 = SimpleNamespace(state=SimpleNamespace(startup=(t0, resume2)))
        assert main.bridge_starting(app2, t0 + main.STARTUP_MAX_S) is False  # never longer than the cap
        assert main.bridge_starting(SimpleNamespace(state=SimpleNamespace()), t0) is False
    finally:
        loop.close()
