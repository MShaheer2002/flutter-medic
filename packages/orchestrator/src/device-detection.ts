import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Always the bare command, resolved via PATH exactly like typing `flutter`
 * in a terminal would — deliberately not version-manager-aware. Whether a
 * developer uses fvm, asdf, puro, homebrew, or a manually-installed SDK,
 * PATH is already how their own terminal picks a Flutter version; deferring
 * to it here means flutter-medic always matches that, with zero knowledge of
 * which tool (if any) put it there. Not something to special-case per tool.
 */
export const FLUTTER_BIN = "flutter";

/** Works the same regardless of what put `flutter` on PATH — the calling agent should always know which version it's driving. */
export async function getFlutterVersion(bin: string): Promise<string> {
  const { stdout } = await execFileAsync(bin, ["--version"]);
  return stdout.match(/Flutter (\S+)/)?.[1] ?? "unknown";
}

export type DevicePlatform = "android" | "ios";

export interface DetectedDevice {
  id: string;
  name: string;
  platform: DevicePlatform;
  isSimulator: boolean;
}

export interface FlutterDevice {
  id: string;
  name: string;
  targetPlatform: string;
  emulator: boolean;
}

/**
 * Picks the device to target from `flutter devices`. Only Android and the iOS
 * Simulator are supported, and it errors rather than guessing between several.
 */
export function pickDevice(devices: FlutterDevice[], deviceId?: string, busy = new Set<string>()): DetectedDevice {
  const platformOf = (d: FlutterDevice): DevicePlatform | null =>
    d.targetPlatform.startsWith("android") ? "android" : d.targetPlatform.startsWith("ios") ? "ios" : null;
  const unsupported = (d: FlutterDevice): string | null => {
    if (platformOf(d) === null) return `${d.name} (${d.targetPlatform}) is not supported: only Android and the iOS Simulator are.`;
    if (platformOf(d) === "ios" && !d.emulator) return `${d.name} is a physical iPhone, which is not supported yet. Use an iOS Simulator.`;
    return null;
  };
  const detected = (d: FlutterDevice): DetectedDevice => ({ id: d.id, name: d.name, platform: platformOf(d)!, isSimulator: d.emulator });

  if (deviceId) {
    const match = devices.find((d) => d.id === deviceId);
    if (!match) throw new Error(`Device "${deviceId}" not found among currently connected devices.`);
    const reason = unsupported(match);
    if (reason) throw new Error(reason);
    return detected(match);
  }

  const usable = devices.filter((d) => unsupported(d) === null);
  const candidates = usable.filter((d) => !busy.has(d.id));
  if (candidates.length === 0) {
    if (usable.length > 0) throw new Error("Every connected device already has a session. Boot or connect another.");
    throw new Error("No Android device/emulator or iOS Simulator found. Connect or boot one, or pass deviceId.");
  }
  if (candidates.length > 1) {
    const list = candidates.map((d) => `${d.id} (${d.name})`).join(", ");
    throw new Error(`Multiple devices found: ${list}. Pass deviceId explicitly to pick one.`);
  }
  return detected(candidates[0]);
}

export async function resolveDevice(deviceId?: string, busy?: Set<string>): Promise<DetectedDevice> {
  const { stdout } = await execFileAsync(FLUTTER_BIN, ["devices", "--machine"]);
  return pickDevice(JSON.parse(stdout), deviceId, busy);
}
