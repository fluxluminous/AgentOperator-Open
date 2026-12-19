"""Quiet background replies (2026-11-25).

Every fleet message woke the operator, and whatever it wrote was spoken at once, often while he
was still answering its previous question.

The rule, decided here for every assistant turn and stamped on its events (`quiet: true`):
  - Who started the turn (transcript.prompt_origin): "him" (typed or dictated in the app, typed at
    the terminal, his channels), "agent" (fleet or another session typed it: fleet.py's own rule,
    a prompt beginning "[fleet" or "[operator", except his "[fleet · from voice]" and
    "[fleet · from dashboard]") or "routine" (scheduled fires, task and system notifications).
    Unknown (no prompt seen) counts as his, so nothing he asked for is ever silenced.
  - A marker alone on the first line of the reply (web/background.js MARKS, read from there):
    "[quiet]" makes it quiet in any turn; "[attention]" (alias "[for <his name>]") makes it a
    normal reply even in a turn he did not start. Stripped from what is shown and spoken.
    Reply kinds (2026-12-05, web/replykind.js): "[needs you]" (alias "[needs]") and "[news]" say
    the reply is for him like [attention], and declare its kind; "[ack]" declares an
    acknowledgement and changes nothing here (the origin decides, as unmarked). The declared kind
    goes out on the turn's events and history items as "declared" ("needs" | "news" | "ack").
  - Else the session's setting backgroundReplies (settings.py, per session): "quiet" or "normal";
    unset means quiet for every session (2026-11-26, the owner)
    until then only the operator was quiet by default).
  - The answer he is waiting for (he asks A, A asks B, B answers A) arrives in a turn the fleet
    started; the fleet marks the first such answer minutes after his turn (fleet.py _answer_hop,
    transcript.answer_hop) and its turn's origin is "answer": spoken like his, except in the
    operator, whose fleet turns stay quiet unless [attention] (as before).
  - A voice follow-up (a background job he asked for by voice reporting back) counts as his, once
    per message of his (relay.Follower, 2026-11-26): later reports in that window are background.
  - (2026-11-30, the owner)
    Two lifts, both failing toward him seeing it:
      * A background task or sub-agent reporting back, when it was started in a turn he started
        (or, in turn, in one of those reports: transcript.TaskChain), is origin "result": a reply
        to him, unless the agent marks it [quiet].
      * A reply that asks him something or says it needs him (needs_him: a question mark, or a
        few plain phrases such as "waiting on you", "your yes", "ready to install") is never
        quiet, whatever started its turn and whatever its marker. Not for text after a live
        handoff tool (hand_ready's prepared opening is [quiet] by design and said by the bridge).
    A lifted reply is a normal reply on the page: shown, and spoken by the page's usual rules
    (held while he talks or types; a turn he did not start waits until it proves real).
A quiet turn's sentences go out as "quiet_sentence" events, never "sentence": the page, the
shell's BgVoice (its own stream) and the locked phone's Push to Talk reply only ever speak
"sentence" events, so a quiet reply is never spoken on any of those paths, with no app update.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from . import site

_MARKS_JS = Path(__file__).resolve().parents[2] / "web" / "background.js"
_DEFAULT_MARKS = {"quiet": ["[quiet]"], "attention": ["[attention]", "[for {name}]"],
                  "needs": ["[needs you]", "[needs]"], "news": ["[news]"], "ack": ["[ack]"]}
FOR_HIM = ("attention", "needs", "news")  # shown and spoken even in a turn he did not start
KINDS = ("needs", "news", "ack")  # a reply kind the agent declared (web/replykind.js)
SETTING = "backgroundReplies"
NOT_HIS = ("agent", "routine", "relay")  # "relay": The Mailman's errand for agents (transcript.relay_turn)


def load_marks(path: Path = _MARKS_JS) -> dict:
    """The one marker table (web/background.js, between the marks lines), else the built-in copy."""
    try:
        m = re.search(r"// marks:begin\nexport const MARKS = (.*?);\n// marks:end", path.read_text(), re.S)
        d = json.loads(m.group(1)) if m else None
    except (OSError, ValueError):
        d = None
    if isinstance(d, dict) and all(isinstance(v, list) for v in d.values()):
        return d
    return dict(_DEFAULT_MARKS)


MARKS = load_marks()


def _fold(s: str) -> str:
    return " ".join(str(s).strip().lower().split())


def _who(name: str | None) -> str:
    """The name given, else this install's owner (site.json owner_name), else "the owner"."""
    return str(name or "").strip() or site.owner_name()


