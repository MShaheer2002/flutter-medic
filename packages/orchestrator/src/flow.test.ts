import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { flowSessionIds, reproduceFlow, type FlowStep } from "./flow.js";
import { formatTimeline, timelineEntries } from "./log-correlation.js";
import { measureClockOffsetMs } from "./platform-support.js";
import { generateFlowReport } from "./report.js";
import { fakeClient, quietLog, type Handler } from "./test-fakes.test.js";

process.env.HOME = mkdtempSync(join(tmpdir(), "medic-home-"));

/** A tiny two-app world: the rider's "book" makes a "request" appear for the driver. */
function world(options: { propagate?: boolean; driverCrashRuns?: number[]; riderMissingKey?: boolean } = {}) {
  const log: string[] = [];
  const state = { booked: false, accepted: false, run: 0 };
  const screen = (id: "rider" | "driver") => {
    const keys = [
      ...(id === "driver" && state.booked && options.propagate !== false ? ['Key: "request"'] : []),
      ...(id === "rider" && state.accepted && !options.riderMissingKey ? ['Key: "accepted"'] : []),
      'Key: "book"',
      'Key: "accept"',
    ];
    return keys.map((k) => `Type: Button, ${k}, bounds: {"x":0,"y":0,"width":9,"height":9}`).join("\n");
  };
  const marionette = (id: "rider" | "driver"): Handler => (name, args) => {
    log.push(`${id}:${name}${args.key ? `(${args.key})` : ""}`);
    if (name === "hot_restart" && id === "rider") Object.assign(state, { booked: false, accepted: false });
    if (name === "tap" && args.key === "book") state.booked = true;
    if (name === "tap" && args.key === "accept") state.accepted = true;
    if (name === "get_interactive_elements") return screen(id);
    return "ok";
  };
  const dart = (id: "rider" | "driver") =>
    fakeClient((name, args) => {
      if (name === "get_runtime_errors") return id === "driver" && options.driverCrashRuns?.includes(state.run) ? "Found 1 error:\nStateError" : "No runtime errors found.";
      if (args.method === "getVM") return JSON.stringify({ isolates: [{ id: "i", name: "main" }] });
      if (args.method === "getIsolate") return JSON.stringify({ extensionRPCs: ["ext.flutter.marionette.getLogs"] });
      if (args.method === "ext.dart.io.getHttpProfile") return JSON.stringify({ requests: [] });
      return "{}";
    });
  const app = (id: "rider" | "driver") => {
    const m = fakeClient(marionette(id));
    return { marionette: m.client, dartMcp: dart(id).client, appUri: "ws://app", appPath: "/app", log: quietLog, deviceId: id };
  };
  // the world counts runs by each time the rider restarts
  const apps = { rider: app("rider"), driver: app("driver") };
  const origCall = (apps.rider.marionette as any).callTool.bind(apps.rider.marionette);
  (apps.rider.marionette as any).callTool = async (req: any) => {
    if (req.name === "hot_restart") state.run++;
    return origCall(req);
  };
  return { apps, log, state };
}

const flow: FlowStep[] = [
  { sessionId: "rider", action: "tap", key: "book" },
  { sessionId: "driver", action: "wait_for", key: "request", timeoutMs: 300 },
  { sessionId: "driver", action: "tap", key: "accept" },
];

test("steps run in order across apps, after every app restarts, three times", async () => {
  const w = world();
  const result = await reproduceFlow(w.apps, flow, [{ sessionId: "rider", key: "accepted" }]);
  assert.equal(result.verdict, "not-reproduced");
  assert.equal(result.reproductionRuns, 3);
  const actions = w.log.filter((l) => !l.includes("get_interactive_elements"));
  const run = ["driver:hot_restart", "driver:hot_restart", "rider:hot_restart", "rider:hot_restart", "rider:tap(book)", "driver:tap(accept)"];
  assert.deepEqual([...actions.slice(0, 6)].sort(), [...run].sort());
  assert.deepEqual(actions.slice(4, 6), ["rider:tap(book)", "driver:tap(accept)"], "book, then accept");
  assert.equal(actions.filter((a) => a.endsWith("tap(book)")).length, 3);
});

test("a wait_for that times out is a finding in that app, and ends the run", async () => {
  const w = world({ propagate: false });
  const result = await reproduceFlow(w.apps, flow);
  assert.equal(result.verdict, "confirmed");
  assert.deepEqual([...new Set(result.runs.flatMap((r) => r.signals.map((s) => s.rule)))], ["wait-timeout@driver"]);
  assert.ok(!w.log.some((l) => l === "driver:tap(accept)"), "steps after the timeout did not run");
  assert.match(generateFlowReport(result, "booking"), /Waited for something that never appeared.*\[driver\]/);
});

