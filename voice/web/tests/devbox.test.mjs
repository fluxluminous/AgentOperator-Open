// node web/tests/devbox.test.mjs: Settings' Developer box (devbox.js) with a tiny fake DOM.
import assert from "node:assert/strict";
import { tidy, DEV_IDS } from "../devbox.js";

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
const flic = card.appendChild(node("flicSection"));
tidy(card, box);
assert.deepEqual(card.kids.map((k) => k.id), ["listening", "buttonsSection", "devSection"], "dev sections leave the card, the box is last");
assert.deepEqual(box.kids.map((k) => k.id), ["bleLabSection", "flicSection"]);
assert.equal(lab.parentNode, box);
assert.equal(flic.parentNode, box);
assert.equal(buttons.parentNode, card, "the Buttons grid is not moved");
tidy(card, box);
assert.deepEqual(card.kids.map((k) => k.id), ["listening", "buttonsSection", "devSection"], "a second pass changes nothing");
assert.ok(!DEV_IDS.includes("buttonsSection") && !DEV_IDS.includes("alwaysOnSection"), "Buttons and the audio pickers stay where he finds them");
tidy(null, box); // no card: nothing happens
console.log("devbox ok");