def marks_for(name: str | None = None) -> dict[str, list[str]]:
    n = _fold(_who(name))
    return {k: [_fold(m.replace("{name}", n)) for m in v] for k, v in MARKS.items()}


def parse_marker(text: str, name: str | None = None) -> tuple[str | None, str]:
    """(mark, text): "quiet" / "attention" / "needs" / "news" / "ack" when the first line of `text` is a marker alone on its
    line (case does not matter), and the text without that line; else (None, text) unchanged.
    The same rule as web/background.js parseMarker."""
    s = str(text or "")
    body = re.sub(r"^\s*\n", "", s, count=1).lstrip(" \t")
    first, sep, rest = body.partition("\n")
    f = _fold(first)
    for mark, words in marks_for(name).items():
        if f in words:
            return mark, re.sub(r"^\s*\n", "", rest, count=1) if sep else ""
    return None, s


# THE ROUND'S PREPARE ACKNOWLEDGEMENT (2026-12-09, the live Lightning round, fleet liveround.py). An
# agent asked to prepare its opening ends that turn with "[quiet]" and "Opening ready." (or "Nothing
# for him.", "Opening not kept."). It is never a reply to him: quiet whatever started the turn, in
# every view. Dec 9, 7:48 PM: SproutBot wrote "[quiet] Opening ready." on one line (the fleet's own
# instruction then); the marker rule (alone on its line) missed it, the relay had not seen the turn's
# prompt (origin unknown counts as his), and the line was spoken to him at the live stop.
_PREPARE_ACK = re.compile(r"^\s*(?:\[quiet\]\s*)?(opening ready|nothing for him|opening not kept)\s*[.!]?\s*$", re.I)


def prepare_ack(text: str | None) -> str | None:
    """The shown words ("Opening ready.") when `text` is the round's prepare acknowledgement, with its
    [quiet] marker on its own line, on the same line, or none; else None."""
    m = _PREPARE_ACK.match(str(text or ""))
    return f"{m.group(1)[0].upper()}{m.group(1)[1:].lower()}." if m else None


# NEEDS HIM (2026-11-30, the owner)
# Three days of six busy sessions: 182 of 633 folded replies were his
# (113 results of work he asked for, 59 questions or decisions, 10 warnings), 145 of them with no
# [quiet] at all. A reply that asks him something or says it needs him is never folded, whatever
# started its turn and whatever marker it carries. No model call: a question mark outside code,
# links and quotes, or one of a few plain phrases. Fails toward showing.
_CODE = re.compile(r"```.*?```|`[^`\n]*`", re.S)
_LINK = re.compile(r"\w+://\S+|\[[^\]\n]*\]\([^)\n]*\)")
_QUOTED = re.compile(r"\"[^\"\n]*\"|“[^”\n]*”|^\s*>.*$", re.M)
_QUESTION = re.compile(r"\w[\w)\]'’\"]*\?+(?=[\s)*_\"'’”]|$)")
_SENTENCES = re.compile(r"(?<=[.?!])\s+|\n+")
# "nothing needs you", "got your yes": the phrase is there, the need is not.
_NEGATED = re.compile(r"\b(?:nothing|no|not|never|nobody|doesn't|don't|won't|got|had|with|after|per|thanks for)"
                      r"\W+(?:\w+\W+)?$", re.I)
NEEDS_YOU = re.compile(r"\b(?:" + "|".join((
    r"waiting (?:on|for) (?:you|your)\b",
    r"waits (?:on|for) (?:you|your)\b",
    r"needs? (?:you|your)\b",
    r"(?:choices?|decisions?|questions?) for you\b",
    r"your (?:yes|ok|okay|go-ahead|go ahead|approval|call|decision|choice|tap|send|login|sign-in)\b",
    r"approval card",
    r"ready (?:to install|for you|for your)\b",
    r"install (?:phone )?build",
    r"please (?:install|approve|confirm|tap|sign in|log in|check|decide|reply|send|scan|open|answer|choose|pick|test|try)\b",
    r"for you to (?:confirm|approve|decide|review|send|tap|install|check|answer|pick|choose|sign)\b",
    r"when you tap\b",
    r"scan it\b",
    r"only you can\b",
    r"you haven't (?:confirmed|replied|answered|approved|decided|sent|paid|tapped)\b",
    r"you(?:'ll| will)? (?:need|have) to\b",
    r"let me know\b",
    r"up to you\b",
)) + r")", re.I)


