"""Lightning round re-ask gates (Dec 12, 2026): he is never asked the same question twice.


The gates (enforced by code, each refusal and hold logged with who and why):

1. Freshness (liveround.py RoundBook: stale_why, heard): a ready opening is presented only when it was
   given after his last message to that agent and in this round's prepare cycle. Otherwise its status is
   "stale" (never presented, never a wait stop) and the round's next start asks it to prepare again.
2. No repeat of an answered opening (check): round_ready refuses an opening the same as, or nearly the
   same as, one of that agent's openings he already answered; the refusal quotes his answer and when.
3. No repeat of its own reply (check): round_ready refuses an opening that repeats what the agent
   already told him in its last reply or its replies since his last message.
4. Cross-agent (check, a warning only): another agent's opening he answered in the last 24 hours that is
   nearly the same question: kept, and the asking agent is told who asked, his answer and when.

After two refusals in one prepare the agent may pass new_because (one sentence: what is new since his
answer): the gates 2 and 3 then let it through, logged, and the sentence is said in front of the opening
when it is short and not already in it (liveround.py ready).

Similarity (thresholds from the real pairs of Dec 12, 2:39 PM to 6:30 PM, round-repeats audit): words
lowercased, punctuation and reply markers dropped; difflib's word-sequence ratio. Real repeats: CoinBot
supplier 5:35 / 5:43 PM 1.0, The Taskmaster Omi 2:57 / 3:10 PM 1.0, ZestStuff Google client 2:39 / 3:05 PM
(reworded) 0.83. Different questions of one agent at most 0.48 (AntiChat 5:35 / 5:38 PM); AntiChat's
re-ask with a new first sentence (5:38 / 5:49 PM) 0.75; different agents at most 0.31. So SAME_AGENT 0.8
and CROSS_AGENT 0.9. For its own reply the opening is also measured by how much of it sits, in runs of
three words or more, inside the reply (a long reply that holds the question): the highest real one that
was not a restatement 0.52 (The Surveyor 6:12 PM), AntiChat's restated first sentence 0.62; OWN_REPLY
0.8 on either measure. ZestStuff's 5:30 PM reworded restatement of its reply (0.35) is not caught: words
alone cannot tell it, and a lower line would refuse real new questions.

Log: one JSON line per refusal, warning, hold and new_because in ~/.agentoperator/fleet/round-gates.jsonl.
Reader: `python3 voice/bridge/app/roundgates.py [YYYY-MM-DD]` (today by default), or GET /api/round/gates.
"""

from __future__ import annotations

import datetime
import difflib
import json
import logging
import re
import sys
import time
from pathlib import Path
from typing import Callable

log = logging.getLogger("fleetvoice.roundgates")

LOG_PATH = Path.home() / ".agentoperator" / "fleet" / "round-gates.jsonl"
SAME_AGENT = 0.80        # an opening this close to one he answered from the same agent is refused
OWN_REPLY = 0.80         # an opening this close to (or this much inside) its own recent reply is refused
CROSS_AGENT = 0.90       # another agent's answered opening this close: a warning
MIN_RUN = 3              # words in a row that count as repeated inside a reply
KEEP_ANSWERED = 8        # answered openings kept per agent
KEEP_REPLIES = 6         # replies kept per session
ANSWERED_KEEP_S = 7 * 86400
CROSS_S = 24 * 3600
NEW_BECAUSE_AFTER = 2    # refusals in one prepare before new_because is taken
NEW_BECAUSE_SAY = 160    # a new_because this short is said in front of the opening
QUOTE = 200              # characters of his answer quoted back
DRAFT_HEARD_S = 30 * 60  # a draft he heard (or said himself) this recently is shown, not spoken again
KEEP_HIS = 6             # his messages kept per session (their words, for "he said it himself")
KEEP_PRESENTED = 6       # presented openings with drafts kept per session
# Dec 16 (his feedback of Dec 15, 6:35 PM, H-064): after he answered an opening (often with a question of
# his own) the agent gave a new opening that restated the answer and the same question, heard three
# times. Gate 5: the agent's last answered opening (within LAST_S) may not come back: an opening this
# close to it overall (LAST_OPENING), or whose question repeats its question at more than REASK_WORDS
# words, is refused and the agent is asked for its answer plus the bare question in a few words.
LAST_OPENING = 0.60      # an opening this close to the agent's last answered one is refused (different questions: at most 0.48)
LAST_QUESTION = 0.60     # its question this close to (or this much inside) the last one's question: a re-ask
REASK_WORDS = 12         # a re-ask this short is the short form and passes
LAST_S = 30 * 60
COPY_RE = re.compile(r"```copy[^\n]*\n(.*?)\n?```", re.S)


