import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadBaseline, resetBaselines, saveBaseline } from "./baseline.js";
import { chooseAgents, ensureBridgeInPubspec, findFlutterProjectRoot } from "./init.js";
import { exitCodeFor } from "./investigate.js";
import { checkEndpoint } from "./network-check.js";
import { dropBefore, captureIosLogMarker } from "./ios-support.js";
import { normalizeLogMarker, readFlutterLogSince } from "./native-log.js";
import { fakeClient, fakeDart, quietLog } from "./test-fakes.test.js";

process.env.HOME = mkdtempSync(join(tmpdir(), "medic-home-"));
const { generateReport } = await import("./report.js");
const { readStableUi, reproduce } = await import("./reproduction.js");
const temp = (prefix = "medic-s9-") => mkdtempSync(join(tmpdir(), prefix));

// ---- M3
test("CI strictness: a bug in any run fails the gate; inconclusive always does", () => {
  assert.equal(exitCodeFor("not-reproduced", 2, true), 1, "seen in 2 of 3 runs");
  assert.equal(exitCodeFor("not-reproduced", 0, true), 0);
  assert.equal(exitCodeFor("confirmed", 3, true), 1);
  assert.equal(exitCodeFor("inconclusive", 0, true), 1);
  assert.equal(exitCodeFor("inconclusive", 0, false), 1);
  assert.equal(exitCodeFor("confirmed", 3, false), 0, "self-test convention");
  assert.equal(exitCodeFor("not-reproduced", 0, false), 1);
});

// ---- M4, M5, M6
const scope = { appPath: "/app", deviceId: "d1", variant: "{}" };

test("baselines are per device and per build, private, and can be reset", async () => {
  await saveBaseline(scope, [], undefined, "screen A");
  assert.equal(await loadBaseline(scope, [], undefined), "screen A");
  assert.equal(await loadBaseline({ ...scope, deviceId: "d2" }, [], undefined), null);
  assert.equal(await loadBaseline({ ...scope, variant: '{"flavor":"x"}' }, [], undefined), null);
  const dir = join(process.env.HOME!, ".flutter-medic/baselines");
  assert.equal(statSync(dir).mode & 0o077, 0, "directory is private");
  await saveBaseline({ appPath: "/other" }, [], undefined, "other app");
  assert.equal(await resetBaselines("/app"), 1);
  assert.equal(await loadBaseline(scope, [], undefined), null);
  assert.equal(await loadBaseline({ appPath: "/other" }, [], undefined), "other app");
  await resetBaselines("/other");
});

function screens(screenFor: (restarts: number) => string) {
  let restarts = 0;
  const m = fakeClient((name) => {
    if (name === "hot_restart") restarts++;
    return name === "get_interactive_elements" ? screenFor(Math.ceil(restarts / 2)) : "ok";
  });
  return { marionette: m.client, dartMcp: fakeDart().client, appUri: "ws://app", appPath: "/app-m5", log: quietLog, deviceId: "d1", variant: "{}" };
}
const steps = [{ action: "tap" as const, key: "x" }];

test("a baseline is banked only from a clean, identical set; later drift is not a bug by itself", async () => {
  // runs disagree with each other: one of them may be a half-loaded screen
  await reproduce(screens((run) => `Key: "x" run${run}`), steps, undefined);
  assert.equal(await loadBaseline({ appPath: "/app-m5", deviceId: "d1", variant: "{}" }, steps, undefined), null);

  await reproduce(screens(() => 'Key: "x" v1'), steps, undefined);
  assert.equal(await loadBaseline({ appPath: "/app-m5", deviceId: "d1", variant: "{}" }, steps, undefined), 'Key: "x" v1');

  const result = await reproduce(screens(() => 'Key: "x" v2'), steps, undefined);
  assert.equal(result.verdict, "not-reproduced", "the screen changed, nothing is broken");
  assert.equal(result.runs.filter((r) => r.signals.some((s) => s.rule === "baseline-drift")).length, 3);
  assert.match(generateReport(result), /call reset_baseline/);
  await resetBaselines("/app-m5");
});

