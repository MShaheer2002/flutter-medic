import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import type { InvestigationStep } from "./reproduction.js";

// First-run-wins baselines for tier-2 (doc/016): stored per-machine, not inside
// the target app's own repo — flutter-medic shouldn't write generated files into
// a project it doesn't own. They hold raw screen text, so only this user can read them.
const baselineDir = () => join(homedir(), ".flutter-medic", "baselines");

/** What a baseline is only valid for: the same app, device and way of launching it. */
export interface BaselineScope {
  appPath: string;
  deviceId?: string;
  /** target, flavor and defines: a different build shows different screens. */
  variant?: string;
}

interface Stored {
  appPath: string;
  content: string;
}

function file(scope: BaselineScope, steps: InvestigationStep[], expectedElementKey?: string): string {
  const { appPath, deviceId, variant } = scope;
  const hash = createHash("sha1").update(JSON.stringify({ appPath, deviceId, variant, steps, expectedElementKey })).digest("hex");
  return join(baselineDir(), `${hash}.json`);
}

export async function loadBaseline(
  scope: BaselineScope,
  steps: InvestigationStep[],
  expectedElementKey: string | undefined,
): Promise<string | null> {
  try {
    return (JSON.parse(await readFile(file(scope, steps, expectedElementKey), "utf-8")) as Stored).content;
  } catch {
    return null;
  }
}

export async function saveBaseline(
  scope: BaselineScope,
  steps: InvestigationStep[],
  expectedElementKey: string | undefined,
  interactiveElements: string,
): Promise<void> {
  await mkdir(baselineDir(), { recursive: true, mode: 0o700 });
  const stored: Stored = { appPath: resolve(scope.appPath), content: interactiveElements };
  await writeFile(file(scope, steps, expectedElementKey), JSON.stringify(stored), { encoding: "utf-8", mode: 0o600 });
}

/** Forgets every baseline of an app, e.g. after an intended UI change. Returns how many. */
export async function resetBaselines(appPath: string): Promise<number> {
  let removed = 0;
  for (const name of await readdir(baselineDir()).catch(() => [])) {
    const path = join(baselineDir(), name);
    const stored = await readFile(path, "utf-8").then((t) => JSON.parse(t) as Stored, () => null);
    if (stored?.appPath === resolve(appPath)) {
      await rm(path, { force: true });
      removed++;
    }
  }
  return removed;
}
