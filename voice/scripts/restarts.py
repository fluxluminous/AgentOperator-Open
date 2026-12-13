#!/usr/bin/env python3
"""Who restarted the app (2026-12-06): every app start and page reload, classified by who caused it,
with what was going on in the 3 minutes before each one he caused. For the daily reliability report
("Restarts by him") and the daily audit, whose model run looks there first. Plain Python, no model,
no network. Imported by reliability_report.py; runnable on its own:

  restarts.py --day 2026-12-06            that day's restarts, as text
  restarts.py --day 2026-12-06 --json     the same, as JSON
  restarts.py --days 7                    today and the 6 days before, one line a day

The owner, Dec 6 2026, about 3:25 PM: [the owner's words, omitted]



Classes (each with a confidence: high, medium or low; never a silent guess):

  a  he force-quit and reopened the app: the app died within seconds of going to the background
     right after he used it (or the shell saw iOS's willTerminate: a swipe of a running app), and
     he opened it again within RESTART_GAP_S
  b  he reloaded it with a control: Settings "Update now", a mic press on "Retry mic", the Retry
     button of the shell's cannot-reach page, the Mac window's Reload (or a browser reload)
  c  the system ended it in the background, or iOS started it in the background
  d  crash or memory: died while open, WebKit's process ended, or memory warnings before it
  e  update reload: the page reloaded into a new web version, or a new app build was installed
  f  first start of the day, after a long absence, after the phone restarted, or reopened long
     after he closed it
  g  unknown: the logs cannot tell
  s  the app reloaded itself (its own recovery: a dead link, audio that did not resume, a
     speech engine that did not load, the shell's foreground probe)

What iOS tells: nothing directly. iOS never reports "the user swiped the app away". The shell gets
willTerminate when he swipes away an app that is still running in the background (ours is, with the
always-on mic) and not when iOS kills it for memory or kills it while suspended. From the phone
build after 2026-12-06 the shell stamps every lifecycle state and sends the previous run's last one
at launch ("app-prev-exit": terminate means a swipe or a shutdown; rebooted, a new build and memory
warnings are told apart). Before that build, a force-quit is inferred from timing alone: the old run
went resign, background and died within QUICK_DEATH_S, and the new launch came within seconds. A
memory kill exactly at that moment would look the same, so those are "high" only when he reopened
within a minute, "medium" up to RESTART_GAP_S.

The page side (web/crashlog.js, from 2026-12-06): "boot-cause" on every boot with the previous
run's last state (visible, seconds since last alive, a reply playing, a hold, a send not landed,
the link, the version, an update waiting, and who asked for the last reload).
"""

from __future__ import annotations

import argparse
import datetime as dt
import glob
import json
import os
import sys
import time
from collections import Counter
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
PROJECTS = Path(os.path.expanduser("~/.claude/projects"))

RESTART_GAP_S = 180  # died, then reopened within this: his restart (a)
QUICK_DEATH_S = 3.0  # the old run died within this after going to the background
LONG_GAP_S = 4 * 3600  # a start after this long without the app: (f)
CONTEXT_S = 180  # the minutes before a restart of his that are read for its context
LAUNCH_PAGE_S = 25  # a page boot this soon after a native launch is part of that launch

CLASSES = {
    "a": "he force-quit and reopened the app",
    "b": "he reloaded it (a control)",
    "c": "the system ended or started it in the background",
    "d": "crash or memory",
    "e": "update reload",
    "f": "first start of the day or after a long absence",
    "g": "unknown",
    "s": "the app reloaded itself",
}
HIS = ("a", "b")

# Reload reasons the page logs before it reloads: (class, confidence, why).
INTENTS = {
    "update-gap": ("e", "high", "reloaded into a new web version"),
    "ws-dead-reload": ("s", "high", "the app reloaded itself: the link stayed dead after a return"),
    "audio-resume-reload": ("s", "high", "the app reloaded itself: audio did not come back after a return"),
}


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


def _life(r, state, native=None):
    return r.get("ev") == "app-lifecycle" and r.get("state") == state and (native is None or bool(r.get("native")) == native)


def _first(rows, a, b, pred):
    for r in rows:
        w = when(r)
        if w > b:
            return None
        if w >= a and pred(r):
            return r
    return None


