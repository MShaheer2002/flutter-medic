import assert from "node:assert/strict";
import { test } from "node:test";

import {
  centerOf, centerOfFrame, findIosNode, findTappableNode, parseBounds, parseIosUiNodes, parseUiNodes, tappableLabels,
} from "./native-tap.js";

test("android: a plain button carries both the text and the click", () => {
  const xml =
    '<hierarchy><node text="" class="a" bounds="[0,0][1080,2400]">' +
    '<node text="Allow" class="b" clickable="true" bounds="[100,200][300,260]" />' +
    '<node text="Deny" content-desc="" class="c" clickable="true" bounds="[400,200][600,260]" />' +
    "</node></hierarchy>";
  const match = findTappableNode(parseUiNodes(xml), "allow");
  assert.equal(match?.text, "Allow");
  assert.deepEqual(centerOf(match.bounds), { x: 200, y: 230 });
});

// Android's list-row pattern: the text sits in a non-clickable child, and a
// second, larger clickable ancestor further up must NOT be picked.
test("android: taps the smallest clickable ancestor of a list row", () => {
  const xml =
    '<hierarchy><node text="" class="root" clickable="false" bounds="[0,0][720,2400]">' +
    '<node text="" class="scrollview" clickable="true" bounds="[0,400][720,2000]">' +
    '<node text="" class="container" resource-id="container" clickable="true" bounds="[48,500][672,628]">' +
    '<node text="Test Account" class="name" clickable="false" bounds="[161,528][352,568]" />' +
    '<node text="test@example.com" class="email" clickable="false" bounds="[161,570][450,600]" />' +
    "</node></node></node></hierarchy>";
  const match = findTappableNode(parseUiNodes(xml), "Test Account");
  assert.equal(match?.text, "", "should tap the clickable container, not the text node itself");
  assert.deepEqual(match && parseBounds(match.bounds), { x1: 48, y1: 500, x2: 672, y2: 628 });
});

// Modelled on the ASWebAuthenticationSession consent sheet.
test("ios: the label sits directly on the node", () => {
  const json = JSON.stringify([
    { AXLabel: "Cancel", frame: { x: 100, y: 400, width: 120, height: 50 }, enabled: true },
    { AXLabel: "Continue", frame: { x: 300, y: 400, width: 120, height: 50 }, enabled: true },
  ]);
  const match = findIosNode(parseIosUiNodes(json), "continue");
  assert.equal(match?.label, "Continue");
  assert.deepEqual(match.frame && centerOfFrame(match.frame), { x: 360, y: 425 });
});

const button = (text: string, x: number) => `<node text="${text}" clickable="true" bounds="[${x},0][${x + 10},10]" />`;

test("android: 'Allow' never lands on 'Don't allow', in either order", () => {
  for (const xml of [button("Don&apos;t allow", 0) + button("Allow", 20), button("Allow", 20) + button("Don’t allow", 0)]) {
    assert.equal(findTappableNode(parseUiNodes(xml), "Allow")?.text, "Allow");
    assert.match(findTappableNode(parseUiNodes(xml), "Don't allow")!.text, /^Don.t allow$/);
  }
});

test("android: a substring must point at exactly one element", () => {
  const nodes = parseUiNodes(button("While using the app", 0) + button("Only this time", 20));
  assert.equal(findTappableNode(nodes, "while using")?.text, "While using the app");
  assert.throws(() => findTappableNode(nodes, "i"), /matches several.*While using the app.*Only this time/);
  assert.equal(findTappableNode(nodes, "nothing"), undefined);
});

test("android: XML entities are decoded", () => {
  const nodes = parseUiNodes(button("Terms &amp; OK", 0));
  assert.equal(findTappableNode(nodes, "Terms & OK")?.text, "Terms & OK");
});

test("ios: exact label wins and ambiguity throws", () => {
  const at = (AXLabel: string, x: number) => ({ AXLabel, frame: { x, y: 0, width: 1, height: 1 } });
  const nodes = parseIosUiNodes(JSON.stringify([at("Don’t Allow", 0), at("Allow", 5), at("Allow Once", 9)]));
  assert.equal(findIosNode(nodes, "allow")?.label, "Allow");
  assert.throws(() => findIosNode(nodes, "all"), /matches several/);
});

// Android's runtime permission dialog (API 33+): no button is called just "Allow".
test("android: 'Allow' never falls back to 'Don't allow'", () => {
  const dialog = parseUiNodes(button("While using the app", 0) + button("Only this time", 20) + button("Don&apos;t allow", 40));
  assert.equal(findTappableNode(dialog, "Allow"), undefined);
  assert.equal(findTappableNode(dialog, "Don't allow")?.text, "Don't allow");
  assert.equal(findTappableNode(dialog, "deny"), undefined);
  assert.deepEqual(tappableLabels(dialog), ["While using the app", "Only this time", "Don't allow"]);
  assert.equal(findTappableNode(dialog, "while using")?.text, "While using the app");
});

test("ios: 'Allow' is ambiguous between Allow Once and Allow While Using, never Don't Allow", () => {
  const at = (AXLabel: string, x: number) => ({ AXLabel, frame: { x, y: 0, width: 1, height: 1 } });
  const nodes = parseIosUiNodes(JSON.stringify([at("Allow Once", 0), at("Allow While Using App", 5), at("Don’t Allow", 9)]));
  assert.throws(() => findIosNode(nodes, "allow"), /Allow Once.*Allow While Using App/);
  assert.equal(findIosNode(nodes, "don't allow")?.label, "Don’t Allow");
});
