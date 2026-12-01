import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fakeClient, fakeDart, quietLog } from "./test-fakes.test.js";
import type { RunResult } from "./reproduction.js";

// Baselines are written under HOME: point it at a temp dir BEFORE loading.
process.env.HOME = mkdtempSync(join(tmpdir(), "medic-test-"));
const { judge, reproduce, runInteractionSteps, verifyAfterReload, waitForStableUi } = await import("./reproduction.js");

const tapX = [{ action: "tap" as const, key: "x" }];

function app(marionette = fakeClient(() => "ok"), dart = fakeDart()) {
  return { marionette: marionette.client, dartMcp: dart.client, appUri: "ws://app", appPath: "/app", log: quietLog };
}

const taps = (m: ReturnType<typeof fakeClient>) => m.calls.filter((c) => c.name === "tap").length;

test("a step waits for the element, then acts once", async () => {
  let polls = 0;
  const m = fakeClient((name) => (name === "get_interactive_elements" && ++polls < 3 ? "empty" : 'Key: "x"'));
  await runInteractionSteps(m.client, tapX, 1000, 1);
  assert.equal(polls, 3);
  assert.equal(taps(m), 1);
});

test("a failing step is tried at most twice, and other errors only once", async () => {
  const gone = fakeClient((name) => (name === "tap" ? { error: "Element not found" } : "empty"));
  await assert.rejects(runInteractionSteps(gone.client, tapX, 20, 5), /not found/);
  assert.equal(taps(gone), 2);

  const broken = fakeClient((name) => (name === "tap" ? { error: "Not connected to any app" } : 'Key: "x"'));
  await assert.rejects(runInteractionSteps(broken.client, tapX, 20, 5), /Not connected/);
  assert.equal(taps(broken), 1);
});

test("waitForStableUi rides out early errors but not permanent ones", async () => {
  let n = 0;
  const m = fakeClient(() => (++n < 3 ? { error: "restarting" } : "screen"));
  assert.equal(await waitForStableUi(m.client, 1000, 1), "screen");
  const dead = fakeClient(() => ({ error: "dead" }));
  await assert.rejects(waitForStableUi(dead.client, 30, 5), /dead/);
});

const run = (...rules: string[]): RunResult => ({
  anomalyDetected: rules.length > 0,
  signals: rules.map((rule) => ({ rule, description: "" })),
  interactiveElements: "",
  networkActivity: "",
  nativeLog: "",
});

test("verdict: the same rule must fire in every run", () => {
  assert.deepEqual(judge([run("a"), run("a"), run("a", "b")]), { reproductionCount: 3, verdict: "confirmed" });
  assert.equal(judge([run("a"), run("b"), run("c")]).verdict, "not-reproduced");
  assert.equal(judge([run(), run(), run()]).verdict, "not-reproduced");
  assert.equal(judge([run("a"), run("a", "step-failed"), run("a")]).verdict, "inconclusive");
  assert.equal(judge([run("a@x"), run("a@x", "step-failed@y"), run("a@x")]).verdict, "inconclusive", "tagged by app");
  assert.equal(judge([run("a@x"), run("a@y"), run("a@x")]).verdict, "not-reproduced", "same rule, different apps");
});

test("verify ignores errors raised before it was called", async () => {
  const result = await verifyAfterReload(app(undefined, fakeDart(["old crash"])), undefined, "hot_reload", undefined);
  assert.equal(result.fixed, true);
});

test("a failed hot reload is never reported as fixed", async () => {
  const m = fakeClient((name) => (name === "hot_reload" ? { error: "Hot reload failed" } : "ok"));
  await assert.rejects(verifyAfterReload(app(m), undefined, "hot_reload", undefined), /Hot reload failed/);
});

test("a replay step that fails means not fixed", async () => {
  const m = fakeClient((name) => (name === "tap" ? { error: "Not connected" } : 'Key: "x"'));
  const result = await verifyAfterReload(app(m), undefined, "hot_restart", tapX);
  assert.equal(result.fixed, false);
  assert.equal(result.signals[0].rule, "step-failed");
});

test("reproduce restarts before every run, including the first", async () => {
  const m = fakeClient(() => 'Key: "x"');
  const result = await reproduce(app(m), tapX, undefined);
  const order = m.calls.map((c) => c.name).filter((n) => n !== "get_interactive_elements");
  assert.deepEqual(order, Array(3).fill(["hot_restart", "hot_restart", "tap"]).flat());
  assert.equal(result.verdict, "not-reproduced");
});
