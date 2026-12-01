from app.chunker import SentenceChunker


def run(deltas, **kw):
    c = SentenceChunker(**kw)
    out = []
    for d in deltas:
        out += c.feed(d)
    return out, c.flush()


def test_sentence_boundaries_across_deltas():
    out, rest = run(["The quick brown fox jumps", " over the lazy dog. Then", " the dog went home."])
    assert out == ["The quick brown fox jumps over the lazy dog."]
    assert rest == ["Then the dog went home."]


def test_emits_as_soon_as_whitespace_follows():
    c = SentenceChunker()
    assert c.feed("Hello there.") == []
    assert c.feed(" Next") == ["Hello there."]


def test_question_exclamation_and_closers():
    out, rest = run(['Really? Yes! He said "stop." Then left. '])
    assert out == ["Really?", "Yes!", 'He said "stop."', "Then left."]
    assert rest == []


def test_newline_ends_sentence():
    out, rest = run(["First line without period\nSecond line"])
    assert out == ["First line without period"]
    assert rest == ["Second line"]


def test_abbreviations_do_not_split():
    out, rest = run(["Use tools, e.g. a hammer, i.e. the big one. Dr. Who vs. Mr. Smith came. "])
    assert out == ["Use tools, e.g. a hammer, i.e. the big one.", "Dr. Who vs. Mr. Smith came."]


def test_decimal_numbers_do_not_split():
    out, rest = run(["Pi is 3.14 roughly. "])
    assert out == ["Pi is three point one four roughly."]  # one sentence, spelled (spoken.py)


def test_long_clause_flush():
    clause = "this is a fairly long clause that keeps going and going"
    text = ", ".join([clause] * 6)  # ~350 chars, commas but no sentence end
    out, rest = run([text])
    assert out, "expected an early flush at a clause break"
    assert all(len(s) <= 260 for s in out)
    assert out[0].endswith(",")
    joined = " ".join(out + rest)
    assert joined.replace(" ", "") == text.replace(" ", "")


def test_hard_limit_without_clause_breaks():
    text = " ".join(["word"] * 120)  # 599 chars, no punctuation at all
    out, rest = run([text])
    assert out and all(len(s) <= 400 for s in out)


def test_remainder_flush():
    out, rest = run(["No terminal punctuation here"])
    assert out == []
    assert rest == ["No terminal punctuation here"]


def test_flush_resets():
    c = SentenceChunker()
    c.feed("abc")
    assert c.flush() == ["abc"]
    assert c.flush() == []


def test_code_fence_said_as_marker_and_markdown_stripped():
    out, rest = run(["**Bold** intro.\n```python\nx = 1. y = 2\n```\n- item one\n", "## Heading\n"])
    assert out == ["Bold intro.", "A python code block, 1 line, is in the message.", "item one", "Heading"]
    assert rest == []


def test_punctuation_only_not_emitted():
    out, rest = run(["...\n---\n"])
    assert out == [] and rest == []


def speak(text):
    c = SentenceChunker()
    return c.feed(text) + c.flush()


TABLE = "| Name | Qty |\n|------|-----|\n| a | 1 |\n| b | 2 |\n"
TABLE_SPOKEN = ["Name: a, Qty: 1.", "Name: b, Qty: 2."]


def test_table_rows_read_with_their_header():
    assert speak("Here you go.\n" + TABLE + "\nDone now.\n") == [
        "Here you go.", *TABLE_SPOKEN, "Done now."]


def test_table_streamed_in_fragments_and_at_end():
    c = SentenceChunker()
    out = []
    for i in range(0, len(TABLE), 3):
        out += c.feed(TABLE[i:i + 3])
    assert out == []
    assert c.flush() == TABLE_SPOKEN


def test_table_without_trailing_newline():
    assert speak(TABLE.rstrip("\n")) == TABLE_SPOKEN


def test_two_tables_each_read():
    out = speak(TABLE + "Between.\n" + TABLE)
    assert out == [*TABLE_SPOKEN, "Between.", *TABLE_SPOKEN]


