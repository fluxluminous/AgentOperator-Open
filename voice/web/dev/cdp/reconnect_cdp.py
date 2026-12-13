"""Reconnect after the app returns from the background (2026-11-09 14:27 phone incident).

The page uses the real BridgeStream (api.js), pointed at a WebSocket server in this script
(answers ping with pong) by wrapping window.WebSocket. A second port accepts TCP and never
answers the upgrade, so a socket made while window.__wsHang is true sits in CONNECTING
forever, like the iPhone's after a return. Scenarios:
  1. hidden -> server drops the socket (1006) -> reconnect hangs -> visible: ws-open within 2 s.
  2. visible, then the socket drops right after and the first reconnect hangs: ws-open
     within 14 s (the attempt's own 12 s timeout, 2026-11-19: a relayed path needs it), never stuck.
  3. visible with a socket that looks open but the server stopped answering: no pong in
     3 s opens a replacement beside it, ws-open again within 6 s, one socket at the end.
  4. a stall (2026-11-19, a Tailscale relay): pongs held 9 s, then all arrive. Ridden out:
     the same socket, no ws-closed, no new connection, one ws-stall-ridden.
Run: voice/web/dev/cdp/run.sh reconnect_cdp (it starts its own mock).
"""
import asyncio, json, sys, time, httpx, websockets

URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8031/?mock=1"
def _free_port():
    import socket
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# Free ports from the OS, not fixed ones another run (another worktree) may hold.
WS_PORT, HANG_PORT = _free_port(), _free_port()


class CDP:
    def __init__(s, ws): s.ws, s.i, s.pending, s.events = ws, 0, {}, []
    async def reader(s):
        async for m in s.ws:
            d = json.loads(m)
            if "id" in d and d["id"] in s.pending: s.pending.pop(d["id"]).set_result(d)
            elif d.get("method"): s.events.append(d)
    async def call(s, method, **params):
        s.i += 1; f = asyncio.get_running_loop().create_future(); s.pending[s.i] = f
        await s.ws.send(json.dumps({"id": s.i, "method": method, "params": params}))
        r = await asyncio.wait_for(f, 20)
        if "error" in r: raise RuntimeError(r["error"])
        return r.get("result", {})
    async def ev(s, expr):
        r = await s.call("Runtime.evaluate", expression=expr, awaitPromise=True, returnByValue=True)
        if "exceptionDetails" in r: raise RuntimeError(r["exceptionDetails"])
        return r.get("result", {}).get("value")


conns = set()
mute = {"on": False}  # stop answering pings (a link that looks open but is dead)
stall = {"until": 0.0}  # hold pongs until then (a stalled relayed path), then send them


async def late_pong(ws, delay):
    await asyncio.sleep(delay)
    try:
        await ws.send(json.dumps({"type": "pong"}))
    except Exception:
        pass


async def handler(ws):
    conns.add(ws)
    try:
        async for m in ws:
            if m == "ping" and not mute["on"]:
                held = stall["until"] - time.monotonic()
                if held > 0:
                    asyncio.create_task(late_pong(ws, held))
                else:
                    await ws.send(json.dumps({"type": "pong"}))
    except Exception:
        pass
    finally:
        conns.discard(ws)


def drop_all():
    for ws in list(conns):
        ws.transport.abort()  # no close frame: the page sees 1006


async def hang_conn(reader, writer):
    try:
        await reader.read(65536)
        await asyncio.sleep(3600)
    except Exception:
        pass


WRAP = """(()=>{ const W = window.WebSocket; window.__wsHang = false;
  window.WebSocket = function (url, p) {
    const u = String(url).includes('/stream') ? (window.__wsHang ? 'ws://127.0.0.1:%d/' : 'ws://127.0.0.1:%d/') : url;
    return new W(u, p);
  };
  window.WebSocket.prototype = W.prototype;
  Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  window.__vis = 'visible';
  Object.defineProperty(document, 'visibilityState', { get: () => window.__vis, configurable: true });
  Object.defineProperty(document, 'hidden', { get: () => window.__vis === 'hidden', configurable: true });
  window.__setVis = (v) => { window.__vis = v; document.dispatchEvent(new Event('visibilitychange')); return true; };
  return true; })()""" % (HANG_PORT, WS_PORT)


