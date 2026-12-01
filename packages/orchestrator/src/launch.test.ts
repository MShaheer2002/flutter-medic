import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startApp } from "./app-launch.js";
import { pickDevice } from "./device-detection.js";
import { connectMarionette, flutterRunArgs, stopProcess, waitForVmServiceUri } from "./mcp-clients.js";
import { getApplicationId } from "./platform-support.js";
import { fakeClient } from "./test-fakes.test.js";

const temp = () => mkdtempSync(join(tmpdir(), "medic app "));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function project() {
  const root = temp();
  mkdirSync(join(root, "dev"));
  writeFileSync(join(root, "pubspec.yaml"), "name: x\n");
  writeFileSync(join(root, "dev/main_bridge.dart"), "");
  writeFileSync(join(root, "dev/env.json"), "{}");
  return root;
}

test("launch options become arguments, paths with spaces intact", () => {
  const root = project();
  const args = flutterRunArgs("dev1", root, { target: "dev/main_bridge.dart", dartDefineFromFile: "dev/env.json", flavor: "driver" });
  assert.deepEqual(args, [
    "run", "-d", "dev1", "--debug",
    "-t", join(root, "dev/main_bridge.dart"),
    `--dart-define-from-file=${join(root, "dev/env.json")}`,
    "--flavor", "driver",
  ]);
  assert.deepEqual(flutterRunArgs("d", root, {}), ["run", "-d", "d", "--debug"]);
  assert.throws(() => flutterRunArgs("d", root, { dartDefineFromFile: ["dev/env.json", "nope.json"] }), /file not found: .*nope\.json/);
});

test("a missing binary rejects instead of crashing", async () => {
  await assert.rejects(waitForVmServiceUri(spawn("definitely-missing-binary", [])), /not found on PATH/);
});

test("a hung build times out, and can be killed even if it ignores SIGTERM", async () => {
  const proc = spawn("sh", ["-c", "trap '' TERM; echo token=SECRET123; exec sleep 30"]);
  await assert.rejects(waitForVmServiceUri(proc, 1000), (err: Error) => {
    assert.match(err.message, /within 1s/);
    assert.ok(!err.message.includes("SECRET123"));
    return true;
  });
  await stopProcess(proc, 200);
  assert.equal(alive(proc.pid!), false);
});

test("a full device is named as the cause", async () => {
  const proc = spawn("sh", ["-c", "echo INSTALL_FAILED_INSUFFICIENT_STORAGE; exit 1"]);
  await assert.rejects(waitForVmServiceUri(proc), /out of storage/);
});

test("a build failure reports its output", async () => {
  await assert.rejects(waitForVmServiceUri(spawn("sh", ["-c", "echo Gradle broke; exit 1"])), /code 1[\s\S]*Gradle broke/);
});

/** Puts a stand-in `flutter` first on PATH; `onRun` is the body of `flutter run`. */
function fakeFlutter(onRun: string) {
  const bin = temp();
  const devices = '[{"id":"emu","name":"E","targetPlatform":"android-arm64","emulator":true}]';
  writeFileSync(join(bin, "flutter"), `#!/bin/sh\nif [ "$1" = devices ]; then echo '${devices}'; else echo $$ > "${bin}/pid"; ${onRun}; fi\n`);
  chmodSync(join(bin, "flutter"), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  return () => Number(readFileSync(join(bin, "pid"), "utf-8"));
}

test("a launch that fails leaves no process behind", async () => {
  const path = process.env.PATH;
  try {
    const pid = fakeFlutter("exec sleep 30");
    await assert.rejects(startApp({ appPath: project(), launchTimeoutSeconds: 1 }), /did not start the app within 1s/);
    assert.equal(alive(pid()), false);
    await assert.rejects(startApp({ appPath: temp() }), /No pubspec\.yaml/);
  } finally {
    process.env.PATH = path;
  }
});

test("flutter run is asked to quit first, and only then signalled", async () => {
  const polite = spawn("sh", ["-c", "read key; test \"$key\" = q && echo quit-key > /dev/null"]);
  await stopProcess(polite, 200, 2000);
  assert.equal(polite.signalCode, null, "it left on its own");

  const deaf = spawn("sh", ["-c", "trap '' TERM; exec sleep 30"]);
  await stopProcess(deaf, 300, 100);
  assert.equal(alive(deaf.pid!), false, "SIGKILL is the last resort");
});

const device = (id: string, targetPlatform: string, emulator: boolean) => ({ id, name: id, targetPlatform, emulator });

test("only Android and the iOS Simulator are picked", () => {
  const mac = device("macos", "darwin", false);
  const web = device("chrome", "web-javascript", false);
  const iphone = device("phone", "ios", false);
  const sim = device("sim", "ios", true);
  const emu = device("emu", "android-arm64", true);

  assert.deepEqual(pickDevice([mac, web, iphone, emu]).id, "emu");
  assert.equal(pickDevice([mac, sim]).platform, "ios");
  assert.throws(() => pickDevice([mac], "macos"), /not supported/);
  assert.throws(() => pickDevice([web], "chrome"), /not supported/);
  assert.throws(() => pickDevice([iphone], "phone"), /physical iPhone/);
  assert.throws(() => pickDevice([sim, emu]), /Multiple devices/);
  assert.throws(() => pickDevice([mac, iphone]), /No Android device/);
});

test("a late bridge is retried; a missing one suggests target", async () => {
  let n = 0;
  const late = fakeClient(() => (++n < 3 ? { error: "No isolate found with ext.flutter.marionette.getLogs" } : "ok"));
  await connectMarionette(late.client, "ws://app", 1000, 1);
  assert.equal(late.calls.length, 3);

  const never = fakeClient(() => ({ error: "No isolate found" }));
  await assert.rejects(connectMarionette(never.client, "ws://app", 20, 5), /pass it as "target"/);

  const broken = fakeClient(() => ({ error: "Version mismatch" }));
  await assert.rejects(connectMarionette(broken.client, "ws://app", 1000, 5), /Version mismatch/);
  assert.equal(broken.calls.length, 1);
});

test("a single-quoted Gradle applicationId is read", async () => {
  const root = temp();
  mkdirSync(join(root, "android/app"), { recursive: true });
  writeFileSync(join(root, "android/app/build.gradle"), "defaultConfig {\n  applicationId 'com.example.ride'\n}\n");
  assert.equal(await getApplicationId("android", root), "com.example.ride");
});
