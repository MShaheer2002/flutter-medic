import assert from "node:assert/strict";
import { test } from "node:test";

import { detectMissingExpectedElement, detectNativeLogException, detectRuntimeException } from "./anomaly-detection.js";
import { filterIosErrors } from "./ios-support.js";

test("no runtime errors is not a signal", () => {
  assert.equal(detectRuntimeException(""), null);
  assert.equal(detectRuntimeException("No runtime errors found."), null);
  assert.equal(detectRuntimeException("Found 1 error:\nStateError")?.rule, "runtime-exception");
});

test("an expected key is not satisfied by visible text", () => {
  assert.ok(detectMissingExpectedElement('Type: Text, Text: "home"', "home"));
  assert.equal(detectMissingExpectedElement('Type: Column, Key: "home"', "home"), null);
});

test("ordinary iOS log lines are not exceptions", () => {
  const log = [
    "Timestamp               Ty Process[PID:TID]",
    "2026-12-01 10:00:00.100 Df Runner[1:2] normal boot message",
    "2026-12-01 10:00:00.200 Df Runner[1:2] another line",
  ].join("\n");
  assert.equal(detectNativeLogException(filterIosErrors(log)), null);
});

test("an iOS unhandled exception keeps its whole stack", () => {
  const log = [
    "2026-12-01 10:00:00.100 Df Runner[1:2] before",
    "2026-12-01 10:00:00.200 E  Runner[1:2] [ERROR:flutter/runtime/x.cc(40)] Unhandled Exception: Bad state",
    "#0      main.<anonymous closure>",
    "#1      _rootRun",
    "#2      _CustomZone.run",
    "2026-12-01 10:00:00.300 Df Runner[1:2] after",
  ].join("\n");
  const filtered = filterIosErrors(log);
  assert.match(filtered, /Bad state/);
  assert.match(filtered, /#2 +_CustomZone\.run/);
  assert.doesNotMatch(filtered, /before|after/);
});

test("a runtime exception is described by its message, not by internal ids", () => {
  const dump = (id: number) =>
    `Found 1 error:\n\n{type: Event, isolateGroup: {id: isolateGroups/${id}, name: main.dart}, extensionData: {properties: [` +
    `{description: The following StateError was thrown while handling a gesture:, type: ErrorDescription}, ` +
    `{description: Bad state: accept crashed, type: ErrorSummary, level: summary}]}}`;
  const a = detectRuntimeException(dump(111))!;
  const b = detectRuntimeException(dump(222))!;
  assert.equal(a.description, "A runtime exception was detected: Bad state: accept crashed");
  assert.equal(a.description, b.description, "two runs of one bug read the same");
  assert.match(detectRuntimeException("Found 1 error:\nsomething odd")!.description, /something odd/);
  // real messages contain braces
  const braces = "{description: The following _Exception was thrown:, type: ErrorDescription}, {description: Exception: Element matching {key: nope} not found, type: ErrorSummary}";
  assert.equal(detectRuntimeException(braces)!.description, "A runtime exception was detected: Exception: Element matching {key: nope} not found");
});