def _last(rows, a, b, pred):
    hit = None
    for r in rows:
        w = when(r)
        if w > b:
            break
        if w >= a and pred(r):
            hit = r
    return hit


def ampm(t: float) -> str:
    return dt.datetime.fromtimestamp(t).strftime("%-I:%M %p")


def ago(s: float | None) -> str:
    if s is None:
        return "?"
    if s < 1:
        return "under 1 s"
    s = round(s)
    if s < 90:
        return f"{s} s"
    if s < 5400:
        return f"{round(s / 60)} min"
    return f"{s / 3600:.1f} h"


# ---------- one device ----------

def _shell_builds(mine):
    return [(when(r), r.get("shellBuild")) for r in mine if r.get("ev") == "client-info" and r.get("shellBuild")]


def classify_launch(mine: list, i: int, all_rows: list) -> dict:
    """A native launch (app-lifecycle launch from the shell): who caused it."""
    r = mine[i]
    t = when(r)
    active = _first(mine, t, t + 5, lambda x: _life(x, "active", True))
    prev_exit = _first(mine, t - 2, t + 15, lambda x: x.get("ev") == "app-prev-exit")
    crash = _first(mine, t, t + 30, lambda x: x.get("ev") == "crash-report-prev" and not x.get("recovered"))
    bc = _first(mine, t, t + 30, lambda x: x.get("ev") == "boot-cause" and not x.get("recovered"))
    # The old run: every row before the launch, minus the new process's own first rows.
    before = [x for x in mine[:i] if not (x.get("ev") == "standby-launch" and t - when(x) < 3)]
    last_alive = when(before[-1]) if before else None
    if crash and isinstance(crash.get("lastEventT"), (int, float)):
        last_alive = max(last_alive or 0, crash["lastEventT"] / 1000)
    gap = t - last_alive if last_alive else None
    nat = [x for x in before if x.get("ev") == "app-lifecycle" and x.get("native") and t - when(x) < LONG_GAP_S]
    last_nat = nat[-1] if nat else None
    bg_at, from_fg, run_launch = None, False, None
    for k in range(len(nat) - 1, -1, -1):
        s = nat[k].get("state")
        if s == "launch":
            run_launch = nat[k]
            break
        if s in ("active", "foreground"):
            break
        if s == "background":
            bg_at = when(nat[k])
            from_fg = any(x.get("state") == "resign" and 0 <= bg_at - when(x) <= 10 for x in nat[max(0, k - 3):k])
    in_bg = bool(last_nat and (last_nat.get("appState") == "background" or last_nat.get("state") in ("background", "locked", "terminate"))) \
        or bool(crash and crash.get("hiddenAtDeath")) or bool(bc and bc.get("prevVisible") is False)
    bg_since = bg_at or (when(run_launch) if run_launch else (when(last_nat) if last_nat else None))
    alive_in_bg = (last_alive - bg_since) if (in_bg and last_alive and bg_since) else None
    builds = _shell_builds(mine)
    old_b = next((b for w, b in reversed(builds) if w < t), None)
    new_b = next((b for w, b in builds if t <= w <= t + 120), None)
    webkit = _first(mine, t - 120, t, lambda x: x.get("ev") == "webkit-process-terminated")
    pe = prev_exit or {}
    ev = {"gap_s": round(gap, 1) if gap is not None else None, "alive_in_bg_s": round(alive_in_bg, 1) if alive_in_bg is not None else None,
          "last_state": (last_nat or {}).get("state"), "page_unclean": bool(crash), "prev_exit": pe.get("prevState")}

    def out(cls, conf, why, closed=False, moment=None):
        return {"t": t, "what": "app start", "cls": cls, "conf": conf, "why": why, "closed_by_him": closed,
                "moment": moment if moment is not None else (last_alive or t), "evidence": ev}

    if not active:
        return out("c", "high", "iOS started it in the background (watch, Push to Talk or the always-on mic)", moment=t)
    if pe.get("rebooted"):
        return out("f", "high", "first start after the phone restarted")
    if pe.get("buildChanged") or (old_b and new_b and old_b != new_b):
        return out("e", "high", "first start after a new app build was installed")
    if last_alive is None or gap is None or gap > LONG_GAP_S:
        return out("f", "high", "first start of the day or after a long absence" + (f" ({ago(gap)} without the app)" if gap else ""))
    if pe.get("prevState") == "terminate":
        if gap <= RESTART_GAP_S:
            return out("a", "high", f"he swiped the app away (iOS said terminate) and reopened it {ago(gap)} later")
        return out("f", "medium", f"reopened {ago(gap)} after he swiped it away", closed=True)
    if (pe.get("prevMemWarnings") or 0) > 0 or webkit:
        return out("d", "medium", "iOS ended it for memory (memory warnings or WebKit's process ended before it)")
    if in_bg and alive_in_bg is not None and alive_in_bg <= QUICK_DEATH_S and from_fg:
        if gap <= RESTART_GAP_S:
            conf = "high" if gap <= 60 else "medium"
            return out("a", conf, f"the app died {ago(alive_in_bg)} after he left it (app switcher) and he reopened it {ago(gap)} later")
        return out("f", "medium", f"reopened {ago(gap)} after he closed it; it died right as he left it, a swipe-away likely", closed=True)
    if in_bg:
        if gap <= 60 and alive_in_bg is not None and alive_in_bg <= QUICK_DEATH_S:
            return out("a", "low", f"died {ago(alive_in_bg)} into the background and reopened {ago(gap)} later (no app switcher step seen)")
        return out("c", "medium", f"iOS ended it in the background ({ago(alive_in_bg)} there); he reopened it {ago(gap)} later")
    st = (last_nat or {}).get("state")
    if st == "resign" and gap <= RESTART_GAP_S:
        return out("a", "medium", f"closed from the app switcher (it died while inactive) and reopened {ago(gap)} later")
    if crash or st in ("active", "foreground", "launch", "unlocked"):
        return out("d", "medium", "died while open (crash or memory)")
    return out("g", "low", "the logs cannot tell")