async def main():
    srv = await websockets.serve(handler, "127.0.0.1", WS_PORT)
    hang = await asyncio.start_server(hang_conn, "127.0.0.1", HANG_PORT)
    tab = httpx.put("http://127.0.0.1:%s/json/new?about:blank" % __import__("os").environ.get("CDP_PORT", "9333")).json()
    ok = True

    def check(name, cond, info):
        nonlocal ok; ok &= bool(cond); print(("PASS " if cond else "FAIL ") + name, "::", info, flush=True)

    async with websockets.connect(tab["webSocketDebuggerUrl"], max_size=None) as ws:
        c = CDP(ws); asyncio.create_task(c.reader())
        await c.call("Page.enable"); await c.call("Runtime.enable")
        await c.call("Emulation.setDeviceMetricsOverride", width=390, height=844, deviceScaleFactor=3, mobile=True)
        await c.call("Page.navigate", url=URL); await asyncio.sleep(3)
        await c.ev("localStorage.clear(); true"); await c.call("Page.reload"); await asyncio.sleep(3)
        await c.ev(WRAP)
        await c.ev("import('./api.js').then(m => { __fv.state.StreamClass = m.BridgeStream; return true })")
        clicked = await c.ev("(()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click(); return !!b})()")
        opens = lambda: c.ev("(window.__clog||[]).filter(e => e === 'ws-open').length")
        evs = lambda: c.ev("(window.__clog||[]).filter(e => e.startsWith('ws-')).slice(-12)")

        async def wait_open(n0, limit):
            t0 = time.monotonic()
            while time.monotonic() - t0 < limit:
                if await opens() > n0: return time.monotonic() - t0
                await asyncio.sleep(0.05)
            return None

        await asyncio.sleep(2)
        n = await opens()
        check("the real BridgeStream connects", clicked and n >= 1 and len(conns) == 1, [clicked, n, len(conns)])
        await asyncio.sleep(5.5)  # one heartbeat: the page learns this bridge answers pings

        # 1) hidden -> socket dies -> the reconnect hangs -> visible
        await c.ev("__setVis('hidden')")
        await c.ev("window.__wsHang = true; true")
        n = await opens()
        drop_all()
        await asyncio.sleep(2)
        stuck = await c.ev("__fv.state.stream.ws.readyState")
        check("while hidden the reconnect hangs in CONNECTING (the phone's state)", stuck == 0 and await opens() == n, [stuck, await evs()])
        await c.ev("window.__wsHang = false; __setVis('visible')")
        dt = await wait_open(n, 2.0)
        check("visible: ws-open within 2 s", dt is not None, [dt, await evs()])
        check("ws-reconnect logged", "ws-reconnect" in await c.ev("window.__clog"), await evs())

        # 2) back, then the socket drops and the first reconnect hangs (the 14:27:59 order)
        await asyncio.sleep(1.5)
        await c.ev("__setVis('hidden')"); await asyncio.sleep(1.2)
        n = await opens()
        await c.ev("window.__wsHang = true; __setVis('visible')")
        drop_all()
        await asyncio.sleep(1.0)
        await c.ev("window.__wsHang = false; true")
        dt = await wait_open(n, 14.0)
        check("close after the return with a hung reconnect: ws-open within 14 s", dt is not None, [dt, await evs()])

        # 3) looks open, the server stopped answering: the foreground ping finds it dead
        await asyncio.sleep(1.5)
        await c.ev("__setVis('hidden')"); await asyncio.sleep(1.2)
        n = await opens()
        mute["on"] = True
        await c.ev("__setVis('visible')")
        await asyncio.sleep(3.5)
        mute["on"] = False
        dt = await wait_open(n, 2.5)
        check("dead-but-open link: no pong in 3 s, reconnected within 6 s", dt is not None, [dt, await evs()])
        await asyncio.sleep(0.5)
        check("one live socket at the end", len(conns) == 1 and await c.ev("__fv.state.stream.linkState()") == "open", [len(conns)])

        # 4) a stall: pongs held 9 s, then they all arrive. Nothing is torn down.
        await asyncio.sleep(1.5)
        closed = lambda: c.ev("(window.__clog||[]).filter(e => e === 'ws-closed').length")
        c0, n = await closed(), await opens()
        stall["until"] = time.monotonic() + 9
        await asyncio.sleep(12)
        c1 = await closed()
        ridden = "ws-stall-ridden" in await c.ev("window.__clog")
        check("a 9 s stall is ridden out: no ws-closed, no reconnect, one socket, ws-stall-ridden logged",
              c1 == c0 and await opens() == n and len(conns) == 1 and ridden, [c0, c1, len(conns), ridden, await evs()])
        errs = [e["params"]["exceptionDetails"].get("exception", {}).get("description") for e in c.events if e["method"] == "Runtime.exceptionThrown"]
        check("no page exceptions", not errs, errs[:2])
    srv.close(); hang.close()
    print("ALL PASS" if ok else "SOME FAILED", flush=True)

asyncio.run(main())
