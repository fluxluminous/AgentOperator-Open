import asyncio, json, sys, httpx, websockets
# Simulates a bridge "rebound" event on the open session: asserts the sid swap (state, localStorage,
# read state, voice), the quiet line, that transcript is kept, and that the next send goes to the new id.
# Also: a send that fails 409 "protected path" is retried once against the new id after the rebound.
URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8020/?mock=1"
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
        return r.get("result", {}).get("value")

async def main():
    tab = httpx.put("http://127.0.0.1:%s/json/new?about:blank" % __import__("os").environ.get("CDP_PORT", "9333")).json()
    async with websockets.connect(tab["webSocketDebuggerUrl"], max_size=None) as ws:
        c = CDP(ws); asyncio.create_task(c.reader())
        await c.call("Network.enable"); await c.call("Network.setCacheDisabled", cacheDisabled=True); await c.call("Page.enable"); await c.call("Runtime.enable")
        await c.call("Emulation.setDeviceMetricsOverride", width=390, height=844, deviceScaleFactor=3, mobile=True)
        await c.call("Page.navigate", url=URL); await asyncio.sleep(3)
        ok = True
        def check(name, cond, info=""):
            nonlocal ok; ok &= bool(cond); print(("PASS " if cond else "FAIL ") + name, "::", info, flush=True)
        def sends():
            return [e["params"]["request"]["url"] for e in c.events
                    if e["method"] == "Network.requestWillBeSent" and e["params"]["request"]["url"].endswith("/send")]
        await c.ev("localStorage.clear(); true"); await c.call("Page.reload"); await asyncio.sleep(3)
        await c.ev("(()=>{const b=[...document.querySelectorAll('#sessionList button.session')].find(b=>b.getAttribute('aria-disabled')==='false'); b && b.click(); return !!b})()"); await asyncio.sleep(2)
        old = await c.ev("__fv.state.activeId")
        NEW = "99999999-aaaa-4bbb-8ccc-000000000099"
        await c.ev(f"""(()=>{{ const old={json.dumps(old)};
          __fv.addMessage('user','hello before clear'); __fv.state.voiceBy[old]={{voice:'bf_emma',speed:1.2}};
          localStorage.setItem('fleetvoice.readAll.'+old,'false'); __fv.readStore.mark(old,['h:abc']); return true}})()""")
        n_lines = await c.ev("document.querySelectorAll('#transcript .msg').length")
        await c.ev(f"""__fv.state.stream.onEvent({{type:'rebound', old_session_id:{json.dumps(old)}, session_id:'{NEW}', message:'Operator restarted its session; reconnecting'}}); true""")
        await asyncio.sleep(0.8)
        check("active sid swapped in state", await c.ev("__fv.state.activeId") == NEW)
        check("localStorage activeId swapped", await c.ev("JSON.parse(localStorage.getItem('fleetvoice.activeId'))") == NEW)
        check("read state carried over", await c.ev(f"__fv.readStore.isRead('{NEW}',['h:abc'])") is True)
        check("readAll carried over", await c.ev(f"localStorage.getItem('fleetvoice.readAll.{NEW}')") == "false")
        check("voice carried over", (await c.ev(f"JSON.stringify(__fv.state.voiceBy['{NEW}']||null)")) == '{"voice":"bf_emma","speed":1.2}')
        check("new stream bound to new sid", await c.ev("__fv.state.stream.sessionId") == NEW)
        check("transcript kept", await c.ev("document.querySelectorAll('#transcript .msg').length") >= n_lines)
        check("quiet system line, not an error", await c.ev("(()=>{const l=[...document.querySelectorAll('#transcript .line')].filter(x=>/restarted its session/.test(x.textContent)); return l.length===1 && !l[0].classList.contains('error')})()"))
        await c.ev(f"""(()=>{{ const f=window.fetch; window.__all=[]; window.fetch=(u,x)=>(window.__all.push(String(u)),0)||/\\/send$/.test(String(u))&&/(9999|8888)9?/.test(String(u))&&!window.__fail409
          ? Promise.resolve(new Response(JSON.stringify({{turn_id:'t1'}}),{{status:202,headers:{{'content-type':'application/json'}}}})) : f(u,x); return true}})()""")
        n0 = len(sends())
        await c.ev("__fv.sendText('after clear'); true"); await asyncio.sleep(1.5)
        got = await c.ev("window.__all.filter(u=>u.endsWith('/send'))")
        check("send goes to the new id", got and NEW in got[0] and old not in got[0], got)
        # 409 on a stale id then rebound: retried once against the new id
        N2 = "88888888-aaaa-4bbb-8ccc-000000000088"
        await c.ev(f"""(()=>{{ const f=window.fetch; window.__fetchLog=[]; window.__fail409=false; window.fetch=(u,x)=>{{ window.__fetchLog.push(String(u));
          if(String(u).includes('{NEW}/send')&&!window.__failed){{window.__failed=true; setTimeout(()=>__fv.state.stream.onEvent({{type:'rebound',old_session_id:'{NEW}',session_id:'{N2}'}}),200);
            return Promise.resolve(new Response(JSON.stringify({{detail:'cwd is a protected path: /x'}}),{{status:409,headers:{{'content-type':'application/json'}}}}))}}
          return f(u,x)}}; return true}})()""")
        await c.ev("__fv.sendText('retry me'); true"); await asyncio.sleep(3)
        log = await c.ev("window.__fetchLog.filter(u=>u.endsWith('/send'))")
        check("failed send retried once on the new id", len(log) == 2 and N2 in log[1] and NEW in log[0], log)
        errs = await c.ev("[...document.querySelectorAll('#transcript .line.error')].map(x=>x.textContent)")
        check("no red error line", not errs, errs)
        n1 = len(sends())
        await c.ev("window.__rosterHits=0; const f2=window.fetch; window.fetch=(u,x)=>{ if(/api\\/sessions$/.test(String(u))) window.__rosterHits++; return f2(u,x)}; __fv.state.stream.onEvent({type:'roster_changed'}); true"); await asyncio.sleep(1)
        check("roster_changed refetches roster silently", await c.ev("window.__rosterHits") >= 1 and len(await c.ev("[...document.querySelectorAll('#transcript .line.error')].map(x=>x.textContent)")) == len(errs))
        print("ALL PASS" if ok else "SOME FAILED"); sys.exit(0 if ok else 1)
asyncio.run(main())