def drafts(text) -> list:
    """The drafts of an opening: the text of each ```copy block."""
    return [m.group(1).strip() for m in COPY_RE.finditer(str(text or "")) if m.group(1).strip()]


def question_part(text) -> str:
    """The opening without its drafts (what the gates compare: a draft may rightly come again)."""
    return COPY_RE.sub(" ", str(text or "")).strip()


def without(text, gone: list) -> str:
    """The opening with these drafts' copy blocks taken out (what is spoken when they were heard)."""
    gone_w = {" ".join(words(d)) for d in gone}
    return COPY_RE.sub(lambda m: " " if " ".join(words(m.group(1))) in gone_w else m.group(0), str(text or "")).strip()


def _joined(text) -> str:
    return " " + " ".join(words(text)) + " "


def draft_sentences(say: list, draft: str) -> list:
    """Indexes of the spoken sentences that are this draft's."""
    dj = _joined(draft)
    return [i for i, x in enumerate(say or []) if words(x) and _joined(x) in dj]


def finished_in_spoken_log(turn: str, now: float) -> set:
    """The sentence indexes of this turn the page played to their end (the spoken log, today and
    yesterday). Never raises: unknown is an empty set (then the draft is spoken)."""
    out: set = set()
    try:
        from . import spokenlog
        for t in (now - 86400, now):
            p = spokenlog.day_file(t)
            if not p.exists():
                continue
            for line in p.read_text().splitlines():
                if turn not in line:
                    continue
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if r.get("turn") == turn and r.get("stage") == "finished" and isinstance(r.get("index"), int):
                    out.add(r["index"])
    except Exception:  # noqa: BLE001
        return set()
    return out


def question_sentences(text) -> str:
    """The sentences of an opening that ask (end in a question mark), drafts left out."""
    parts = re.split(r"(?<=[.!?])\s+", question_part(text))
    return " ".join(x for x in parts if x.strip().endswith("?"))


def words(text) -> list:
    """Lowercased words, without reply markers ([news]) and punctuation."""
    t = re.sub(r"\[[a-z ]+\]", " ", str(text or "").lower())
    return re.sub(r"[^\w\s]", " ", t).split()


def similarity(a, b) -> float:
    """Word-sequence similarity 0..1 (difflib ratio on words); 1.0 when the words are the same."""
    A, B = words(a), words(b)
    if not A or not B:
        return 0.0
    if A == B:
        return 1.0
    return difflib.SequenceMatcher(None, A, B, autojunk=False).ratio()


def inside(a, b, run: int = MIN_RUN) -> float:
    """How much of a (0..1) is found in b in runs of `run` words or more, in order."""
    A, B = words(a), words(b)
    if not A or not B:
        return 0.0
    m = difflib.SequenceMatcher(None, A, B, autojunk=False)
    return sum(x.size for x in m.get_matching_blocks() if x.size >= run) / len(A)


def clock_time(ts: float) -> str:
    """5:37 PM (12-hour, his local time)."""
    return datetime.datetime.fromtimestamp(float(ts)).strftime("%I:%M %p").lstrip("0")


def when_text(ts: float, now: float) -> str:
    d, n = datetime.date.fromtimestamp(float(ts)), datetime.date.fromtimestamp(float(now))
    if d == n:
        return f"at {clock_time(ts)} today"
    if (n - d).days == 1:
        return f"at {clock_time(ts)} yesterday"
    return f"on {d.strftime('%b')} {d.day} at {clock_time(ts)}"


def _clip(v, n: int) -> str:
    return re.sub(r"\s+", " ", str(v or "")).strip()[:n]


def _akey(agent) -> str:
    return re.sub(r"\s+", " ", str(agent or "")).strip().casefold()