def classify_boot(mine: list, i: int, all_rows: list, kind: str) -> dict:
    """A page boot that is not part of a native launch: a reload or a new window."""
    r = mine[i]
    tb = when(r)
    nav = r.get("nav")
    t = nav / 1000 if isinstance(nav, (int, float)) and 0 <= tb - nav / 1000 < 30 else tb
    nav_type = r.get("navType")
    bc = _first(mine, tb - 1, tb + 10, lambda x: x.get("ev") == "boot-cause" and not x.get("recovered"))
    crash = _first(mine, tb - 1, tb + 2, lambda x: x.get("ev") == "crash-report-prev" and not x.get("recovered"))
    ev = {"nav_type": nav_type, "boot_cause": (bc or {}).get("by"), "page_unclean": bool(crash)}

    def out(cls, conf, why, moment=None):
        return {"t": t, "what": "page reload" if kind == "phone" else "window load", "cls": cls, "conf": conf, "why": why,
                "closed_by_him": False, "moment": moment if moment is not None else t, "evidence": ev}

    # 1. The page's own word (boot-cause, from the 2026-12-06 web build on).
    if bc and bc.get("by") == "him":
        w = bc.get("reloadWhy")
        return out("b", "high", {"update-now": "he pressed Update now", "mic-retry": "he pressed the mic on \"Retry mic\""}.get(w, f"his reload ({w})"))
    if bc and bc.get("by") == "update":
        return out("e", "high", f"reloaded into a new web version ({bc.get('reloadWhy')})")
    if bc and bc.get("by") == "app":
        return out("s", "high", f"the app reloaded itself ({bc.get('reloadWhy')})")
    # 2. The reason events the old page logged just before (also before boot-cause existed).
    lo = t - 600
    probe = _last(mine, t - 30, t + 1, lambda x: x.get("ev") == "foreground-probe" and x.get("reloaded"))
    if probe:
        return out("s", "high", f"the app reloaded itself: the shell's foreground probe ({probe.get('why')})", moment=when(probe))
    webkit = _last(mine, t - 30, t + 1, lambda x: x.get("ev") == "webkit-process-terminated")
    if webkit:
        return out("d", "high", "WebKit's process ended and the shell reloaded the page", moment=when(webkit))
    intent = _last(mine, lo, t + 1, lambda x: x.get("ev") in ("update-gap", "reload-now-waiting", "ws-dead-reload",
                                                             "audio-resume-reload", "mic-engine-reload"))
    if intent and t - when(intent) <= (600 if intent["ev"] == "reload-now-waiting" else 30):
        e = intent["ev"]
        if e == "reload-now-waiting":
            if intent.get("why") == "button":
                return out("b", "high", "he pressed Update now", moment=when(intent))
            return out("e", "high", f"reloaded into a new web version (the deploy asked: {intent.get('why')})", moment=when(intent))
        if e == "mic-engine-reload":
            if intent.get("auto"):
                return out("s", "high", "the app reloaded itself: the speech detector did not load", moment=when(intent))
            return out("b", "high", "he pressed the mic on \"Retry mic\" (the speech detector reload)", moment=when(intent))
        c, conf, why = INTENTS[e]
        return out(c, conf, why, moment=when(intent))
    if crash:
        return out("d", "medium", "the page died and was loaded again (crash or memory)")
    waiting = _last(mine, t - 900, t, lambda x: x.get("ev") == "update-waiting-for-gap")
    marker = _last(mine, t - 30, t, lambda x: x.get("ev") == "update-reload")  # every saved-state reload logs this
    bridge = _last(all_rows, t - 120, t, lambda x: x.get("ev") in ("bridge-start", "deploy-logged"))
    if waiting or bridge:
        return out("e", "medium", "reloaded into a new web version (its reason was not logged; "
                   + ("an update was waiting" if waiting else f"the bridge restarted {ago(t - when(bridge))} before") + ")")
    if marker:
        return out("s", "low", "a reload with the voice state kept, its reason not logged")
    if kind == "phone":
        if nav_type == "reload":
            return out("g", "low", "a reload with no reason logged (the phone app has no pull to reload)")
        return out("g", "low", "the shell loaded the page again (its cannot-reach page's Retry, or its own retry)")
    if nav_type == "reload":
        return out("b", "medium", "a reload of the Mac window or browser with no reason logged (Reload, or Cmd-R)")
    return out("f", "low", "the Mac window opened, or its menu-bar Reload")


