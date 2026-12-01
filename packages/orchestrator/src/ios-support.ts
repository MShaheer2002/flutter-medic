import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// Phase 5 (§13): "simulator first, physical device later". Everything here
// is simulator-only and UNTESTED — built without any device/simulator run
// against it (see doc/020). Physical iOS support needs tooling this
// (libimobiledevice, or verified `xcrun devicectl` log-streaming syntax)
// that hasn't been confirmed to work, so it throws a clear error instead of
// silently guessing at commands that might behave wrong in ways nobody
// would notice until a real investigation quietly produced bad evidence.

function requireSimulator(deviceId: string, isSimulator: boolean, action: string): void {
  if (!isSimulator) {
    throw new Error(
      `${action} isn't implemented yet for a physical iOS device (${deviceId}) — only the Simulator is ` +
        "supported so far (Phase 5 is simulator-first, physical device later). Pass an iOS Simulator instead.",
    );
  }
}

/**
 * Reads the iOS bundle identifier out of the Xcode project's own build
 * settings — Info.plist's CFBundleIdentifier is normally the variable
 * `$(PRODUCT_BUNDLE_IDENTIFIER)`, not a literal value, so the real answer
 * lives in project.pbxproj instead. Assumes the default Flutter iOS
 * scaffold (all build configs sharing one bundle id) — grabs the first match.
 */
export async function getIosBundleId(appPath: string): Promise<string> {
  const pbxproj = await readFile(join(appPath, "ios/Runner.xcodeproj/project.pbxproj"), "utf-8");
  const match = pbxproj.match(/PRODUCT_BUNDLE_IDENTIFIER\s*=\s*([^\s;]+);/);
  if (!match) {
    throw new Error(`Could not find PRODUCT_BUNDLE_IDENTIFIER in ${appPath}/ios/Runner.xcodeproj/project.pbxproj`);
  }
  return match[1];
}

/** Local wall-clock time with milliseconds. `log show --start` only takes whole seconds: see dropBefore. */
export async function captureIosLogMarker(): Promise<string> {
  const now = new Date();
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`
  );
}

/**
 * `log show --start` rounds down to the second, so entries from just before the
 * marker come back. Drop them (an entry and its continuation lines go together).
 */
export function dropBefore(log: string, marker: string): string {
  const kept: string[] = [];
  let keeping = true;
  for (const line of log.split("\n")) {
    if (IOS_ENTRY_START.test(line)) keeping = line.slice(0, marker.length) >= marker;
    if (keeping) kept.push(line);
  }
  return kept.join("\n");
}

const IOS_ENTRY_START = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/;
const IOS_ERROR = /\[ERROR:flutter|Unhandled Exception|\*\*\* Terminating app/;

/**
 * `log show` returns every line the app logged. Keep only error entries, each
 * with its continuation lines (a stack trace) up to the next timestamp.
 */
export function filterIosErrors(log: string): string {
  const entries: string[] = [];
  for (const line of log.split("\n")) {
    if (IOS_ENTRY_START.test(line) || entries.length === 0) entries.push(line);
    else entries[entries.length - 1] += `\n${line}`;
  }
  return entries.filter((e) => IOS_ERROR.test(e)).join("\n").trim();
}

/**
 * Simulator only.
 */
export async function readIosLogSince(deviceId: string, isSimulator: boolean, marker: string, pid?: number): Promise<string> {
  requireSimulator(deviceId, isSimulator, "Native log capture");
  const { stdout } = await execFileAsync("xcrun", [
    "simctl",
    "spawn",
    deviceId,
    "log",
    "show",
    "--start",
    marker.slice(0, 19),
    "--predicate",
    // By PID: flavors rename the process, and two apps can both be "Runner".
    pid ? `processIdentifier == ${pid}` : 'process == "Runner"',
    "--style",
    "compact",
  ], { maxBuffer: 64 * 1024 * 1024 });
  return filterIosErrors(dropBefore(stdout, marker));
}

export async function forceStopIosApp(deviceId: string, isSimulator: boolean, bundleId: string): Promise<void> {
  requireSimulator(deviceId, isSimulator, "Force-stopping the app");
  await execFileAsync("xcrun", ["simctl", "terminate", deviceId, bundleId]).catch(() => {});
}
