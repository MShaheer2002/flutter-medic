import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { formatDoctor, marionetteVersion, runDoctor } from "./doctor.js";
import type { Exec } from "./device-control.js";
import { VERSION } from "./version.js";

process.env.HOME = mkdtempSync(join(tmpdir(), "medic-home-"));
const missing = () => Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });

/** A machine where every tool answers with `replies[command args]`; anything else is not installed. */
const machine = (replies: Record<string, string>): Exec => async (command, args) => {
  const reply = replies[[command, ...args].join(" ")];
  if (reply === undefined) throw missing();
  return reply;
};
const GOOD = {
  "flutter --version": "Flutter 3.47.1 • channel stable",
  "dart --version": "Dart SDK version: 3.13.1 (stable)",
  "dart pub global list": "marionette_mcp 0.7.0\nother 1.0.0",
  "adb version": "Android Debug Bridge version 1.0.41",
  "adb devices": "List of devices attached\nemulator-5554\tdevice",
  "idb --help": "usage: idb",
  "xcrun simctl list devices booted": "iPhone 17 (Booted)",
  "flutter devices --machine": JSON.stringify([{ id: "emu", name: "Pixel", targetPlatform: "android-arm64", emulator: true }, { id: "macos", name: "macOS", targetPlatform: "darwin", emulator: false }]),
};
const byName = (checks: Awaited<ReturnType<typeof runDoctor>>, name: string) => checks.find((c) => c.name === name)!;
const noProject = mkdtempSync(join(tmpdir(), "medic-doc-"));

test("a ready machine passes, and an app without the bridge is only a warning", async () => {
  const checks = await runDoctor(machine(GOOD), noProject, "22.1.0");
  assert.deepEqual(checks.filter((c) => c.status === "fail"), []);
  assert.equal(byName(checks, "Marionette").detail, "0.7.0");
  assert.equal(byName(checks, "Devices").detail, "Pixel", "macOS is not usable");
  assert.equal(byName(checks, "Project").status, "warn");
});

test("every missing prerequisite is named with a fix", async () => {
  const checks = await runDoctor(machine({}), noProject, "18.0.0");
  for (const name of ["Node.js", "Flutter", "Dart", "Marionette"]) {
    assert.equal(byName(checks, name).status, "fail", name);
  }
  assert.match(byName(checks, "Marionette").fix!, /flutter-medic init/);
  assert.equal(byName(checks, "adb").status, "warn");
  assert.match(formatDoctor(checks), /4 problem\(s\) to fix/);
  assert.equal(byName(await runDoctor(machine({ ...GOOD, "dart --version": "Dart SDK version: 3.8.1" }), noProject), "Dart").status, "fail");
});

function app(bridge: string, wired: boolean) {
  const root = mkdtempSync(join(tmpdir(), "medic-doc-"));
  mkdirSync(join(root, "lib"));
  writeFileSync(join(root, "pubspec.yaml"), `name: x\ndependencies:\n  flutter:\n    sdk: flutter\n${bridge}`);
  writeFileSync(join(root, "lib/main.dart"), wired ? "FlutterMedicBridge.ensureInitialized();" : "void main() {}");
  return root;
}

test("a bridge too old for Marionette 0.7 is a failure; an unwired entry file points at target", async () => {
  const old = await runDoctor(machine(GOOD), app("  flutter_medic_bridge: ^0.1.0\n", true));
  assert.equal(byName(old, "Bridge").status, "fail");
  const current = await runDoctor(machine(GOOD), app("  flutter_medic_bridge: ^0.1.2\n", false));
  assert.equal(byName(current, "Bridge").status, "ok");
  assert.match(byName(current, "Bridge wiring").fix!, /target/);
  assert.equal(byName(await runDoctor(machine(GOOD), app("", true)), "Bridge").status, "warn");
});

test("it reads Marionette's version and the server reports the installed one", () => {
  assert.equal(marionetteVersion("a 1\nmarionette_mcp 0.7.2\n"), "0.7.2");
  assert.equal(marionetteVersion("nothing"), undefined);
  assert.match(VERSION, /^\d+\.\d+\.\d+/);
});