def _about_him(sentence: str, name: str) -> bool:
    """The sentence names him in the third person ("a question for the owner", "The owner's tap"): a note
    about him, not to him (the operator's relay notes). "The owner, ..." and "Hi the owner" speak to him."""
    if _FOR_HIM.search(sentence):
        return True
    for m in re.finditer(r"\b" + re.escape(name) + r"\b", sentence, re.I):
        if not re.fullmatch(r"\W*(?:(?:hi|hey|hello|ok|okay|thanks)\W*)?", sentence[:m.start()], re.I):
            return True
    return False


_FOR_HIM = re.compile(r"\b(?:for|to|ask|tell|asks|tells|asking|telling|waiting for|waiting on) him\b", re.I)


def needs_him(text: str, name: str | None = None) -> str | None:
    """"question" or "needs you" when a reply asks him something or says it waits on him; else None.
    Code, links and quoted text are left out (a quoted "Are you sure?" is not a question to him), so
    is a sentence about him in the third person, and a negated phrase ("nothing needs you")."""
    t = _QUOTED.sub(" ", _LINK.sub(" ", _CODE.sub(" ", str(text or ""))))
    n = _who(name)
    found = None
    for s in _SENTENCES.split(t):
        if not s.strip() or _about_him(s, n):
            continue
        if _QUESTION.search(s):
            return "question"
        m = NEEDS_YOU.search(s)
        if m and not _NEGATED.search(s[:m.start()]):
            found = "needs you"
    return found


# A LONG [ack] IS NEWS (trial, the owner, Dec 10, 2026, about 5:10 PM)
# That
# afternoon 2DBot marked a 4-sentence plan and a 7-sentence answer to his remark [ack]; the round
# had moved him on, so both were closed silently (Dec 6 ruling: an [ack] is never spoken in Lightning
# round and never pulls him over). Now a reply marked [ack] whose words after the marker run past
# LONG_ACK_SENTENCES sentences, or that ends by asking him something, is [news] for every purpose:
# the declared kind the bridge sends on is "news" (so the page, the receipts, the locked phone's reply
# and the round all see news), a turn he did not start is lifted as [news] lifts it, and "marked":
# "ack" with "kind_why" ("long-ack" | "ack-question") stays on it so the trial can be measured.
# Sentences are counted as he hears them (chunker.SentenceChunker, the speech splitter), with code
# blocks left out and each list item one sentence. Global setting longAckIsNews (settings.py), on.
LONG_ACK_SENTENCES = 2
LONG_ACK_SETTING = "longAckIsNews"
_FENCE = re.compile(r"^[ \t]*```.*?^[ \t]*```[^\n]*$", re.S | re.M)
_BULLET = re.compile(r"^\s*(?:[-*+•]|\d+[.)])\s+\S")


def spoken_sentences(text: str | None) -> int:
    """How many sentences he hears in `text` (a reply without its marker line): the speech splitter's
    count, code blocks left out, each list item one sentence."""
    from .chunker import SentenceChunker
    from .copyblock import is_copy_fence
    # A code block is not read (one stand-in line); a block tagged `copy` is read, so it counts.
    t = _FENCE.sub(lambda m: m.group(0) if is_copy_fence(m.group(0).split("\n", 1)[0]) else "\n", str(text or ""))
    items, lines = 0, []
    for line in t.splitlines():
        if _BULLET.match(line):
            items, line = items + 1, ""
        lines.append(line)
    c = SentenceChunker()
    sents = c.feed("\n".join(lines) + "\n") + c.flush()
    return items + sum(1 for s in sents if re.search(r"\w", str(s)))