// ---- M7
test("check_endpoint redacts, times out, and is http(s) only", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/hang") return;
    res.setHeader("set-cookie", "sid=FAKECOOKIE");
    res.end('{"access_token":"FAKETOKEN","status":"ok"}');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const safe = await checkEndpoint(`${base}/x`);
    assert.ok(!JSON.stringify(safe).includes("FAKETOKEN") && !JSON.stringify(safe).includes("FAKECOOKIE"));
    assert.match(safe.body, /"status":"ok"/);
    assert.match((await checkEndpoint(`${base}/x`, "GET", undefined, undefined, true)).body, /FAKETOKEN/);
    await assert.rejects(checkEndpoint(`${base}/hang`, "GET", undefined, undefined, false, 150), /within 0\.15s/);
    await assert.rejects(checkEndpoint("ftp://example.com/x"), /http and https/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// ---- M8
test("a screen that never settles says so", async () => {
  let n = 0;
  const changing = fakeClient(() => `frame ${n++}`);
  const result = await readStableUi(changing.client, 100, 5);
  assert.equal(result.stable, false);
  const steady = fakeClient(() => "same");
  assert.deepEqual(await readStableUi(steady.client, 1000, 1), { text: "same", stable: true });
});

// ---- M9-M13
async function pubspec(text: string) {
  const root = temp();
  writeFileSync(join(root, "pubspec.yaml"), text);
  const result = await ensureBridgeInPubspec(root);
  return { result, after: readFileSync(join(root, "pubspec.yaml"), "utf-8") };
}
const APP = "name: x\ndependencies: # runtime\n  flutter:\n    sdk: flutter\n  http: ^1.0.0\n\nflutter:\n  uses-material-design: true\n";

test("init adds the bridge under a commented dependencies line, once", async () => {
  const { result, after } = await pubspec(APP);
  assert.ok(result.ok);
  assert.match(after, /^dependencies: # runtime\n  flutter_medic_bridge: \^0\.1\.2\n  flutter:/m);
  assert.equal(after.match(/^dependencies:/gm)!.length, 1);
  assert.equal((await pubspec(after)).after, after, "second run changes nothing");
});

test("init upgrades an old bridge constraint and refuses odd pubspecs", async () => {
  const old = await pubspec(APP.replace("  http", "  flutter_medic_bridge: ^0.1.0\n  http"));
  assert.match(old.result.detail, /\^0\.1\.0 -> \^0\.1\.2/);
  assert.match(old.after, /flutter_medic_bridge: \^0\.1\.2/);
  assert.equal((await pubspec(APP.replace("  http", "  flutter_medic_bridge: ^0.2.0\n  http"))).result.detail, "already in pubspec.yaml");
  assert.equal((await pubspec("name: x\ndependencies: {flutter: {sdk: flutter}}\n")).result.ok, false);
  assert.equal((await pubspec("name: x\nflutter:\n  uses-material-design: true\n")).result.ok, false);
});

test("only a project that depends on the Flutter SDK is a Flutter app", async () => {
  const plain = temp();
  writeFileSync(join(plain, "pubspec.yaml"), "name: x\nflutter:\n  uses-material-design: true\n");
  await assert.rejects(findFlutterProjectRoot(plain), /No Flutter project/);
  const app = temp();
  mkdirSync(join(app, "lib"));
  writeFileSync(join(app, "pubspec.yaml"), APP);
  assert.equal(await findFlutterProjectRoot(join(app, "lib")), app);
});

test("an agent choice must be understood; nothing is registered by accident", () => {
  const agents = ["Claude Code", "Gemini CLI", "Cursor"].map((name) => ({ name }) as never);
  assert.equal(chooseAgents(agents, "a")?.length, 3);
  assert.equal(chooseAgents(agents, " 1, 3 ")?.length, 2);
  for (const bad of ["", "9", "1,9", "x", "0"]) assert.equal(chooseAgents(agents, bad), null, JSON.stringify(bad));
});

// ---- M14, M15
test("log markers keep milliseconds, never a garbled value", async () => {
  assert.equal(normalizeLogMarker("12-02 00:12:35.098\r\n", "12-02 00:12:35"), "12-02 00:12:35.098");
  assert.equal(normalizeLogMarker("12-02 00:12:35.3N", "12-02 00:12:35\n"), "12-02 00:12:35.000", "a date without %N");
  assert.equal(normalizeLogMarker("", "12-02 00:12:35"), "12-02 00:12:35.000");
  assert.match(await captureIosLogMarker(), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/);
});

test("ios log entries from before the marker are dropped with their stack lines", () => {
  const log = [
    "2026-12-01 22:13:18.100 E Runner[1:2] [ERROR:flutter] old", "#0 stack of old",
    "2026-12-01 22:13:18.900 E Runner[1:2] [ERROR:flutter] new", "#0 stack of new",
  ].join("\n");
  const kept = dropBefore(log, "2026-12-01 22:13:18.500");
  assert.match(kept, /new/);
  assert.match(kept, /stack of new/);
  assert.doesNotMatch(kept, /old/);
});

test("after a crash, the log is still scoped to the PID the app was launched with", async () => {
  const bin = temp("medic-bin-");
  writeFileSync(join(bin, "adb"), '#!/bin/sh\ncase "$*" in *pidof*) exit 1;; esac\necho "$@"\n');
  chmodSync(join(bin, "adb"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    assert.match(await readFlutterLogSince("emulator-5554", "com.x", "12-02 00:00:00.000", 4242), /--pid 4242$/);
    assert.doesNotMatch(await readFlutterLogSince("emulator-5554", "com.x", "12-02 00:00:00.000"), /--pid/);
  } finally {
    process.env.PATH = path;
  }
});