def device_starts(rows: list, dev: str, kind: str) -> list:
    mine = [r for r in rows if r.get("dev") == dev]
    out = []
    last_launch = -1e18
    for i, r in enumerate(mine):
        if kind == "phone" and _life(r, "launch", True):
            last_launch = when(r)
            it = classify_launch(mine, i, rows)
        elif _life(r, "boot") and r.get("source") == "web":
            if when(r) - last_launch < LAUNCH_PAGE_S:
                continue
            it = classify_boot(mine, i, rows, kind)
        else:
            continue
        it.update(dev=dev, kind=kind, label=CLASSES[it["cls"]])
        out.append(it)
    return out


# ---------- the context of one of his restarts ----------

def _tts_loads(logs: Path) -> list:
    out = []
    for name in ("tts.log.1", "tts.log"):
        try:
            with open(logs / name, errors="replace") as f:
                for ln in f:
                    try:
                        j = json.loads(ln)
                    except ValueError:
                        continue
                    if isinstance(j, dict) and isinstance(j.get("load1"), (int, float)):
                        out.append((float(j.get("ts") or 0), j["load1"]))
        except OSError:
            pass
    out.sort()
    return out


def context(rows: list, dev: str, T: float, loads: list | None = None, names: dict | None = None) -> dict:
    """What was going on in the CONTEXT_S before T on that device. No message text."""
    a = T - CONTEXT_S
    mine = [r for r in rows if r.get("dev") in (dev, "bridge") and when(r) <= T + 0.5]
    win = [r for r in mine if when(r) >= a]
    c: dict = {"conditions": []}
    cond = c["conditions"]

    def add(key, text):
        cond.append({"key": key, "text": text})

    # The link banner: an outage open at T, or one he sat through in the window.
    opened = [r for r in win if r.get("ev") == "outage-start" and r.get("dev") == dev]
    closed = [r for r in win if r.get("ev") in ("outage-end", "catch-up") and r.get("dev") == dev and isinstance(r.get("ms"), (int, float))]
    if opened and not any(when(x) > when(opened[-1]) for x in closed):
        down = T - when(opened[-1])
        add("link", ("\"Can't reach the Mac\"" if down >= 30 else "\"Reconnecting to the Mac\"" if down >= 8 else "the link had just dropped")
            + f" ({ago(down)})")
    else:
        long_ = [x for x in closed if x["ms"] >= 8000]
        if long_:
            add("link", f"\"Reconnecting to the Mac\" for {ago(long_[-1]['ms'] / 1000)}, {ago(T - when(long_[-1]))} before")
    if sum(1 for r in win if r.get("ev") == "ws-retry" and r.get("dev") == dev) >= 5 and not any(x["key"] == "link" for x in cond):
        add("link", "the link kept retrying")
    br = [r for r in win if r.get("ev") in ("bridge-start", "deploy-logged", "drain-start")]
    upd = [r for r in win if r.get("dev") == dev and r.get("ev") in ("update-announce", "update-reload", "update-complete", "update-gap")]
    if br or upd:
        x = (br or upd)[-1]
        add("update", f"a deploy or update {ago(T - when(x))} before" + (" (the bridge restarted)" if br else ""))
    selfr = [r for r in win if r.get("dev") == dev and ((r.get("ev") == "foreground-probe" and r.get("reloaded")) or r.get("ev") == "ws-dead-reload")]
    if selfr:
        add("self-reload", f"the app had reloaded itself {ago(T - when(selfr[-1]))} before")
    # The mic.
    stuck = [r for r in win if r.get("dev") == dev and r.get("ev") == "mic-label-long"]
    mw = [r for r in win if r.get("dev") == dev and r.get("ev") == "wait" and str(r.get("what", "")).startswith("mic-") and (r.get("ms") or 0) >= 5000]
    mo = [r for r in win if r.get("dev") == dev and r.get("ev") == "mic-outage-start"]
    mfail = [r for r in win if r.get("dev") == dev and r.get("ev") in ("native-capture-failed", "mic-restart-failed", "resume-mic-failed", "handsfree-failed")]
    ms_state = _last(mine, T - 3600, T, lambda x: x.get("dev") == dev and x.get("ev") == "state" and x.get("name") == "micState")
    if stuck or mw:
        x = (mw or stuck)[-1]
        add("mic", f"the mic label stuck on starting ({ago((x.get('ms') or 10000) / 1000)})")
    elif mo and not any(r.get("ev") == "mic-outage" and when(r) > when(mo[-1]) for r in win):
        add("mic", f"\"Reconnecting the microphone\" ({ago(T - when(mo[-1]))})")
    elif ms_state and ms_state.get("to") == "starting" and T - when(ms_state) >= 8:
        add("mic", f"the mic starting for {ago(T - when(ms_state))}")
    elif mfail:
        add("mic", "the mic failed to start")
    # Speech.
    slow = [r for r in win if r.get("dev") == dev and r.get("ev") == "tts-slow-clip"]
    aw = [r for r in win if r.get("dev") == dev and r.get("ev") == "wait" and r.get("what") == "audio-wait" and (r.get("ms") or 0) >= 5000]
    sfail = [r for r in win if r.get("dev") == dev and r.get("ev") in ("speech-failed", "tts-local-failed", "system-speech-failed", "speak-silent", "player-watchdog")]
    pb = _last(mine, T - 3600, T, lambda x: x.get("dev") == dev and x.get("ev") == "state" and x.get("name") == "playback")
    if sfail:
        add("speech", "a reply failed to sound")
    elif aw:
        add("speech", f"\"Getting audio\" for {ago(aw[-1]['ms'] / 1000)}")
    elif len(slow) >= 2:
        add("speech", f"slow speech ({len(slow)} clips over 3 s)")
    playing = bool(pb and pb.get("to") in ("playing", "replay"))
    # Sends and the agent.
    sends = [r for r in win if r.get("dev") == dev and r.get("ev") == "send"]
    dels = [r for r in mine if r.get("dev") == dev and r.get("ev") == "delivery"]
    if sends and not any(when(d) >= when(sends[-1]) for d in dels):
        add("send", f"a send not landed yet ({ago(T - when(sends[-1]))})")
    slow_d = [r for r in win if r.get("dev") == dev and r.get("ev") == "delivery" and (r.get("ms") or 0) >= 10000]
    if slow_d and not any(x["key"] == "send" for x in cond):
        add("send", f"a send took {ago(slow_d[-1]['ms'] / 1000)} to land")
    lost = [r for r in win if r.get("dev") == dev and r.get("ev") in ("delivery-failed", "pending-voice-failed")]
    if lost:
        add("send", "a send failed")
    th = _last(mine, T - 1800, T, lambda x: x.get("dev") == dev and x.get("ev") in ("thinking-start", "thinking-stop"))
    if th and th.get("ev") == "thinking-start" and T - when(th) >= 60:
        add("agent", f"waiting on the agent for {ago(T - when(th))}")
    holds = [r for r in win if r.get("dev") == dev and r.get("ev") == "hold-release" and r.get("end") == "sent"]
    if holds and T - when(holds[-1]) >= 8 and not any(when(x) > when(holds[-1]) and x.get("ev") in ("send", "utterance-outcome") for x in win):
        add("transcribing", f"a hold not transcribed or sent ({ago(T - when(holds[-1]))})")
    nothing = [r for r in win if r.get("dev") == dev and r.get("ev") in ("silent-hold-dropped", "stt-local-empty")]
    if nothing:
        add("transcribing", f"{len(nothing)} hold{'s' if len(nothing) > 1 else ''} produced nothing")
    # Errors and cards.
    err = [r for r in win if r.get("dev") == dev and r.get("ev") in ("ui-error", "sessions-load-failed")]
    if err:
        add("error", f"an error shown ({err[-1].get('where') or err[-1].get('ev')})")
    card = [r for r in win if r.get("dev") == dev and r.get("ev") == "notice-added" and r.get("kind") == "prompt" and r.get("needs")]
    if card:
        add("prompt", "a prompt card was up")
    # Facts, not problems.
    sw = _last(mine, T - 86400, T, lambda x: x.get("dev") == dev and x.get("ev") == "session-switch" and x.get("to"))
    sid = (sw or {}).get("to") or next((str(x.get("sid"))[:8] for x in reversed(win) if x.get("sid")), None)
    c["session"] = (names or {}).get(sid) or sid
    rp = _last(mine, T - 86400, T, lambda x: x.get("dev") == dev and x.get("ev") in ("rapid-entered", "rapid-left"))
    c["lightning_round"] = None if not rp else rp.get("ev") == "rapid-entered"
    ok = _last(mine, T - 86400, T, lambda x: x.get("dev") == dev and x.get("ev") == "delivery" and x.get("outcome") == "delivered")
    c["since_send_s"] = round(T - when(ok)) if ok else None
    c["reply_playing"] = playing
    load = None
    for ts, l1 in reversed(loads or []):
        if ts <= T:
            if T - ts <= 600:
                load = l1
            break
    c["mac_load"] = load
    return c