class GateMemory:
    """What the gates remember: his last message per session, each session's last replies, each agent's
    answered openings with his answer. Kept in path (a bridge restart keeps it)."""

    def __init__(self, path: Path | None = None, log_path: Path | None = LOG_PATH, clock: Callable[[], float] = time.time,
                 spoken: Callable[[str, float], set] | None = None):
        self.path, self.log_path, self.clock = path, log_path, clock
        self.spoken = spoken or finished_in_spoken_log  # (turn, now) -> indexes played to their end
        self.his_words: dict = {}  # sid -> [{t, text}] his own words (app note stripped), newest last
        self.presented_: dict = {}  # sid -> [{t, turn, drafts: [{words, idx}]}] openings with drafts he was given
        self.his: dict = {}       # sid -> when his last message went to it
        self.replies: dict = {}   # sid -> [{t, text}] newest last
        self.answered_: dict = {}  # agent key -> [{t, agent, sid, loop, opening, answer}] newest last
        self._load()

    def _load(self) -> None:
        if not self.path:
            return
        try:
            d = json.loads(Path(self.path).read_text())
        except (OSError, ValueError):
            return
        if isinstance(d, dict):
            self.his = d.get("his") if isinstance(d.get("his"), dict) else {}
            self.replies = d.get("replies") if isinstance(d.get("replies"), dict) else {}
            self.answered_ = d.get("answered") if isinstance(d.get("answered"), dict) else {}
            self.his_words = d.get("his_words") if isinstance(d.get("his_words"), dict) else {}
            self.presented_ = d.get("presented") if isinstance(d.get("presented"), dict) else {}

    def _save(self) -> None:
        if not self.path:
            return
        try:
            Path(self.path).write_text(json.dumps({"his": self.his, "replies": self.replies, "answered": self.answered_,
                                                     "his_words": self.his_words, "presented": self.presented_}))
        except OSError as e:
            log.warning("round gates: not saved: %r", e)

    def log(self, row: dict) -> None:
        row = {"ts": round(self.clock(), 3), **row}
        log.info("round-gate %s", json.dumps(row))
        if not self.log_path:
            return
        try:
            Path(self.log_path).parent.mkdir(parents=True, exist_ok=True)
            with Path(self.log_path).open("a") as f:
                f.write(json.dumps(row) + "\n")
        except OSError:
            pass

    # -- what happened
    def heard(self, sid: str, at: float | None = None, text: str = "") -> float:
        """His message went to sid (a round answer, a typed or spoken message, a feedback note). text: his
        own words (the app note stripped), kept for "he said that draft himself"."""
        sid = str(sid or "")
        if not sid:
            return 0.0
        t = float(at if at is not None else self.clock())
        self.his[sid] = max(t, float(self.his.get(sid) or 0))
        if str(text or "").strip():
            rows = [r for r in self.his_words.get(sid) or [] if isinstance(r, dict)]
            rows.append({"t": t, "text": str(text)[:4000]})
            self.his_words[sid] = rows[-KEEP_HIS:]
        self._save()
        return t

    def his_at(self, sid: str) -> float:
        return float(self.his.get(str(sid or "")) or 0)

    def reply(self, sid: str, text: str, at: float | None = None) -> None:
        """A finished reply of sid's to him ([quiet] ones are not to him and are left out)."""
        t = str(text or "").strip()
        if not sid or not t or t.lower().startswith("[quiet]"):
            return
        rows = [r for r in self.replies.get(sid) or [] if isinstance(r, dict)]
        rows.append({"t": float(at if at is not None else self.clock()), "text": t[:4000]})
        self.replies[sid] = rows[-KEEP_REPLIES:]
        self._save()

    def answered(self, agent: str, sid: str, opening: str, answer: str = "", loop: str = "",
                 at: float | None = None) -> None:
        """He answered this opening of agent's (the round's answered)."""
        k = _akey(agent)
        if not k or not str(opening or "").strip():
            return
        now = float(at if at is not None else self.clock())
        rows = [r for r in self.answered_.get(k) or [] if isinstance(r, dict) and now - float(r.get("t") or 0) < ANSWERED_KEEP_S]
        rows.append({"t": now, "agent": _clip(agent, 80), "sid": str(sid or "")[:40], "loop": _clip(loop, 60),
                     "opening": str(opening)[:2000], "answer": str(answer or "")[:1000]})
        self.answered_[k] = rows[-KEEP_ANSWERED:]
        self._save()

    def presented(self, sid: str, turn: str, opening: str, say: list, at: float | None = None) -> None:
        """An opening with drafts was presented to him (the round's landed): which spoken sentences are
        each draft's, to read later whether he heard it to the end (the spoken log)."""
        ds = drafts(opening)
        if not sid or not turn or not ds:
            return
        rows = [r for r in self.presented_.get(sid) or [] if isinstance(r, dict)]
        rows.append({"t": float(at if at is not None else self.clock()), "turn": str(turn)[:120],
                     "drafts": [{"words": " ".join(words(d)), "idx": draft_sentences(say, d)} for d in ds]})
        self.presented_[sid] = rows[-KEEP_PRESENTED:]
        self._save()

    def draft_heard(self, sid: str, draft: str) -> str:
        """Why this exact draft need not be spoken again, or "": within DRAFT_HEARD_S he said those words
        himself to this agent, or an opening of this agent with the same draft was played to him to its
        end (every one of its draft sentences finished in the spoken log). Changed at all: ""."""
        now, dw = self.clock(), " ".join(words(draft))
        if not dw:
            return ""
        for r in reversed(self.his_words.get(str(sid or "")) or []):
            if isinstance(r, dict) and now - float(r.get("t") or 0) <= DRAFT_HEARD_S and f" {dw} " in _joined(r.get("text")):
                return f"his own words {when_text(r['t'], now)}"
        for p in reversed(self.presented_.get(str(sid or "")) or []):
            if not isinstance(p, dict) or now - float(p.get("t") or 0) > DRAFT_HEARD_S:
                continue
            for d in p.get("drafts") or []:
                if d.get("words") == dw and d.get("idx") and set(d["idx"]) <= self.spoken(p.get("turn") or "", now):
                    return f"heard to the end {when_text(p['t'], now)}"
        return ""

    # -- the checks
    def recent_replies(self, sid: str) -> list:
        """Its replies since his last message, else its last reply."""
        rows = [r for r in self.replies.get(str(sid or "")) or [] if isinstance(r, dict)]
        his = self.his_at(sid)
        since = [r for r in rows if float(r.get("t") or 0) > his]
        return since or rows[-1:]

    def check(self, agent: str, sid: str, opening: str, user: str = "he") -> dict | None:
        """The first gate that refuses this opening: {code, detail, ...}, or None. Gate 2 first, then 3."""
        now = self.clock()
        best = None
        q = question_part(opening) or opening  # a draft may rightly come again: the question is compared
        for r in self.answered_.get(_akey(agent)) or []:
            s = similarity(q, question_part(r.get("opening")) or r.get("opening"))
            if s >= SAME_AGENT and (best is None or s > best[0] or (s == best[0] and r["t"] > best[1]["t"])):
                best = (s, r)
        if best:
            s, r = best
            ans = _clip(r.get("answer"), QUOTE)
            when = when_text(r["t"], now)
            said = f'{user} answered it {when}: "{ans}"' if ans else f"{user} answered it {when}"
            return {"code": "repeat_answered", "similar": round(s, 2), "answered_at": r["t"], "answer": ans,
                    "earlier": _clip(r.get("opening"), 300), "loop": r.get("loop") or "",
                    "detail": (f"Not kept: you asked this before and {said}. Use that answer instead of asking "
                               "again. If it truly did not cover your question, ask only what is still open, in "
                               "different words, and say what changed since.")}
        hit = self._last_opening(agent, q, now, user)
        if hit:
            return hit
        for r in self.recent_replies(sid):
            s = max(similarity(q, r.get("text")), inside(q, r.get("text")))
            if s >= OWN_REPLY:
                return {"code": "repeat_reply", "similar": round(s, 2), "reply_at": r["t"],
                        "reply": _clip(r.get("text"), 300),
                        "detail": (f"Not kept: this repeats what your reply {when_text(r['t'], now)} already said, "
                                   "so it would be heard twice. Give only the part he has "
                                   "not heard yet, in new words (or nothing=true if nothing else needs him).")}
        return None

    def _last_opening(self, agent: str, q: str, now: float, user: str = "he") -> dict | None:
        """Gate 5 (Dec 16): the agent's last answered opening, within LAST_S, said again: mostly the same
        (LAST_OPENING), or its question asked again in full (more than REASK_WORDS words)."""
        rows = [r for r in self.answered_.get(_akey(agent)) or [] if isinstance(r, dict)]
        if not rows:
            return None
        last = max(rows, key=lambda r: float(r.get("t") or 0))
        if now - float(last.get("t") or 0) > LAST_S:
            return None
        old = question_part(last.get("opening")) or str(last.get("opening") or "")
        whole = similarity(q, old)
        oq, nq = question_sentences(old), question_sentences(q)
        reask = max(similarity(nq, oq), inside(oq, nq)) if oq and nq else 0.0
        if whole < LAST_OPENING and not (reask >= LAST_QUESTION and len(words(nq)) > REASK_WORDS):
            return None
        ans = _clip(last.get("answer"), QUOTE)
        when = when_text(float(last["t"]), now)
        said = f'{user} answered it {when}: "{ans}"' if ans else f"{user} answered it {when}"
        return {"code": "repeat_last", "similar": round(max(whole, reask), 2), "answered_at": last["t"], "answer": ans,
                "earlier": _clip(last.get("opening"), 300), "loop": last.get("loop") or "",
                "detail": (f"Not kept: this says your last opening again, and {said}. Give it as one short piece: "
                           f"your answer to what {user} said, in a sentence or two, then only what is still open "
                           f"in a few words (at most {REASK_WORDS}, for example \"Still open: now, or wait?\"). "
                           "Do not restate the earlier opening.")}

    def cross(self, agent: str, opening: str, user: str = "he") -> dict | None:
        """Another agent's opening he answered in the last CROSS_S that is nearly the same question."""
        now, me, best = self.clock(), _akey(agent), None
        q = question_part(opening) or opening
        for k, rows in self.answered_.items():
            if k == me:
                continue
            for r in rows or []:
                if not isinstance(r, dict) or now - float(r.get("t") or 0) > CROSS_S:
                    continue
                s = similarity(q, question_part(r.get("opening")) or r.get("opening"))
                if s >= CROSS_AGENT and (best is None or s > best[0]):
                    best = (s, r)
        if not best:
            return None
        s, r = best
        ans = _clip(r.get("answer"), QUOTE)
        said = f': "{ans}"' if ans else ""
        return {"agent": r.get("agent") or "", "similar": round(s, 2), "answered_at": r["t"], "answer": ans,
                "detail": (f"Kept, but {r.get('agent') or 'another agent'} asked nearly the same question and "
                           f"{user} answered it {when_text(r['t'], now)}{said}. If that settles yours, settle your "
                           "loop and give a different opening (or nothing=true), so it is not asked twice.")}


