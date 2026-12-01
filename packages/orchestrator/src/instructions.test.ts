import assert from "node:assert/strict";
import { test } from "node:test";

import { INSTRUCTIONS, WHATS_NEW } from "./instructions.js";

const SDK = new URL("../../../node_modules/@modelcontextprotocol/sdk/dist/esm/client/", import.meta.url).href;

test("what an agent is told covers every tool the server registers, and the rules that matter", async () => {
  const { Client } = await import(`${SDK}index.js`);
  const { StdioClientTransport } = await import(`${SDK}stdio.js`);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL("./index.js", import.meta.url).pathname], stderr: "ignore" }));
  try {
    const tools: string[] = (await client.listTools()).tools.map((t: { name: string }) => t.name);
    assert.ok(tools.length >= 37);
    assert.deepEqual(tools.filter((t) => !INSTRUCTIONS.includes(t)), [], "a registered tool is not described to the agent");
    assert.equal(client.getInstructions(), INSTRUCTIONS, "the server sends them on connect");
  } finally {
    await client.close();
  }
  for (const rule of ["sessionId is REQUIRED", "observe after EVERY action", "includeBodies", "NOT redacted", "hot restart before EVERY run", "WHAT CHANGED IN 0.2.0"]) {
    assert.ok(INSTRUCTIONS.includes(rule), rule);
  }
  assert.ok(INSTRUCTIONS.length < 6500, `${INSTRUCTIONS.length} chars: it goes into every conversation, keep it short`);
  assert.ok(WHATS_NEW.length > 0);
});
