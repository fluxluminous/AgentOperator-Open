"""Context size from the tail of a session transcript."""

import json

from app import context


def rec(t, **kw):
    return json.dumps({"type": t, **kw})


def test_context_from_last_main_assistant_usage(tmp_path):
    p = tmp_path / "s.jsonl"
    lines = [rec("user", message={"content": "hi"})]
    lines.append(rec("assistant", message={"model": "claude-opus-5-5", "usage": {
        "input_tokens": 10, "cache_read_input_tokens": 1000, "cache_creation_input_tokens": 200}}))
    lines.append("x" * 50000)  # big tool output in between
    lines.append(rec("assistant", message={"model": "claude-opus-5-5", "usage": {
        "input_tokens": 5, "cache_read_input_tokens": 400000, "cache_creation_input_tokens": 12000}}))
    lines.append(rec("assistant", isSidechain=True, message={"model": "x", "usage": {"input_tokens": 1}}))
    p.write_text("\n".join(lines) + "\n")
    c = context.context_of(p)
    assert c["context_tokens"] == 412005 and c["model"] == "claude-opus-5-5"
    row = {}
    context.annotate(row, p, context.DEFAULT_WINDOWS)
    assert row["context_window"] == 1_000_000


def test_usage_further_back_than_the_first_tail(tmp_path):
    p = tmp_path / "s.jsonl"
    p.write_text(rec("assistant", message={"model": "claude-sonnet-4", "usage": {"input_tokens": 7}}) + "\n"
                 + ("y" * 200000) + "\n")
    c = context.context_of(p)
    assert c["context_tokens"] == 7
    assert context.window_for(c["model"]) == 200_000


def test_windows():
    assert context.window_for("claude-fable-5-1") == 1_000_000
    assert context.window_for("claude-sonnet-4-5[1m]") == 1_000_000
    assert context.window_for(None) == 200_000
    w = {"default": 100, "match": [["haiku", 50]]}
    assert context.window_for("claude-haiku-4", w) == 50 and context.window_for("other", w) == 100


def test_config_file(tmp_path):
    (tmp_path / "context_windows.json").write_text(json.dumps({"default": 123}))
    w = context.load_windows(tmp_path)
    assert w["default"] == 123 and w["match"]


def test_annotate_bytes_for_a_session_on_another_mac():
    # the tail read over ssh starts mid-line; the newest main-thread usage still wins
    tail = ('d": "cut"}\n' + rec("assistant", message={"model": "claude-fable-5-1", "usage": {
        "input_tokens": 3, "cache_read_input_tokens": 100000, "cache_creation_input_tokens": 1925}}) + "\n").encode()
    row = {"session_id": "s"}
    context.annotate_bytes(row, tail, context.DEFAULT_WINDOWS)
    assert row["context_tokens"] == 101928 and row["context_window"] == 1_000_000
    empty = {"session_id": "s"}
    context.annotate_bytes(empty, b"", context.DEFAULT_WINDOWS)
    assert empty == {"session_id": "s"}  # unreachable Mac: no numbers, the page says "not available"
