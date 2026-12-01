import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

// The backups on disk are the ONLY record of what was instrumented, so they are
// shared by every session of an app and survive a crash of this server. All
// calls are synchronous so the same code can run from process.on("exit").

interface Backup {
  appPath: string;
  file: string;
  original: string;
  /** Hash of what we last wrote; anything else means someone else edited the file. */
  instrumentedHash: string;
  pid: number;
}

const backupDir = () => join(homedir(), ".flutter-medic", "backups");
const hash = (text: string) => createHash("sha1").update(text).digest("hex");
const backupPath = (file: string) => join(backupDir(), `${hash(file)}.json`);

function readBackup(path: string): Backup | null {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

function ownedByAnotherLiveProcess(backup: Backup): boolean {
  if (backup.pid === process.pid) return false;
  try {
    process.kill(backup.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Refuses anything that resolves outside the app's own directory (including
 * through a symlink) — this tool writes to disk.
 */
function resolveInstrumentedPath(appPath: string, relativeFilePath: string): string {
  const resolved = resolve(appPath, relativeFilePath);
  const inside = (root: string, path: string) => {
    const rel = relative(root, path);
    return !rel.startsWith("..") && !isAbsolute(rel);
  };
  if (!inside(resolve(appPath), resolved) || !inside(realpathSync(appPath), realpathSync(resolved))) {
    throw new Error(`Refusing to instrument a path outside the active app: ${relativeFilePath}`);
  }
  return resolved;
}

/**
 * Inserts `code` as a new line at the 0-indexed position `atLine`. The original
 * is saved to disk before the first edit.
 */
export function instrumentFile(appPath: string, relativeFilePath: string, atLine: number, code: string): void {
  const file = resolveInstrumentedPath(appPath, relativeFilePath);
  const current = readFileSync(file, "utf-8");
  const lines = current.split("\n");
  if (atLine < 0 || atLine > lines.length) {
    throw new Error(`Line ${atLine} is out of range for ${relativeFilePath} (${lines.length} lines)`);
  }

  const path = backupPath(file);
  const existing = readBackup(path);
  let original = current;
  if (existing && existing.original !== current) {
    if (ownedByAnotherLiveProcess(existing)) {
      throw new Error(`${relativeFilePath} is instrumented by another running flutter-medic (pid ${existing.pid}).`);
    }
    if (existing.instrumentedHash !== hash(current)) {
      throw new Error(
        `${relativeFilePath} changed since it was instrumented. Check it against the saved original in ${path}, then delete that file.`,
      );
    }
    original = existing.original;
  }

  lines.splice(atLine, 0, code);
  const instrumented = lines.join("\n");
  mkdirSync(backupDir(), { recursive: true, mode: 0o700 });
  const backup: Backup = { appPath: resolve(appPath), file, original, instrumentedHash: hash(instrumented), pid: process.pid };
  writeFileSync(path, JSON.stringify(backup), { encoding: "utf-8", mode: 0o600 });
  writeFileSync(file, instrumented, "utf-8");
}

export interface RevertResult {
  reverted: string[];
  /** Files left alone, with the reason. */
  skipped: string[];
}

function restore(path: string, backup: Backup, result: RevertResult): void {
  if (ownedByAnotherLiveProcess(backup)) return;
  try {
    const current = readFileSync(backup.file, "utf-8");
    if (current !== backup.original) {
      if (hash(current) !== backup.instrumentedHash) {
        result.skipped.push(`${backup.file} was edited after instrumentation; not overwritten (original saved in ${path})`);
        return;
      }
      writeFileSync(backup.file, backup.original, "utf-8");
      result.reverted.push(backup.file);
    }
    rmSync(path);
  } catch (err) {
    result.skipped.push(`${backup.file}: ${err instanceof Error ? err.message : err} (original saved in ${path})`);
  }
}

export function revertFile(appPath: string, relativeFilePath: string): RevertResult {
  const result: RevertResult = { reverted: [], skipped: [] };
  const path = backupPath(resolveInstrumentedPath(appPath, relativeFilePath));
  const backup = readBackup(path);
  if (backup) restore(path, backup, result);
  return result;
}

/**
 * Restores everything instrumented in `appPath`, including leftovers from a
 * server that died. With no appPath: only what THIS process instrumented.
 */
export function revertAll(appPath?: string, leftoversOnly = false): RevertResult {
  const result: RevertResult = { reverted: [], skipped: [] };
  let names: string[] = [];
  try {
    names = readdirSync(backupDir());
  } catch {
    return result; // nothing was ever instrumented
  }
  for (const name of names) {
    const path = join(backupDir(), name);
    const backup = readBackup(path);
    if (!backup) continue;
    if (appPath ? backup.appPath !== resolve(appPath) : backup.pid !== process.pid) continue;
    if (leftoversOnly && backup.pid === process.pid) continue; // in use by an open session
    restore(path, backup, result);
  }
  return result;
}

/** Before launching: restore only what a server that died left behind. */
export function restoreLeftovers(appPath: string): RevertResult {
  return revertAll(appPath, true);
}

export function describeRevert({ reverted, skipped }: RevertResult): string {
  return [
    reverted.length > 0 ? `Reverted ${reverted.length} file(s): ${reverted.join(", ")}.` : "",
    skipped.length > 0 ? `NOT reverted: ${skipped.join("; ")}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}