def asks_at_end(text: str | None, name: str | None = None) -> bool:
    """Does the reply end by asking him something: a question mark (outside code, links and quotes)
    in one of its last two sentences, not about him in the third person (web/replykind.js asksHim)."""
    t = _QUOTED.sub(" ", _LINK.sub(" ", _CODE.sub(" ", str(text or ""))))
    n = _who(name)
    parts = [s.strip() for s in _SENTENCES.split(t) if s and re.search(r"\w", s)]
    return any(_QUESTION.search(s) and not _about_him(s, n) for s in parts[-2:])


def long_ack(text: str | None, name: str | None = None) -> dict | None:
    """For a reply marked [ack] (its words without the marker): {"why": "long-ack" | "ack-question",
    "sentences": n, "words": n} when the trial makes it news, else None."""
    n = spoken_sentences(text)
    words = len([w for w in str(text or "").split() if re.search(r"\w", w)])
    if n > LONG_ACK_SENTENCES:
        return {"why": "long-ack", "sentences": n, "words": words}
    if asks_at_end(text, name):
        return {"why": "ack-question", "sentences": n, "words": words}
    return None


def long_ack_on(config_dir: Path | None) -> bool:
    """The trial's switch (settings.py longAckIsNews, global, on by default)."""
    if config_dir is None:
        return True
    try:
        from .settings import SettingsStore
        return SettingsStore(Path(config_dir) / "settings.json").value(LONG_ACK_SETTING) is not False
    except Exception:  # noqa: BLE001  a broken settings file keeps the default
        return True


def first_sentence(text: str | None, limit: int = 160) -> str:
    s = next((p.strip() for p in _SENTENCES.split(_FENCE.sub(" ", str(text or ""))) if p and re.search(r"\w", p)), "")
    return s if len(s) <= limit else s[: limit - 3] + "..."


_OPERATOR_CWD = re.compile(r"/\.agentoperator/operator/?$")


def is_operator(cwd: str | None, name: str | None = None) -> bool:
    """The operator session: by its folder (~/.agentoperator/operator) or its name, as the page's
    wake.js isOperator."""
    if _OPERATOR_CWD.search(str(cwd or "")):
        return True
    return _fold(name or "") in ("operator", "agent operator")


def user_name(config_dir: Path | None) -> str:
    try:
        from .settings import SettingsStore
        return str(SettingsStore(Path(config_dir) / "settings.json").value("userName") or site.owner_name())
    except Exception:  # noqa: BLE001
        return site.owner_name()


def holds_live_handoff(config_dir: Path, sid: str) -> bool:
    """sid is the session he was put through to by the live handoff now (config/live_handoff.json)."""
    try:
        d = json.loads((Path(config_dir) / "live_handoff.json").read_text())
        return bool(sid) and ((d.get("active") or {}).get("to") or {}).get("session_id") == sid
    except (OSError, ValueError, AttributeError):
        return False


def policy_quiet(config_dir: Path | None, sid: str, cwd: str | None = None, name: str | None = None) -> bool:
    """Are this session's replies to turns he did not start quiet? Unset: yes, every session.
    Never while it holds a live handoff (livehandoff.py): he was put through to it, and its
    first reply (to the fleet's brief) is its introduction."""
    v = None
    if config_dir is not None and holds_live_handoff(config_dir, sid):
        return False
    if config_dir is not None:
        try:
            from .settings import SettingsStore
            v = SettingsStore(Path(config_dir) / "settings.json").value(SETTING, f"session:{sid}")
        except Exception:  # noqa: BLE001  a broken settings file falls back to the default
            v = None
    if v in ("quiet", "normal"):
        return v == "quiet"
    return True


def decide(origin: str | None, mark: str | None, policy: bool, followup: bool = False,
           operator: bool = False, needs: str | None = None) -> bool:
    """Quiet? Never when the reply asks him something or needs him (`needs`, from needs_him); else
    a [quiet] marker always; an [attention] marker never; else a turn he did not start (origin
    agent or routine, not a follow-up the caller still lifts) in a session whose policy is quiet;
    an answer hop ("answer") only in the operator; a report on work he started ("result") never."""
    if origin == "relay":  # The Mailman's errand for other agents: they present it (item 17)
        return True
    if needs:
        return False
    if mark == "quiet":
        return True
    if mark in FOR_HIM:
        return False
    if origin == "answer":
        return bool(policy) and operator
    return bool(policy) and origin in NOT_HIS and not followup


