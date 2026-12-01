// `flutter-medic doctor`: is this machine ready? Read-only — it only asks tools
// for their version or their device list, and never changes anything.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { defaultExec, type Exec } from "./device-control.js";
import { pickDevice, type FlutterDevice } from "./device-detection.js";
import { findFlutterProjectRoot } from "./init.js";

export interface Check {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  fix?: string;
}

const ok = (name: string, detail: string): Check => ({ name, status: "ok", detail });
const warn = (name: string, detail: string, fix?: string): Check => ({ name, status: "warn", detail, fix });
const fail = (name: string, detail: string, fix?: string): Check => ({ name, status: "fail", detail, fix });

async function ask(exec: Exec, command: string, args: string[]): Promise<{ out: string } | { missing: boolean; error: string }> {
  try {
    return { out: await exec(command, args) };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stdout?: string };
    // A tool that ran but exited non-zero is installed.
    return { missing: e.code === "ENOENT", error: e.message.split("\n")[0] };
  }
}

const atLeast = (version: string, major: number, minor = 0) => {
  const [a, b] = version.split(".").map(Number);
  return a > major || (a === major && b >= minor);
};

/** The Marionette line of `dart pub global list`: "marionette_mcp 0.7.0". */
export function marionetteVersion(globalList: string): string | undefined {
  return globalList.match(/^marionette_mcp (\S+)/m)?.[1];
}

export async function runDoctor(exec: Exec = defaultExec, cwd = process.cwd(), nodeVersion = process.versions.node): Promise<Check[]> {
  const checks: Check[] = [];

  checks.push(
    atLeast(nodeVersion, 20)
      ? ok("Node.js", nodeVersion)
      : fail("Node.js", `${nodeVersion} is too old`, "Install Node.js 20 or newer."),
  );

  const flutter = await ask(exec, "flutter", ["--version"]);
  checks.push(
    "out" in flutter
      ? ok("Flutter", flutter.out.match(/Flutter (\S+)/)?.[1] ?? "installed")
      : fail("Flutter", "not found on PATH", "Install the Flutter SDK and put `flutter` on PATH."),
  );

  const dart = await ask(exec, "dart", ["--version"]);
  if ("out" in dart) {
    const version = dart.out.match(/(\d+\.\d+\.\d+)/)?.[1] ?? "";
    checks.push(
      atLeast(version, 3, 9)
        ? ok("Dart", version)
        : fail("Dart", `${version || "unknown"}: \`dart mcp-server\` needs 3.9 or newer`, "Upgrade Flutter."),
    );
  } else {
    checks.push(fail("Dart", "not found on PATH", "Put Flutter's `dart` on PATH."));
  }

  const globals = await ask(exec, "dart", ["pub", "global", "list"]);
  const marionette = "out" in globals ? marionetteVersion(globals.out) : undefined;
  checks.push(
    !marionette
      ? fail("Marionette", "marionette_mcp is not installed", "Run `npx flutter-medic init`, or `dart pub global activate marionette_mcp ^0.7.0`.")
      : /^0\.7\./.test(marionette)
        ? ok("Marionette", marionette)
        : warn("Marionette", `${marionette}: the bridge (^0.1.2) is built for 0.7.x and may refuse to connect`, "dart pub global activate marionette_mcp ^0.7.0"),
  );

  checks.push(...(await projectChecks(cwd, marionette)));

  const adb = await ask(exec, "adb", ["version"]);
  if ("out" in adb) {
    const devices = await ask(exec, "adb", ["devices"]);
    const lines = "out" in devices ? devices.out.split("\n").slice(1).filter(Boolean) : [];
    const unauthorized = lines.filter((l) => /unauthorized|offline/.test(l));
    checks.push(
      unauthorized.length > 0
        ? warn("adb", `${unauthorized.length} device(s) unauthorized/offline`, "Accept the USB debugging prompt on the device.")
        : ok("adb", `${lines.length} Android device(s) connected`),
    );
  } else {
    checks.push(warn("adb", "not found: Android devices cannot be used", "Install the Android platform-tools."));
  }

  if (process.platform === "darwin") {
    const sim = await ask(exec, "xcrun", ["simctl", "list", "devices", "booted"]);
    checks.push(
      "out" in sim
        ? ok("iOS Simulator", `${(sim.out.match(/\(Booted\)/g) ?? []).length} booted`)
        : warn("iOS Simulator", "xcrun simctl is not available", "Install Xcode and its command line tools."),
    );
  }

  const idb = await ask(exec, "idb", ["--help"]);
  checks.push(
    "out" in idb || !("missing" in idb && idb.missing)
      ? ok("idb", "installed")
      : warn("idb", "not installed (optional): iOS tap_native and lock_screen will not work", "pipx install fb-idb; brew install facebook/fb/idb-companion"),
  );

  const devices = await ask(exec, "flutter", ["devices", "--machine"]);
  if ("out" in devices) {
    try {
      const list = JSON.parse(devices.out) as FlutterDevice[];
      const usable = list.filter((d) => {
        try {
          return pickDevice([d], d.id) && true;
        } catch {
          return false;
        }
      });
      checks.push(
        usable.length > 0
          ? ok("Devices", usable.map((d) => d.name).join(", "))
          : warn("Devices", "no Android device/emulator or iOS Simulator is available", "Connect a device or boot a simulator/emulator."),
      );
    } catch {
      checks.push(warn("Devices", "could not read `flutter devices --machine`"));
    }
  }

  checks.push(...stateChecks());
  return checks;
}

