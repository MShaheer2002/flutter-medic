// Things the app can't do to itself: move the device, cut its network, send it
// to the background, lock it. Plain execFile with argument arrays (never a
// shell string), and `exec` is injectable so each command can be tested.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { DevicePlatform } from "./device-detection.js";

const execFileAsync = promisify(execFile);

export type Exec = (command: string, args: string[]) => Promise<string>;

export const defaultExec: Exec = async (command, args) =>
  (await execFileAsync(command, args, { maxBuffer: 64 * 1024 * 1024 })).stdout.trim();

export interface Device {
  platform: DevicePlatform;
  deviceId: string;
  isSimulator: boolean;
  applicationId: string;
}

export interface Point {
  lat: number;
  lng: number;
}

const adb = (device: Device, ...args: string[]): [string, string[]] => ["adb", ["-s", device.deviceId, ...args]];
const isAndroidEmulator = (device: Device) => device.platform === "android" && device.deviceId.startsWith("emulator-");
const wireless = (id: string) => id.includes(":") || id.includes("_adb-tls-connect");

export function assertPoint({ lat, lng }: Point): void {
  if (!(lat >= -90 && lat <= 90) || !(lng >= -180 && lng <= 180)) {
    throw new Error(`Invalid location (${lat}, ${lng}): lat must be -90..90 and lng -180..180.`);
  }
}

// ---- location -----------------------------------------------------------------

/** The emulator console says "OK" or "KO: …" and exits 0 either way. */
export async function setLocation(device: Device, point: Point, exec: Exec = defaultExec): Promise<void> {
  assertPoint(point);
  if (device.platform === "android") {
    if (!isAndroidEmulator(device)) {
      throw new Error("Setting the location works on an Android emulator only; a real phone needs a mock-location app.");
    }
    // Longitude FIRST.
    const out = await exec(...adb(device, "emu", "geo", "fix", String(point.lng), String(point.lat)));
    if (/\bKO\b/.test(out)) throw new Error(`The emulator refused the location: ${out}`);
    return;
  }
  await exec("xcrun", ["simctl", "location", device.deviceId, "set", `${point.lat},${point.lng}`]);
}

const EARTH_M = 6_371_000;
const toRad = (deg: number) => (deg * Math.PI) / 180;

export function distanceMeters(a: Point, b: Point): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.sqrt(h));
}

/** Where the device is after each tick of walking the path at a constant speed. Ends on the last point. */
export function routePositions(points: Point[], speedMps: number, tickSeconds = 1): Point[] {
  const legs = points.slice(1).map((to, i) => ({ from: points[i], to, length: distanceMeters(points[i], to) }));
  const total = legs.reduce((sum, leg) => sum + leg.length, 0);
  const step = speedMps * tickSeconds;
  const positions: Point[] = [];
  for (let travelled = step; travelled < total; travelled += step) {
    let left = travelled;
    for (const leg of legs) {
      if (left <= leg.length) {
        const f = leg.length === 0 ? 0 : left / leg.length;
        positions.push({ lat: leg.from.lat + (leg.to.lat - leg.from.lat) * f, lng: leg.from.lng + (leg.to.lng - leg.from.lng) * f });
        break;
      }
      left -= leg.length;
    }
  }
  positions.push(points[points.length - 1]);
  return positions;
}

export interface Route {
  /** Stops it; the device stays where it is. */
  cancel(): void;
  done: boolean;
  /** A tick that failed, for the next observe to report. */
  error?: string;
}

export function validateRoute(points: Point[], speedMps: number): void {
  if (points.length < 2 || points.length > 1000) throw new Error("A route needs 2 to 1000 points.");
  if (!(speedMps > 0)) throw new Error("speedMps must be greater than 0.");
  points.forEach(assertPoint);
}

/** Returns at once: the route plays in the background so the other app can be driven meanwhile. */
export async function playRoute(
  device: Device,
  points: Point[],
  speedMps: number,
  exec: Exec = defaultExec,
  tickMs = 1000,
): Promise<Route> {
  validateRoute(points, speedMps);
  if (device.platform === "ios") {
    const waypoints = points.map((p) => `${p.lat},${p.lng}`);
    await exec("xcrun", ["simctl", "location", device.deviceId, "start", `--speed=${speedMps}`, ...waypoints]);
    // simctl keeps no position of its own: clearing is the only way to stop it.
    const route: Route = {
      done: false,
      cancel: () => {
        route.done = true;
        void exec("xcrun", ["simctl", "location", device.deviceId, "clear"]).catch(() => {});
      },
    };
    return route;
  }

  await setLocation(device, points[0], exec);
  const remaining = routePositions(points, speedMps, tickMs / 1000);
  const route: Route = { done: false, cancel: () => clearInterval(timer) };
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return; // a slow tick must not pile up
    const next = remaining.shift();
    if (!next) {
      route.done = true;
      return clearInterval(timer);
    }
    busy = true;
    setLocation(device, next, exec)
      .catch((err) => {
        route.error = err instanceof Error ? err.message : String(err);
        route.done = true;
        clearInterval(timer);
      })
      .finally(() => (busy = false));
  }, tickMs);
  timer.unref();
  const stop = route.cancel;
  route.cancel = () => {
    stop();
    route.done = true;
  };
  return route;
}

