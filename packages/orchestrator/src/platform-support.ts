import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import type { DevicePlatform } from "./device-detection.js";
import { forceStopIosApp, getIosBundleId, captureIosLogMarker, readIosLogSince } from "./ios-support.js";
import { forceStopApp as forceStopAndroidApp } from "./mcp-clients.js";
import { captureLogMarker as captureAndroidLogMarker, getAndroidApplicationId, readFlutterLogSince } from "./native-log.js";
import { redactText } from "./redact.js";

const execFileAsync = promisify(execFile);

/** Reads the ID of the process actually running, which includes any flavor suffix. */
async function runningApplicationId(platform: DevicePlatform, deviceId: string, pid: number): Promise<string> {
  if (platform === "android") {
    const { stdout } = await execFileAsync("adb", ["-s", deviceId, "shell", "ps", "-p", String(pid), "-o", "NAME="]);
    return stdout.trim().split(":")[0]; // "com.app:remote" -> "com.app"
  }
  const { stdout: binary } = await execFileAsync("ps", ["-o", "comm=", "-p", String(pid)]);
  const plist = join(dirname(binary.trim()), "Info.plist");
  const { stdout } = await execFileAsync("plutil", ["-extract", "CFBundleIdentifier", "raw", plist]);
  return stdout.trim();
}

/**
 * Bundle ID (iOS) or applicationId (Android). Asks the running process first;
 * parsing the project files is the fallback.
 */
export async function getApplicationId(
  platform: DevicePlatform,
  appPath: string,
  deviceId?: string,
  pid?: number,
): Promise<string> {
  if (deviceId && pid) {
    const id = await runningApplicationId(platform, deviceId, pid).catch(() => "");
    if (/^[A-Za-z][\w-]*(\.[\w-]+)+$/.test(id)) return id;
  }
  return platform === "ios" ? getIosBundleId(appPath) : getAndroidApplicationId(appPath);
}

export async function captureLogMarker(platform: DevicePlatform, deviceId: string): Promise<string> {
  return platform === "ios" ? captureIosLogMarker() : captureAndroidLogMarker(deviceId);
}

export async function readNativeLogSince(
  platform: DevicePlatform,
  deviceId: string,
  isSimulator: boolean,
  applicationId: string,
  marker: string,
  pid?: number,
): Promise<string> {
  return platform === "ios" ? readIosLogSince(deviceId, isSimulator, marker, pid) : readFlutterLogSince(deviceId, applicationId, marker, pid);
}

/** The app's native error log: take a marker, later read what arrived since. */
export interface NativeLog {
  mark(): Promise<string>;
  since(marker: string): Promise<string>;
  /** Everything the app printed since the marker — for apps we didn't launch. */
  output(marker: string): Promise<string>;
}

async function readOutputSince(platform: DevicePlatform, deviceId: string, marker: string, pid?: number): Promise<string> {
  const args =
    platform === "android"
      ? ["-s", deviceId, "logcat", "-d", "-T", marker, "-s", "flutter:V", ...(pid ? ["--pid", String(pid)] : [])]
      : ["simctl", "spawn", deviceId, "log", "show", "--start", marker, "--style", "compact", "--predicate",
          `${pid ? `processIdentifier == ${pid}` : 'process == "Runner"'} AND eventMessage BEGINSWITH "flutter:"`];
  const { stdout } = await execFileAsync(platform === "android" ? "adb" : "xcrun", args, { maxBuffer: 64 * 1024 * 1024 });
  // Both tools print their own header lines even when there is nothing to show.
  const lines = stdout.trim().split("\n").filter((l) => !l.startsWith("Timestamp") && !l.startsWith("---------"));
  return lines.slice(-500).join("\n");
}

/**
 * How far the device's clock is ahead of the Mac's, in ms, measured around one
 * round trip. A simulator shares the Mac's clock. Anything that goes wrong gives 0.
 */
export async function measureClockOffsetMs(platform: DevicePlatform, deviceId: string): Promise<number> {
  if (platform === "ios") return 0;
  try {
    const before = Date.now();
    const { stdout } = await execFileAsync("adb", ["-s", deviceId, "shell", "date", "+%s.%N"]);
    const after = Date.now();
    const device = parseFloat(stdout.trim()) * 1000;
    return Number.isFinite(device) ? Math.round(device - (before + after) / 2) : 0;
  } catch {
    return 0;
  }
}

/** Is this process really on that device? Catches attaching with the wrong deviceId. */
export async function processIsOnDevice(platform: DevicePlatform, deviceId: string, pid: number): Promise<boolean> {
  const [command, args] =
    platform === "android"
      ? ["adb", ["-s", deviceId, "shell", "ps", "-p", String(pid), "-o", "NAME="]]
      : ["ps", ["-o", "comm=", "-p", String(pid)]];
  const stdout = await execFileAsync(command, args).then((r) => r.stdout.trim(), () => "");
  return platform === "android" ? stdout !== "" : stdout.includes(`/Devices/${deviceId}/`);
}

export function nativeLogFor(
  platform: DevicePlatform,
  deviceId: string,
  isSimulator: boolean,
  applicationId: string,
  pid?: number,
): NativeLog {
  return {
    mark: () => captureLogMarker(platform, deviceId),
    since: async (marker) => redactText(await readNativeLogSince(platform, deviceId, isSimulator, applicationId, marker, pid)),
    output: async (marker) => redactText(await readOutputSince(platform, deviceId, marker, pid)),
  };
}

/** Best-effort — never throws, since a failed force-stop shouldn't block closing a session. */
export async function forceStopApp(
  platform: DevicePlatform,
  deviceId: string,
  isSimulator: boolean,
  applicationId: string,
): Promise<void> {
  if (platform === "ios") {
    await forceStopIosApp(deviceId, isSimulator, applicationId).catch(() => {});
  } else {
    await forceStopAndroidApp(deviceId, applicationId);
  }
}
