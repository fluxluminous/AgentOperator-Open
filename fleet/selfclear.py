"""selfclear: a session asks the fleet to clear its own context, with the owner's permission.

He typed /clear by
hand into each agent's pane; a session cannot type /clear into itself, so the fleet does it.

Flow (fleet.py glue, this file holds the pure decisions):
  1. request_clear (MCP or `fleet.py self-clear request`): the caller is the fleet-verified
     session itself, never a named one. Refused unless it is a persona in a pane the fleet
     verified as its own, with a current HANDOFF.md (Status PENDING, written in the last 15
     minutes, not one a fresh session already took). One pending request per agent.
  2. Permission: a standing allowance the owner granted for that agent (off by default; only
     the operator in a turn he started, or the owner at a terminal, can grant or revoke), else
     a one-use voice pre-approval the operator recorded for it (60 minutes), else one
     approval card in the app for this single request (30 minutes; no answer is no). The
     operator gets a quiet note per card and may answer it for the owner by voice
     (self_clear_answer, 2026-11-30). A context under 120K tokens is refused outright.
  3. Execution on the persona's own Mac, after the turn ended: no background JOB this
     conversation started still running (a shell left behind by an earlier conversation of
     the same process does not count; Claude's record then says "shell"), nothing unread in
     its fleet inbox, an empty input box, the handoff still
     PENDING. Then the native /clear is typed into that pane through the one pane typist.
     Background work is split by bgwork.classify (2026-12-07, the owner)
     to "a clear waits for jobs that will finish, goes ahead past servers, and the
     handoff note lists what is still running"): a server does not hold the clear and is left
     running untouched; a job does, for at most the job wait (bgwork.JOB_WAIT_S, setting
     "clear": {"job_wait_minutes"}). Not idle within 20 minutes (or the job wait, once a job
     held it): cancelled, the agent and the operator are told; when a job held it, his
     approval carries over to the agent's next request_clear for 2 hours (no second card,
     Dec 19, 2026). The clear start message
     (clearstart.py) then starts the fresh session on its handoff and lists what still runs.

Pure: no I/O here.
"""

from __future__ import annotations

import re

HANDOFF_MAX_AGE_S = 15 * 60      # the handoff must be this fresh when the request is made
APPROVAL_TIMEOUT_S = 30 * 60     # the approval card waits this long; no answer is no
IDLE_WAIT_S = 20 * 60            # once permitted, the session must go idle within this
CONFIRM_S = 20.0                 # after typing, the new session id must show up within this
SMALL_CONTEXT_TOKENS = 120_000   # a context under this is not worth clearing: refused (2026-11-30)
PREAPPROVE_S = 60 * 60           # a voice pre-approval covers the agent's next request this long
REASON_MAX = 200
NEXT_MAX = 200

def _owner(default: str = "the owner") -> str:
    """The owner's name from settings (ownername.py), else `default`."""
    try:
        import ownername
        return ownername.called(default)
    except ImportError:  # pragma: no cover
        return default


TOOL_NOTE = ("Call request_clear as the LAST act of your turn, then stop: the fleet clears "
             "you only after the turn has ended. First write HANDOFF.md (Status: PENDING, "
             "Start: NOW or WAIT_FOR_OWNER, Written, Next action ...): the fresh session reads "
             "it and the fleet kicks it.")


def clean(text, n: int) -> str:
    s = " ".join(str(text or "").split())
    return s if len(s) <= n else s[:n - 3].rstrip() + "..."


def next_action(text: str) -> str:
    """The first non-empty line under '## Next action' in a handoff, or ''."""
    lines = str(text or "").splitlines()
    for i, ln in enumerate(lines):
        if re.match(r"^\s*#{1,6}\s*next action\b", ln, re.I):
            for nxt in lines[i + 1:]:
                if re.match(r"^\s*#{1,6}\s", nxt):
                    return ""
                s = nxt.strip().lstrip("-*> ").strip()
                if s:
                    return clean(s, NEXT_MAX)
            return ""
    return ""