def test_table_empty_cells_markdown_and_no_header():
    t = "| **Shelf** | Note |\n|:--|--:|\n| Maps |  |\n| Poetry | see [guide](https://x.com/g) |\n"
    assert speak(t) == ["Shelf: Maps.", "Shelf: Poetry, Note: see guide."]
    assert speak("| a | b |\n| c | d |\n") == ["a, b.", "c, d."]  # no separator: no header
    assert speak("| Only | Header |\n|---|---|\n") == ["Only, Header."]


def test_wide_table_row_split_not_cut():
    cells = " | ".join(f"value number {n} here" for n in range(30))
    out = speak(f"| {cells} |\n")
    assert len(out) > 1 and all(len(s) <= 400 for s in out)
    assert "value number 29 here." in out[-1]


def test_long_list_read_in_full():
    items = "".join(f"- item {n}\n" for n in range(1, 8))
    out = speak("Steps:\n" + items + "Then rest.\n")
    assert out == ["Steps:", *[f"item {n}" for n in range(1, 8)], "Then rest."]
    assert not any("on screen" in s for s in out)


def test_long_numbered_list_at_end_of_turn():
    items = "".join(f"{n}. step {n}\n" for n in range(1, 6))
    assert speak(items) == [f"step {n}" for n in range(1, 6)]


def test_indented_continuation_of_a_late_item_is_read():
    items = "".join(f"- item {n}\n" for n in range(1, 5)) + "  more about item four\n"
    assert speak(items)[-1] == "more about item four"


def test_short_list_in_full():
    assert speak("- one\n- two\n- three\n") == ["one", "two", "three"]


def test_bold_line_is_not_a_list():
    assert speak("**Note** this matters.\n") == ["Note this matters."]


def test_url_path_hash_said_short_never_dropped():
    assert speak("See https://www.example.com/a/b?x=1 for more.\n") == ["See link to example.com for more."]
    assert speak("Edit /Users/me/code/app.py now.\n") == ["Edit app.py now."]
    assert speak("Open ~/bakery/scripts/ first.\n") == ["Open scripts first."]
    assert speak("Commit 3fa9c21d0 landed, and/or 24/7 is fine.\n") == ["Commit 3fa9 landed, and/or 24/7 is fine."]
    assert speak("At 0x7ffe12ab9 it broke.\n") == ["At 0x7ffe it broke."]
    assert speak("https://example.com/a\n") == ["link to example.com"]  # a link alone too


def test_code_block_is_a_marker_with_its_size():
    assert speak("Run this:\n```\n| a | b |\n- x\ncode here\n```\nAll done.\n") == [
        "Run this:", "A code block, 3 lines, is in the message.", "All done."]
    assert speak("```json\n{}\n```\n") == ["A json code block, 1 line, is in the message."]
    assert speak("```\n```\n") == ["A code block is in the message."]


def test_code_block_left_open_at_the_end_still_said():
    assert speak("Here:\n```python\na = 1\nb = 2") == ["Here:", "A python code block, 2 lines, is in the message."]


def test_mixed_reply_loses_nothing():
    text = ("Found it.\n\n1. One.\n2. Two.\n3. Three.\n4. Four.\n\n| K | V |\n|---|---|\n| x | 1 |\n\n"
            "```sh\nls\n```\n\nThe file is ~/a/b/c.txt now.\n")
    assert speak(text) == ["Found it.", "One.", "Two.", "Three.", "Four.", "K: x, V: 1.",
                           "A sh code block, 1 line, is in the message.", "The file is c.txt now."]


TRACKER = "https://tracker.example.com/1/10000000000001/project/20000000000002/task/3000000000000003"


