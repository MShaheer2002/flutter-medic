// One app per device, across sessions AND across server processes (two agent
// windows). The lock file is the reservation: creating it is atomic.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const lockDir = () => join(homedir(), ".flutter-medic", "locks");
const lockPath = (deviceId: string) => join(lockDir(), `${deviceId.replace(/[^\w.-]/g, "_")}.json`);
const held = new Set<string>();

interface Lock {
  pid: number;
  deviceId: string;
}

function read(path: string): Lock | null {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Reserves a device. Returns the function that releases it. */
export function acquireDeviceLock(deviceId: string): () => void {
  mkdirSync(lockDir(), { recursive: true, mode: 0o700 });
  const path = lockPath(deviceId);
  const lock = JSON.stringify({ pid: process.pid, deviceId } satisfies Lock);
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(path, lock, { flag: "wx", mode: 0o600 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const owner = read(path);
      if (owner && alive(owner.pid)) {
        const who = owner.pid === process.pid ? "another session here" : `another flutter-medic (pid ${owner.pid})`;
        throw new Error(`Device ${deviceId} is already in use by ${who}. One app per device.`);
      }
      if (attempt > 0) throw new Error(`Could not lock device ${deviceId}: ${path}`);
      rmSync(path, { force: true }); // its owner is gone
    }
  }
  held.add(path);
  return () => {
    if (held.delete(path)) rmSync(path, { force: true });
  };
}

/** Devices currently in use by anyone, so auto-detection can skip them. */
export function busyDevices(): Set<string> {
  let names: string[] = [];
  try {
    names = readdirSync(lockDir());
  } catch {
    // nothing locked yet
  }
  const locks = names.map((name) => read(join(lockDir(), name)));
  return new Set(locks.flatMap((l) => (l && alive(l.pid) ? [l.deviceId] : [])));
}

export function releaseAllDeviceLocks(): void {
  for (const path of held) rmSync(path, { force: true });
  held.clear();
}