def request_refusal(f: dict, now: float) -> str:
    """Why a request is refused ('' = accepted). f, the facts the fleet gathered:
      trust        the caller's sender trust ("verified" only when the fleet established it)
      persona      the caller's persona entry, or None
      pane         the pane verified as the caller's own ('' when none), pane_why its reason
      handoff      handoff.parse() of its HANDOFF.md, or None (no file or unreadable)
      mtime        the file's mtime
      digest       handoff.digest() of its text; kicked_hash: what the kick already used
      pending      this agent's request already open, or None
      tokens       its measured context size in tokens (None when it could not be measured)
      tasks        names of session-only scheduled tasks it holds (a clear could stop them)"""
    if f.get("trust") != "verified" or not f.get("sid"):
        return ("the fleet could not establish which session is calling; only a session "
                "running in Claude Code on this Mac can ask to clear itself")
    p = f.get("persona")
    if not p:
        return "only a fleet persona can ask to clear itself (this session is not one)"
    if (p.get("harness") or "claude") != "claude":  # an old record from the removed Codex lane
        return f"this persona is recorded as {str(p.get('harness'))[:20]}, which has no /clear the fleet can type"
    if not f.get("pane"):
        return ("its terminal is not a tmux pane the fleet verified as its own"
                + (f" ({f['pane_why']})" if f.get("pane_why") else ""))
    h = f.get("handoff")
    if h is None:
        return ("there is no HANDOFF.md in its folder; write one first (Status: PENDING, "
                "Start, Written, Next action ...)")
    if h.get("status") != "PENDING":
        return (f"HANDOFF.md says Status: {h.get('status') or 'unreadable'}; write a current "
                "handoff with Status: PENDING first")
    age = now - float(f.get("mtime") or 0)
    if age > HANDOFF_MAX_AGE_S:
        return (f"HANDOFF.md was last written {int(age // 60)} minutes ago (at most "
                f"{HANDOFF_MAX_AGE_S // 60}); write a current handoff first")
    if f.get("kicked_hash") and f.get("kicked_hash") == f.get("digest"):
        return ("a fresh session already took this exact handoff, so the fleet would not "
                "start the next one on it; rewrite HANDOFF.md first")
    if f.get("pending"):
        return f"a clear is already pending for it ({f['pending'].get('state')})"
    tokens = f.get("tokens")
    if tokens is not None and int(tokens) < SMALL_CONTEXT_TOKENS:
        return (f"its context is about {k_tokens(tokens)}, under {k_tokens(SMALL_CONTEXT_TOKENS)}: "
                "too small to be worth a clear; carry on")
    if f.get("tasks"):
        return ("it holds scheduled tasks (" + "; ".join(f["tasks"]) + ") that a clear could "
                f"stop; delete them first or ask {_owner()} to clear it himself")
    return ""


def idle_why(f: dict) -> str:
    """Why the session may not be cleared right now ('' = idle, type /clear). f:
      same_session  the request's session is still the live one in that persona
      ended         a Stop came after the request and no new turn started since
      record        Claude Code's own status for the process (idle / busy / shell / ...)
      background    background agents, shells or monitors this conversation started and
                    that have not ended, each named with its task id
      inbox         unread fleet inbox messages
      pane_state    fleet's pane read: ready, busy, typed, menu, unreadable
      handoff       the handoff status right now"""
    if not f.get("same_session"):
        return "its session was already replaced (cleared or restarted another way)"
    if f.get("handoff") != "PENDING":
        return f"HANDOFF.md is no longer PENDING ({f.get('handoff') or 'missing'})"
    if not f.get("ended"):
        return "its turn has not ended"
    # "shell" only says some background shell of the process is alive. A native /clear does
    # not stop those (2026-12-01: a shell a sub-agent of Sketch2CNC's earlier conversation
    # started on Nov 26 outlived the owner's /clear on Nov 28 and still kept the record at
    # "shell"), so the record alone would block such a session forever. What a clear would
    # strand is this conversation's own unfinished work, which "background" names.
    if f.get("record") not in ("idle", "shell"):
        return f"Claude Code reports it {f.get('record') or 'not running here'}"
    if f.get("background"):
        return ("it is waiting for background work it started to finish ("
                + "; ".join(f["background"]) + "); the clear goes ahead by itself once that has "
                "ended, or stop it with TaskStop")
    if f.get("inbox"):
        return f"it has {f['inbox']} unread fleet message(s) to handle first"
    st = f.get("pane_state")
    if st != "ready":
        return {"busy": "it is mid-turn", "typed": "its input box has unsent text",
                "menu": "a menu or question is open in its terminal"}.get(
            st, "its terminal could not be read")
    return ""


def wait_cap(jobs_seen: bool, job_wait_s: float) -> float:
    """How long an approved clear may wait: IDLE_WAIT_S, or the job wait once a background
    job held it (a build or a test run may well take longer than 20 minutes)."""
    return max(IDLE_WAIT_S, float(job_wait_s)) if jobs_seen else IDLE_WAIT_S


def _names(items) -> str:
    out = []
    for x in items[:6]:
        if isinstance(x, dict):
            n = " ".join(str(x.get("command") or x.get("name") or x.get("id") or "?").split())
            out.append(n if len(n) <= 60 else n[:57] + "...")
        else:
            out.append(clean(x, 80))
    return ", ".join(out) + (f" and {len(items) - 6} more" if len(items) > 6 else "")


def running_summary(items) -> str:
    """'It waits for: pytest -q (a job). Left running: npm run alley (a server).' or ''."""
    jobs = [x for x in items or [] if not (isinstance(x, dict) and x.get("class") == "server")]
    servers = [x for x in items or [] if isinstance(x, dict) and x.get("class") == "server"]
    parts = []
    if jobs:
        parts.append(f"It waits for background work to finish: {_names(jobs)}.")
    if servers:
        parts.append(f"Left running (servers): {_names(servers)}.")
    return " ".join(parts)


