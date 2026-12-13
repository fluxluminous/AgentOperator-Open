#!/usr/bin/env python3
"""Startup times and the three waits the owner notices (2026-12-06), for the daily reliability report.
Plain Python, no model, no network. Imported by reliability_report.py; runnable on its own:

  startups.py --day 2026-12-05      the startups and waits of that day, as JSON

The owner, Dec 6 2026, about 2:15 AM: [the owner's words, omitted]

And 2:35 AM:
[the owner's words, omitted]


Every kind of start, from what the phone, the bridge and the fleet already log (rows as
reliability_report.load gives them, plus fleet files):

  app-cold         the phone app's cold start: the shell launched (app-lifecycle launch, native) to
                   usable (the link open and, when the mic comes up, audio frames flowing); marks:
                   page boot, connected, mic ready, the phone's own voice ready
  page-reload      the page loaded again without a shell launch: a web update (update-reload), a page
                   that died (crash-report-prev), or a reload; from the load's start (boot nav, or the
                   update-reload) to usable
  return           back from the background or the lock screen (app-lifecycle visible, away 2 s or
                   more) to usable: the link proven open (foreground-probe) and the mic running
  bridge-restart   bridge-stop to the next bridge-start (healthy), and to the first phone connected
  voice-service    bridge start to the Mac's voice service warm (voice-service-warm, bridge proxy)
  agent-revive     a session revive started (fleet startups.jsonl) to its SessionStart
  agent-boot       after a Mac restart: the boot to each session's SessionStart (fleet status.jsonl)
  agent-wake       a fleet message that woke an idle session (messages.jsonl wake "woken") to that
                   session's first output (its transcript)
  reconnect-audio  the link back with something to hear (catch-up with items) to the first audio

The three waits, by the words on screen (web/waitlog.js logs "wait" from 2026-12-06 on; before
that the report falls back on the events that measure the same thing):

  reconnecting  "Reconnecting to the Mac" / "Can't reach the Mac" banner (outage-end, catch-up) and
                the status pill "Reconnecting"
  mic           "Starting microphone...", "Resuming audio...", "Reconnecting the microphone"
                (wait), mic-outage, and the shell's capture start broken down (native-capture-timing)
  audio         the status pill "Getting audio" (wait what=audio-wait), first audio (tts-first-audio),
                clips made on the phone versus the Mac, fallbacks to the Mac and why, voice loads,
                slow clips, and which agents have blended voices (every sentence goes to the Mac)
"""

from __future__ import annotations

import datetime as dt
import glob
import json
import os
import re
import statistics
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
FLEET_DIR = Path(os.path.expanduser("~/.agentoperator/fleet"))
PROJECTS = Path(os.path.expanduser("~/.claude/projects"))
BRIDGE_CONFIG = REPO / "voice" / "bridge" / "config"

KINDS = [  # (id, label) in the report's order
    ("app-cold", "App cold start (launch to usable)"),
    ("page-reload", "Page reload (web update or page died)"),
    ("return", "Back from background or lock"),
    ("bridge-restart", "Bridge restart to healthy"),
    ("voice-service", "Mac voice service warm after bridge start"),
    ("agent-revive", "Agent revive to ready"),
    ("agent-boot", "Agent ready after a Mac restart"),
    ("agent-wake", "Idle agent woken to first output"),
    ("reconnect-audio", "Reconnect to first audio"),
]
WAITS = [
    ("reconnecting", "\"Reconnecting to the Mac\" (link banner and pill)"),
    ("mic", "\"Starting microphone...\" / \"Resuming audio...\""),
    ("audio", "\"Getting audio\" (should speak to first sound)"),
]
CAP_S = 120  # a start whose end was not seen within this: capped, flagged


def _at(r: dict) -> float:
    """The row's server time; 0 when "at" is not a number. Since 2026-12-06 the phone's own update
    events carry a field named "at" ("tick", "boundary", "button", "foreground") that took the place of
    the bridge's time in the logs, and float() of it stopped the 8 AM reports on 2026-12-07."""
    try:
        return float(r.get("at") or 0)
    except (TypeError, ValueError):
        return 0.0