class TurnMode:
    """One turn's quiet state as its text blocks arrive (relay.Follower). The first text block
    decides; a later block's marker is stripped too, and [attention] there, or a block that asks
    him something or needs him, lifts a quiet turn (fail toward speaking), never the other way.
    handed: a live handoff tool came first (hand_ready's prepared opening): no content lift.
    The declared kind (2026-12-06, the speak-first headline rule): an unmarked headline comes
    first and the final reply carries the marker, so a kind marker on a later block declares the
    turn's kind when none is declared yet (the first kind marker wins; a [quiet] first block
    keeps its meaning: only [needs you] / [news] lift it, as [attention]). Sentences sent before
    it (the headline's) go out without "declared"; turn_end carries it."""

    def __init__(self, origin: str | None, policy: bool, name: str | None = None, followup: bool = False,
                 operator: bool = False, handed: bool = False, long_ack: bool = True):
        self.origin, self.policy, self.name, self.followup = origin, policy, name, followup
        self.operator, self.handed = operator, handed
        self.mark: str | None = None
        self.needs: str | None = None  # why it was lifted: "question" | "needs you"
        self.quiet: bool | None = None  # None until the first block
        self.kind: str | None = None  # the declared reply kind: the first kind marker of the turn
        self.long_ack = long_ack  # the trial (longAckIsNews): a long [ack] is news
        self.upgrade: dict | None = None  # long_ack()'s verdict once a marked [ack] became news
        self._ack_texts: list[str] = []  # the [ack] reply's words so far (from its marker on)

    def _ack_upgrade(self, mark: str | None, text: str) -> str | None:
        """A long [ack] (long_ack): the mark this block is treated with ("news"), else `mark`. Counted
        over the words from the [ack] marker on, so a reply split over blocks counts whole."""
        if not self.long_ack or self.upgrade is not None or self.mark == "quiet" or self.handed:
            return mark
        if not (self.kind == "ack" or (self.kind is None and mark == "ack")):
            return mark
        self._ack_texts.append(text)
        up = long_ack("\n".join(self._ack_texts), self.name)
        if up is None:
            return mark
        self.upgrade = up
        if self.kind == "ack":
            self.kind = "news"
        if self.mark == "ack":
            self.mark = "news"
        return "news"

    def block(self, text: str) -> str:
        """Feed one text block; returns it without its marker line."""
        ack = prepare_ack(text)
        if ack is not None:
            # The round's prepare acknowledgement: quiet as the turn's first block; after words of a
            # turn that is not quiet (his answer, then round_ready) it is dropped, never shown or
            # spoken, and never makes his reply quiet.
            if self.quiet is None:
                self.mark, self.quiet = "quiet", True
            return ack if self.quiet else ""
        if self.quiet is None and harness_cannot_work(text):
            # The harness's own usage-limit or sign-in line (outofusage.py, Dec 12): never a reply that
            # needs him, never spoken; the page tells him once per Mac instead.
            self.mark, self.quiet = "quiet", True
            return text
        mark, text = parse_marker(text, self.name)
        if self.origin == "relay":  # quiet whatever it says: never lifted, no kind, no attention
            if self.quiet is None:
                self.mark, self.quiet = "quiet", True
            return text
        mark = self._ack_upgrade(mark, text)
        needs = None if self.handed else needs_him(text, self.name)
        if self.quiet is None:
            self.mark = mark
            self.quiet = decide(self.origin, mark, self.policy, self.followup, self.operator)
        elif mark in FOR_HIM and self.quiet:
            self.mark, self.quiet = mark, False
        if mark in KINDS and self.kind is None and self.mark != "quiet":
            self.kind = mark  # declared only: a later [ack] never makes a turn quiet or lifts it
        if needs and self.quiet:
            self.needs, self.quiet = needs, False
        return text

    def fields(self) -> dict:
        out = {}
        if self.quiet:
            out["quiet"] = True
        if self.mark in FOR_HIM:
            out["attention"] = True
        if self.kind:
            out["declared"] = self.kind  # the kind the agent declared (web/replykind.js)
        if self.upgrade:
            out["marked"], out["kind_why"] = "ack", self.upgrade["why"]  # a long [ack], sent on as news
        if self.needs and not self.quiet:
            out["needs"] = self.needs  # lifted by its words (needs_him): for the logs
        return out


