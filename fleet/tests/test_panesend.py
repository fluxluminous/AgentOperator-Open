"""panesend: reading a Claude Code pane and the submit policy shared by fleet.py and the
voice bridge. Pane fixtures are real captures (Claude Code 2.1.322, a throwaway session,
2026-11-11) with ANSI codes kept; nothing private in them."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import panesend as ps  # noqa: E402

FIX = Path(__file__).parent / "fixtures" / "panes"


def pane(name):
    return (FIX / f"{name}.txt").read_text()


RULE = "─" * 40
OURS = "Answer with just the word yes. sample typed text"
QUEUED = "Answer with just the word yes. sample queued during work"
MENU = "\n".join([RULE, " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel"])


# -- classifier on real panes ------------------------------------------------------------
def test_real_idle_box_is_empty():
    s = pane("idle_empty")
    assert ps.prompt_state(s) == "empty" and not ps.session_busy(s)
    assert ps.view(s, OURS).box == "empty"


def test_real_typed_box_is_ours_and_only_ours():
    s = pane("typed_ours")
    assert ps.prompt_state(s) == "typed"
    assert ps.box_text(s) == OURS
    assert ps.view(s, OURS).box == "ours"
    assert ps.view(s, "Something else entirely, typed by Casey").box == "other"


def test_real_paste_placeholder_counts_as_ours():
    s = pane("typed_placeholder")
    assert ps.box_text(s).startswith("[Pasted text #")
    assert ps.view(s, "any long message we pasted").box == "ours"


def test_real_auto_mode_pane_with_a_prompt_suggestion_is_empty():
    # HouseKit on graymac (80 columns, auto mode, a titled rule), 2026-11-11, words scrubbed:
    # the dim suggestion in the box and the "auto mode on" row under it are not his text.
    s = pane("idle_auto_mode_suggestion")
    assert ps.prompt_state(s) == "empty" and not ps.session_busy(s)
    assert ps.box_text(s) == ""


def test_real_busy_pane():
    s = pane("busy")
    assert ps.prompt_state(s) == "empty" and ps.session_busy(s)


def test_real_queued_prompt_is_echoed_above_the_box():
    s = pane("busy_queued_echo")
    # the dim "Press up to edit queued messages" hint is not text in the box
    assert ps.prompt_state(s) == "empty" and ps.session_busy(s)
    assert ps.echo_count(s, QUEUED) == 1
    v = ps.view(s, QUEUED, echo_before=0)
    assert v.box == "empty" and v.echo and v.busy
    # the same echo already there before we typed is not evidence
    assert not ps.view(s, QUEUED, echo_before=1).echo
    assert ps.echo_count(pane("idle_empty"), QUEUED) == 0


def test_submitted_prompt_echo_after_reply():
    s = pane("idle_after_reply")
    assert ps.echo_count(s, QUEUED) == 1 and not ps.session_busy(s)


def test_failed_capture_is_unknown_never_empty():
    assert ps.view("", OURS).box == "unknown"
    assert ps.view(None, OURS).box == "unknown"


def test_menu_has_no_box():
    assert ps.view(MENU, OURS).box == "none"


def test_is_ours_partial_and_scrolled_text():
    long = "Please look into the deploy logs from this morning and tell me why the bridge restarted twice"
    assert ps.is_ours("Please look into the de", long)        # drawn halfway
    assert ps.is_ours("tell me why the bridge restarted twice", long)  # box scrolled to the end
    assert not ps.is_ours("ok", long)
    assert not ps.is_ours("", long)


def test_unwrap_paste():
    wrapped = '\n\n<pasted_content id="3133">\nhello there\n</pasted_content id="3133">\n'
    assert ps.unwrap_paste(wrapped) == "hello there"
    assert ps.unwrap_paste("plain") == "plain"


# -- transcript evidence -----------------------------------------------------------------
def test_record_prompt_kinds():
    assert ps.record_prompt({"type": "user", "message": {"content": "hi"}}) == "hi"
    assert ps.record_prompt({"type": "user", "message": {"content": [{"type": "tool_result"}]}}) is None
    assert ps.record_prompt({"type": "queue-operation", "operation": "enqueue", "content": "q"}) == "q"
    assert ps.record_prompt({"type": "queue-operation", "operation": "dequeue", "content": ""}) is None
    att = {"type": "attachment", "attachment": {"type": "queued_command", "prompt": "a"}}
    assert ps.record_prompt(att) == "a"


def test_transcript_has_reads_only_after_offset(tmp_path):
    p = tmp_path / "t.jsonl"
    old = json.dumps({"type": "user", "message": {"content": OURS}}) + "\n"
    p.write_text(old)
    off = ps.file_size(p)
    assert not ps.transcript_has(p, off, OURS)  # an earlier identical prompt is not ours
    with p.open("a") as f:
        f.write(json.dumps({"type": "user", "message": {
            "content": f'\n\n<pasted_content id="1">\n{OURS}\n</pasted_content id="1">\n'}}) + "\n")
    assert ps.transcript_has(p, off, OURS)
    assert not ps.transcript_has(None, 0, OURS)


# -- typing ------------------------------------------------------------------------------
def test_text_goes_in_as_one_bracketed_paste():
    args = ps.paste_args("%9", "-starts with a dash", "ao-1")
    assert args[0] == ["set-buffer", "-b", "ao-1", "--", "-starts with a dash"]
    assert args[1] == ["paste-buffer", "-p", "-d", "-b", "ao-1", "-t", "%9"]
    assert not any("send-keys" in a for a in args)


def test_pane_lock_is_exclusive(tmp_path):
    a = ps.lock_acquire("%29", 1, tmp_path)
    assert a is not None
    assert ps.lock_acquire("%29", 0.3, tmp_path) is None  # a second sender waits, then gives up
    assert ps.lock_acquire("%30", 0.3, tmp_path) is not None  # other panes are free
    ps.lock_release(a)
    b = ps.lock_acquire("%29", 0.3, tmp_path)
    assert b is not None
    ps.lock_release(b)


# -- submit policy -----------------------------------------------------------------------
def run(seq, text=OURS, **kw):
    """seq: [(t, view, in_transcript)] -> list of actions."""
    sub = ps.Submit(text, 0.0, **kw)
    return sub, [sub.step(t, v, tx) for t, v, tx in seq]


V = ps.PaneView


def test_transcript_is_enough():
    _, acts = run([(0.3, V("empty"), True)])
    assert acts == [ps.DELIVERED]


def test_lagging_screen_is_never_read_as_delivered():
    """2026-11-11 11:08: the slow terminal had not drawn our words 1 s after Enter; the old
    relay said delivered. Now an empty box we never saw holding our words is no evidence."""
    seq = [(t / 10, V("empty"), False) for t in range(3, 300, 3)]  # 0.3 .. 29.7 s
    _, acts = run(seq)
    assert set(acts) == {ps.WAIT}


def test_eaten_enter_is_retried_then_stuck_then_watched():
    seq = [(t / 10, V("ours"), False) for t in range(3, 260, 3)]
    sub, acts = run(seq)
    assert acts.count(ps.ENTER) == len(ps.RETRY_AT)
    assert acts.count(ps.NOT_SUBMITTED) == 1 and acts.count(ps.STUCK) == 1
    assert acts.index(ps.NOT_SUBMITTED) < acts.index(ps.STUCK)
    assert ps.DELIVERED not in acts and sub.stuck and sub.why == "ours"
    # Casey presses Enter at the Mac: the transcript shows it
    assert sub.step(60, V("empty"), True) == ps.DELIVERED


def test_retry_submits():
    sub, acts = run([(0.3, V("ours"), False), (1.6, V("ours"), False),
                     (1.9, V("empty", busy=True), False), (3.0, V("empty", busy=True), False)])
    assert acts == [ps.WAIT, ps.ENTER, ps.WAIT, ps.DELIVERED]


def test_stuck_then_cleared_by_hand_is_not_delivered():
    sub, _ = run([(t, V("ours"), False) for t in range(1, 22)])
    assert sub.stuck
    acts = [sub.step(t, V("empty"), False) for t in (30, 31, 35, 39)]
    assert acts[-1] == ps.CLEARED and ps.DELIVERED not in acts


def test_never_presses_enter_on_someone_elses_text_or_a_menu():
    _, acts = run([(t / 2, V("other"), False) for t in range(1, 50)])
    assert ps.ENTER not in acts and ps.STUCK in acts
    _, acts = run([(t / 2, V("none"), False) for t in range(1, 50)])
    assert ps.ENTER not in acts and ps.STUCK in acts


def test_echo_above_the_box_is_delivered():
    _, acts = run([(0.3, V("empty", busy=True, echo=True), False)])
    assert acts == [ps.DELIVERED]


def test_seen_then_let_go_quietly_is_delivered_after_a_while():
    sub, acts = run([(0.3, V("ours"), False)] + [(t, V("empty"), False) for t in (1, 2, 4, 8, 9.5)])
    assert acts[-1] == ps.DELIVERED and acts.count(ps.DELIVERED) == 1


def test_never_seen_at_all_is_not_sent():
    _, acts = run([(t, V("empty"), False) for t in (1, 30, 59, 61)])
    assert acts[-1] == ps.NOT_SEEN


def test_failed_captures_change_nothing():
    _, acts = run([(t, V("unknown"), False) for t in range(1, 100, 5)])
    assert set(acts) == {ps.WAIT}


# -- exactly ours, and the patient sender (the voice bridge), 2026-11-19 --------------------
def test_is_exactly_ignores_case_punctuation_and_wrapping_only():
    t = "Anything we should be doing right now? I'm about to go to bed."
    assert ps.is_exactly("anything we should be doing right now  I m about to go to bed", t)
    assert ps.is_exactly("Anything we should be doi ng right now? I'm about to go to bed.", t)  # wrapped mid-word
    assert not ps.is_exactly("Anything we should be doing right now?", t)  # partly drawn
    assert not ps.is_exactly(t + " and delete the branch", t)  # someone added to it
    assert ps.is_exactly("[Pasted text #1 +3 lines]", t)
    assert not ps.is_exactly("[Pasted text #1 +3 lines] and more", t)
    assert not ps.is_exactly("", t)


def test_view_marks_ours_exact_or_not():
    box = lambda x: "\n".join(["", RULE, "❯ " + x, RULE])  # noqa: E731
    assert ps.view(box(OURS), OURS).exact
    v = ps.view(box(OURS + " plus words he added"), OURS)
    assert v.box == "ours" and not v.exact


def test_enter_again_only_on_exactly_our_words():
    _, acts = run([(t / 2, V("ours", exact=False), False) for t in range(1, 50)])
    assert ps.ENTER not in acts and ps.STUCK in acts


def test_patient_keeps_pressing_never_stuck_then_gives_up():
    seq = [(t / 2, V("ours"), False) for t in range(1, 2 * int(ps.GIVE_UP_AFTER) + 4)]
    sub, acts = run(seq, patient=True)
    assert ps.STUCK not in acts and acts.count(ps.NOT_SUBMITTED) == 1
    assert acts.count(ps.ENTER) == len(ps.RETRY_AT) + len(ps.PATIENT_RETRY_AT)
    assert acts[-1] == ps.GAVE_UP and sub.result == ps.GAVE_UP


def test_patient_late_enter_that_takes_is_delivered():
    sub, acts = run([(t, V("ours"), False) for t in range(1, 50)] + [(50.5, V("empty", echo=True), False)], patient=True)
    assert acts[-1] == ps.DELIVERED and ps.STUCK not in acts


def test_patient_words_gone_without_evidence_after_many_enters_are_cleared():
    sub, _ = run([(t, V("ours"), False) for t in range(1, 30)], patient=True)
    assert sub.long
    acts = [sub.step(t, V("empty"), False) for t in (31, 32, 36, 41)]
    assert acts[-1] == ps.CLEARED and ps.DELIVERED not in acts


def test_a_busy_mac_that_looks_late_loses_no_retry_and_does_not_give_up_early():
    """Load in the hundreds: each look comes 100 s late. Every retry is still pressed, one per
    look, and the give-up waits the same quiet time after the last one."""
    n = len(ps.RETRY_AT) + len(ps.PATIENT_RETRY_AT)
    seq = [(100.0 * k, V("ours"), False) for k in range(1, n + 1)]
    sub, acts = run(seq, patient=True)
    assert acts == [ps.ENTER] * n
    last = 100.0 * n
    grace = ps.GIVE_UP_AFTER - ps.PATIENT_RETRY_AT[-1]
    assert sub.step(last + grace - 1, V("ours"), False) != ps.GAVE_UP
    assert sub.step(last + grace + 1, V("ours"), False) == ps.GAVE_UP


def test_leftover_ours_knows_fleet_typed_placeholders_and_our_digests():
    # Dec 15 reversal (F-021): ours is sent first, anything else cleared.
    d = lambda s: "D:" + s  # noqa: E731
    assert ps.leftover_ours("[fleet] You have 1 unread fleet inbox message")
    assert ps.leftover_ours("[Pasted text #1 +12 lines]")
    assert ps.leftover_ours("check the build", {"D:check the build"}, d)
    assert not ps.leftover_ours("half a thought", {"D:other"}, d)
    assert not ps.leftover_ours("half a thought")
    assert not ps.leftover_ours("")


def test_clear_key_switches_to_ctrl_k_when_ctrl_u_did_nothing():
    assert ps.clear_key("C-u", "abc", "") == "C-u"
    assert ps.clear_key("C-u", "abc", "abc") == "C-k"
    assert ps.clear_key("C-k", "abc", "abc") == "C-u"
