// A screenshot from the device itself, so native views (maps, web views,
// system dialogs) are in it — Marionette only captures Flutter's own drawing.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { DevicePlatform } from "./device-detection.js";

const execFileAsync = promisify(execFile);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

export function checkPng(data: Buffer): Buffer {
  if (!data.subarray(0, 4).equals(PNG)) {
    throw new Error("The device did not return a PNG (is the screen locked, or the window marked secure?)");
  }
  return data;
}

export async function deviceScreenshot(platform: DevicePlatform, deviceId: string): Promise<Buffer> {
  if (platform === "android") {
    const { stdout } = await execFileAsync("adb", ["-s", deviceId, "exec-out", "screencap", "-p"], {
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
    });
    return checkPng(stdout);
  }
  const dir = await mkdtemp(join(tmpdir(), "medic-shot-"));
  try {
    const file = join(dir, "screen.png");
    await execFileAsync("xcrun", ["simctl", "io", deviceId, "screenshot", "--type=png", file]);
    return checkPng(await readFile(file));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
