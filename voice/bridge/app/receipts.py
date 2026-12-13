"""Read-awareness: what the owner actually heard or saw of each reply.

The bridge records every sentence it streams per turn. The web client reports which
sentences finished playing ("heard") and which were muted, barged in on or dropped
("unheard"), and whether the reply was on a visible screen when it arrived ("seen").
A sentence nobody reported is treated as unheard: hearing is a client fact.

On the next message to that session, `note_for_next()` returns one line of certain playback
facts (facts_line: what did not play, or where playback stopped) for the replies since the
session was last told, or nothing when every reply played in full. It never says what he saw
or read (2026-12-06; before, a "seen" guess made the flag NOT_SEEN_FLAG). Each turn is reported
at most once.

Gated (2026-11-16): none of this reaches an agent unless the global setting
shareSeenStateWithAgents is on (default off; `shared_with_agents`). Seen state proved
unreliable, so agents were told wrong things. Off, the flag is consumed but never sent, and
the fleet session_receipts tool refuses. The app's own use (unheard outlines, catch-up) is
not gated.
"""

from __future__ import annotations

import json
import os
import threading
import time
import uuid
from pathlib import Path

from . import site
from .quietmode import prepare_ack

KEEP_TURNS = 5
# Replies he never heard or saw are kept apart from that (the pile's summary needs them all):
# at most this many per session, none older than this before the session's newest reply (the
# pile's own reach, pilesum.MAX_AGE_S).
KEEP_UNHEARD = 40
UNHEARD_AGE_S = 48 * 3600
# The page's Lightning round reads every session's receipts in one request (latest()): sessions
# with a reply that began or changed within this window (web/rapidfire.js BACKLOG_MS).
LATEST_WINDOW_S = 48 * 3600
TWIN_S = 2.0  # one reply kept under two turn ids begun this close together is one reply (_twins)
NOT_SEEN_FLAG = f"[{site.owner_name('The owner')} has not seen or heard your last reply]"  # retired: only tests check it is gone
SHARE_KEY = "shareSeenStateWithAgents"


def shared_with_agents(config_dir: Path) -> bool:
    """Whether agents may be told what the owner has seen or heard. Off unless set True; a broken
    settings file counts as off."""
    from .settings import SettingsStore  # stdlib only
    try:
        return SettingsStore(Path(config_dir) / "settings.json").value(SHARE_KEY) is True
    except Exception:
        return False


FACTS_RULE = ("He may have read the rest on screen; the app cannot tell. Do not refer to anything "
              "he has not heard as known: if it still matters, restate it in one sentence. If your "
              "question is still open, ask it again first.")


def _heard_part(s: dict) -> str:
    """'up to sentence 3 of 7' when the heard sentences are the first ones, else '4 of its 7
    sentences'."""
    n, h = int(s["sentences"]), int(s["heard"])
    texts = s.get("texts") or []
    idx = [i for i, x in enumerate(texts) if x]
    heard = set(idx) - set(s.get("unheard_index") or [])
    if idx and sorted(heard) == idx[:h]:
        return f"up to sentence {h} of {n}"
    return f"{h} of its {n} sentences"


def facts_line(sums: list[dict]) -> str | None:
    """One fixed-form line of certain playback facts about these replies (oldest first, the
    last is his latest), or None when there is nothing to say: every reply heard in full, or
    talk-back muted (he chose to read). Never a guess about what he saw or read.
    Examples: "[Voice: he heard your last reply up to sentence 3 of 7. Your 2 replies before it
    were not played to him. He may have read ...]"."""
    if not sums:
        return None
    last, earlier = sums[-1], sums[:-1]
    facts = []
    if not last.get("muted"):
        if last.get("summary_heard"):
            facts.append("he heard only a short summary of your last reply, not its text")
        elif last["heard"] == 0:
            facts.append("your last reply was not played to him")
        elif last["heard"] < last["sentences"]:
            facts.append(f"he heard your last reply {_heard_part(last)}, then it stopped")
    unplayed = [s for s in earlier if not s.get("muted") and not s.get("summary_heard")
                and s["heard"] == 0]
    summed = [s for s in earlier if s.get("summary_heard")]
    if unplayed:
        n = len(unplayed)
        facts.append(f"{'your reply' if n == 1 else f'your {n} replies'} before it "
                     f"{'was' if n == 1 else 'were'} not played to him")
    if summed:
        n = len(summed)
        facts.append(f"of {'one earlier reply' if n == 1 else f'{n} earlier replies'} he heard "
                     "only a short summary")
    if not facts:
        return None
    body = ". ".join(f[0].upper() + f[1:] for f in facts)
    return f"[Voice: {body}. {FACTS_RULE}]"