def request_note(items, job_wait_s: float) -> str:
    """What the requester hears at once about its running background work ('' for none)."""
    jobs = [x for x in items or [] if not (isinstance(x, dict) and x.get("class") == "server")]
    servers = [x for x in items or [] if isinstance(x, dict) and x.get("class") == "server"]
    parts = []
    if jobs:
        parts.append(f"Background work still running that the clear waits for (at most "
                     f"{int(job_wait_s // 60)} minutes, then it is cancelled and you are told): "
                     + "; ".join(_why(x) for x in jobs) + ".")
    if servers:
        parts.append("Servers it does not wait for, left running untouched (the fresh session "
                     "is told they run): " + "; ".join(_why(x) for x in servers) + ".")
    return " ".join(parts)


def _why(x) -> str:
    if not isinstance(x, dict):
        return clean(x, 120)
    return f"{_names([x])}, task id {x.get('id')} ({x.get('why') or x.get('class')})"


def idle_final(f: dict) -> bool:
    """A reason that waiting cannot fix: the request ends now instead of at 20 minutes."""
    return not f.get("same_session") or f.get("handoff") != "PENDING"


# ------------------------------------------------------------ his spoken order (2026-12-08)
# The fleet grades the quote (fleet.py); this
# decides only whether his words plainly order a clear, and of whom. Unsure: the card.
CLEAR_VERBS = {"clear", "clears", "clearing", "reset", "resets", "resetting", "wipe", "wipes",
               "wiping", "fresh"}
CLEAR_OBJECTS = {"context", "contexts", "session", "sessions", "memory", "memories"}
CLEAR_FILLERS = {"the", "your", "its", "his", "her", "their", "my", "own", "out", "up", "this",
                 "that", "entire", "whole", "all", "of", "a", "current", "agent", "agent's"}
CLEAR_NEGATIONS = {"not", "don't", "dont", "never", "no", "without", "stop", "shouldn't",
                   "won't", "can't", "cannot", "didn't", "doesn't", "wouldn't", "isn't", "nor"}
# "make it clear", "is clear", "crystal clear": the adjective, not an order
CLEAR_ADJECTIVE_BEFORE = {"it", "is", "be", "was", "were", "are", "very", "so", "crystal",
                          "more", "really", "pretty", "quite", "all"}
NEGATION_SPAN = 5   # words before the verb searched for a negation
# "clear yourself" (CoinBot, Dec 16, 2026: his round answer "Yeah, go ahead and clear yourself."
# went to the card): the agent he is talking to, so it counts only in his own turn to that agent
# (hit "you"), never for words another agent relays.
CLEAR_YOU = {"yourself", "yourselves"}
# "You may clear.", "Go ahead and clear.", "Feel free to clear now." (TheCurator, Dec 19,
# 2026): permission to clear with no object, said to the agent he is talking to. Counts as hit
# "you" (his own turn only) when the verb ends the sentence (after it at most BARE_TAIL words)
# and a permission phrase comes right before it.
BARE_PERMIT = (("you", "may"), ("you", "can"), ("you're", "free", "to"), ("you", "are", "free", "to"),
               ("feel", "free", "to"), ("go", "ahead", "and"), ("ok", "to"), ("okay", "to"),
               ("fine", "to"), ("allowed", "to"), ("please",), ("you", "should"))
BARE_SKIP = {"now", "just", "also", "go", "ahead", "and"}
BARE_TAIL = {"now", "please", "away", "then", "too", "anytime", "whenever"}
# A standing allowance (Dec 16): his words, or the question his plain yes answered, say the agent
# need not ask him each time.
STANDING_PHRASES = ("without asking", "without checking", "no need to ask", "don't need to ask",
                    "dont need to ask", "do not need to ask", "don't have to ask", "dont have to ask",
                    "do not have to ask", "never need to ask", "any time", "anytime", "whenever",
                    "from now on", "every time", "each time", "standing", "always", "on your own")
PLAIN_YES = ("yes", "yeah", "yep", "yup", "sure", "ok", "okay", "go ahead", "please do", "do it",
             "absolutely", "definitely", "of course", "that's fine", "thats fine", "fine by me",
             "sounds good", "you may", "you can", "correct", "affirmative")
# A hedge is not a plain yes for a standing allowance: "I think so." stays a question for him.
HEDGES = ("i think", "i guess", "maybe", "probably", "perhaps", "not sure", "might", "possibly",
          "let me think", "hmm", "kind of", "sort of")


# A note the voice app adds to his message ("[Driving mode: he is driving ...]", driving.js) is
# not his words (Dec 19, 2026: TheCurator's plus that note was judged
# and went to the card). A bracketed block that starts with a capitalised
# label and a colon is such a note; dictation never writes square brackets.
APP_NOTE = re.compile(r"\[[A-Z][A-Za-z0-9 '-]{1,40}:[^\[\]]*\]")


def strip_app_notes(text) -> str:
    return APP_NOTE.sub(" ", str(text or ""))