def context_line(c: dict) -> str:
    bits = [x["text"] for x in c["conditions"]] or ["nothing logged went wrong"]
    facts = []
    if c.get("reply_playing"):
        facts.append("a reply was playing")
    if c.get("session"):
        facts.append(f"in {c['session']}")
    if c.get("lightning_round") is not None:
        facts.append(f"lightning round {'on' if c['lightning_round'] else 'off'}")
    if c.get("since_send_s") is not None:
        facts.append(f"last send landed {ago(c['since_send_s'])} before")
    if c.get("mac_load") is not None:
        facts.append(f"Mac load {c['mac_load']}")
    return "; ".join(bits) + (f" ({', '.join(facts)})" if facts else "")


# ---------- the day ----------

def _kind(rows, dev) -> str:
    for r in rows:
        if r.get("dev") == dev and r.get("src") == "phone":
            return "phone" if r.get("phone") else "mac" if r.get("ua") == "Mac" else "other"
    return "other"


def classify(rows: list, start: float, end: float, loads: list | None = None, names: dict | None = None) -> list:
    """Every start in [start, end] on the phone(s) and the Mac windows, with his restarts' context."""
    devs = sorted({r["dev"] for r in rows if r.get("src") == "phone" and r.get("dev")})
    items = []
    for d in devs:
        k = _kind(rows, d)
        if k == "other":
            continue
        for it in device_starts(rows, d, k):
            if start <= it["t"] <= end:
                if it["cls"] in HIS or it.get("closed_by_him"):
                    it["context"] = context(rows, d, it["moment"], loads, names)
                    it["context_line"] = context_line(it["context"])
                items.append(it)
    items.sort(key=lambda x: x["t"])
    return items


