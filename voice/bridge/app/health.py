"""Per-client app health, derived from the client registry plus a rolling tail of client.log
events (last 15 minutes, in memory). GET /api/admin/health serves it; scripts/app-health.sh prints it.

Status transitions are appended to logs/health-transitions.log and the last computed health is
kept in logs/health.json, so an outage from an hour ago is still visible."""
from __future__ import annotations

import json
import time
from collections import deque
from pathlib import Path

WINDOW_S = 15 * 60  # health is derived from the last 15 minutes
TAIL_S = 60 * 60  # the in-memory tail kept for /api/admin/events
MAX_EVENTS = 20000  # per client

MIC_ON = {"mic-on", "handsfree-on", "native-capture-start", "mic-auto-recovered", "mic-frames-back",
          "resume-mic-ok"}
MIC_OFF = {"mic-off", "handsfree-off", "native-capture-stop"}
MIC_STARTING = {"handsfree-start", "handsfree-start-retry", "mic-restart", "mic-auto-attempt"}
MIC_FAILED = {"handsfree-failed", "mic-warm-failed", "mic-engine-failed", "resume-mic-failed"}
MIC_EVENTS = MIC_ON | MIC_OFF | MIC_STARTING | MIC_FAILED

CRASH_EVENTS = {"crash-report-prev", "webkit-process-terminated", "webview-unresponsive"}
RECONNECT_DEGRADED = 5  # more than this many ws reconnects in the window


def crash_summary(ts: float, e: dict) -> dict:
    """One short record of a crash report (web "crash-report-prev" or a native event)."""
    evs = e.get("events") if isinstance(e.get("events"), list) else []
    return {"t": ts, "kind": e.get("ev"), "gapMs": e.get("gapMs"), "hiddenAtDeath": e.get("hiddenAtDeath"),
            "prevVersion": e.get("prevVersion"), "shellBuild": e.get("shellBuild"),
            "lastEvents": [str(x.get("ev")) for x in evs[-5:] if isinstance(x, dict)],
            "lifecycle": [f"{x.get('state') or x.get('ev')}" for x in (e.get("lifecycle") or [])[-4:] if isinstance(x, dict)]}


STATUS_RANK = {"ok": 0, "degraded": 1, "failing": 2}


def ckey(ip, ua) -> str:
    return f"{ip or '?'}|{(ua or '')[:80]}"


def _is_error(e: dict) -> bool:
    ev = str(e.get("ev", ""))
    return any(w in ev for w in ("fail", "error", "timeout", "unhandled-rejection")) or bool(e.get("err"))


def _is_start_failure(e: dict) -> bool:
    ev = e.get("ev")
    err = str(e.get("err") or "")
    return ev in ("handsfree-failed", "resume-mic-failed", "mic-engine-failed") or (
        ev in MIC_FAILED and "timed out" in err)