def _fold(text) -> str:
    s = strip_app_notes(text).translate(str.maketrans({"‘": "'", "’": "'", "“": '"', "”": '"'}))
    return " ".join(s.casefold().split())


def _compact(text) -> str:
    return re.sub(r"[^a-z0-9]", "", _fold(text))


def _name_at(tokens: list, j: int, names) -> bool:
    """Do tokens[j:] start with one of names (spaces and a trailing 's ignored)?"""
    for k in (1, 2, 3):
        if j + k > len(tokens):
            break
        got = _compact(re.sub(r"'s$", "", " ".join(tokens[j:j + k])))
        if got and got in names:
            return True
    return False


def placed_sentence(quote: str, whole: str) -> str:
    """The sentence(s) of his whole message that hold the quote, so words left out of the quote
    ("not", a question mark) still count. '' when the quote is not in it (then: the card)."""
    q, w = _fold(quote).strip(" .!,;"), _fold(whole)
    i = w.find(q) if q else -1
    if i < 0:
        return ""
    a = max(w.rfind(c, 0, i) for c in ".!?;\n") + 1
    ends = [x for x in (w.find(c, i + len(q)) for c in ".!?;") if x >= 0]
    return w[a:(min(ends) + 1) if ends else len(w)].strip()


def clear_order(text: str, own_names=(), other_names=()) -> dict:
    """Do these words of his plainly order a clear? {"hits": set of "self" (names this agent),
    "generic" (context, session or memory, no agent named) and "other" (names another agent),
    "why": why nothing counted}. A question, a negation, or the adjective ("make it clear")
    never counts; a generic hit in a sentence that names another agent counts as "other"."""
    own = {_compact(n) for n in own_names if _compact(n)}
    other = {_compact(n) for n in other_names if _compact(n)} - own
    hits, why = set(), "his words do not ask for a clear of context, session or memory"
    for sent in re.split(r"(?<=[.!?;])\s+|\n+", _fold(text)):
        sent = sent.strip()
        if not sent:
            continue
        toks = re.findall(r"[a-z0-9']+", sent)
        names_other = any(_name_at(toks, j, other) for j in range(len(toks)))
        for i, t in enumerate(toks):
            if t not in CLEAR_VERBS:
                continue
            if i and toks[i - 1] in CLEAR_ADJECTIVE_BEFORE:
                continue
            if _bare_permit(toks, i) and not (sent.endswith("?") and not polite_ask(sent)) \
                    and not set(toks[max(0, i - NEGATION_SPAN):i]) & CLEAR_NEGATIONS:
                hits.add("you")
                continue
            j = i + 1
            while j < len(toks) and j - i <= 4 and toks[j] in CLEAR_FILLERS and not _name_at(toks, j, own | other):
                j += 1
            if j >= len(toks) or j - i > 4:
                continue
            kind = ("self" if _name_at(toks, j, own) else "other" if _name_at(toks, j, other)
                    else "generic" if toks[j] in CLEAR_OBJECTS else "you" if toks[j] in CLEAR_YOU
                    else "")
            if not kind:
                continue
            if sent.endswith("?") and not polite_ask(sent):
                why = "his words were a question, not an order"
                continue
            if set(toks[max(0, i - NEGATION_SPAN):i]) & CLEAR_NEGATIONS:
                why = "his words say not to clear"
                continue
            hits.add("other" if kind == "generic" and names_other else kind)
    return {"hits": hits, "why": "" if hits else why}


def _bare_permit(toks: list, i: int) -> bool:
    """Is toks[i] (a clear verb) a bare permission to clear: nothing after it but BARE_TAIL
    words, and a BARE_PERMIT phrase right before it ("you may now clear")?"""
    if toks[i] not in ("clear", "reset", "wipe") or any(t not in BARE_TAIL for t in toks[i + 1:]):
        return False
    before = toks[:i]
    while before and before[-1] in ("now", "just", "also"):
        before = before[:-1]
    for p in BARE_PERMIT:
        if tuple(before[-len(p):]) == p:
            return True
    return False


def _has_phrase(text: str, phrases) -> bool:
    w = " " + " ".join(re.findall(r"[a-z0-9']+", _fold(text))) + " "
    return any(" " + p + " " in w for p in phrases)


def standing_words(text: str) -> bool:
    """Do these words say the agent need not ask each time ("without asking first")?"""
    return _has_phrase(text, STANDING_PHRASES)


def plain_yes(text: str) -> bool:
    """A plain yes with no hedge and no no: "Yes.", "Sure, go ahead." ("I think so." is not)."""
    w = _fold(text)
    if _has_phrase(w, HEDGES) or _has_phrase(w, ("no", "not", "don't", "dont", "never", "nope")):
        return False
    toks = " ".join(re.findall(r"[a-z0-9']+", w))
    return any(toks == p or toks.startswith(p + " ") for p in PLAIN_YES)