def summarize(items: list) -> dict:
    his = [i for i in items if i["cls"] in HIS]
    conds = Counter()
    for i in his:
        for k in {x["key"] for x in i["context"]["conditions"]} or {"none"}:
            conds[k] += 1
    top = conds.most_common(1)[0] if conds else None
    by: dict = {}
    for i in items:
        b = by.setdefault(i["kind"], {})
        b[i["cls"]] = b.get(i["cls"], 0) + 1
    return {
        "by_him": len(his), "force_quit": sum(1 for i in his if i["cls"] == "a"), "reloads": sum(1 for i in his if i["cls"] == "b"),
        "certain": sum(1 for i in his if i["conf"] == "high"), "inferred": sum(1 for i in his if i["conf"] != "high"),
        "closed_by_him": sum(1 for i in items if i.get("closed_by_him")),
        "by_class": by, "conditions": dict(conds.most_common()),
        "top_condition": {"key": top[0], "n": top[1], "text": COND_TEXT.get(top[0], top[0])} if top else None,
    }


COND_TEXT = {
    "link": "the link to the Mac down or reconnecting", "update": "a deploy or update just before", "self-reload": "the app had just reloaded itself",
    "mic": "the mic stuck or failing", "speech": "speech slow or failing", "send": "a send slow, not landed or failed",
    "agent": "a long wait on the agent", "transcribing": "a hold not transcribed", "error": "an error shown",
    "prompt": "a prompt card up", "none": "nothing logged went wrong",
}