def when(r: dict) -> float:
    at = _at(r)
    t = r.get("t")
    if isinstance(t, (int, float)) and t > 1e12 and (not at or abs(t / 1000 - at) < 86400):
        return t / 1000
    return at


def stats(ms: list) -> dict:
    v = sorted(int(x) for x in ms if isinstance(x, (int, float)))
    if not v:
        return {"n": 0}
    p90 = v[min(len(v) - 1, int(round(0.9 * (len(v) - 1))))]
    return {"n": len(v), "median_ms": int(statistics.median(v)), "p90_ms": p90, "worst_ms": v[-1],
            "total_ms": sum(v)}


def _first(rows, i, pred, cap_s, start):
    """The first row after index i (time within cap_s of start) that pred accepts."""
    for r in rows[i + 1:]:
        w = when(r)
        if w - start > cap_s:
            return None
        if pred(r):
            return r
    return None


def _mic_ready(r):
    ev = r.get("ev")
    return ev in ("mic-warm", "handsfree-on", "native-capture-timing", "update-restored") or (
        ev == "native-capture-start" and "silent" not in str(r.get("why") or ""))


def _ws(r):
    return r.get("ev") == "ws-open"


def _start(kind, t, end, cause, dev, **marks):
    ms = int(round(max(0.0, end - t) * 1000)) if end else int(CAP_S * 1000)
    return {"kind": kind, "start": t, "ms": ms, "cause": cause, "dev": dev, "end_seen": end is not None,
            **{k: v for k, v in marks.items() if v is not None}}


def _rel(t0, r):
    return int(round((when(r) - t0) * 1000)) if r else None


# ---------- the phone ----------

def phone_starts(rows: list, dev: str) -> list:
    """app-cold, page-reload, return and reconnect-audio starts of one phone (rows sorted by time)."""
    mine = [r for r in rows if r.get("dev") == dev]
    out = []
    last_launch = -1e18
    last_shell = None
    for i, r in enumerate(mine):
        ev, t = r.get("ev"), when(r)
        if ev == "client-info" and r.get("shellBuild"):
            last_shell = r.get("shellBuild") if last_shell is None else last_shell
        if ev == "app-lifecycle" and r.get("native") and r.get("state") == "launch":
            last_launch = t
            t0 = t
            active = _first(mine, i, lambda x: x.get("ev") == "app-lifecycle" and x.get("native")
                            and x.get("state") == "active", 600, t)
            bg = False
            if active and when(active) - t > 5:  # launched in the background (Push to Talk, iOS)
                t0, bg = when(active), True
            boot = _first(mine, i, lambda x: x.get("ev") == "app-lifecycle" and x.get("state") == "boot", 60, t)
            ws = _first(mine, i, _ws, CAP_S, t0)
            mic = _first(mine, i, _mic_ready, 60, t0)
            voice = _first(mine, i, lambda x: (x.get("ev") == "tts-local-engine" and x.get("state") == "ready")
                           or x.get("ev") == "tts-local-load", 60, t0)
            crash = _first(mine, i, lambda x: x.get("ev") == "crash-report-prev", 30, t)
            info = _first(mine, i, lambda x: x.get("ev") == "client-info", CAP_S, t)
            if crash:
                cause = ("app ended by iOS in the background" if crash.get("hiddenAtDeath")
                         else "app died while open (crash or memory)")
            elif info and last_shell and info.get("shellBuild") and info.get("shellBuild") != last_shell:
                cause = "app update (new shell build)"
            else:
                cause = "app launched"
            if bg:
                cause += ", launched in the background"
            if info and info.get("shellBuild"):
                last_shell = info.get("shellBuild")
            end = max(when(ws), when(mic)) if ws and mic else (when(ws) if ws else None)
            out.append(_start("app-cold", t0, end, cause, dev, boot_ms=_rel(t0, boot), connected_ms=_rel(t0, ws),
                              mic_ms=_rel(t0, mic), voice_ms=_rel(t0, voice)))
        elif ev == "app-lifecycle" and r.get("state") == "boot" and r.get("source") == "web":
            if t - last_launch < 20:
                continue  # part of a cold start
            nav = r.get("nav")
            prev = [x for x in mine[max(0, i - 40):i] if x.get("ev") == "update-reload" and 0 <= t - when(x) <= 15]
            t0 = nav / 1000 if isinstance(nav, (int, float)) and 0 <= t - nav / 1000 < 30 else (when(prev[-1]) if prev else t)
            crash = _first(mine, i - 1 if i else 0, lambda x: x.get("ev") == "crash-report-prev", 2, t)
            if prev:
                cause = "web update"
            elif crash:
                cause = "page died (crash or memory)" if not crash.get("hiddenAtDeath") else "page died in the background"
            elif r.get("navType") == "reload":
                cause = "reload"
            else:
                cause = "page load"
            ws = _first(mine, i, _ws, CAP_S, t0)
            mic = _first(mine, i, _mic_ready, 30, t0)
            end = max(when(ws), when(mic)) if ws and mic else (when(ws) if ws else None)
            out.append(_start("page-reload", t0, end, cause, dev, boot_ms=_rel(t0, r), connected_ms=_rel(t0, ws),
                              mic_ms=_rel(t0, mic)))
        elif ev == "app-lifecycle" and r.get("state") == "visible" and r.get("source") == "web":
            away = r.get("awayMs")
            if not isinstance(away, (int, float)) or away < 2000:
                continue
            probe = _first(mine, i, lambda x: x.get("ev") == "foreground-probe", 5, t)
            if probe and probe.get("ok") and probe.get("link") == "open" and not probe.get("reloaded"):
                link = probe
            else:
                link = _first(mine, i, lambda x: x.get("ev") in ("ws-open", "outage-end"), CAP_S, t)
            bgr = _first(mine, i, lambda x: x.get("ev") == "native-bg-return", 5, t)
            if bgr and bgr.get("running") and bgr.get("survived"):
                mic, mic_how = bgr, "kept running"
            else:
                mic = _first(mine, i, _mic_ready, 30, t)
                mic_how = "restarted" if mic else "not on"
            ends = [when(x) for x in (link, mic) if x]
            end = max(ends) if link else None
            cause = ("away under 1 min" if away < 60000 else "away 1 to 10 min" if away < 600000
                     else "away over 10 min") + f", mic {mic_how}"
            if probe and not probe.get("ok"):
                cause += ", link had to reconnect"
            out.append(_start("return", t, end, cause, dev, away_s=int(away / 1000), link_ms=_rel(t, link),
                              mic_ms=_rel(t, mic)))
        elif ev == "catch-up" and (r.get("items") or r.get("missed")) and not r.get("quiet"):
            audio = _first(mine, i, lambda x: x.get("ev") == "tts-first-audio", 30, t)
            if audio:
                out.append(_start("reconnect-audio", t, when(audio), f"after a {r.get('why') or '?'}", dev,
                                  where=audio.get("where")))
    return out


