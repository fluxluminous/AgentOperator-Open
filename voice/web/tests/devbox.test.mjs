// node web/tests/devbox.test.mjs: Settings' Developer box (devbox.js) with a tiny fake DOM.
import assert from "node:assert/strict";
import { tidy, DEV_IDS, TAIL_ID } from "../devbox.js";

function node(id = "") {
  const n = {
    id,
    parentNode: null,
    kids: [],
    get children() {
      return n.kids;
    },
    get lastElementChild() {
      return n.kids[n.kids.length - 1] || null;
    },
    appendChild(c) {
      if (c.parentNode) c.parentNode.kids = c.parentNode.kids.filter((k) => k !== c);
      c.parentNode = n;
      n.kids.push(c);
      return c;
    },
  };
  return n;
}

const card = node("card");
const box = node("devSection");
const listening = node("listening");
card.appendChild(listening);
card.appendChild(box);
const lab = card.appendChild(node("bleLabSection"));
const buttons = card.appendChild(node("buttonsSection"));
const flic = card.appendChild(node("linkSection")); // Dec 12: only the lab and the connection tests stay in the box
tidy(card, box);
assert.deepEqual(card.kids.map((k) => k.id), ["listening", "buttonsSection", "devSection"], "dev sections leave the card, the box is last");
assert.deepEqual(box.kids.map((k) => k.id), ["bleLabSection", "linkSection"]);
assert.equal(lab.parentNode, box);
assert.equal(flic.parentNode, box);
assert.equal(buttons.parentNode, card, "the Buttons grid is not moved");
tidy(card, box);
assert.deepEqual(card.kids.map((k) => k.id), ["listening", "buttonsSection", "devSection"], "a second pass changes nothing");
assert.ok(!DEV_IDS.includes("buttonsSection") && !DEV_IDS.includes("alwaysOnSection"), "Buttons and the audio pickers stay where he finds them");
assert.deepEqual(DEV_IDS, ["bleLabSection", "linkSection"], "Dec 12: Flic, Lock screen, clips and Action timing sit in Advanced, open to anyone");
const card2 = node("card");
const box2 = node("devSection");
card2.appendChild(node("listening"));
card2.appendChild(node("devModeSection"));
card2.appendChild(box2);
card2.appendChild(node("placesSection"));
card2.appendChild(node("linkSection"));
tidy(card2, box2);
assert.deepEqual(card2.kids.map((k) => k.id), ["listening", "placesSection", "devModeSection", "devSection"], "the Developer mode row stays just above the box, both last");
tidy(card2, box2);
assert.deepEqual(card2.kids.map((k) => k.id), ["listening", "placesSection", "devModeSection", "devSection"], "stable");
assert.equal(TAIL_ID, "devModeSection");
tidy(null, box); // no card: nothing happens
console.log("devbox ok");
