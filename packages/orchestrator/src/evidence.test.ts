import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { AppLog } from "./app-log.js";
import { assertOneSelector, enterTextInto, parseTextFields } from "./interaction.js";
import { getMainIsolateId, getNetworkActivity } from "./mcp-clients.js";
import { checkPng } from "./screenshot.js";
import { fakeClient } from "./test-fakes.test.js";

test("app log: split lines and characters, only what is new, capped", async () => {
  const log = new AppLog();
  const stream = new PassThrough();
  log.follow(stream);
  const bytes = Buffer.from("flutter: [WARN] café ☕ failed\nsecond ");
  for (let i = 0; i < bytes.length; i++) stream.write(bytes.subarray(i, i + 1));
  stream.write("half\n");
  await new Promise((r) => setImmediate(r));
  assert.equal(log.take(), "flutter: [WARN] café ☕ failed\nsecond half");
  assert.equal(log.take(), "");

  for (let i = 0; i < 6000; i++) stream.write(`line ${i}\n`);
  await new Promise((r) => setImmediate(r));
  const lines = log.take().split("\n");
  assert.equal(lines[0], "(5500 earlier lines omitted)");
  assert.equal(lines.length, 501);
  assert.equal(lines.at(-1), "line 5999");
});

test("exactly one selector", () => {
  assertOneSelector({ coordinates: { x: 1, y: 1 } });
  assertOneSelector({ key: "a", focused: false });
  assert.throws(() => assertOneSelector({}), /got none/);
  assert.throws(() => assertOneSelector({ key: "a", text: "b" }), /got key and text/);
});

// Lines as Marionette 0.7 prints them (captured live).
const line = (extra: string, y: number) =>
  `Type: TextField, ${extra}bounds: {"x":0,"y":${y},"width":400,"height":48}`;
const screen = (values: Record<string, string> = {}) =>
  [
    'Type: Text, Text: "Pickup", bounds: {"x":0,"y":0,"width":400,"height":20}',
    ...[["Pickup", 100], ["Dropoff", 200]].map(([label, y]) =>
      line(`${values[label] ? `Text: "${values[label]}", ` : ""}obscureText: "false", label: "${label}", `, Number(y)),
    ),
    line('obscureText: "true", label: "Secret", ', 300),
    'Type: ElevatedButton, Key: "go", bounds: {"x":0,"y":400,"width":100,"height":48}',
  ].join("\n");

/** A screen where typing goes to whichever field was last tapped, like the real one. */
function fields(landsIn?: string) {
  const values: Record<string, string> = {};
  let focus = "";
  return fakeClient((name, args) => {
    if (name === "get_interactive_elements") return screen(values);
    if (name === "tap") focus = args.coordinates.y < 150 ? "Pickup" : args.coordinates.y < 250 ? "Dropoff" : "Secret";
    if (name === "enter_text") values[landsIn ?? focus] = args.input;
    return "ok";
  });
}

test("parses fields with label and value", () => {
  assert.deepEqual(parseTextFields(screen({ Pickup: "a, b" })).map((f) => [f.label, f.value, f.obscured]), [
    ["Pickup", "a, b", false],
    ["Dropoff", undefined, false],
    ["Secret", undefined, true],
  ]);
});

test("types into an unkeyed field by label or coordinates, and verifies it", async () => {
  for (const selector of [{ text: "dropoff" }, { coordinates: { x: 5, y: 220 } }]) {
    const m = fields();
    assert.deepEqual(await enterTextInto(m.client, selector, "Home", 0), { verified: true });
    assert.deepEqual(m.calls.find((c) => c.name === "enter_text")!.args, { focused_element: true, input: "Home" });
  }
  assert.deepEqual(await enterTextInto(fields().client, { text: "Secret" }, "pw", 0), { verified: false });
});

test("never types when the target is not a text field", async () => {
  for (const selector of [{ coordinates: { x: 5, y: 420 } }, { type: "ElevatedButton" }, { text: "Go" }, { type: "TextField" }]) {
    const m = fields();
    await assert.rejects(enterTextInto(m.client, selector, "x", 0), /text field/);
    assert.deepEqual(m.calls.filter((c) => c.name !== "get_interactive_elements"), []);
  }
});

test("text landing in another field is an error", async () => {
  await assert.rejects(enterTextInto(fields("Pickup").client, { text: "Dropoff" }, "Home", 0), /different field/);
});

test("a key goes straight to Marionette", async () => {
  const m = fields();
  await enterTextInto(m.client, { key: "k" }, "v", 0);
  assert.deepEqual(m.calls.map((c) => c.name), ["enter_text"]);
});

test("the UI isolate is picked over a background one", async () => {
  const dart = fakeClient((_n, args) => {
    if (args.method === "getVM") return JSON.stringify({ isolates: [{ id: "bg", name: "background" }, { id: "ui", name: "main" }] });
    return JSON.stringify({ extensionRPCs: args.isolateId === "ui" ? ["ext.flutter.marionette.getLogs"] : [] });
  });
  assert.equal(await getMainIsolateId(dart.client, "ws://app"), "ui");
});

test("the network cursor is passed to the profiler", async () => {
  const dart = fakeClient((_n, args) => {
    if (args.method === "getVM") return JSON.stringify({ isolates: [{ id: "ui", name: "main" }] });
    if (args.method === "ext.dart.io.getHttpProfile") return JSON.stringify({ timestamp: 9, requests: [] });
    return "{}";
  });
  await getNetworkActivity(dart.client, "ws://app", false, 5);
  const profile = dart.calls.find((c) => c.args.method === "ext.dart.io.getHttpProfile")!;
  assert.deepEqual(profile.args.arguments, { updatedSince: 5 });
});

test("a screenshot must be a PNG", () => {
  assert.throws(() => checkPng(Buffer.from("error: closed")), /did not return a PNG/);
});