def standing_grant(his: str, asked: str, own_names=()) -> dict:
    """May his words (confirmed his by the fleet) to this agent set its standing self clear?
    {"ok", "how": "his_words"|"his_yes", "why"}. His own words order a clear of this agent and
    say standing; or they are a plain yes to the agent's own question (read by the fleet from the
    transcript) asking to clear itself without asking him each time. Unsure: refused."""
    if _has_phrase(his, HEDGES):
        return {"ok": False, "why": "his words were not a plain yes (a hedge such as 'I think so')"}
    order = clear_order(his, own_names)
    if {"self", "generic", "you"} & order["hits"] and "other" not in order["hits"] \
            and standing_words(his):
        return {"ok": True, "how": "his_words", "why": ""}
    if not plain_yes(his):
        return {"ok": False, "why": "his words neither say standing nor are a plain yes"}
    q = _fold(asked)
    if not q:
        return {"ok": False, "why": "his yes answered no question the fleet could read"}
    asks_clear = any(v in re.findall(r"[a-z']+", q) for v in ("clear", "reset", "wipe"))
    asks_self = _has_phrase(q, ("myself", "my context", "my own context", "my session", "me"))
    if not (asks_clear and asks_self and standing_words(q)):
        return {"ok": False, "why": "the question his yes answered does not ask to clear itself "
                                    "without asking each time"}
    return {"ok": True, "how": "his_yes", "why": ""}


# Dec 17, 2026: he told CoinBot by voice, twice, about its open
# request and nothing was approved. His own confirmed words in his own turn to the asking agent
# now approve that agent's open request (approve_open_request).
APPROVE_VERBS = {"approve", "approved", "approving", "accept", "accepted", "allow", "allowed",
                 "grant", "granted", "confirm", "confirmed"}
APPROVE_OBJECTS = {"clear", "clearing", "request", "it", "that", "this"}


def approve_open_request(text: str, asked: str = "", own_names=(), other_names=()) -> dict:
    """Do his words (confirmed his, in his own turn to the asking agent) plainly approve its OPEN
    clear request? {"ok", "how": "his_order"|"his_approval"|"his_yes", "why"}. A hedge ("I think
    so."), a question, a no, or words naming another agent never count; a bare yes counts only
    when the question the fleet read just before his turn is about clearing. Unsure: not approved."""
    w = _fold(text)
    if not w:
        return {"ok": False, "why": "no words of his"}
    if _has_phrase(w, HEDGES):
        return {"ok": False, "why": "his words were not a plain yes (a hedge such as 'I think so')"}
    order = clear_order(w, own_names, other_names)
    if "other" in order["hits"]:
        return {"ok": False, "why": "his words name another agent"}
    if {"self", "generic", "you"} & order["hits"]:
        return {"ok": True, "how": "his_order", "why": ""}
    other = {_compact(n) for n in other_names if _compact(n)} - {_compact(n) for n in own_names}
    for sent in re.split(r"(?<=[.!?;])\s+|\n+", w):
        toks = re.findall(r"[a-z0-9']+", sent)
        if any(_name_at(toks, j, other) for j in range(len(toks))):
            continue
        for i, t in enumerate(toks):
            if t not in APPROVE_VERBS:
                continue
            if sent.strip().endswith("?") or set(toks[max(0, i - NEGATION_SPAN):i]) & CLEAR_NEGATIONS:
                continue
            after = [x for x in toks[i + 1:i + 6] if x not in CLEAR_FILLERS]
            if "clear" in after[:2] or "clearing" in after[:2] or ("request" in after[:2] and _mentions_clear(asked + " " + sent)):
                return {"ok": True, "how": "his_approval", "why": ""}
    if plain_yes(w) and _mentions_clear(asked):
        return {"ok": True, "how": "his_yes", "why": ""}
    y = yes_to_clear(text, asked, own_names, other_names)
    if y["ok"]:
        return y
    return {"ok": False, "why": "his words do not plainly approve the clear request"}


def _mentions_clear(text: str) -> bool:
    toks = re.findall(r"[a-z']+", _fold(text))
    for i, t in enumerate(toks):
        if t in ASKED_CLEAR_WORDS:
            if t == "clear" and i and toks[i - 1] in CLEAR_ADJECTIVE_BEFORE | {"that", "very", "not"}:
                continue  # "is that clear?", "make it clear": the adjective
            return True
        if t == "fresh" and i + 1 < len(toks) and toks[i + 1] in ("start", "session", "context"):
            return True
    return False


# Dec 17, 2026 : he says to the agent that just asked him
# whether to clear, and the card came anyway ("clear it" names no context, and a plain yes was
# weighed only on an open request). A clear is not a send, a spend or a deletion (the
# transcript is kept), so his yes that answers the agent's own question about clearing counts.
ASKED_CLEAR_WORDS = {"clear", "cleared", "clearing", "clears", "reset", "wipe", "wiped"}
POLITE_ASKS = ("can you", "could you", "would you", "will you", "can we", "could we",
               "would you please", "please")