def day_bounds(day: str) -> tuple[float, float]:
    d = dt.date.fromisoformat(day)
    return time.mktime(d.timetuple()), time.mktime((d + dt.timedelta(days=1)).timetuple()) - 0.001


def trend(rows: list, day: str, out_dir: Path | None, cov_first: float | None, n: int = 7) -> list:
    """[(date, count or None)] for the n days ending with day: from the logs where they cover the
    day, else from that day's report JSON, else None (no evidence)."""
    d0 = dt.date.fromisoformat(day)
    res = []
    for k in range(n - 1, -1, -1):
        d = (d0 - dt.timedelta(days=k)).isoformat()
        s, e = day_bounds(d)
        ts = [when(r) for r in rows if r.get("phone") and s <= when(r) <= e]
        if ts:
            # logs from late in the day (client.log rotated, the reliability log not yet kept): partial
            part = min(ts) - s > 3600 and (e - s) > 0
            res.append((d, summarize(classify(rows, s, e))["by_him"], f"logs from {ampm(min(ts))}" if part else "logs"))
            continue
        j = None
        if out_dir:
            try:
                j = json.loads((out_dir / f"{d}.json").read_text()).get("restarts")
            except (OSError, ValueError, AttributeError):
                j = None
        res.append((d, j.get("by_him") if isinstance(j, dict) else None, "report" if j else "none"))
    return res


def session_names(sids: list, projects: Path = PROJECTS) -> dict:
    """An 8-character session id to its agent name, from its transcript (this Mac only)."""
    out = {}
    for sid in sids:
        if not sid:
            continue
        hits = glob.glob(str(projects / "*" / f"{glob.escape(sid)}*.jsonl"))
        if not hits:
            continue
        name = None
        try:
            with open(hits[0], errors="replace") as f:
                for ln in f:
                    if '"agent-name"' in ln or '"custom-title"' in ln:
                        j = json.loads(ln)
                        name = j.get("agentName") or j.get("customTitle") or name
        except (OSError, ValueError):
            pass
        if name:
            out[sid] = name
    return out


def collect(rows: list, start: float, end: float, day: str, logs: Path | None = None, out_dir: Path | None = None,
            names: bool = False) -> dict:
    loads = _tts_loads(logs) if logs else []
    items = classify(rows, start, end, loads)
    if names:
        nm = session_names(sorted({i["context"]["session"] for i in items if i.get("context") and i["context"].get("session")}))
        for i in items:
            if i.get("context") and i["context"].get("session") in nm:
                i["context"]["session"] = nm[i["context"]["session"]]
                i["context_line"] = context_line(i["context"])
    s = summarize(items)
    return {**s, "items": items, "trend": trend(rows, day, out_dir, None)}


# ---------- writing ----------

HOW_SURE = ("How sure: iOS never reports a swipe-away. Force-quits are inferred from timing (the app died within "
            f"{QUICK_DEATH_S:.0f} s of going to the background right after he used it, and he opened it again within "
            f"{RESTART_GAP_S // 60} min); high when he reopened within a minute. From the next phone build the shell's "
            "app-prev-exit says whether iOS delivered willTerminate (a swipe of a running app), a reboot, a new build or memory "
            "warnings, and the page's boot-cause names who asked for each reload.")