class HealthTracker:
    def __init__(self, log_dir: Path | None = None):
        self.log_dir = log_dir
        self.tails: dict[str, deque] = {}
        self.last_status: dict[str, str] = {}
        self.started = time.time()

    # ---- ingestion
    def feed(self, ip, ua, events, rec_ts: float | None = None) -> None:
        if not isinstance(events, list):
            return
        now = rec_ts or time.time()
        dq = self.tails.setdefault(ckey(ip, ua), deque(maxlen=MAX_EVENTS))
        for e in events:
            if not isinstance(e, dict) or not e.get("ev"):
                continue
            t = e.get("t")
            ts = t / 1000.0 if isinstance(t, (int, float)) and abs(t / 1000.0 - now) < 86400 else now
            dq.append((ts, e))
        self._trim(dq, now)

    def load_file(self, path: Path, now: float | None = None) -> None:
        """Seed the tails from the end of client.log after a bridge restart."""
        now = now or time.time()
        try:
            size = path.stat().st_size
            with open(path, "rb") as f:
                f.seek(max(0, size - 4_000_000))
                lines = f.read().decode("utf-8", "replace").splitlines()
        except OSError:
            return
        for line in lines:
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if isinstance(r, dict) and now - r.get("ts", 0) < TAIL_S:
                self.feed(r.get("ip"), r.get("ua"), r.get("events"), r.get("ts"))

    @staticmethod
    def _trim(dq: deque, now: float) -> None:
        while dq and now - dq[0][0] > TAIL_S:
            dq.popleft()

    # ---- derivation
    def client_health(self, reg: dict, now: float, latest_build) -> dict:
        evs = list(self.tails.get(ckey(reg.get("ip"), reg.get("ua")), []))
        evs = [(ts, e) for ts, e in evs if now - ts <= WINDOW_S]
        sb = reg.get("shellBuild")
        up = None if (latest_build is None or sb is None) else sb >= latest_build

        def last(pred):
            for ts, e in reversed(evs):
                if pred(e):
                    return ts, e
            return None

        # mic
        mic, mic_err, mic_t = "unknown", None, None
        m = last(lambda e: e["ev"] in MIC_EVENTS)
        if m:
            mic_t, e = m
            ev = e["ev"]
            mic = "on" if ev in MIC_ON else "off" if ev in MIC_OFF else "starting" if ev in MIC_STARTING else "failed"
        fe = last(lambda e: e["ev"] in MIC_FAILED or (e["ev"] in MIC_STARTING and e.get("err")))
        if fe:
            mic_err = str(fe[1].get("err") or "")[:200] or None
        # voice mode
        mode = "unknown"
        vm = last(lambda e: e["ev"] in ("voice-off", "voice-on", "standby-on", "standby-off", "handsfree-on",
                                         "handsfree-off", "hold-start"))
        if vm:
            e = vm[1]
            ev = e["ev"]
            if ev == "voice-off":
                mode = "off"
            elif ev == "standby-on":
                mode = "standby"
            elif ev == "standby-off":
                mode = str(e.get("to") or "handsfree")
            elif ev in ("voice-on", "handsfree-on"):
                mode = "handsfree"
            elif ev == "handsfree-off":
                mode = "hold" if mode != "off" else "off"
            else:
                mode = "hold"
        ws_open = sum(1 for _, e in evs if e["ev"] == "ws-open")
        ws_codes: dict[str, int] = {}
        for _, e in evs:
            if e["ev"] == "ws-closed":
                k = str(e.get("code", "?"))
                ws_codes[k] = ws_codes.get(k, 0) + 1
        crashes_15m = [(ts, e) for ts, e in evs if e["ev"] in CRASH_EVENTS]
        all_crashes = [(ts, e) for ts, e in self.tails.get(ckey(reg.get("ip"), reg.get("ua")), []) if e["ev"] in CRASH_EVENTS]
        last_crash = crash_summary(*all_crashes[-1]) if all_crashes else None
        lc = last(lambda e: e["ev"] == "app-lifecycle")
        life = {"state": lc[1].get("state"), "source": lc[1].get("source") or ("native" if lc[1].get("native") else None),
                "awayMs": lc[1].get("awayMs"), "t": lc[0]} if lc else None
        reconnects = max(0, ws_open - 1) if ws_open else 0
        restarts = sum(1 for _, e in evs if e["ev"] == "native-engine-restart")
        cs = last(lambda e: e["ev"] == "native-capture-stats")
        cap = {"fps": cs[1].get("fps"), "drops": cs[1].get("drops"), "t": cs[0]} if cs else None
        ar = last(lambda e: e["ev"] == "audio-route")
        route = {"outputs": ar[1].get("outputs"), "headphones": ar[1].get("headphones"), "t": ar[0]} if ar else None
        pb = last(lambda e: e["ev"] in ("playback-start", "playback-end"))
        playback = {"state": "playing" if pb[1]["ev"] == "playback-start" else "idle", "t": pb[0]} if pb else None
        errors = [{"t": ts, "ev": e["ev"], "err": str(e.get("err") or "")[:200]} for ts, e in evs if _is_error(e)]

        # failures since the last successful mic start
        ok_t = max([ts for ts, e in evs if e["ev"] in MIC_ON] or [0])
        fails = [ts for ts, e in evs if _is_start_failure(e) and ts > ok_t]
        retry_fails = [1 for ts, e in evs if e["ev"] == "handsfree-start-retry"
                       and "timed out" in str(e.get("err")) and ts > ok_t]
        connected = bool(reg.get("connected"))
        # connection: last of ws-open / ws-closed / ws-stale
        wsl = last(lambda e: e["ev"] in ("ws-open", "ws-closed", "ws-stale"))
        hidden = last(lambda e: e["ev"] == "visibility")
        is_hidden = bool(hidden and hidden[1].get("state") == "hidden")
        no_conn = bool(wsl and wsl[1]["ev"] != "ws-open" and now - wsl[0] > 60 and not is_hidden)

        status, reason = "ok", "all good"
        drops = (cap or {}).get("drops") or 0
        if len(fails) >= 2 or (len(fails) + len(retry_fails) >= 3 and fails):
            status, reason = "failing", f"mic start failed {len(fails)}x in 15 min: {mic_err or 'unknown error'}"
        elif no_conn:
            status, reason = "failing", f"no connection for {int(now - wsl[0])}s"
        elif crashes_15m:
            status, reason = "degraded", f"{len(crashes_15m)} crash report(s) in 15 min ({crashes_15m[-1][1]['ev']})"
        elif reconnects > RECONNECT_DEGRADED:
            status, reason = "degraded", f"{reconnects} ws reconnects in 15 min"
        elif len(fails) == 1:
            status, reason = "degraded", f"1 mic failure: {mic_err or 'unknown error'}"
        elif restarts > 5:
            status, reason = "degraded", f"{restarts} native engine restarts in 15 min"
        elif drops > 0:
            status, reason = "degraded", f"audio drops: {drops}"
        elif not evs:
            reason = "no events in last 15 min"

        return {"ip": reg.get("ip"), "ua": reg.get("ua"), "shellBuild": sb, "webVersion": reg.get("webVersion"),
                "upToDate": up, "connected": connected, "lastSeen": reg.get("lastSeen"),
                "mic": {"state": mic, "lastError": mic_err, "t": mic_t}, "voiceMode": mode,
                "wsReconnects15m": reconnects, "wsClosedCodes15m": ws_codes, "crashReports15m": len(crashes_15m),
                "lastCrashReport": last_crash, "lifecycle": life, "nativeEngineRestarts15m": restarts,
                "lastCaptureStats": cap, "lastAudioRoute": route, "playback": playback,
                "errors15m": errors[-20:], "status": status, "reason": reason}

    def compute(self, registry: list[dict], latest_build, now: float | None = None) -> list[dict]:
        now = now or time.time()
        for dq in self.tails.values():
            self._trim(dq, now)
        out = [self.client_health(r, now, latest_build) for r in registry]
        self._record(out, now)
        return out

    # ---- persistence
    def _record(self, clients: list[dict], now: float) -> None:
        changed = False
        for c in clients:
            k = ckey(c["ip"], c["ua"])
            prev = self.last_status.get(k)
            if prev != c["status"]:
                changed = True
                self.last_status[k] = c["status"]
                if prev is not None or c["status"] != "ok":
                    self._append_transition(now, c, prev or "none")
        if changed and self.log_dir:
            try:
                self.log_dir.mkdir(parents=True, exist_ok=True)
                (self.log_dir / "health.json").write_text(json.dumps({"ts": now, "clients": clients}, indent=1))
            except OSError:
                pass

    def _append_transition(self, now: float, c: dict, prev: str) -> None:
        if not self.log_dir:
            return
        iso = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(now))
        line = f"{iso} {(c.get('ua') or '')[:40]!r} {c['ip']}: {prev} -> {c['status']} ({c['reason']})\n"
        try:
            self.log_dir.mkdir(parents=True, exist_ok=True)
            with open(self.log_dir / "health-transitions.log", "a") as f:
                f.write(line)
        except OSError:
            pass