YES_MORE = ("go for it", "let's do it", "lets do it", "do that", "please", "yes please",
            "alright", "all right", "approved", "go", "clear it", "clear away", "proceed")
YES_STOP = ("no", "not", "don't", "dont", "never", "nope", "wait", "hold", "later", "stop",
            "cancel", "until", "after", "before", "first", "but")
YES_WHOLE_MAX_WORDS = 12   # a longer turn counts only as a plain order ("clear your context")


def polite_ask(sentence: str) -> bool:
    """"Can you clear your context?": his polite request, an order, not a real question."""
    toks = " ".join(re.findall(r"[a-z0-9']+", _fold(sentence)))
    return any(toks == p or toks.startswith(p + " ") for p in POLITE_ASKS)


def asks_clear(reply: str) -> bool:
    """Is the end of the agent's reply (what his turn answered) its own question about
    clearing? The last question in it must be about clearing; with no question, its last
    sentence must be."""
    sents = [x.strip() for x in re.split(r"(?<=[.!?])\s+|\n+", _fold(reply)) if x.strip()]
    if not sents:
        return False
    qs = [x for x in sents if x.endswith("?")]
    return _mentions_clear(qs[-1] if qs else sents[-1])


def yes_to_clear(whole: str, asked: str, own_names=(), other_names=()) -> dict:
    """Does his whole turn say yes to clearing this agent? {"ok", "how", "why"}.
    his_order: it orders the clear itself ("clear your context", "can you clear your
    context?"). his_yes: a short yes ("Yeah.", "Go ahead and clear it.") that is his whole
    reply and answers the agent's own question about clearing (asks_clear). A hedge, a no, a
    wait, a condition, or another agent's name never counts. Unsure: not approved."""
    w = _fold(whole)
    if not w.strip():
        return {"ok": False, "why": "no words of his"}
    if _has_phrase(w, HEDGES):
        return {"ok": False, "why": "his words were not a plain yes (a hedge such as 'I think so')"}
    order = clear_order(w, own_names, other_names)
    if "other" in order["hits"]:
        return {"ok": False, "why": "his words name another agent"}
    if {"self", "generic", "you"} & order["hits"]:
        return {"ok": True, "how": "his_order", "why": ""}
    if order["why"] == "his words say not to clear":
        return {"ok": False, "why": order["why"]}
    if not asks_clear(asked):
        return {"ok": False, "why": "his words do not order a clear, and the question they answered "
                                    "is not your question about clearing"}
    toks = re.findall(r"[a-z0-9']+", w)
    other = {_compact(n) for n in other_names if _compact(n)} - {_compact(n) for n in own_names}
    if any(_name_at(toks, j, other) for j in range(len(toks))):
        return {"ok": False, "why": "his words name another agent"}
    if w.rstrip().endswith("?"):
        return {"ok": False, "why": "his reply was a question, not a yes"}
    if len(toks) > YES_WHOLE_MAX_WORDS:
        return {"ok": False, "why": "his reply was longer than a plain yes; quote the words that order the clear"}
    if _has_phrase(w, YES_STOP):
        return {"ok": False, "why": "his reply was not a plain yes (a no, a wait or a condition)"}
    line = " ".join(toks)
    if plain_yes(w) or any(line == p or line.startswith(p + " ") for p in YES_MORE) or (
            set(toks) & (ASKED_CLEAR_WORDS | APPROVE_VERBS)):
        return {"ok": True, "how": "his_yes", "why": ""}
    return {"ok": False, "why": "his reply was not a plain yes to your question about clearing"}


def title(name: str) -> str:
    return f"let {name} clear its context"


def k_tokens(tokens) -> str:
    """120000 -> "120K tokens"; None -> "an unmeasured size"."""
    if tokens is None:
        return "an unmeasured size"
    return f"{round(int(tokens) / 1000)}K tokens"


def question(name: str, reason: str, nxt: str, machine: str, tokens=None, running=None) -> str:
    q = f"{name} on {machine} asks to clear its own context (a native /clear)."
    q += f" Context: about {k_tokens(tokens)}." if tokens is not None else ""
    if reason:
        q += f" Reason: {reason}."
    q += f" Its handoff's next action: {nxt or '(none written)'}."
    q += " Allow clears it once, when it is idle."
    run = running_summary(running)
    if run:
        q += " " + run
    return q[:1000]


def operator_note(name: str, machine: str, reason: str, tokens, rid: str, running=None) -> str:
    """The quiet fleet message the operator gets for each clear request that waits for the owner,
    so it can ask him by voice and answer with self_clear_answer."""
    return (f"[fleet] Clear request {rid}: {name} on {machine} asks to clear its context "
            f"(about {k_tokens(tokens)}). Reason: {reason or '(none given)'}. The approval card "
            f"is in the app for {APPROVAL_TIMEOUT_S // 60} minutes. If {_owner()} answers by voice, "
            f'call self_clear_answer(request_id="{rid}", allow=true) or allow=false. '
            "Ask him only at a natural pause; do not answer for him."
            + (" " + running_summary(running) if running else ""))