// ---- network ------------------------------------------------------------------

export interface SavedNetwork {
  wifi: string;
  data: string;
}

/**
 * Android only. Returns what the settings were before we first changed them,
 * so closing the session can put them back.
 */
export async function setNetwork(
  device: Device,
  on: boolean,
  saved: SavedNetwork | undefined,
  exec: Exec = defaultExec,
): Promise<SavedNetwork> {
  if (device.platform === "ios") {
    throw new Error("An iOS Simulator shares the Mac's network: turn the Mac's Wi-Fi off, or use Network Link Conditioner.");
  }
  if (!on && wireless(device.deviceId)) {
    throw new Error(
      `${device.deviceId} is connected over wireless adb: turning Wi-Fi off would cut adb and it could not be turned back on. Use USB.`,
    );
  }
  const setting = (key: string) => exec(...adb(device, "shell", "settings", "get", "global", key));
  const original = saved ?? { wifi: await setting("wifi_on"), data: await setting("mobile_data") };
  const verb = on ? "enable" : "disable";
  // When turning it back on, only re-enable what was on before.
  if (!on || original.wifi !== "0") await exec(...adb(device, "shell", "svc", "wifi", verb));
  if (!on || original.data !== "0") await exec(...adb(device, "shell", "svc", "data", verb));
  return original;
}

// ---- background, foreground, lock ----------------------------------------------

export async function sendToBackground(device: Device, exec: Exec = defaultExec): Promise<void> {
  if (device.platform === "android") {
    await exec(...adb(device, "shell", "input", "keyevent", "KEYCODE_HOME"));
  } else {
    await exec("xcrun", ["simctl", "launch", device.deviceId, "com.apple.Preferences"]);
  }
}

/** "pkg/.Activity" from `cmd package resolve-activity --brief`, whose last line is the component. */
export function parseLauncherActivity(output: string): string | undefined {
  return output.split("\n").map((l) => l.trim()).filter(Boolean).at(-1)?.match(/^[\w.]+\/[\w.$]+$/)?.[0];
}

/** Brings the running app back; it does not restart it (the caller checks the VM is still the same). */
export async function bringToForeground(device: Device, exec: Exec = defaultExec): Promise<void> {
  if (device.platform === "ios") {
    await exec("xcrun", ["simctl", "launch", device.deviceId, device.applicationId]);
    return;
  }
  const resolved = await exec(
    ...adb(device, "shell", "cmd", "package", "resolve-activity", "--brief", "-c", "android.intent.category.LAUNCHER", device.applicationId),
  );
  const component = parseLauncherActivity(resolved);
  if (!component) throw new Error(`Could not find the launcher activity of ${device.applicationId}.`);
  await exec(
    ...adb(device, "shell", "am", "start", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-n", component),
  );
}

export async function setLocked(device: Device, locked: boolean, exec: Exec = defaultExec): Promise<void> {
  if (device.platform === "ios") {
    await exec("idb", ["ui", "button", "--udid", device.deviceId, "LOCK"]).catch((err: NodeJS.ErrnoException) => {
      throw err.code === "ENOENT"
        ? new Error("Locking an iOS Simulator needs idb (`pipx install fb-idb`), or press Cmd+L in the Simulator.")
        : err;
    });
    return;
  }
  if (locked) {
    await exec(...adb(device, "shell", "input", "keyevent", "KEYCODE_SLEEP"));
    return;
  }
  await exec(...adb(device, "shell", "input", "keyevent", "KEYCODE_WAKEUP"));
  await exec(...adb(device, "shell", "wm", "dismiss-keyguard"));
  const state = await exec(...adb(device, "shell", "dumpsys", "window", "policy"));
  if (/isKeyguardShowing=true|mKeyguardShowing=true/.test(state)) {
    throw new Error("The screen is awake but still locked: the device has a PIN or pattern, which cannot be entered from here.");
  }
}