# ---------- the bridge ----------

def bridge_starts(rows: list, phone_devs: list) -> list:
    out = []
    stops = [r for r in rows if r.get("src") == "bridge" and r.get("ev") == "bridge-stop"]
    starts = [r for r in rows if r.get("src") == "bridge" and r.get("ev") == "bridge-start"]
    for s in stops:
        nxt = next((x for x in starts if when(x) > when(s)), None)
        if not nxt or when(nxt) - when(s) > 1800:
            continue
        first = next((x for x in rows if x.get("ev") == "ws-open" and x.get("dev") in phone_devs
                      and when(x) >= when(nxt)), None)
        client_ms = _rel(when(s), first) if first and when(first) - when(nxt) < 600 else None
        out.append(_start("bridge-restart", when(s), when(nxt), "deploy" if s.get("drained") else "not a deploy (crash, launchd or by hand)",
                          "bridge", first_phone_ms=client_ms, boot_ms=nxt.get("boot_ms")))
    for r in rows:
        if r.get("src") == "bridge" and r.get("ev") == "voice-service-warm" and isinstance(r.get("ms"), (int, float)):
            out.append(_start("voice-service", when(r) - r["ms"] / 1000, when(r), f"{r.get('attempts') or 1} tries", "bridge"))
    return out


# ---------- the fleet ----------

def _jsonl(path: Path, lo: float, hi: float, key: str = "ts") -> list:
    out = []
    try:
        f = open(path, errors="replace")
    except OSError:
        return out
    with f:
        for ln in f:
            try:
                r = json.loads(ln)
            except ValueError:
                continue
            if isinstance(r, dict) and lo <= float(r.get(key) or 0) <= hi:
                out.append(r)
    return out


