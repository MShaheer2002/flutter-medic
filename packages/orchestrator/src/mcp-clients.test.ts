import assert from "node:assert/strict";
import { test } from "node:test";

import { callChecked, connectDartMcpToApp, getNetworkActivity, getRuntimeErrors } from "./mcp-clients.js";
import { fakeClient, fakeDart } from "./test-fakes.test.js";

test("callChecked throws when the tool returns isError", async () => {
  const { client } = fakeClient(() => ({ error: "Element not found" }));
  await assert.rejects(callChecked(client, "tap", { key: "x" }), /tap failed: Element not found/);
});

test("connecting Dart MCP fails loudly", async () => {
  const { client } = fakeClient(() => ({ error: "Failed to connect" }));
  await assert.rejects(connectDartMcpToApp(client, "ws://127.0.0.1:1/ws"), /Failed to connect/);
});

test("every Dart MCP call names the app", async () => {
  const { client, calls } = fakeDart();
  await connectDartMcpToApp(client, "ws://app");
  await getRuntimeErrors(client, "ws://app");
  await getNetworkActivity(client, "ws://app");
  assert.ok(calls.length > 3);
  assert.deepEqual(calls.filter((c) => c.args.appUri !== "ws://app"), []);
});

const noise = '{description: The following _Exception was thrown during a service extension callback for "ext.flutter.marionette.tap":}';

function dartReturning(...parts: string[]) {
  return { callTool: async () => ({ content: parts.map((text) => ({ type: "text", text })) }) } as never;
}

test("a failed Marionette action is not an app error", async () => {
  const only = await getRuntimeErrors(dartReturning("Found 1 error:", noise), "ws://app");
  assert.equal(only, "No runtime errors found.");
  const mixed = await getRuntimeErrors(dartReturning("Found 2 errors:", noise, "{StateError: kaboom}"), "ws://app");
  assert.equal(mixed, "Found 1 error(s):\n{StateError: kaboom}");
});

test("an unreadable HTTP profile does not look like 'no traffic'", async () => {
  const { client } = fakeClient(() => ({ error: "boom" }));
  assert.match(await getNetworkActivity(client, "ws://app"), /^HTTP profile unavailable: .*boom/);
});