def with_new_because(opening: str, because: str) -> tuple[str, bool]:
    """The opening he hears when new_because let it through: the sentence in front when it is short and
    not already in the opening (he must hear why he is asked again; first, since it is what changed).
    (text, added)."""
    nb = _clip(because, 400)
    if not nb or len(nb) > NEW_BECAUSE_SAY or inside(nb, opening) >= 0.8:
        return opening, False
    if nb[-1] not in ".!?":
        nb += "."
    return f"{nb} {opening}", True


def read_log(day: str = "", log_path: Path | None = None) -> list:
    """The gate log's rows of one day (YYYY-MM-DD, his local date; today by default)."""
    day = day or datetime.date.today().isoformat()
    try:
        lines = Path(log_path or LOG_PATH).read_text().splitlines()
    except OSError:
        return []
    out = []
    for line in lines:
        try:
            r = json.loads(line)
        except ValueError:
            continue
        if isinstance(r, dict) and datetime.date.fromtimestamp(float(r.get("ts") or 0)).isoformat() == day:
            out.append(r)
    return out


def report(rows: list) -> str:
    """One line per row: time, gate, agent, why."""
    lines = []
    for r in rows:
        what = r.get("event") or ""
        extra = r.get("why") or r.get("code") or ""
        sim = f" sim {r['similar']}" if r.get("similar") is not None else ""
        lines.append(f"{clock_time(r.get('ts') or 0)}  {what:<22} {str(r.get('agent') or '')[:24]:<24} "
                     f"{extra}{sim}  {_clip(r.get('opening'), 90)}")
    return "\n".join(lines) or "No gate rows."


if __name__ == "__main__":  # python3 voice/bridge/app/roundgates.py [YYYY-MM-DD]
    print(report(read_log(sys.argv[1] if len(sys.argv) > 1 else "")))
