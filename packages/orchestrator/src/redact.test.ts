import assert from "node:assert/strict";
import { test } from "node:test";

import { getNetworkActivity } from "./mcp-clients.js";
import { redactBody, redactText, redactValue } from "./redact.js";
import { fakeClient } from "./test-fakes.test.js";

const SECRETS = ["tok-SECRET", "pw-SECRET", "4821", "+923001234567", "31.5204", "74.3587", "eyJhbGciOiJ9.eyJzdWIiOiIxIn0.c2ln", "sess-SECRET", "rider@example.com", "12 Fake Street"];

function assertClean(output: unknown) {
  const text = typeof output === "string" ? output : JSON.stringify(output);
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `leaked ${secret} in: ${text}`);
}

test("nested JSON, header arrays and OTP codes", () => {
  const safe = redactValue({
    headers: { Authorization: ["Bearer tok-SECRET"], "set-cookie": ["a=1; sess=sess-SECRET"], "x-api-key": "tok-SECRET" },
    data: [{ user: { phoneNumber: "+923001234567", password: "pw-SECRET", code: 4821 } }],
    pickup: { lat: 31.5204, lng: 74.3587 },
    note: "mail rider@example.com",
    dropoffAddress: "12 Fake Street",
    error: { code: "NOT_FOUND" },
    page: 2,
  }) as any;
  assertClean(safe);
  assert.equal(safe.error.code, "NOT_FOUND");
  assert.equal(safe.page, 2);
});

test("query strings, headers and JWTs in log lines", () => {
  const line = redactText(
    "GET https://api.test/ride?otp=4821&page=2&lat=31.5204&lng=74.3587&access_token=tok-SECRET#x\n" +
      "Authorization: Bearer tok-SECRET\nCookie: a=1; sess=sess-SECRET\n" +
      "jwt eyJhbGciOiJ9.eyJzdWIiOiIxIn0.c2ln for +92 300 1234567 / +923001234567",
  );
  assertClean(line);
  assert.ok(!line.includes("300 1234567"));
  assert.match(line, /page=2/);
});

test("truncated and non-JSON bodies", () => {
  assertClean(redactBody('{"ok":true,"token":"tok-SECRET","coordinates":[31.5204,74.3587],"password":"pw-SEC'));
  assertClean(redactBody('{"token":["tok-SECRET"'));
  assertClean(redactBody("password=pw-SECRET&phone=%2B923001234567&email=rider@example.com"));
  assert.equal(redactText("No runtime errors found."), "No runtime errors found.");
});

const profile = {
  timestamp: 1,
  requests: [
    {
      id: "7",
      method: "POST",
      uri: "https://api.test/login?otp=4821",
      request: { headers: { authorization: ["Bearer tok-SECRET"] }, cookies: ["sess=sess-SECRET"] },
      response: { statusCode: 200 },
      requestBody: Array.from(Buffer.from("pw-SECRET")),
    },
  ],
};
const dart = () =>
  fakeClient((_name, args) => {
    if (args.method === "getVM") return JSON.stringify({ isolates: [{ id: "i", name: "main" }] });
    if (args.method === "getIsolate") return "{}";
    if (args.method === "ext.dart.io.getHttpProfile") return JSON.stringify(profile);
    return JSON.stringify({
      requestBody: Array.from(Buffer.from('{"password":"pw-SECRET"}')),
      responseBody: Array.from(Buffer.from('{"token":"tok-SECRET","phone":"+923001234567","status":"ok"}')),
    });
  });

test("network evidence has no bodies by default", async () => {
  const d = dart();
  const out = await getNetworkActivity(d.client, "ws://app");
  assertClean(out);
  assert.doesNotMatch(out, /BodyText|requestBody|responseBody/);
  assert.ok(!d.calls.some((c) => c.args.method === "ext.dart.io.getHttpProfileRequest"));
});

test("bodies on request are redacted", async () => {
  const out = await getNetworkActivity(dart().client, "ws://app", true);
  assertClean(out);
  const [request] = JSON.parse(out).requests;
  assert.match(request.responseBodyText, /"status":"ok"/);
  assert.equal(request.requestBody, undefined);
});