test("an expected key missing in one app only is confirmed for that app", async () => {
  const result = await reproduceFlow(world({ riderMissingKey: true }).apps, flow, [{ sessionId: "rider", key: "accepted" }]);
  assert.equal(result.verdict, "confirmed");
  assert.deepEqual([...new Set(result.runs.flatMap((r) => r.signals.map((s) => s.rule)))], ["expected-element-missing@rider"]);
});

test("the same rule in different apps is not the same finding", async () => {
  const w = world({ driverCrashRuns: [2] }); // runs are counted in restarts: two per run
  const result = await reproduceFlow(w.apps, flow);
  assert.equal(result.verdict, "not-reproduced");
  assert.equal(result.reproductionCount, 1);
  assert.equal(result.runs.filter((r) => r.signals.some((s) => s.rule === "runtime-exception@driver")).length, 1);
});

test("a step that cannot be performed makes the flow inconclusive", async () => {
  const w = world();
  (w.apps.driver.marionette as any).callTool = async (req: any) => ({
    isError: req.name === "tap",
    content: [{ type: "text", text: req.name === "tap" ? "Not connected" : 'Key: "request"\nKey: "accept"' }],
  });
  const result = await reproduceFlow(w.apps, flow);
  assert.equal(result.verdict, "inconclusive");
});

test("every step must name its app", () => {
  assert.throws(() => flowSessionIds([{ action: "tap", key: "x" } as FlowStep]), /Step 1 has no sessionId/);
  assert.deepEqual(flowSessionIds(flow, [{ sessionId: "rider", key: "k" }]).sort(), ["driver", "rider"]);
});

test("two apps' logs interleave on one clock, whatever their device clocks say", () => {
  const T = 1_800_000_000; // seconds
  const driverLog = `${T + 10 + 2}.000 1 1 E flutter: driver saw the request`; // device clock 10 s ahead
  const riderLog = "2027-01-15 17:20:01.000 E  Runner[1:2] [ERROR:flutter] rider failed";
  const network = (timestampUs: number, uri: string) =>
    JSON.stringify({
      requests: [{ method: "POST", uri, events: [{ timestamp: timestampUs + 500, event: "Sent" }, { timestamp: timestampUs, event: "Connection" }], response: { statusCode: 200 } }],
    });
  const entries = [
    ...timelineEntries(driverLog, network((T + 10 + 1) * 1e6, "https://x/book"), "driver", 10_000),
    ...timelineEntries("", network((T + 3) * 1e6, "https://x/accept"), "rider", 0),
  ];
  assert.deepEqual(formatTimeline(entries).map((l) => l.replace(/^\+\d+ms /, "")), [
    "[driver/network] POST https://x/book (status 200)",
    "[driver/native-log] 1 1 E flutter: driver saw the request",
    "[rider/network] POST https://x/accept (status 200)",
  ]);
  assert.match(formatTimeline(entries)[1], /^\+1000ms/);
  const ios = timelineEntries(riderLog, "", "rider");
  assert.equal(ios.length, 1);
  assert.equal(ios[0].epochMs, new Date("2027-01-15T17:20:01.000").getTime());
});

test("a device clock offset is measured around a round trip", async () => {
  const bin = mkdtempSync(join(tmpdir(), "medic-bin-"));
  writeFileSync(join(bin, "adb"), '#!/bin/sh\necho "$(( $(date +%s) + 5 )).500000000"\n');
  chmodSync(join(bin, "adb"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const offset = await measureClockOffsetMs("android", "emulator-5554");
    assert.ok(offset > 4000 && offset < 6500, String(offset)); // the true value is 5000-6000 (whole-second clock, process start-up)
    assert.equal(await measureClockOffsetMs("ios", "SIM"), 0);
    process.env.PATH = "/nonexistent";
    assert.equal(await measureClockOffsetMs("android", "emulator-5554"), 0);
  } finally {
    process.env.PATH = path;
  }
});

test("a request is one timeline line, and a long timeline keeps the newest", () => {
  const poll = (i: number) => ({ method: "GET", uri: "https://x/state", events: [{ timestamp: i * 1000, event: "a" }, { timestamp: i * 1000 + 5, event: "b" }], response: { statusCode: 200 } });
  const entries = timelineEntries("", JSON.stringify({ requests: Array.from({ length: 300 }, (_, i) => poll(i)) }));
  assert.equal(entries.length, 300);
  const lines = formatTimeline(entries);
  assert.equal(lines.length, 201);
  assert.equal(lines[0], "(100 earlier entries omitted)");
  assert.match(lines.at(-1)!, /GET https:\/\/x\/state \(status 200\)$/);
});