def _never_reached(t: dict) -> bool:
    """A reply he has had nothing of: no sentence heard, not seen, no summary of it heard."""
    sents = t.get("sentences") or []
    heard = any(i < len(sents) and sents[i] for i in t.get("heard") or [])
    return not (heard or t.get("seen") is True or t.get("summary_heard"))


def _prepare(t: dict) -> bool:
    """The live Lightning round's prepare acknowledgement ("[quiet] Opening ready.", quietmode
    prepare_ack), kept before Dec 9 as a reply when its marker shared the line: quiet."""
    return prepare_ack(" ".join(s for s in t.get("sentences") or [] if s)) is not None


def _waiting(t: dict) -> bool:
    """A spoken reply still in his unheard set (pilesum.py unheard, the summary overhaul of Dec 6):
    not quiet, not heard to its end, no summary of it heard. A partly heard one waits too."""
    if _never_reached(t):
        return True  # as before (quiet ones and a turn still starting included)
    sents = t.get("sentences") or []
    idx = [i for i, s in enumerate(sents) if s]
    if t.get("quiet") or not idx or t.get("summary_heard") or _prepare(t):
        return False
    heard = set(t.get("heard") or [])
    return not all(i in heard for i in idx)


def _trim(turns: list[dict]) -> None:
    """Keep the last KEEP_TURNS of his turns and, apart, the last KEEP_TURNS of the rest, so
    a run of routine replies never pushes one of his out; and every reply he never heard or saw
    from the last UNHEARD_AGE_S (at most KEEP_UNHEARD), so a pile's summary covers all of them.

    Dec 6, 2:20 PM (CoinBot, Lightning round): four spoken replies from 2:50 to 3:07 AM that he
    never heard were pushed out by five quiet routine replies after them; the pile (pilesum.py
    reads these rows) never saw them, so his summary covered six replies and the four stood after
    it, one by one."""
    if len(turns) <= KEEP_TURNS:
        return
    his = [t for t in turns if t.get("origin") in (None, "him")][-KEEP_TURNS:]
    other = [t for t in turns if t.get("origin") not in (None, "him")][-KEEP_TURNS:]
    newest = max(float(t.get("t0") or t.get("ts") or 0) for t in turns)
    waiting = [t for t in turns if _waiting(t) and newest - float(t.get("t0") or t.get("ts") or 0) <= UNHEARD_AGE_S][-KEEP_UNHEARD:]
    keep = {id(t) for t in his + other + waiting}
    turns[:] = [t for t in turns if id(t) in keep]