# ------------------------------------------------------- plain words for the owner (2026-12-09)
# So an approved clear that waits says once, in plain words, what it waits for and for how long;
# the request keeps a "hold" (what it waits for, each ticked off as it ends, since when, gives up
# when) that the app shows on the agent's row; and every way it ends is told to him once.
# Never a task id, a hook word or "Claude Code reports it ..." in these lines.

HELD_SAY_AFTER_S = 120   # a hold that is not a background job is said to him only after this

# (keyword in bgwork's "why", noun). Order matters: the first match wins.
_NOUNS = (("gitnexus", "code index run"), ("pytest", "test run"), ("unittest", "test run"),
          ("jest", "test run"), ("vitest", "test run"), ("mocha", "test run"),
          ("playwright", "test run"), ("smoke", "test run"), ("check.mjs", "test run"),
          ("tests/", "test run"), ("test/", "test run"), ("test", "test run"),
          ("xcodebuild", "build"), ("gradle", "build"), ("mvn", "build"), ("make", "build"),
          ("build", "build"), ("lint", "check"), ("typecheck", "check"), ("check", "check"),
          ("install", "install"), ("brew", "install"), ("add", "install"), ("ci", "install"),
          ("deploy", "deploy"), ("vercel", "deploy"), ("git", "git sync"), ("rsync", "upload"),
          ("scp", "upload"), ("upload", "upload"), ("aws s3", "upload"), ("curl", "download"),
          ("wget", "download"), ("download", "download"), ("sleep", "timed wait"),
          ("until", "timed wait"), ("claude", "background Claude run"), ("ffmpeg", "video job"),
          ("tar", "archive job"), ("zip", "archive job"), ("gh", "GitHub job"),
          ("kicad-cli", "KiCad job"))


def _article(noun: str) -> str:
    return ("an " if noun[:1].lower() in "aeiou" else "a ") + noun


def job_noun(x) -> str:
    """'download', 'test run', 'helper agent' ... for one piece of background work."""
    if not isinstance(x, dict):
        return "background job"
    if x.get("kind") == "agent":
        return "helper agent"
    if x.get("kind") == "monitor":
        return "monitor"
    m = re.search(r"\(([^()]*)\)\s*$", str(x.get("why") or ""))
    word = (m.group(1) if m else "").strip().casefold()
    for key, noun in _NOUNS:
        if word and key in word:
            return noun
    return "background job"


def plain_work(x, name: str) -> str:
    """'a download PromoBot started: Fetch full metadata for all channel...' (no task id)."""
    if not isinstance(x, dict):
        s = clean(x, 120)
        if "could not be read" in s:
            return f"work {name} may still have running (the fleet could not read its history)"
        return f"background work {name} started: {s}"
    label = clean(x.get("name") or "", 80)
    return f"{_article(job_noun(x))} {name} started" + (f": {label}" if label else "")


def reason_item(f: dict, name: str):
    """What, other than background jobs, the clear waits for, as (key, plain words), or None.
    The same gates and order as idle_why."""
    if not f.get("ended") or f.get("record") == "busy" or f.get("pane_state") == "busy":
        return ("reply", f"{name} is still finishing its reply")
    if f.get("record") not in ("idle", "shell"):
        return ("process", f"{name} is not running in its terminal right now")
    if f.get("background"):
        return None
    if f.get("inbox"):
        n = int(f["inbox"])
        return ("inbox", f"{name} has {n} fleet message{'s' if n != 1 else ''} to read first")
    st = f.get("pane_state")
    if st == "typed":
        return ("input", f"unsent text in {name}'s input box")
    if st == "menu":
        return ("menu", f"a question open in {name}'s terminal")
    if st not in (None, "ready"):
        return ("terminal", f"{name}'s terminal could not be read")
    return None


def hold_items(prev: list, f: dict, name: str) -> list:
    """What the held clear waits for, in plain words, each {"key", "what", "job", "done"}: the
    earlier list with what has ended ticked off (done), and anything new added. Jobs are known
    only from a deep read (f has "jobs"); without one, earlier jobs keep their state."""
    now = []
    if "jobs" in f:
        for x in f.get("jobs") or []:
            key = str(x.get("id") or plain_work(x, name)) if isinstance(x, dict) else clean(x, 80)
            now.append({"key": key, "what": plain_work(x, name), "job": True})
    r = reason_item(f, name)
    if r:
        now.append({"key": r[0], "what": r[1], "job": False})
    keys = {x["key"] for x in now}
    out = []
    for p in prev or []:
        if not isinstance(p, dict) or not p.get("key"):
            continue
        q = dict(p)
        if q["key"] in keys:
            q["done"] = False
        elif not (q.get("job") and "jobs" not in f):  # a job not looked at this time keeps its state
            q["done"] = True
        out.append(q)
    seen = {x["key"] for x in out}
    out += [dict(x, done=False) for x in now if x["key"] not in seen]
    return out[:12]