def boot_time() -> float | None:
    import subprocess
    try:
        out = subprocess.run(["/usr/sbin/sysctl", "-n", "kern.boottime"], capture_output=True, text=True, timeout=5).stdout
        m = re.search(r"sec = (\d+)", out)
        return float(m.group(1)) if m else None
    except (OSError, subprocess.SubprocessError):
        return None


def _iso(ts: str) -> float | None:
    try:
        return dt.datetime.fromisoformat(str(ts).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


_FILES: dict = {}


def transcript_of(sid: str, root: Path = PROJECTS) -> Path | None:
    if sid not in _FILES:
        hits = glob.glob(str(root / "*" / f"{glob.escape(sid)}.jsonl"))
        _FILES[sid] = Path(hits[0]) if hits else None
    return _FILES[sid]


_OUT_TIMES: dict = {}


def output_times(path: Path) -> list:
    """Times of every assistant entry in a transcript (only lines that say "assistant" are parsed)."""
    if path in _OUT_TIMES:
        return _OUT_TIMES[path]
    ts = []
    try:
        with open(path, errors="replace") as f:
            for ln in f:
                if '"assistant"' not in ln:
                    continue
                m = re.search(r'"timestamp":\s*"([^"]+)"', ln)
                if m and '"type":"assistant"' in ln.replace(" ", ""):
                    t = _iso(m.group(1))
                    if t:
                        ts.append(t)
    except OSError:
        pass
    ts.sort()
    _OUT_TIMES[path] = ts
    return ts


def fleet_starts(start: float, end: float, fleet_dir: Path = FLEET_DIR, projects: Path = PROJECTS,
                 machine: str | None = None, boot: float | None = None) -> list:
    out = []
    for r in _jsonl(fleet_dir / "startups.jsonl", start, end):
        out.append(_start("agent-revive", r["ts"] - (r.get("ms") or 0) / 1000, r["ts"] if r.get("ok") else None,
                          f"{r.get('cause') or 'revive'}, {r.get('status')}", "fleet", persona=r.get("persona")))
    boot = boot_time() if boot is None else boot
    if boot and start <= boot <= end:
        seen = set()
        for r in _jsonl(fleet_dir / "status.jsonl", boot, boot + 1800):
            if r.get("event") == "SessionStart" and r.get("source") in ("startup", "resume") and r.get("session_id") not in seen:
                seen.add(r.get("session_id"))
                out.append(_start("agent-boot", boot, r["ts"], "after a Mac restart", "fleet",
                                  folder=Path(str(r.get("cwd") or "")).name))
    machine = machine or os.uname().nodename.split(".")[0]
    for m in _jsonl(fleet_dir / "messages.jsonl", start, end):
        if m.get("wake") != "woken" or (m.get("target_machine") and m.get("target_machine") != machine):
            continue
        p = transcript_of(str(m.get("target_sid") or ""), projects) if m.get("target_sid") else None
        if not p:
            continue
        t = float(m["ts"])
        nxt = next((x for x in output_times(p) if x >= t), None)
        out.append(_start("agent-wake", t, nxt if nxt and nxt - t <= 600 else None,
                          f"{m.get('kind') or 'message'} from {m.get('sender') or '?'}", "fleet", target=m.get("target")))
    return out


# ---------- the three waits ----------

def _wait_rows(rows, what):
    return [r for r in rows if r.get("ev") == "wait" and (r.get("what") == what or (what == "mic" and str(r.get("what", "")).startswith("mic-")))]


def _by(items, key, ms="ms"):
    groups: dict = {}
    for it in items:
        groups.setdefault(key(it), []).append(it[ms] if isinstance(it, dict) else it)
    rows = [{"cause": k, **stats(v)} for k, v in groups.items()]
    return sorted(rows, key=lambda x: -x.get("total_ms", 0))


def waits(rows: list, link_incidents: list, phone_devs: list, voices: dict | None = None, names: dict | None = None) -> dict:
    """The three waits: stats, cause breakdowns and the slowest examples (ids and times only)."""
    ph = [r for r in rows if r.get("dev") in phone_devs]
    out: dict = {}
    # 1. Reconnecting: the link outages (the report's own incidents, with their causes) and the pill.
    link = [i for i in link_incidents if i.get("ms", 0) > 0]
    pill = _wait_rows(ph, "reconnecting")
    out["reconnecting"] = {
        **stats([i["ms"] for i in link]),
        "by_cause": _by(link, lambda i: i["cause"]),
        "by_label": _by(link, lambda i: i.get("label") or "?"),
        "pill": stats([r.get("ms") for r in pill]),
        "slowest": [{"start": i["start"], "ms": i["ms"], "cause": i["cause"]} for i in sorted(link, key=lambda i: -i["ms"])[:3]],
        "ws_reconnect_reasons": _count(ph, "ws-reconnect", "reason"),
        "ws_closed_codes": _count(ph, "ws-closed", "code"),
    }
    # 2. The mic: the labels he saw, mic outages, the shell's capture start broken down.
    mw = _wait_rows(ph, "mic")
    outages = [r for r in ph if r.get("ev") == "mic-outage" and isinstance(r.get("ms"), (int, float))]
    # The shell's capture start while he had the app open (a start in the background waits for iOS).
    # Over a minute: it waited for something else (iOS, a call), counted apart.
    timing = [r for r in ph if r.get("ev") == "native-capture-timing" and r.get("appState") in ("active", None)]
    long_starts = sum(1 for r in timing if _cap_ms(r) >= 60000)
    timing = [r for r in timing if _cap_ms(r) < 60000]
    parts = {k: stats([r.get(k) for r in timing]) for k in ("buildMs", "vpMs", "inputWaitMs", "activeMs", "firstBufMs")}
    out["mic"] = {
        **stats([r.get("ms") for r in mw] or [r.get("ms") for r in outages]),
        "source": "wait" if mw else "mic-outage",
        "labels": _by([{"ms": r.get("ms"), "w": r.get("what")} for r in mw], lambda x: x["w"]),
        "outages_by_kind": _by([{"ms": r["ms"], "k": f"{r.get('kind')} after {r.get('trigger')}"} for r in outages], lambda x: x["k"]),
        "capture_start": {**stats([_cap_ms(r) for r in timing]), "over_1_min": long_starts,
                          "parts": parts,
                          "by_why": _by([{"ms": _cap_ms(r), "w": re.sub(r"\d+ ms", "N ms", str(r.get("why") or "?"))[:50]}
                                         for r in timing], lambda x: x["w"])[:6]},
        "native_capture_start": stats([r.get("ms") for r in ph if r.get("ev") == "native-capture-start"]),
        "slowest": [{"start": when(r) - r["ms"] / 1000, "ms": r["ms"], "cause": f"{r.get('kind')} after {r.get('trigger')}, recovered by {r.get('recoveredBy')}"}
                    for r in sorted(outages, key=lambda r: -r["ms"])[:3]],
    }
    # 3. Getting audio: should speak to first sound; where the clips were made and why.
    aw = _wait_rows(ph, "audio-wait")
    first = [r for r in ph if r.get("ev") == "tts-first-audio" and isinstance(r.get("ms"), (int, float))]
    clips = [r for r in ph if r.get("ev") == "tts-local" and isinstance(r.get("ms"), (int, float))]
    slow = [r for r in ph if r.get("ev") == "tts-slow-clip" and isinstance(r.get("ms"), (int, float))]
    eng = [r for r in ph if r.get("ev") in ("tts-local-engine", "tts-local-load")]
    cfg = [r for r in ph if r.get("ev") == "audio-config" and isinstance(r.get("ms"), (int, float))]
    out["audio"] = {
        **stats([r.get("ms") for r in aw] or [r["ms"] for r in first]),
        "source": "wait" if aw else "tts-first-audio",
        "slow_waits": sum(1 for r in aw if r.get("slow")),
        "first_audio_by_where": _by([{"ms": r["ms"], "w": f"{r.get('where') or '?'}{', cached' if r.get('cached') else ''}"} for r in first], lambda x: x["w"]),
        "clips_by_where": _by([{"ms": r["ms"], "w": r.get("where") or "?"} for r in clips], lambda x: x["w"]),
        "fallbacks": _count(ph, "tts-local-fallback", "why"),
        "engine": {"states": _count(ph, "tts-local-engine", "state"),
                   "loads": stats([r.get("ms") for r in eng if r.get("ev") == "tts-local-load"]),
                   "load_causes": _load_causes(ph)},
        "slow_clips": {**stats([r["ms"] for r in slow]), "mac_ms": stats([r.get("mac") for r in slow]),
                       "by_how": _count(slow, None, "how")},
        "session_switch": stats([r["ms"] for r in cfg]),
        "blend_agents": blend_agents(voices, names),
        "slowest": [{"start": when(r) - r["ms"] / 1000, "ms": r["ms"], "cause": f"made on the {r.get('where') or '?'}"
                     + (", cached" if r.get("cached") else "") + f", {r.get('chars')} chars"} for r in sorted(first, key=lambda r: -r["ms"])[:3]],
    }
    return out


def _cap_ms(r) -> int:
    """The shell's capture start, all its parts added (native-capture-timing)."""
    return sum(int(r.get(k)) for k in ("buildMs", "vpMs", "inputWaitMs", "activeMs", "firstBufMs")
               if isinstance(r.get(k), (int, float)))


def _blend_names(bl: list) -> str:
    here = sorted({b["name"] for b in bl if not b["name"].startswith("(")})
    away = sum(1 for b in bl if b["name"].startswith("("))
    return ", ".join(here) + (f" and {away} session{'s' if away != 1 else ''} not on this Mac" if away else "")


def _count(rows, ev, field):
    c: dict = {}
    for r in rows:
        if ev is None or r.get("ev") == ev:
            k = str(r.get(field))
            c[k] = c.get(k, 0) + 1
    return dict(sorted(c.items(), key=lambda kv: -kv[1]))


def _load_causes(ph: list) -> dict:
    """Why the phone's voice loaded: right after a launch or page boot, or later (unloaded meanwhile)."""
    c: dict = {}
    boots = [when(r) for r in ph if r.get("ev") == "app-lifecycle" and r.get("state") in ("boot", "launch")]
    for r in ph:
        if r.get("ev") != "tts-local-load":
            continue
        t = when(r)
        k = "app or page start" if any(0 <= t - b <= 30 for b in boots) else "reloaded later (unloaded meanwhile)"
        c[k] = c.get(k, 0) + 1
    return c


def load_voices(config: Path = BRIDGE_CONFIG) -> dict:
    try:
        return json.loads((config / "voices.json").read_text())
    except (OSError, ValueError):
        return {}


def session_names(sids: list, projects: Path = PROJECTS) -> dict:
    """Session id to its agent name, from its transcript's agent-name lines (redmac only)."""
    out = {}
    for sid in sids:
        p = transcript_of(sid, projects)
        if not p:
            continue
        name = None
        try:
            with open(p, errors="replace") as f:
                for ln in f:
                    if '"agent-name"' in ln or '"custom-title"' in ln:
                        m = re.search(r'"(?:agentName|customTitle)":\s*"([^"]+)"', ln)
                        if m:
                            name = m.group(1)
        except OSError:
            pass
        if name:
            out[sid] = name
    return out


def blend_agents(voices: dict | None, names: dict | None) -> list:
    """Agents whose voice is a blend ("my:" or "mix:"): every sentence of theirs is made on the Mac."""
    out = []
    for sid, v in (voices or {}).items():
        voice = (v or {}).get("voice") if isinstance(v, dict) else None
        if isinstance(voice, str) and (voice.startswith("my:") or voice.startswith("mix:")):
            out.append({"sid": sid[:8], "name": (names or {}).get(sid) or "(not on this Mac)", "voice": voice})
    return sorted(out, key=lambda x: x["name"])


# ---------- the day ----------

def collect(rows: list, link_incidents: list, phone_devs: list, start: float, end: float, fleet: bool = True,
            fleet_dir: Path = FLEET_DIR, projects: Path = PROJECTS, voices: dict | None = None,
            names: dict | None = None, boot: float | None = None, config: Path = BRIDGE_CONFIG) -> dict:
    items = []
    for d in phone_devs:
        items += phone_starts(rows, d)
    items += bridge_starts(rows, phone_devs)
    if fleet:
        items += fleet_starts(start, end, fleet_dir, projects, boot=boot)
    items = [i for i in items if start <= i["start"] <= end]
    by_kind = {k: stats([i["ms"] for i in items if i["kind"] == k]) for k, _ in KINDS}
    slowest, seen = [], set()
    for i in sorted(items, key=lambda i: -i["ms"]):  # one per kind and cause: not one restart three times
        if (i["kind"], i["cause"]) not in seen and len(slowest) < 3:
            seen.add((i["kind"], i["cause"]))
            slowest.append(i)
    if voices is None:
        voices = load_voices(config)
    if names is None:
        blends = [s for s, v in voices.items() if isinstance(v, dict) and str(v.get("voice", "")).startswith(("my:", "mix:"))]
        names = session_names(blends, projects)
    w = waits(rows, link_incidents, phone_devs, voices, names)
    return {"by_kind": by_kind, "slowest": slowest, "items": items, "waits": w}


def history(out_dir: Path, name: str) -> tuple:
    """(previous day's startups, the trailing 7-day mean of each kind's median), from the daily JSON."""
    try:
        d0 = dt.date.fromisoformat(name)
    except ValueError:
        return None, {}
    prev, acc = None, {}
    for i in range(1, 8):
        try:
            j = json.loads((out_dir / f"{d0 - dt.timedelta(days=i)}.json").read_text())
        except (OSError, ValueError):
            continue
        s = j.get("startups") or {}
        if i == 1:
            prev = s
        for k, v in (s.get("by_kind") or {}).items():
            if isinstance(v, dict) and v.get("median_ms") is not None:
                acc.setdefault(k, []).append(v["median_ms"])
        for k, v in (s.get("waits") or {}).items():
            if isinstance(v, dict) and v.get("median_ms") is not None:
                acc.setdefault("wait:" + k, []).append(v["median_ms"])
    return prev, {k: int(sum(v) / len(v)) for k, v in acc.items()}


def secs(ms) -> str:
    if ms is None:
        return "-"
    return f"{ms / 1000:.1f} s" if ms < 60000 else f"{ms / 60000:.1f} min"


def ampm(t: float) -> str:
    return dt.datetime.fromtimestamp(t).strftime("%-I:%M %p")


def _trend(cur, prev_med, avg):
    bits = []
    if prev_med is not None and cur is not None:
        d = cur - prev_med
        bits.append(f"{'+' if d >= 0 else '-'}{secs(abs(d))} vs prev")
    if avg is not None:
        bits.append(f"7-day {secs(avg)}")
    return ", ".join(bits) or "first day"


def render(s: dict, prev: dict | None, avg: dict) -> list:
    L = ["## Startup times", ""]
    L.append("| Start | Count | Median | 90th | Worst | Trend |")
    L.append("|---|---|---|---|---|---|")
    pk = (prev or {}).get("by_kind") or {}
    for k, label in KINDS:
        v = s["by_kind"].get(k) or {"n": 0}
        if not v.get("n"):
            L.append(f"| {label} | 0 | - | - | - | {_trend(None, None, avg.get(k))} |")
            continue
        L.append(f"| {label} | {v['n']} | {secs(v['median_ms'])} | {secs(v['p90_ms'])} | {secs(v['worst_ms'])} | "
                 f"{_trend(v['median_ms'], (pk.get(k) or {}).get('median_ms'), avg.get(k))} |")
    L.append("")
    L.append("Slowest three:")
    for i, x in enumerate(s["slowest"], 1):
        marks = ", ".join(f"{k.replace('_ms', '')} {secs(x[k])}" for k in ("boot_ms", "connected_ms", "link_ms", "mic_ms", "voice_ms", "first_phone_ms")
                          if isinstance(x.get(k), (int, float)))
        L.append(f"{i}. {ampm(x['start'])}, {secs(x['ms'])}, {dict(KINDS).get(x['kind'], x['kind'])}: {x['cause']}"
                 + (f" ({marks})" if marks else "") + ("" if x.get("end_seen", True) else ", end not seen") + ".")
    if not s["slowest"]:
        L.append("None logged.")
    L.append("")
    L.append("## The three waits")
    L.append("")
    w = s["waits"]
    pw = (prev or {}).get("waits") or {}
    L.append("| Wait | Count | Median | 90th | Worst | Trend |")
    L.append("|---|---|---|---|---|---|")
    for k, label in WAITS:
        v = w.get(k) or {}
        if not v.get("n"):
            L.append(f"| {label} | 0 | - | - | - | - |")
            continue
        L.append(f"| {label} | {v['n']} | {secs(v['median_ms'])} | {secs(v['p90_ms'])} | {secs(v['worst_ms'])} | "
                 f"{_trend(v['median_ms'], (pw.get(k) or {}).get('median_ms'), avg.get('wait:' + k))} |")
    L.append("")
    rc = w.get("reconnecting") or {}
    if rc.get("n") and "by_cause" in rc:
        L.append("Reconnecting, by cause: " + "; ".join(f"{c['cause']} {c['n']} (median {secs(c['median_ms'])}, worst {secs(c['worst_ms'])})"
                                                      for c in rc["by_cause"][:5]) + ".")
    mic = w.get("mic") or {}
    if mic.get("n") or (mic.get("capture_start") or {}).get("n"):
        cs = mic.get("capture_start") or {}
        parts = cs.get("parts") or {}
        L.append(f"Mic ({'labels shown' if mic.get('source') == 'wait' else 'mic outages, no label times yet'}): "
                 + "; ".join(f"{c['cause']} {c['n']} (median {secs(c['median_ms'])})" for c in (mic.get("labels") or mic.get("outages_by_kind") or [])[:4])
                 + (f". The shell's capture start: median {secs(cs.get('median_ms'))}, worst {secs(cs.get('worst_ms'))}"
                    f" (audio session {secs((parts.get('activeMs') or {}).get('median_ms'))}, build {secs((parts.get('buildMs') or {}).get('median_ms'))},"
                    f" voice processing {secs((parts.get('vpMs') or {}).get('median_ms'))}, waiting for the input {secs((parts.get('inputWaitMs') or {}).get('median_ms'))},"
                    f" first audio buffer {secs((parts.get('firstBufMs') or {}).get('median_ms'))})" if cs.get("n") else "") + ".")
    au = w.get("audio") or {}
    if au.get("n") and "first_audio_by_where" in au:
        L.append(f"Getting audio ({'pill times' if au.get('source') == 'wait' else 'first audio, no pill times yet'}): first audio by where "
                 + "; ".join(f"{c['cause']} {c['n']} (median {secs(c['median_ms'])})" for c in au["first_audio_by_where"][:4])
                 + ". Clips made: " + "; ".join(f"{c['cause']} {c['n']} (median {secs(c['median_ms'])})" for c in au["clips_by_where"][:3])
                 + ". Sent to the Mac because: " + (", ".join(f"{k} {v}" for k, v in au["fallbacks"].items()) or "none")
                 + f". Phone voice loads: {(au['engine']['loads'] or {}).get('n', 0)} ({', '.join(f'{k} {v}' for k, v in au['engine']['load_causes'].items()) or 'none'})"
                 + f". Slow clips: {au['slow_clips'].get('n', 0)}" + (f" (worst {secs(au['slow_clips'].get('worst_ms'))})" if au['slow_clips'].get('n') else "")
                 + (". Blended voices (always the Mac): " + _blend_names(au["blend_agents"]) if au.get("blend_agents") else "") + ".")
    L.append("")
    return L


def to_json(s: dict) -> dict:
    def slim(i):
        return {k: (round(v, 1) if isinstance(v, float) else v) for k, v in i.items()}
    return {"by_kind": s["by_kind"], "slowest": [slim(x) for x in s["slowest"]], "waits": s["waits"],
            "items": [slim(x) for x in s["items"]]}


if __name__ == "__main__":
    import argparse
    import importlib.util
    import sys
    ap = argparse.ArgumentParser()
    ap.add_argument("--day", required=True)
    a = ap.parse_args()
    spec = importlib.util.spec_from_file_location("rr", Path(__file__).with_name("reliability_report.py"))
    rr = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(rr)
    s0, e0, name = rr.window(a.day, time.time())
    _, _, extra, _ = rr.build(rr.LOGS, rr.OUT, s0, e0, name)
    json.dump(extra["json"].get("startups"), sys.stdout, indent=1, default=str)
