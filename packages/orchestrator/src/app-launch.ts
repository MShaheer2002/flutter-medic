import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { resolveDevice, type DevicePlatform } from "./device-detection.js";
import { acquireDeviceLock, busyDevices } from "./device-lock.js";
import {
  closeClients,
  connectDartMcpToApp,
  connectMarionette,
  connectStdioClient,
  flutterRunArgs,
  getVmPid,
  launchApp,
  normalizeVmUri,
  stopProcess,
  waitForVmServiceUri,
} from "./mcp-clients.js";
import { stopIdbCompanion } from "./native-tap.js";
import { forceStopApp, getApplicationId, nativeLogFor, processIsOnDevice } from "./platform-support.js";
import type { AppTarget } from "./reproduction.js";

/** Shared by launch_app, investigate and the CLI. */
export interface LaunchOptions {
  /** Path to the Flutter project. */
  appPath: string;
  deviceId?: string;
  /** Entry file (flutter run -t), e.g. dev/main_bridge.dart. */
  target?: string;
  /** One or more --dart-define-from-file files. */
  dartDefineFromFile?: string | string[];
  flavor?: string;
  /** How long to wait for the build and start. Default 600. */
  launchTimeoutSeconds?: number;
}

export interface RunningApp extends AppTarget {
  /** Absent when we attached to an app someone else is running: we never stop it. */
  appProcess?: ChildProcessWithoutNullStreams;
  releaseDevice: () => void;
  applicationId: string;
  platform: DevicePlatform;
  deviceId: string;
  deviceName?: string;
  isSimulator: boolean;
}

// One build at a time: two builds of a project share build/, Gradle and Xcode
// locks. ponytail: one global queue; make it per project if launches are slow.
let builds: Promise<unknown> = Promise.resolve();
function queueBuild<T>(build: () => Promise<T>): Promise<T> {
  const turn = builds.then(build);
  builds = turn.catch(() => {});
  return turn;
}

function projectRoot(path: string): string {
  const appPath = resolve(path);
  if (!existsSync(join(appPath, "pubspec.yaml"))) {
    throw new Error(`No pubspec.yaml in ${appPath} — appPath must be the Flutter project's root.`);
  }
  return appPath;
}

async function connect(appUri: string, clients: { marionette?: Client; dartMcp?: Client }) {
  clients.marionette = await connectStdioClient("marionette");
  await connectMarionette(clients.marionette, appUri);
  clients.dartMcp = await connectStdioClient("dart");
  await connectDartMcpToApp(clients.dartMcp, appUri);
  return { marionette: clients.marionette, dartMcp: clients.dartMcp, pid: await getVmPid(clients.dartMcp, appUri) };
}

/** Launches and connects. On any failure nothing is left running. */
export async function startApp(options: LaunchOptions): Promise<RunningApp> {
  const appPath = projectRoot(options.appPath);
  const device = await resolveDevice(options.deviceId, options.deviceId ? undefined : busyDevices());
  const args = flutterRunArgs(device.id, appPath, options);
  const releaseDevice = acquireDeviceLock(device.id);

  let appProcess: ChildProcessWithoutNullStreams | undefined;
  const clients: { marionette?: Client; dartMcp?: Client } = {};
  let applicationId: string | undefined;
  try {
    // The timeout starts when this build starts, not while it waits its turn.
    const appUri = await queueBuild(() => {
      appProcess = launchApp(args, appPath);
      return waitForVmServiceUri(appProcess, (options.launchTimeoutSeconds ?? 600) * 1000);
    });
    const { marionette, dartMcp, pid } = await connect(appUri, clients);
    applicationId = await getApplicationId(device.platform, appPath, device.id, pid);

    return {
      marionette,
      dartMcp,
      appUri,
      appPath,
      variant: JSON.stringify({ target: options.target, flavor: options.flavor, defines: [options.dartDefineFromFile ?? []].flat() }),
      log: nativeLogFor(device.platform, device.id, device.isSimulator, applicationId, pid),
      appProcess: appProcess!,
      releaseDevice,
      applicationId,
      platform: device.platform,
      deviceId: device.id,
      deviceName: device.name,
      isSimulator: device.isSimulator,
    };
  } catch (err) {
    await Promise.all([
      appProcess && stopProcess(appProcess),
      closeClients(clients.marionette, clients.dartMcp).catch(() => {}),
    ]);
    // The app may already be on screen even though connecting to it failed.
    if (appProcess) {
      applicationId ??= await getApplicationId(device.platform, appPath).catch(() => undefined);
      if (applicationId) await forceStopApp(device.platform, device.id, device.isSimulator, applicationId).catch(() => {});
    }
    releaseDevice();
    throw err;
  }
}

export interface AttachOptions {
  appPath: string;
  deviceId: string;
  /** The running app's Dart VM service URL, as `flutter run` prints it. */
  vmServiceUri: string;
}

/** Connects to an app someone else is running. Closing never stops it. */
export async function attachApp(options: AttachOptions): Promise<RunningApp> {
  const appPath = projectRoot(options.appPath);
  const appUri = normalizeVmUri(options.vmServiceUri);
  const device = await resolveDevice(options.deviceId);
  const releaseDevice = acquireDeviceLock(device.id);

  const clients: { marionette?: Client; dartMcp?: Client } = {};
  try {
    const { marionette, dartMcp, pid } = await connect(appUri, clients);
    if (!pid || !(await processIsOnDevice(device.platform, device.id, pid))) {
      throw new Error(`That VM service is not an app running on ${device.name} (${device.id}). Check deviceId.`);
    }
    const applicationId = await getApplicationId(device.platform, appPath, device.id, pid);
    return {
      marionette,
      dartMcp,
      appUri,
      appPath,
      variant: "attached",
      log: nativeLogFor(device.platform, device.id, device.isSimulator, applicationId, pid),
      releaseDevice,
      applicationId,
      platform: device.platform,
      deviceId: device.id,
      deviceName: device.name,
      isSimulator: device.isSimulator,
    };
  } catch (err) {
    await closeClients(clients.marionette, clients.dartMcp).catch(() => {});
    releaseDevice();
    throw err;
  }
}

/** Runs every cleanup step even if one fails, and returns what went wrong. */
export async function stopApp(app: RunningApp): Promise<string[]> {
  const problems: string[] = [];
  const attempt = (label: string, step: Promise<unknown>) =>
    step.catch((err) => void problems.push(`${label}: ${err instanceof Error ? err.message : err}`));

  await Promise.all([
    app.appProcess && attempt("stop flutter run", stopProcess(app.appProcess)),
    attempt("close tool clients", closeClients(app.marionette, app.dartMcp)),
  ]);
  stopIdbCompanion(app.deviceId);
  if (app.appProcess) {
    await attempt("stop app", forceStopApp(app.platform, app.deviceId, app.isSimulator, app.applicationId));
  }
  app.releaseDevice();
  return problems;
}