def test_link_on_its_own_line_is_never_read_digit_by_digit():
    # A reply's task-tracker link sat on a line of its own, was the
    # whole piece, and was sent to speech as is.
    text = ("Parked for now. The V3 shelf label fix is written and waits on feat/catalogue-import.\n\n"
            f"{TRACKER}\n\nHow is the spring issue coming along?")
    assert speak(text) == ["Parked for now.", "The V three shelf label fix is written and waits on feat/catalogue-import.",
                           "link to example.com", "How is the spring issue coming along?"]
    assert speak(f"The task: {TRACKER}.\n") == ["The task: link to example.com."]


def test_noise_said_short():
    from app.chunker import clean_noise as c  # before spelling (test_spoken.py)
    assert c("Session aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee is live.") == "Session an id is live."
    assert c("Commit 0b6d289 landed.") == "Commit 0b6d landed."
    assert c("Build 2611181450 is out.") == "Build a long number is out."
    assert c("Run `ssh -T git@github.com` first.") == "Run a command first."
    assert c("Use `npm test`, then `./run.sh --now`.") == "Use a command, then a command."
    assert c("Run `scripts/deploy_all.sh` now.") == "Run deploy_all.sh now."
    assert c("Read `/Users/alex/code/AgentOperator/docs/wiki/LESSONS.md` first.") == "Read LESSONS.md first."
    assert c("The file /tmp/claude-501/x/1795044806.json is big.") == "The file a file path is big."
    assert c("Remote is git@github.com:your-org/AgentOperator.git now.") == "Remote is a git address now."
    assert c("See github.com/your-org/AgentOperator for it.") == "See link to github.com for it."
    assert c("Open www.example.co.uk/a/b today.") == "Open link to example.co.uk today."
    # The same link merges only when nothing but a space or comma sits between.
    assert c("Both https://a.com/x and https://a.com/y here.") == "Both link to a.com and link to a.com here."
    assert c("Both https://a.com/x, https://a.com/y here.") == "Both link to a.com here."


def test_audit_over_reach_fixed():
    # Word lists and dates are not paths, image names are never dropped, a bare ">" or "->" is
    # not a command, and repeats do not merge across "and".
    from app.chunker import clean_noise as c
    assert c("DevBot on workmac/studiomac/travelmac.") == "DevBot on workmac, studiomac, travelmac."
    assert c("Today is 3/14/2027.") == "Today is 3/14/2027."
    assert c("The branch fix/ble/scan-retry.") == "The branch fix, ble, scan-retry."
    assert c("The 1/2.5 ratio, v1/v2.0.") == "The 1/2.5 ratio, v1/v2.0."
    assert c("Edit screenshot.png and Rye-Tray.jpg please") == "Edit an image and an image please"
    assert c("Use `count > 0` and `a -> b` and `x => y`.") == "Use count > 0 and a -> b and x => y."
    assert c("Edit voice/bridge/app/chunker.py and ~/a/b now.") == "Edit chunker.py and b now."
    assert c("Run `tail -n 5 log` and `npm test`.") == "Run a command and a command."


def test_noise_rules_keep_what_is_worth_hearing():
    from app.chunker import clean_noise as c
    for t in ["Label $47 at 4:35 PM, 90% at 1.25x.", "Use main and lockCueMode.",
              "Pi is 3.14159265 and 1,234,567 people came.", "Call 555-123-4567 today.",
              "Flag --now is banned.", "V2 and V3 on feat/catalogue-import, 24/7.", "Email a@b.com now.",
              "Ticket 123456 is open."]:
        assert c(t) == t
    assert c("Use `main` and `lockCueMode`.") == "Use main and lockCueMode."
    assert c("Tag $1234567 kept.") == "Tag $1234567 kept."  # a currency sign is not a long number


def test_code_block_still_a_marker():
    assert speak("Run:\n```bash\nssh -T git@github.com\nscripts/deploy_all.sh\n```\nDone.\n") == [
        "Run:", "A bash code block, 2 lines, is in the message.", "Done."]


def test_repeated_link_lines_said_once():
    assert speak("https://a.com/1\nhttps://a.com/2\nhttps://a.com/3\nhttps://b.com/4\nDone.\n") == [
        "link to a.com", "link to b.com", "Done."]