def span(seconds: float) -> str:
    m = max(1, round(float(seconds) / 60))
    return "up to an hour" if 55 <= m <= 65 else f"up to {m} minutes"


def until_phrase(items: list) -> str:
    """'its download finishes' / 'it finishes its reply': what has to happen first."""
    jobs = [x for x in items if x.get("job") and not x.get("done")]
    if jobs:
        noun = re.match(r"^an? (.+?) \S+ started", jobs[0]["what"])
        first = f"its {noun.group(1)}" if noun else "its background work"
        return first + (f" and {len(jobs) - 1} more job{'s' if len(jobs) > 2 else ''} finish"
                        if len(jobs) > 1 else " finishes")
    key = next((x["key"] for x in items if not x.get("done")), "")
    return {"reply": "it finishes its reply", "inbox": "it has read its fleet messages",
            "input": "the unsent text in its input box is sent or cleared",
            "menu": "the question open in its terminal is answered",
            "terminal": "its terminal can be read again",
            "process": "it is running in its terminal again"}.get(key, "it is idle")


def owner_held(name: str, items: list, left_s: float) -> str:
    return f"Approved. {name} clears as soon as {until_phrase(items)} ({span(left_s)})."


def owner_cleared(name: str, waited_s: float) -> str:
    return f"{name} cleared, after waiting {max(1, round(waited_s / 60))} minutes."


def owner_timed_out(name: str, items: list, minutes: int, carried: bool = False) -> str:
    left = [x["what"] for x in items if not x.get("done")]
    still = "; ".join(left[:3]) if left else f"{name} to be idle"
    still += "" if still.endswith(".") else "."
    if carried:
        return (f"{name} was not cleared yet. After {minutes} minutes it was still waiting for "
                f"{still} Your approval stands: when {name} asks again in the next 2 hours it "
                "clears with no new card.")
    return (f"{name} was not cleared. After {minutes} minutes it was still waiting for {still} "
            f"Nothing was cleared; once that is done, {name} can ask again, or you can clear it "
            "yourself.")


def owner_cancelled(name: str, why: str) -> str:
    if "replaced" in str(why):
        return (f"{name}'s approved clear was dropped: its session had already been cleared or "
                "restarted another way.")
    return (f"{name}'s approved clear was dropped: it picked work up again (its handoff note "
            f"changed). Nothing was cleared; {name} can ask again.")


def owner_not_confirmed(name: str) -> str:
    return (f"{name}'s clear did not take: it was typed into its terminal, but no fresh session "
            "started. Nothing else was done.")


def owner_refusal(name: str, why: str, tasks=None, tokens=None) -> str:
    """One plain line for the owner when he asked for a clear that the fleet refused before any
    request existed ('' when there is nothing he needs to hear)."""
    w = str(why or "")
    if w.startswith("a clear is already pending"):
        return ""
    if w.startswith("its context is about"):
        return (f"{name} did not clear: its context is only about {k_tokens(tokens)}, under the "
                f"{k_tokens(SMALL_CONTEXT_TOKENS)} the fleet clears at, so it carries on.")
    if w.startswith("it holds scheduled tasks"):
        names = "; ".join(clean(str(t).split(",")[0], 40) for t in (tasks or [])[:3])
        return (f"{name} did not clear: it has scheduled tasks{f' ({names})' if names else ''} "
                "that a clear would stop. It can delete them first, or you can clear it yourself.")
    if "HANDOFF.md" in w or "handoff" in w:
        return (f"{name} did not clear: its handoff note was not ready. It needs to write a fresh "
                "one and ask again.")
    return f"{name} could not be cleared by the fleet: {clean(w, 160)}."


def owner_note(line: str, rid: str) -> str:
    """The operator's note carrying one line for the owner, said once."""
    return (f'[fleet] For {_owner()}, once, as [news], in these words: "{line}" (self clear'
            f'{" " + rid if rid else ""}). Nothing waits on him; do not ask him anything about it.')


def agent_approved_note(rid: str, at: str, why: str, until: str) -> str:
    """The requester's quiet note once the owner approved (read with its next turn)."""
    s = (f"[fleet] {_owner('The owner')} approved your clear (request {rid}) at {at}. Nothing more is needed from "
         "him or from you: do not ask him again, do not call request_clear again, and never say "
         "it waits for his approval. ")
    if why:
        s += (f"It is held until this has ended: {why}. It then goes ahead by itself, at the "
              f"latest by {until}; after that it is cancelled and you are told. If he asks, tell "
              "him that.")
    else:
        s += "It goes ahead as soon as your turn has ended."
    return s


def agent_jobs_note(rid: str, why: str, until: str) -> str:
    return (f"[fleet] Your approved clear (request {rid}) is now held by background work: {why}. "
            f"It goes ahead by itself once that has ended, at the latest by {until}. {_owner('The owner')} already "
            "approved it; nothing is needed from him.")