class ReceiptStore:
    def __init__(self, path: Path | None = None):
        self.path = Path(path) if path else None
        self._lock = threading.Lock()
        self.data: dict[str, list[dict]] = self._load()
        # A cheap change token for latest(): this process's id and a counter bumped by every
        # change, so an unchanged answer is a 304 (web/app.js rapidScan).
        self.boot = uuid.uuid4().hex[:8]
        self.version = 0
        # Called with a sid after a page's report or a heard summary changed what he heard
        # (pilesum.py recomputes the session's unheard set at once). Never inside the lock.
        self.listeners: list = []
        # When his talk for a message sent from the phone began (seconds), by its turn id, until
        # that turn's row exists (_turn): the send cut starts there (pilesum.py sent_cut; Dec 7).
        self._talk: dict[str, float] = {}

    def _changed(self, sid: str) -> None:
        for f in list(self.listeners):
            try:
                f(sid)
            except Exception:  # noqa: BLE001 - a listener never breaks a report
                pass

    # -- persistence ----------------------------------------------------------------
    def _load(self) -> dict:
        if not self.path:
            return {}
        try:
            d = json.loads(self.path.read_text())
            return d if isinstance(d, dict) else {}
        except (FileNotFoundError, json.JSONDecodeError):
            return {}

    def _save(self) -> None:
        self.version += 1  # every change saves: the token moves with it
        if not self.path:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, indent=1))
        os.replace(tmp, self.path)

    # -- recording (from the bridge's own event stream) -------------------------------
    def _turn(self, sid: str, turn_id: str, create: bool = True) -> dict | None:
        turns = self.data.setdefault(sid, [])
        for t in reversed(turns):
            if t["turn_id"] == turn_id:
                return t
        if not create:
            return None
        t = {"turn_id": turn_id, "sentences": [], "heard": [], "unheard": [], "seen": None,
             "ended": False, "reported": False, "ts": time.time(), "t0": time.time()}
        talk = self._talk.pop(str(turn_id), None)
        if talk:
            t["talk_at"] = talk
        turns.append(t)
        _trim(turns)
        return t

    def note_talk(self, sid: str, turn_id: str, at_s: float) -> None:
        """His talk (or typing) for the message that became turn_id began at at_s (seconds, the
        phone's send talk_at). A reply that came after that, while he was still recording or the
        message was on its way, is after his message, not before it (pilesum.py sent_cut; the owner,
        Dec 7: a message that comes in while he is recording plays after, [the owner's words, omitted])."""
        if not sid or not turn_id or not at_s:
            return
        with self._lock:
            t = self._turn(sid, str(turn_id), create=False)
            if t is not None:
                t["talk_at"] = float(at_s)
                self._save()
                return
            self._talk[str(turn_id)] = float(at_s)
            while len(self._talk) > 200:
                self._talk.pop(next(iter(self._talk)))

    def on_event(self, sid: str, ev: dict) -> None:
        """Feed every event the bridge broadcasts; only sentence / turn_end matter."""
        kind = ev.get("type")
        if ev.get("declared") and ev.get("turn_id") and kind in ("turn_start", "sentence", "quiet_sentence", "turn_end"):
            # The reply kind its agent declared ([needs you], [news], [ack]: quietmode.py), for the
            # page's Lightning round (web/replykind.js).
            with self._lock:
                t = self._turn(sid, ev["turn_id"])
                if t.get("declared") != ev["declared"]:
                    t["declared"] = str(ev["declared"])
                    self._save()
        if ev.get("quiet") and ev.get("turn_id") and kind in ("turn_start", "quiet_sentence", "turn_end"):
            # A quiet reply (quietmode.py): never unheard, never caught up (its sentences are not
            # recorded: "quiet_sentence" is not "sentence").
            with self._lock:
                t = self._turn(sid, ev["turn_id"])
                if not t.get("quiet"):
                    t["quiet"] = True
                    self._save()
            if kind == "quiet_sentence":
                # Its words are kept apart ("qtexts", never "sentences": nothing above changes)
                # for the catch-up summary of a pile (pilesum.py): quiet background results are
                # what he misses most.
                with self._lock:
                    t = self._turn(sid, ev["turn_id"])
                    q = t.setdefault("qtexts", [])
                    idx = int(ev.get("index", len(q)))
                    while len(q) <= idx:
                        q.append("")
                    q[idx] = ev.get("text") or ""
                    t["ts"] = time.time()
                    self._save()
                return
        if kind == "turn_start" and ev.get("turn_id") and (ev.get("followup") or ev.get("origin")):
            with self._lock:
                t = self._turn(sid, ev["turn_id"])
                if ev.get("followup"):
                    t["voice"] = True  # a follow-up in a voice conversation
                if ev.get("origin"):
                    t["origin"] = ev["origin"]  # who started the turn (relay.Follower)
                    _trim(self.data[sid])
                self._save()
            return
        if kind not in ("sentence", "turn_end") or not ev.get("turn_id"):
            return
        with self._lock:
            t = self._turn(sid, ev["turn_id"])
            if kind == "sentence":
                idx = int(ev.get("index", len(t["sentences"])))
                while len(t["sentences"]) <= idx:
                    t["sentences"].append("")
                t["sentences"][idx] = ev.get("text") or ""
                if ev.get("shown"):
                    # Its written form when it differs from the spoken one (times, numbers): the
                    # pile's bubble shows what was written (pilesum.py row_text; Dec 6, 6:17 PM).
                    sh = t.setdefault("shown", [])
                    while len(sh) <= idx:
                        sh.append("")
                    sh[idx] = str(ev["shown"])
            else:
                t["ended"] = True
            t["ts"] = time.time()
            self._save()

    def quiet_prepared(self, windows) -> int:
        """The live Lightning round's prepare replies (liveround.py prepare_windows: [(sid8, start,
        end)]): a reply of that session whose turn began in a window, that he did not start (origin
        set and not "him") and that its agent did not declare [needs you], is quiet from now on
        (stored, so every view agrees: never unheard, never a stop). Dec 9: the 6:53 PM round's
        replies repeated each opening under [quiet] and stayed replies that need him. Returns how
        many were marked."""
        by: dict = {}
        for w in windows or ():
            try:
                sid8, a, b = str(w[0])[:8], float(w[1]), float(w[2])
            except (TypeError, ValueError, IndexError):
                continue
            if sid8:
                by.setdefault(sid8, []).append((a, b))
        if not by:
            return 0
        changed = []
        with self._lock:
            for sid, turns in self.data.items():
                spans = by.get(str(sid)[:8])
                if not spans:
                    continue
                for t in turns:
                    t0 = float(t.get("t0") or 0)
                    if (t.get("quiet") or not t0 or t.get("origin") in (None, "him")
                            or t.get("declared") in ("needs", "attention")):
                        continue
                    if any(a <= t0 <= b for a, b in spans):
                        t["quiet"] = True
                        t["prepare"] = True
                        changed.append(sid)
            if changed:
                self._save()
        for sid in dict.fromkeys(changed):
            self._changed(sid)  # the session's unheard set again (pilesum.py)
        return len(changed)

    # -- client reports -------------------------------------------------------------------
    def _twins(self, sid: str, t: dict) -> list[dict]:
        """Other rows of the same reply: the same sentences, begun within TWIN_S of it (Dec 9,
        PromoBot: two relays followed one transcript after a clear and each reply was kept
        under two turn ids, 0.02 to 0.11 s apart). Heard or seen under one counts for both."""
        key = [s for s in t["sentences"] if s]
        if not key:
            return []
        t0 = float(t.get("t0") or 0)
        return [o for o in self.data.get(sid, []) if o is not t and [s for s in o["sentences"] if s] == key
                and abs(float(o.get("t0") or 0) - t0) <= TWIN_S]

    def report(self, sid: str, turn_id: str, heard=(), unheard=(), seen: bool | None = None,
               muted: bool = False) -> dict:
        with self._lock:
            t = self._turn(sid, turn_id)
            if muted:
                t["muted"] = True  # not spoken because talk-back was muted
            h = set(t["heard"]) | {int(i) for i in heard}
            u = (set(t["unheard"]) | {int(i) for i in unheard}) - h
            t["heard"], t["unheard"] = sorted(h), sorted(u)
            if seen is not None:
                t["seen"] = bool(seen) or bool(t["seen"])
            t["ts"] = time.time()
            for o in self._twins(sid, t):  # a copy of this reply under another id (one reply)
                o["heard"] = sorted(set(o["heard"]) | h)
                o["unheard"] = sorted(set(o["unheard"]) - set(o["heard"]))
                if t["seen"]:
                    o["seen"] = True
                o["ts"] = t["ts"]
            self._save()
            out = self.summary(t)
        self._changed(sid)
        return out

    # -- reading ------------------------------------------------------------------------------
    @staticmethod
    def summary(t: dict) -> dict:
        total = len([s for s in t["sentences"] if s])
        heard = [i for i in t["heard"] if i < len(t["sentences"]) and t["sentences"][i]]
        unheard = [i for i, s in enumerate(t["sentences"]) if s and i not in set(heard)]
        return {"turn_id": t["turn_id"], "sentences": total, "heard": len(heard),
                "unheard_index": unheard, "seen": t["seen"], "ended": t["ended"],
                "reported": t["reported"], "ts": t["ts"], "t0": t.get("t0"), "texts": list(t["sentences"]),
                "first_unheard": t["sentences"][unheard[0]] if unheard else None,
                **({"origin": t["origin"], "voice": bool(t.get("voice"))} if t.get("origin") else {}),
                **({"quiet": True} if t.get("quiet") or _prepare(t) else {}),
                # A pile summary that covered this turn was heard to its end (pilesum.py): the page
                # closes an answer owed to his ears with it (web/owedanswers.js).
                **({"summary_heard": True} if t.get("summary_heard") else {}),
                **({"declared": t["declared"]} if t.get("declared") else {})}

    def receipts(self, sid: str) -> list[dict]:
        with self._lock:
            return [self.summary(t) for t in self.data.get(sid, [])]

    def raw(self, sid: str) -> list[dict]:
        """A copy of the session's kept turns as stored (pilesum.py reads them)."""
        with self._lock:
            return json.loads(json.dumps(self.data.get(sid, [])))

    def mark_summary_heard(self, sid: str, turn_ids) -> int:
        """He heard the catch-up summary of a pile to the end (pilesum.py): every sentence of
        those turns counts as heard, and the turn is marked summary_heard (a quiet turn has no
        sentences). Returns how many turns were marked."""
        want = {str(x) for x in turn_ids or ()}
        n = 0
        with self._lock:
            rows = self.data.get(sid, [])
            want |= {o["turn_id"] for t in rows if t["turn_id"] in want for o in self._twins(sid, t)}
            for t in rows:
                if t["turn_id"] not in want:
                    continue
                t["heard"] = sorted(set(t["heard"]) | {i for i, s in enumerate(t["sentences"]) if s})
                t["unheard"] = []
                t["summary_heard"] = True
                t["ts"] = time.time()
                n += 1
            if n:
                self._save()
        if n:
            self._changed(sid)
        return n

    def token(self, window_s: float = LATEST_WINDOW_S) -> str:
        """The change token of latest(window_s): moves with every change to any receipt."""
        return f"{self.boot}-{self.version}-{int(window_s)}"

    def latest(self, window_s: float = LATEST_WINDOW_S, now: float | None = None) -> dict:
        """Every session's receipts in one answer, for the page's Lightning round backlog (one
        request per round instead of one per session: the per-session reads came in bursts of
        six, the phone's connection limit). {"version": token, "sessions": {sid: rows}}: rows
        are the same summaries as receipts(sid), all of the session's kept turns, so the page's
        pure code (latestForHim, the quiet runs) reads them as before. Only sessions with a
        reply that is not quiet and began or changed within window_s. Remote sessions are here
        too: this bridge records every session it streams, on any Mac (sessions.py broadcast)."""
        now = time.time() if now is None else now
        cut = now - window_s
        with self._lock:
            out = {}
            for sid, turns in self.data.items():
                if any(not t.get("quiet") and any(t.get("sentences") or [])
                       and max(t.get("ts") or 0, t.get("t0") or 0) >= cut for t in turns):
                    out[sid] = [self.summary(t) for t in turns]
            return {"version": self.token(window_s), "sessions": out}

    def note_for_next(self, sid: str) -> str | None:
        """The certain facts about what reached him by voice since the session was last told
        (facts_line), or None when there is nothing to say; every reply it covers is marked
        reported, so each is told once (also while the setting is off: switching it on later
        never tells an old reply).

        Changed 2026-12-06 (A19, seen-heard stage 1, .agent/handoff/seen-heard-design-2026-12-05.md
        section 4): the old flag NOT_SEEN_FLAG leaned on "seen", which proved unreliable (a reply
        read later by scrolling is never reported here), so agents were told wrong things.
        Now only playback facts, which the page reports sentence by sentence, are told, and
        the line says that he may have read the rest."""
        with self._lock:
            # Turns from other sources (remote control, terminal, channels) that were not
            # read aloud here were seen there; only voice turns and read-aloud ones count.
            turns = [t for t in self.data.get(sid, []) if any(t["sentences"]) and not t.get("quiet")
                     and not (t["turn_id"].startswith("ext-") and not t["heard"] and not t.get("voice"))]
            fresh = [t for t in turns if not t["reported"]]
            if not fresh:
                return None
            sums = [self.summary(t) | {"muted": bool(t.get("muted"))} for t in fresh]
            for t in fresh:
                t["reported"] = True
            self._save()
        return facts_line(sums)
