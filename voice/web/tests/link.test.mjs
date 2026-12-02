// node voice/web/tests/link.test.mjs
import assert from "node:assert/strict";
import { agentNote, linkLine, linkRefusal, NATIVE, planApply } from "../link.js";

assert.equal(linkLine(null), "");
assert.equal(linkLine({ switch: false, enabled: false, line: "Off" }), "Off. This iPhone reaches your Mac over Tailscale.");
// No Mac address in this copy: the plain line only, never Tailscale.
assert.equal(linkLine({ address: false, switch: true, enabled: true, line: "Connected to studio" }), "Connected to studio.");
assert.equal(linkLine({ switch: true, enabled: false }), "On the next time the app starts.");
assert.equal(linkLine({ switch: false, enabled: true, line: "Tailscale" }), "Off the next time the app starts.");
assert.equal(linkLine({ switch: true, enabled: true, line: "Direct to studiomac, 12 ms" }), "Direct to studiomac, 12 ms.");
assert.equal(linkLine({ enabled: true, line: "Tailscale" }), "Tailscale.");

// Agents' Connection changes (bridge settings.py link_refusal says the same): checked here
// again with the phone's live state before the plugin applies them.
const UP = { switch: true, enabled: true, mode: "auto", state: "direct", tailscale: true, macs: [{ id: "m1", name: "Mac" }], keepAwake: true };
assert.equal(linkRefusal("linkMode", "link", UP), null);
assert.match(linkRefusal("linkMode", "link", { ...UP, macs: [] }), /paired Mac/);
assert.match(linkRefusal("linkMode", "link", { ...UP, state: "connecting" }), /no fallback/);
assert.equal(linkRefusal("linkMode", "link", { ...UP, switch: false, state: "off" }), null, "the switch off: the route waits, harmless");
assert.match(linkRefusal("linkEnabled", true, { ...UP, switch: false, mode: "link", state: "off" }), /no fallback/);
assert.match(linkRefusal("linkEnabled", false, { ...UP, tailscale: false }), /Tailscale is not answering/);
assert.match(linkRefusal("linkMode", "tailscale", { ...UP, tailscale: false }), /Tailscale is not answering/);
assert.equal(linkRefusal("linkMode", "auto", { ...UP, tailscale: false }), null);
assert.equal(linkRefusal("linkMode", "tailscale", UP), null);
assert.match(linkRefusal("linkMode", "warp", UP), /Not a route/);
assert.match(linkRefusal("keepAwake", false, { ...UP, keepAwake: undefined }), /cannot set/);
assert.equal(linkRefusal("keepAwake", false, UP), null);
assert.match(linkRefusal("linkMode", "auto", null), /not known/);
// the plan: the route before the switch, a value already in place skipped, refusals named
const steps = planApply({ linkEnabled: false, linkMode: "tailscale", keepAwake: true }, { ...UP, tailscale: false });
assert.deepEqual(steps.map((s) => s.key), ["linkMode", "linkEnabled"]);
assert.ok(steps.every((s) => s.refuse));
assert.deepEqual(planApply({ linkMode: "link" }, UP), [{ key: "linkMode", value: "link", refuse: null }]);
assert.deepEqual(planApply({}, UP), []);
assert.deepEqual(planApply(null, UP), []);
// pairing and removal are not native keys: never applied from the bridge
assert.deepEqual(Object.keys(NATIVE).sort(), ["keepAwake", "linkEnabled", "linkMode"]);
assert.deepEqual(planApply({ linkStatus: { macs: [] }, macs: [] }, UP), []);
// the note under Connection when an agent set the switch or the route
assert.equal(agentNote({ linkMode: { value: "link", by: "agent:operator", pending: true } }), "Route Link only: asked by operator, not applied yet.");
assert.equal(agentNote({ linkMode: { value: "link", by: "agent:operator", applied: 5 } }), "Route Link only: set by operator.");
assert.equal(agentNote({ linkEnabled: { value: true, by: "dev-x", error: "No.", refused: { value: false, by: "agent:op" } } }), "Not applied (asked by op): No.");
assert.equal(agentNote({ linkMode: { value: "auto", by: "dev-x" }, keepAwake: { value: false, by: "agent:op", applied: 1 } }), "");
assert.equal(agentNote(undefined), "");
console.log("link.test: 33 ok");