def render(r: dict) -> list:
    L = ["## Restarts by him", ""]
    n = r["by_him"]
    L.append(f"**{n} restart{'s' if n != 1 else ''} by him** ({r['force_quit']} force-quit and reopen, {r['reloads']} reload by a control; "
             f"{r['certain']} certain, {r['inferred']} inferred).")
    tr = ", ".join(f"{dt.date.fromisoformat(d).strftime('%a %-d')} {'-' if c is None else c}{'*' if f.startswith('logs from') else ''}"
                   for d, c, f in r["trend"])
    L.append(f"7-day trend: {tr} (- no logs for that day; * logs cover only part of it).")
    if r.get("top_condition") and n:
        tc = r["top_condition"]
        L.append(f"Most common before them: {tc['text']} ({tc['n']} of {n}).")
    L.append("")
    his = [i for i in r["items"] if i["cls"] in HIS]
    for k, i in enumerate(his, 1):
        L.append(f"{k}. {ampm(i['t'])}, {i['label']} ({i['conf']}): {i['context_line']}. Evidence: {i['why']}.")
    if his:
        L.append("")
    closed = [i for i in r["items"] if i.get("closed_by_him")]
    if closed:
        L.append("He also closed the app and opened it later: " + "; ".join(f"{ampm(i['t'])} ({i['why']})" for i in closed) + ".")
    for kind, label in (("phone", "Phone"), ("mac", "Mac windows")):
        b = (r["by_class"] or {}).get(kind)
        if b:
            L.append(f"{label}, every start by class: " + ", ".join(f"{c} {CLASSES[c]} {v}" for c, v in sorted(b.items())) + ".")
    L.append(HOW_SURE)
    L.append("")
    return L


def to_json(r: dict) -> dict:
    def slim(i):
        return {k: (round(v, 1) if isinstance(v, float) else v) for k, v in i.items()}
    return {**{k: v for k, v in r.items() if k != "items"}, "items": [slim(i) for i in r["items"]],
            "trend": [{"date": d, "by_him": c, "from": f} for d, c, f in r["trend"]]}


def summary_line(r: dict) -> str:
    his = [i for i in r["items"] if i["cls"] in HIS]
    if not his:
        return "Restarts by him: none."
    return (f"Restarts by him: {len(his)} (" + ", ".join(ampm(i["t"]) for i in his[:6]) + ")"
            + (f", most often after {r['top_condition']['text']}" if r.get("top_condition") else "") + ".")


def main(argv=None) -> int:
    spec = __import__("importlib.util").util.spec_from_file_location("rr_restarts", Path(__file__).with_name("reliability_report.py"))
    rr = __import__("importlib.util").util.module_from_spec(spec)
    spec.loader.exec_module(rr)
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--day")
    ap.add_argument("--days", type=int, default=0, help="one line a day for this many days ending with --day (default today)")
    ap.add_argument("--logs", type=Path, default=rr.LOGS)
    ap.add_argument("--out", type=Path, default=rr.OUT)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    day = a.day or dt.date.today().isoformat()
    s, e = day_bounds(day)
    lo = s - max(a.days, 7) * 86400
    rows, _ = rr.load(a.logs, lo, e)
    if a.days:
        out = []
        for k in range(a.days - 1, -1, -1):
            d = (dt.date.fromisoformat(day) - dt.timedelta(days=k)).isoformat()
            ds, de = day_bounds(d)
            items = classify(rows, ds, de)
            covered = any(r.get("phone") and ds <= when(r) <= de for r in rows)
            out.append({"date": d, "covered": covered, **{k2: v for k2, v in summarize(items).items() if k2 in ("by_him", "certain", "inferred", "closed_by_him", "by_class")}})
        if a.json:
            json.dump(out, sys.stdout, indent=1, default=str)
            print()
        else:
            for o in out:
                print(f"{o['date']}: " + (f"{o['by_him']} by him ({o['certain']} certain, {o['inferred']} inferred)" if o["covered"] else "no logs"))
        return 0
    r = collect(rows, s, e, day, a.logs, a.out, names=a.logs.resolve() == rr.LOGS.resolve())
    if a.json:
        json.dump(to_json(r), sys.stdout, indent=1, default=str)
        print()
    else:
        print("\n".join(render(r)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
