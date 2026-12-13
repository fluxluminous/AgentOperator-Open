"""A fenced block tagged `copy` is read aloud in place, once, in order; a plain code block is
still said as a marker (Casey, 2026-12-09: [the owner's words, omitted]
)."""

from app.chunker import SentenceChunker
from app.copyblock import is_copy_fence, unfence_copy
from app.spoken import spell_for_speech

REPLY = ("Send this:\n```copy\nHi, so glad to hear it. See you Friday.\n```\n"
         "Then run:\n```bash\nls -la\n```\nDone.\n")
SAID = ["Send this:", "Hi, so glad to hear it.", "See you Friday.", "Then run:",
        "A bash code block, 1 line, is in the message.", "Done."]


def speak(text, step=None):
    c = SentenceChunker()
    out = []
    if step is None:
        out += c.feed(text)
    else:
        for i in range(0, len(text), step):
            out += c.feed(text[i:i + step])
    return out + c.flush()


def test_copy_block_is_read_in_place_and_code_block_is_a_marker():
    assert speak(REPLY) == SAID


def test_info_string_forms():
    for info in ("copy", "COPY", "text copy", "Copy Text", " copy "):
        assert speak(f"```{info}\nCall me at noon.\n```\n") == ["Call me at noon."], info
    # Not a copy block: a code block named something else.
    assert speak("```copyright\nx\n```\n") == ["A copyright code block, 1 line, is in the message."]


def test_streaming_reads_each_line_once_in_order():
    for step in (1, 2, 3, 5, 7, 11):
        assert speak(REPLY, step) == SAID, step


def test_streaming_unclosed_copy_block_read_once_at_the_end():
    text = "Send this:\n```copy\nHi Sam,\nsee you at noon."
    for step in (None, 1, 4):
        assert speak(text, step) == ["Send this:", "Hi Sam,", "see you at noon."], step
    # Closed with no newline after the fence: nothing extra, nothing twice.
    assert speak("```copy\nSee you.\n```") == ["See you."]


def test_unfence_copy_keeps_words_and_leaves_code_blocks():
    assert unfence_copy("Say:\n```copy\nHello there.\n```\nBye.") == "Say:\n\nHello there.\n\nBye."
    code = "Run:\n```sh\nls\n```\n"
    assert unfence_copy(code) == code
    assert unfence_copy(unfence_copy(REPLY)) == unfence_copy(REPLY)
    assert is_copy_fence("```text copy") and not is_copy_fence("```python")


def test_catch_up_summary_text_keeps_copy_words_and_drops_code():
    from app.pilesum import clean_text
    assert clean_text(REPLY) == "Send this: Hi, so glad to hear it. See you Friday. Then run: Done."


def test_raw_opening_with_a_copy_block_says_no_fence():
    said = spell_for_speech("I drafted this:\n```copy\nThanks, see you soon.\n```")
    assert said == "I drafted this:\n\nThanks, see you soon.\n"
