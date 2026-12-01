import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { instrumentFile, restoreLeftovers, revertAll, revertFile } from "./instrumentation.js";

process.env.HOME = mkdtempSync(join(tmpdir(), "medic-home-"));
const backups = () => join(process.env.HOME!, ".flutter-medic/backups");
const ORIGINAL = "void main() {\n  run();\n}\n";

function app() {
  const root = mkdtempSync(join(tmpdir(), "medic app "));
  mkdirSync(join(root, "lib"));
  writeFileSync(join(root, "lib/a.dart"), ORIGINAL);
  return { root, read: () => readFileSync(join(root, "lib/a.dart"), "utf-8") };
}

/** Makes every backup look like it was written by a process that has since died. */
function setOwner(pid: number) {
  for (const name of readdirSync(backups())) {
    const path = join(backups(), name);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf-8")), pid }));
  }
}

test("two edits revert byte for byte", () => {
  const { root, read } = app();
  instrumentFile(root, "lib/a.dart", 1, "  print(1);");
  instrumentFile(root, "lib/a.dart", 1, "  print(2);");
  assert.deepEqual(revertFile(root, "lib/a.dart").reverted.length, 1);
  assert.equal(read(), ORIGINAL);
  assert.deepEqual(readdirSync(backups()), []);
});

test("leftovers from a dead server are restored", () => {
  const { root, read } = app();
  instrumentFile(root, "lib/a.dart", 1, "  print(1);");
  setOwner(999999999);
  revertAll(root);
  assert.equal(read(), ORIGINAL);
});

test("another live server's instrumentation is left alone", () => {
  const { root, read } = app();
  instrumentFile(root, "lib/a.dart", 1, "  print(1);");
  setOwner(process.ppid);
  assert.deepEqual(revertAll(root), { reverted: [], skipped: [] });
  assert.match(read(), /print/);
  assert.throws(() => instrumentFile(root, "lib/a.dart", 0, "//"), /another running/);
  setOwner(process.pid);
  revertAll(root);
});

test("a file the user edited is never overwritten", () => {
  const { root, read } = app();
  instrumentFile(root, "lib/a.dart", 1, "  print(1);");
  writeFileSync(join(root, "lib/a.dart"), "// the user's work\n");
  assert.throws(() => instrumentFile(root, "lib/a.dart", 0, "//"), /changed since/);
  const result = revertAll(root);
  assert.match(result.skipped[0], /not overwritten/);
  assert.equal(read(), "// the user's work\n");
});

test("paths outside the app are refused, including through a symlink", () => {
  const { root } = app();
  const outside = app();
  symlinkSync(join(outside.root, "lib"), join(root, "link"));
  assert.throws(() => instrumentFile(root, "link/a.dart", 0, "//"), /outside the active app/);
  assert.throws(() => instrumentFile(root, "../x.dart", 0, "//"), /outside the active app/);
  assert.equal(outside.read(), ORIGINAL);
});

test("launching a second session keeps the first one's instrumentation", () => {
  const { root, read } = app();
  instrumentFile(root, "lib/a.dart", 1, "  print(1);");
  assert.deepEqual(restoreLeftovers(root), { reverted: [], skipped: [] });
  assert.match(read(), /print/);
  setOwner(999999999);
  restoreLeftovers(root);
  assert.equal(read(), ORIGINAL);
});
