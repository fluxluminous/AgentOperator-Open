// The catch-up summary bubble of a pile of unseen replies (2026-12-05): finding the pile's
// bubbles, what the bubble shows, what the arrival says, and how long the bubble stays. pile.js.
import test from "node:test";
import assert from "node:assert/strict";
import { belongs, matchBubbles, bubbleView, bubbleText, shownSentences, keepShown, arrivalSpeaks, words } from "../pile.js";
import { planFrom } from "../replay.js";

const TURNS = [
  { turn_id: "ext-a", text: "The nightly build failed on the lint step in two files. I fixed both and pushed the fix to main." },
  { turn_id: "ext-b", text: "Should I turn on the stricter lint rule for the whole repo?" },
  { turn_id: "ext-c", text: "The rerun passed. Deploy to the test Mac finished in 40 seconds." },
];

const PILE = {
  hash: "h1", count: 3, needs: true, state: "ready",
  turns: TURNS.map((t, i) => ({ ...t, headline: ["The nightly build failed on the lint step in two files.", "Should I turn on the stricter lint rule for the whole repo?", "The rerun passed."][i] })),
  // as the bridge makes it (pilesum.py shape): one order, the brief summary first, the question last
  summary: { text: "The build is fixed and deployed. Should I turn on the stricter lint rule?",
             spoken: "The build is fixed and deployed. Should I turn on the stricter lint rule?" },
};

test("words folds markdown and punctuation", () => {
  assert.deepEqual(words("**Fixed** `lint.py`, and pushed!"), ["fixed", "and", "pushed"]);
});

test("a markdown bubble belongs to its spoken reply", () => {
  assert.ok(belongs("The **nightly build** failed on the `lint` step in two files.", TURNS[0].text));
  assert.ok(!belongs("Something else entirely about the weather today.", TURNS[0].text));
  assert.ok(belongs("Done.", "Done. The logs are clean."));
  assert.ok(!belongs("", TURNS[0].text));
});

test("matching: only after his last message; live bubbles by turn id, history by words, in order", () => {
  const bubbles = [
    { mine: false, turnId: null, text: "The rerun passed. Deploy to the test Mac finished in 40 seconds." }, // before his message: not the pile's
    { mine: true, turnId: null, text: "" },
    { mine: false, turnId: null, text: "The nightly build failed on the lint step in two files." },
    { mine: false, turnId: null, text: "I fixed both and pushed the fix to main." }, // a second block of the same reply
    { mine: false, turnId: "ext-b", text: "Should I turn on the stricter lint rule for the whole repo?" },
    { mine: false, turnId: "other", text: "The rerun passed." }, // a live reply of another turn
    { mine: false, turnId: null, text: "The rerun passed. Deploy to the test Mac finished in 40 seconds." },
  ];
  assert.deepEqual(matchBubbles(bubbles, TURNS), [
    { index: 2, turn_id: "ext-a" }, { index: 3, turn_id: "ext-a" }, { index: 4, turn_id: "ext-b" }, { index: 6, turn_id: "ext-c" },
  ]);
  assert.deepEqual(matchBubbles([], TURNS), []);
});

test("the bubble shows the summary when ready, else the headlines", () => {
  assert.deepEqual(bubbleView(PILE), { kind: "summary", text: PILE.summary.text, lines: [] });
  for (const state of ["making", "fallback"]) {
    const v = bubbleView({ ...PILE, state, summary: null });
    assert.equal(v.kind, "headlines");
    assert.equal(v.lines.length, 3);
    // Since Dec 6, 6:17 PM a headline is about eight words (a stand-in until the summary comes).
    assert.equal(v.lines[1], "Should I turn on the stricter lint rule...");
  }
  assert.equal(bubbleView(null), null);
});

test("the summary in sentences, as shown and as said: the question last", () => {
  const s = shownSentences(PILE);
  assert.deepEqual(s, ["The build is fixed and deployed.", "Should I turn on the stricter lint rule?"]);
  assert.equal(s.join(" "), PILE.summary.text);
  assert.ok(arrivalSpeaks(PILE));
  assert.deepEqual(shownSentences({ ...PILE, state: "making" }), []);
  assert.ok(arrivalSpeaks({ ...PILE, state: "fallback", summary: null }), "the headlines are said too, with the summary");
  assert.ok(!arrivalSpeaks({ ...PILE, count: 2 })); // never under three
  assert.ok(!arrivalSpeaks(null));
  // (ARRIVAL_WAIT_MS is gone since the summary overhaul: an arrival never waits for a summary.)
});

test("the bubble stays after the pile is heard, until he writes or its replies are gone", () => {
  assert.equal(keepShown(PILE, null, { matched: 3 }), PILE);
  assert.equal(keepShown(PILE, null, { matched: 3, mineAfter: true }), null);
  assert.equal(keepShown(PILE, null, { matched: 0 }), null);
  const next = { ...PILE, hash: "h2" };
  assert.equal(keepShown(PILE, next, { matched: 3 }), next);
  assert.equal(keepShown(null, null), null);
});

// Dec 6 (his words: [the owner's words, omitted]
// ): the bubble is an ordinary reply bubble; its play text
// is what it shows, and its sentences are said in that order, highlighted in place.
test("the bubble's text: the summary, else the headlines as a list", () => {
  assert.equal(bubbleText(PILE), PILE.summary.text);
  assert.equal(bubbleText({ ...PILE, state: "making" }), "- The nightly build failed on the lint step...\n- Should I turn on the stricter lint rule...\n- The rerun passed.");
  assert.equal(bubbleText(null), "");
});

// Dec 6, 2:46:24 AM (client.log, the phone): Lightning round moved him to CoinBot (dc83b964) and the
// arrival said pile 311043573adf6e327b55; its first clip was 84 characters, the bubble's SECOND
// sentence, because the arrival said the spoken form (what changed first, the question last) while
// the bubble showed the question first. Since Dec 6 the bridge makes one order (question last) for both. Casey: [the owner's words, omitted]
// 
test("Dec 6 CoinBot: every playback of the summary starts at the bubble's first sentence", () => {
  const NEEDS = "Should the three held purchases, totaling five thousand four hundred eighty two dollars and mostly the Smart Glass order on your personal card, count as business costs of Infinity Room?";
  // the same pile as the bridge shapes it since Dec 6: at most two sentences, then the question last;
  // text and spoken are one string, so there is no other order to start from
  const CHANGED = "All three reviews and both second looks passed, with fixes made and re-tested clean. The numbers match your project pages on all 171 projects.";
  const one = `${CHANGED} ${NEEDS}`;
  const pile = { hash: "311043573adf6e327b55", count: 5, state: "ready", summary: { text: one, spoken: one, needs: NEEDS, changed: CHANGED } };
  const shown = bubbleText(pile);
  const s = shownSentences(pile);
  assert.equal(s.length, 3);
  assert.ok(s[0].startsWith("All three reviews") && shown.startsWith(s[0]));
  assert.equal(s[s.length - 1], NEEDS); // the question last, as shown and as said
  assert.equal(planFrom([shown], 0, 0)[0].start, 0);
  assert.deepEqual(shownSentences({ ...pile, state: "making" }), []);
});