async function projectChecks(cwd: string, marionette: string | undefined): Promise<Check[]> {
  let root: string;
  try {
    root = await findFlutterProjectRoot(cwd);
  } catch {
    return [warn("Project", "not inside a Flutter project: the bridge was not checked", "Run doctor from your app's folder.")];
  }
  const pubspec = readFileSync(join(root, "pubspec.yaml"), "utf-8");
  const constraint = pubspec.match(/^[ \t]*flutter_medic_bridge:[ \t]*(\S+)/m)?.[1];
  const checks: Check[] = [];
  if (!constraint) {
    return [warn("Bridge", "flutter_medic_bridge is not in pubspec.yaml", "Run `npx flutter-medic init` in the app.")];
  }
  checks.push(
    /^\^?0\.1\.[01]$/.test(constraint) && marionette?.startsWith("0.7.")
      ? fail("Bridge", `${constraint} cannot connect to Marionette ${marionette}`, "Run `npx flutter-medic init` to upgrade it to ^0.1.2.")
      : ok("Bridge", constraint),
  );
  const main = join(root, "lib", "main.dart");
  const wired = existsSync(main) && readFileSync(main, "utf-8").includes("FlutterMedicBridge");
  checks.push(
    wired
      ? ok("Bridge wiring", "lib/main.dart initialises it")
      : warn("Bridge wiring", "lib/main.dart does not initialise it (another entry file may, e.g. dev/main_bridge.dart)", "Pass that file as `target` when launching."),
  );
  return checks;
}

/** What a crashed server leaves behind. Only reads. */
function stateChecks(): Check[] {
  const dir = (name: string) => {
    try {
      return readdirSync(join(homedir(), ".flutter-medic", name));
    } catch {
      return [];
    }
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const pidOf = (name: string, file: string): number | undefined => {
    try {
      return JSON.parse(readFileSync(join(homedir(), ".flutter-medic", name, file), "utf-8")).pid;
    } catch {
      return undefined;
    }
  };
  const deadBackups = dir("backups").filter((f) => !alive(pidOf("backups", f) ?? 0));
  const deadLocks = dir("locks").filter((f) => !alive(pidOf("locks", f) ?? 0));
  const checks: Check[] = [];
  if (deadBackups.length > 0) {
    checks.push(warn("Instrumented source", `${deadBackups.length} file(s) were left modified by a server that died`, "They are restored the next time that app is launched."));
  }
  if (deadLocks.length > 0) {
    checks.push(warn("Device locks", `${deadLocks.length} stale lock(s) from a server that died`, "They are cleared automatically on the next launch."));
  }
  return checks;
}

const ICON = { ok: "✓", warn: "!", fail: "✗" } as const;

export function formatDoctor(checks: Check[]): string {
  const lines = checks.flatMap((c) => [`${ICON[c.status]} ${c.name}: ${c.detail}`, ...(c.fix ? [`    → ${c.fix}`] : [])]);
  const failed = checks.filter((c) => c.status === "fail").length;
  const warned = checks.filter((c) => c.status === "warn").length;
  return [...lines, "", failed > 0 ? `${failed} problem(s) to fix.` : warned > 0 ? `Ready, with ${warned} warning(s).` : "All good."].join("\n");
}