def history_marks(items: list[dict], name: str | None = None) -> None:
    """read_transcript items, oldest first, in place: markers stripped from replies, and each reply
    tagged with its turn's mark ("mark": "quiet" | "attention" | a kind) and declared kind ("kind":
    the turn's first kind marker, on any of its replies unless a [quiet] first reply kept it quiet:
    the same rule as TurnMode), turn by turn (a turn: the replies after one of his prompts or a
    prompt that started a turn)."""
    turn: list[dict] = []
    mark: str | None = None
    kind: str | None = None
    ack_texts: list[str] = []  # the turn's [ack] reply words, from its marker on (long_ack)
    up: dict | None = None
    for it in items:
        if it.get("role") != "assistant":
            turn, mark, kind, ack_texts, up = [], None, None, [], None
            continue
        if it.pop("first", False):  # a prompt not shown (a task report, a fleet wake) began a turn here
            turn, mark, kind, ack_texts, up = [], None, None, [], None
        m, it["text"] = parse_marker(it.get("text") or "", name)
        if not turn:
            mark = m
        elif m in FOR_HIM and mark not in FOR_HIM:
            mark = m
        if m in KINDS and kind is None and mark != "quiet":
            kind = m
        if kind == "ack" and up is None:  # a long [ack]: tagged here, made news by apply_history (its setting)
            ack_texts.append(it["text"])
            up = long_ack("\n".join(ack_texts), name)
        turn.append(it)
        for t in turn:
            for key, v in (("mark", mark), ("kind", kind), ("long_ack", up and up["why"])):
                if v:
                    t[key] = v
                else:
                    t.pop(key, None)


def harness_cannot_work(text: str | None) -> bool:
    """The harness's own usage-limit or sign-in line as a whole reply (outofusage.classify)."""
    from .outofusage import classify
    return classify(text) is not None


_HOUSEKEEPING = re.compile(r"handed (?:over|back)")


def is_housekeeping(text: str) -> bool:
    """The word a live handoff tool tells the agent to write if the harness still asks for output
    after hand_to / hand_back ("Handed over.", "Handed back."): never a reply to show or speak.
    Nov 30: "Handed back." was CoinBot's newest visible bubble, with a play button."""
    t = re.sub(r"[^a-z ]+", " ", str(text or "").lower())
    return _HOUSEKEEPING.fullmatch(" ".join(t.split())) is not None


def apply_history(items: list[dict], policy: bool, operator: bool = False,
                  name: str | None = None, long_ack: bool = True) -> list[dict]:
    """The history for the page: each reply's "quiet" from its origin, mark, words and the policy
    (decide, needs_him: the same rule as TurnMode). A handoff's housekeeping word is always quiet
    (folded); a spoken handoff opening never is; text after a live handoff tool ("handed", from
    read_transcript) is never lifted by its words."""
    said = {_fold(it.get("text") or "") for it in items if it.get("handoff_opening")}
    for it in items:
        handed = it.pop("handed", False) or _fold(it.get("text") or "") in said  # an opening's [quiet] twin
        upgraded = it.pop("long_ack", None)
        if it.get("role") != "assistant" or it.get("handoff_opening"):
            continue
        mark = it.pop("mark", None)
        kind = it.pop("kind", None) or (mark if mark in KINDS else None)
        if upgraded and long_ack and kind == "ack" and not handed:  # a long [ack] is news (the trial)
            kind, mark = "news", ("news" if mark in (None, "ack") else mark)
            it["marked"], it["kind_why"] = "ack", upgraded
        if is_housekeeping(it.get("text") or ""):
            it["quiet"] = True
            continue
        if harness_cannot_work(it.get("text")):  # the usage-limit or sign-in line (outofusage.py)
            it["quiet"] = True
            continue
        ack = prepare_ack(it.get("text"))
        if ack is not None:  # the round's prepare acknowledgement: folded, never a reply to him
            it["text"], it["quiet"] = ack, True
            continue
        needs = None if handed else needs_him(it.get("text") or "", name)
        if decide(it.get("origin"), mark, policy, operator=operator, needs=needs):
            it["quiet"] = True
        if mark in FOR_HIM:
            it["attention"] = True
        if kind in KINDS:
            it["declared"] = kind
    return items
