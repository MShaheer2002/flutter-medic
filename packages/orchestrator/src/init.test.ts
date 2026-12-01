import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { patchMainDart } from "./init.js";

const BODY = "\n\nvoid main() {\n  WidgetsFlutterBinding.ensureInitialized();\n}\n";

async function patch(imports: string) {
  const root = mkdtempSync(join(tmpdir(), "medic-init-"));
  mkdirSync(join(root, "lib"));
  writeFileSync(join(root, "lib/main.dart"), imports + BODY);
  assert.ok((await patchMainDart(root)).ok);
  return readFileSync(join(root, "lib/main.dart"), "utf-8");
}

test("new imports go after whole directives, never inside one", async () => {
  for (const directive of [
    "import 'package:a/b.dart'\n    show B,\n        C;",
    "import 'package:a/b.dart' as b;",
    "import 'package:a/b.dart'\n    hide B; // keep this comment here",
    "import 'a.dart'\n    if (dart.library.io) 'b.dart'\n    if (dart.library.html) 'c.dart';",
  ]) {
    const imports = `import 'package:flutter/material.dart';\n${directive}`;
    const out = await patch(imports);
    assert.ok(out.startsWith(`${imports}\nimport 'package:flutter_medic_bridge/`), out);
  }
});

test("the blank line after the imports is kept", async () => {
  const out = await patch("import 'package:flutter/material.dart';");
  assert.match(out, /foundation\.dart';\n\nvoid main/);
});

test("a file with no imports", async () => {
  const out = await patch("// app");
  assert.ok(out.startsWith("import 'package:flutter_medic_bridge/"), out);
});
