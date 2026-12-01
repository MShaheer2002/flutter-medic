// Shared fake MCP clients (named *.test.ts so it stays out of the npm package).
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

export type Reply = string | { error: string };
export type Handler = (name: string, args: Record<string, any>) => Reply;

export function fakeClient(handler: Handler) {
  const calls: Array<{ name: string; args: Record<string, any> }> = [];
  const client = {
    async callTool({ name, arguments: args = {} }: { name: string; arguments?: Record<string, any> }) {
      calls.push({ name, args });
      const reply = handler(name, args);
      const failed = typeof reply !== "string";
      return { isError: failed, content: [{ type: "text", text: failed ? reply.error : reply }] };
    },
  };
  Object.assign(client, { close: async () => {} });
  return { client: client as unknown as Client, calls };
}

/** A Dart MCP that behaves like the real one: reading runtime errors clears them. */
export function fakeDart(errors: string[] = []) {
  return fakeClient((name, args) => {
    if (name === "get_runtime_errors") return errors.splice(0).join("\n") || "No runtime errors found.";
    if (args.method === "getVM") return JSON.stringify({ isolates: [{ id: "isolates/1" }] });
    if (args.method === "ext.dart.io.getHttpProfile") return JSON.stringify({ requests: [] });
    if (args.method === "getIsolate") return JSON.stringify({ extensionRPCs: ["ext.flutter.marionette.getLogs"] });
    return "{}";
  });
}

export const quietLog = { mark: async () => "0", since: async () => "", output: async () => "" };
