import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";

import { attachApp, startApp, stopApp, type AttachOptions, type LaunchOptions, type RunningApp } from "./app-launch.js";
import { CallQueue } from "./call-queue.js";
import { flowSessionIds, reproduceFlow, type Expectation, type FlowStep } from "./flow.js";
import { formatTimeline, timelineEntries, type TimelineEntry } from "./log-correlation.js";
import { FLUTTER_BIN, getFlutterVersion } from "./device-detection.js";
import {
  bringToForeground, playRoute, sendToBackground, setLocation, setLocked, setNetwork,
  type Device, type Point, type Route, type SavedNetwork,
} from "./device-control.js";
import { describeRevert, instrumentFile, restoreLeftovers, revertAll, revertFile } from "./instrumentation.js";
import { assertOneSelector, enterTextInto, type Selector } from "./interaction.js";
import { callChecked, getNetworkActivity, getRuntimeErrors, getVmPid, outputTail, takeAppLog, toolText } from "./mcp-clients.js";
import { tapNativeAndroid, tapNativeIos } from "./native-tap.js";
import { measureClockOffsetMs } from "./platform-support.js";
import { redactText } from "./redact.js";
import { generateFlowReport, generateReport } from "./report.js";
import {
  reproduce as runReproduction,
  restartApp,
  verifyAfterReload,
  readStableUi,
  type InvestigationStep,
} from "./reproduction.js";
import { deviceScreenshot } from "./screenshot.js";

// Sessions for the granular tools: several apps at once (a driver and a rider),
// each with its own clients, process, logs and cursors. Nothing about one app
// lives in module state. investigate() stays self-contained and needs none.
export interface Session extends RunningApp {
  id: string;
  logMarker: string;
  /** HTTP profile timestamp of the last observe(). */
  networkSince?: number;
  /** Attached apps have no `flutter run` output: where their device log was last read. */
  outputMarker?: string;
  /** Device clock minus the Mac's, in ms: logs and network times are in device time. */
  clockOffsetMs: number;
  queue: CallQueue;
  /** What we changed on the device, so closing can undo it. */
  device: { route?: Route; network?: { original: SavedNetwork; off: boolean } };
}

const sessions = new Map<string, Session>();
/** Ids reserved by a launch that is still running, with its app path. */
const pending = new Map<string, string>();

const SESSION_ID = /^[A-Za-z0-9_-]{1,32}$/;

/** Reserves an id BEFORE any await, so two parallel launches can't share one. */
function reserveId(requested: string | undefined, appPath: string): string {
  let id = requested;
  if (id === undefined) {
    let n = 1;
    while (sessions.has(`s${n}`) || pending.has(`s${n}`)) n++;
    id = `s${n}`;
  }
  if (!SESSION_ID.test(id)) throw new Error("sessionId must be 1-32 letters, digits, _ or -.");
  if (sessions.has(id) || pending.has(id)) {
    throw new Error(`A session "${id}" already exists. Close it first, or choose another sessionId.`);
  }
  pending.set(id, resolve(appPath));
  return id;
}

const openIds = () => [...sessions.keys(), ...[...pending.keys()].map((id) => `${id} (still launching)`)].join(", ");

/** Never guesses: with more than one app, the caller has to say which. */
export function findSession(sessionId?: string): Session {
  if (sessionId !== undefined) {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`No session "${sessionId}". Open sessions: ${openIds() || "none"}.`);
    return session;
  }
  if (sessions.size === 0) throw new Error("No active session. Call launch_app or attach_app first.");
  if (sessions.size + pending.size > 1) throw new Error(`Several sessions are open (${openIds()}). Pass sessionId.`);
  return [...sessions.values()][0];
}

function assertRunning(session: Session): void {
  const proc = session.appProcess;
  if (proc && (proc.exitCode !== null || proc.signalCode !== null)) {
    throw new Error(
      `The app process of session "${session.id}" exited (${proc.signalCode ?? `code ${proc.exitCode}`}). ` +
        `Call close_app, then launch_app again. Last output:\n${outputTail(proc)}`,
    );
  }
}

/** Runs one call against a session, after the calls already queued on it. */
export async function withSession<T>(
  sessionId: string | undefined,
  call: (session: Session) => Promise<T> | T,
): Promise<{ session: Session; value: T }> {
  const session = findSession(sessionId);
  const value = await session.queue.run(() => {
    assertRunning(session);
    return call(session);
  });
  return { session, value };
}

/**
 * Holds several sessions at once, so nothing else can touch them meanwhile.
 * Locks in sorted order: two callers can never wait on each other.
 */
export async function withSessions<T>(ids: string[], call: (sessions: Session[]) => Promise<T>): Promise<T> {
  const held = [...new Set(ids)].sort().map((id) => findSession(id));
  const hold = (i: number): Promise<T> =>
    i === held.length
      ? call(held)
      : held[i].queue.run(() => {
          assertRunning(held[i]);
          return hold(i + 1);
        });
  return hold(0);
}

export function listSessions() {
  const open = [...sessions.values()].map((s) => ({
    sessionId: s.id,
    appPath: s.appPath,
    applicationId: s.applicationId,
    deviceId: s.deviceId,
    deviceName: s.deviceName,
    platform: s.platform,
    state: !s.appProcess ? "attached" : s.appProcess.exitCode === null && s.appProcess.signalCode === null ? "running" : "exited",
  }));
  const launching = [...pending].map(([sessionId, appPath]) => ({ sessionId, appPath, state: "launching" }));
  return { sessions: [...open, ...launching] };
}

/** Reserves the id, starts the app with `start`, and registers the session. */
export async function openSession(sessionId: string | undefined, appPath: string, start: () => Promise<RunningApp>) {
  const id = reserveId(sessionId, appPath);
  try {
    // A previous server may have died with the source still instrumented.
    const leftovers = describeRevert(restoreLeftovers(appPath));
    const app = await start();
    const marker = await app.log.mark();
    const clockOffsetMs = await measureClockOffsetMs(app.platform, app.deviceId);
    sessions.set(id, { ...app, id, logMarker: marker, outputMarker: marker, clockOffsetMs, queue: new CallQueue(), device: {} });
    return {
      sessionId: id,
      deviceId: app.deviceId,
      deviceName: app.deviceName,
      appPath: app.appPath,
      applicationId: app.applicationId,
      ...(leftovers && { leftovers }),
    };
  } finally {
    pending.delete(id);
  }
}

export function launchAppSession({ sessionId, ...options }: LaunchOptions & { sessionId?: string }) {
  return openSession(sessionId, options.appPath, () => startApp(options)).then(async (result) => ({
    ...result,
    flutterVersion: await getFlutterVersion(FLUTTER_BIN).catch(() => "unknown"),
  }));
}

export function attachAppSession({ sessionId, ...options }: AttachOptions & { sessionId?: string }) {
  return openSession(sessionId, options.appPath, () => attachApp(options));
}

async function closeSession(session: Session): Promise<string> {
  sessions.delete(session.id);
  session.queue.close(`Session "${session.id}" was closed.`);

  // Source first: it matters most. Shared source stays instrumented while
  // another session of the same app is still using it.
  let reverted = "";
  const problems: string[] = [];
  const shared = [...sessions.values()].some((s) => s.appPath === session.appPath) || [...pending.values()].includes(session.appPath);
  if (!shared) {
    try {
      reverted = describeRevert(revertAll(session.appPath));
    } catch (err) {
      problems.push(`revert instrumentation: ${err instanceof Error ? err.message : err}`);
    }
  }
  problems.push(...(await undoDeviceChanges(session)));
  problems.push(...(await stopApp(session)));

  const kept = session.appProcess ? "" : "The attached app was left running.";
  return [`Session "${session.id}" closed.`, kept, reverted, problems.length > 0 ? `Cleanup problems: ${problems.join("; ")}` : ""]
    .filter(Boolean)
    .join(" ");
}

/** Does not wait behind queued calls: a hung one must not block closing. */
export async function closeApp(sessionId?: string, all = false) {
  if (!all && sessionId === undefined && sessions.size === 0) {
    return { message: "No active session — nothing to close." };
  }
  const targets = all ? [...sessions.values()] : [findSession(sessionId)];
  const messages = await Promise.all(targets.map(closeSession));
  return { message: messages.join(" ") || "No active session — nothing to close." };
}

const deviceOf = (s: Session): Device => ({
  platform: s.platform,
  deviceId: s.deviceId,
  isSimulator: s.isSimulator,
  applicationId: s.applicationId,
});

/** Closing must leave the device as we found it (network back on, route stopped). */
async function undoDeviceChanges(session: Session): Promise<string[]> {
  const problems: string[] = [];
  session.device.route?.cancel();
  const { network } = session.device;
  if (network?.off) {
    await setNetwork(deviceOf(session), true, network.original).catch((err) =>
      problems.push(`turn network back on: ${err instanceof Error ? err.message : err}`),
    );
  }
  return problems;
}

export type ElementMatcher = Omit<Selector, "focused">;

/** Other sessions run the same source: an edit reaches them only after their own reload. */
function othersNeedReload(session: Session): string {
  const others = [...sessions.values()].filter((s) => s !== session && s.appPath === session.appPath).map((s) => s.id);
  return others.length > 0 ? ` Sessions of the same app also need hot_reload: ${others.join(", ")}.` : "";
}

/** What the app printed since last asked. */
async function takeOutput(session: Session): Promise<string> {
  if (session.appProcess) return takeAppLog(session.appProcess);
  const since = session.outputMarker ?? session.logMarker;
  session.outputMarker = await session.log.mark();
  return session.log.output(since);
}

export async function tap(session: Session, matcher: ElementMatcher) {
  assertOneSelector(matcher);
  await callChecked(session.marionette, "tap", { ...matcher });
  return { message: "Tapped." };
}

export async function enterText(session: Session, selector: Selector, input: string) {
  const { verified } = await enterTextInto(session.marionette, selector, input);
  return {
    message: verified
      ? "Entered text."
      : "Entered text, but could not verify where it landed (obscured or focus-only field) — check with observe.",
    verified,
  };
}

function profileTimestamp(networkActivity: string): number | undefined {
  try {
    return (JSON.parse(networkActivity) as { timestamp?: number }).timestamp;
  } catch {
    return undefined; // "HTTP profile unavailable: …"
  }
}

/**
 * Raw evidence, no judgment applied — the calling agent decides what it
 * means. Log output covers everything since the last observe() call (or
 * since launch_app, on the first call).
 */
export async function observe(session: Session, includeBodies = false) {
  // Not a single read: right after an action the listing is still the previous frame.
  const { text: interactiveElements, stable: uiSettled } = await readStableUi(session.marionette, 2000);
  const runtimeErrors = await getRuntimeErrors(session.dartMcp, session.appUri);
  const nativeLog = await session.log.since(session.logMarker);
  const networkActivity = await getNetworkActivity(session.dartMcp, session.appUri, includeBodies, session.networkSince);
  const appLog = await takeOutput(session);

  session.logMarker = await session.log.mark();
  session.networkSince = profileTimestamp(networkActivity) ?? session.networkSince;

  const routeError = session.device.route?.error;
  return { interactiveElements, uiSettled, runtimeErrors, nativeLog, appLog, networkActivity, ...(routeError && { routeError }) };
}

export async function hotRestart(session: Session) {
  await restartApp(session);
  session.logMarker = await session.log.mark();
  session.networkSince = undefined;
  return { message: "Hot restart complete." };
}

/**
 * Verifies steps discovered through exploration, against the app already open
 * — hot-restarts before every attempt like investigate() does, but never
 * terminates or relaunches the app.
 */
export async function reproduce(session: Session, steps: InvestigationStep[], expectedElementKey?: string) {
  const result = await runReproduction(session, steps, expectedElementKey);
  session.logMarker = await session.log.mark();
  session.networkSince = undefined;
  await takeOutput(session); // the runs' output is not "since the last observe"
  return { ...result, report: generateReport(result) };
}

export async function doubleTap(session: Session, matcher: ElementMatcher, delay?: number) {
  assertOneSelector(matcher);
  await callChecked(session.marionette, "double_tap", { ...matcher, delay });
  return { message: "Double-tapped." };
}

export async function longPress(session: Session, matcher: ElementMatcher, duration?: number) {
  assertOneSelector(matcher);
  await callChecked(session.marionette, "long_press", { ...matcher, duration });
  return { message: "Long-pressed." };
}

/** Desktop only — dispatches a secondary-button (right-click) pointer event. */
export async function secondaryTap(session: Session, matcher: ElementMatcher) {
  assertOneSelector(matcher);
  await callChecked(session.marionette, "secondary_tap", { ...matcher });
  return { message: "Secondary-tapped." };
}

export interface SwipeParams {
  /** Element-based mode: target + direction (+ optional distance). */
  key?: string;
  identifier?: string;
  text?: string;
  direction?: "left" | "right" | "up" | "down";
  distance?: number;
  /** Coordinate-based mode: all four required together, instead of the above. */
  startX?: number;
  startY?: number;
  endX?: number;
  endY?: number;
}

export async function swipe(session: Session, params: SwipeParams) {
  const { key, identifier, text, direction, distance, ...points } = params;
  const given = Object.values(points).filter((v) => v !== undefined).length;
  if (given > 0) {
    const elementMode = [key, identifier, text, direction, distance].some((v) => v !== undefined);
    if (given !== 4 || elementMode) {
      throw new Error("swipe takes either startX, startY, endX and endY (all four, nothing else) or a target plus direction.");
    }
  } else {
    assertOneSelector({ key, identifier, text });
    if (!direction) throw new Error("swipe needs a direction with a target.");
  }
  await callChecked(session.marionette, "swipe", { ...params });
  return { message: "Swiped." };
}

/** scale > 1 zooms in, scale < 1 zooms out. */
export async function pinchZoom(session: Session, matcher: ElementMatcher, scale: number, startDistance?: number) {
  assertOneSelector(matcher);
  await callChecked(session.marionette, "pinch_zoom", { ...matcher, scale, start_distance: startDistance });
  return { message: "Pinch-zoomed." };
}

/** Scrolls the view until an element matching key/text becomes visible. */
export async function scrollTo(session: Session, target: Pick<Selector, "key" | "identifier" | "text">) {
  assertOneSelector(target);
  await callChecked(session.marionette, "scroll_to", { ...target });
  return { message: "Scrolled." };
}

/** Android: a real system back key. iOS: Marionette's pop. Says nothing about the outcome. */
export async function pressBackButton(session: Session) {
  if (session.platform === "android") {
    await promisify(execFile)("adb", ["-s", session.deviceId, "shell", "input", "keyevent", "KEYCODE_BACK"]);
  } else {
    await callChecked(session.marionette, "press_back_button");
  }
  return { message: "Back pressed. Call observe to see what it did." };
}

/**
 * Taps a native OS element (a permission dialog, a system sign-in sheet) by
 * visible text/label — outside the Flutter widget tree entirely, so
 * Marionette's tap can't reach it. iOS needs idb (see native-tap.ts).
 */
export async function tapNative(session: Session, label: string) {
  const result =
    session.platform === "android"
      ? await tapNativeAndroid(session.deviceId, label)
      : await tapNativeIos(session.deviceId, label);
  return { message: `Tapped native element matching "${result.matchedLabel}" at (${result.x}, ${result.y}).` };
}

/**
 * Real key events through the focus system (unlike enter_text, which just
 * replaces a field's value) — for submit-on-enter, tab navigation, escape,
 * arrow keys, or shortcuts via modifiers (e.g. "control,shift").
 */
export async function pressKey(session: Session, key: string, modifiers?: string) {
  await callChecked(session.marionette, "press_key", { key, modifiers });
  return { message: `Pressed key "${key}".` };
}

/** Marionette's capture: one image per Flutter view, without native views. */
export async function takeScreenshots(session: Session) {
  const result = await callChecked(session.marionette, "take_screenshots");
  const content = (result as { content: Array<{ type: string; data?: string; mimeType?: string }> }).content;
  return content.flatMap((c) => (c.type === "image" && c.data ? [{ data: c.data, mimeType: c.mimeType ?? "image/png" }] : []));
}

export async function takeDeviceScreenshot(session: Session) {
  const png = await deviceScreenshot(session.platform, session.deviceId);
  return [{ data: png.toString("base64"), mimeType: "image/png" }];
}

/** Marionette's own app log collector — separate from observe()'s VM-service/logcat evidence. */
export async function getLogs(session: Session) {
  const result = await callChecked(session.marionette, "get_logs");
  return { logs: redactText(toolText(result)) };
}

/** Reloads Dart code without restarting the app — preserves state, unlike hot_restart. */
export async function hotReload(session: Session) {
  await callChecked(session.marionette, "hot_reload");
  return { message: `Hot reload complete.${othersNeedReload(session)}` };
}

/**
 * Temporary code instrumentation (Phase 3, §13): insert extra logging into the
 * app's own source, then hot_reload and observe. filePath must resolve inside
 * the app. close_app reverts it if you forget.
 */
export async function instrumentCode(session: Session, filePath: string, atLine: number, code: string) {
  instrumentFile(session.appPath, filePath, atLine, code);
  return {
    message:
      `Inserted instrumentation into ${filePath} as the new line ${atLine + 1}. Call hot_reload (or hot_restart) to pick it up.` +
      othersNeedReload(session),
  };
}

/** Restores a file instrument_code touched back to its original content. Omit filePath to revert everything. */
export async function revertInstrumentation(session: Session, filePath?: string) {
  const result = filePath ? revertFile(session.appPath, filePath) : revertAll(session.appPath);
  return { message: describeRevert(result) || "Nothing was instrumented." };
}

/**
 * Re-verify after a coding agent edits the source. hot_reload preserves state
 * but won't re-run initState and the like; for those bugs pass "hot_restart"
 * with the original steps.
 */
export async function verifyFix(
  session: Session,
  expectedElementKey?: string,
  reloadMode: "hot_reload" | "hot_restart" = "hot_reload",
  steps?: InvestigationStep[],
) {
  await takeOutput(session); // judge only what happens after the reload
  const result = await verifyAfterReload(session, expectedElementKey, reloadMode, steps);
  session.logMarker = await session.log.mark();
  session.networkSince = undefined;
  return { ...result, appLog: await takeOutput(session) };
}

/** One route at a time, and a fixed location replaces it. */
function stopRoute(session: Session): void {
  session.device.route?.cancel();
  session.device.route = undefined;
}

export async function setDeviceLocation(session: Session, point: Point) {
  stopRoute(session);
  await setLocation(deviceOf(session), point);
  return { message: `Location set to ${point.lat}, ${point.lng}.` };
}

export async function playDeviceRoute(session: Session, points: Point[], speedMps: number) {
  stopRoute(session);
  session.device.route = await playRoute(deviceOf(session), points, speedMps);
  return { message: `Route started (${points.length} points at ${speedMps} m/s). It plays in the background: call stop_route to end it.` };
}

export async function stopDeviceRoute(session: Session) {
  const had = session.device.route && !session.device.route.done;
  stopRoute(session);
  return { message: had ? "Route stopped." : "No route was playing." };
}

export async function setDeviceNetwork(session: Session, on: boolean) {
  const original = await setNetwork(deviceOf(session), on, session.device.network?.original);
  session.device.network = { original, off: !on };
  return { message: on ? "Network on." : "Network off (Wi-Fi and mobile data). It is restored when the session closes." };
}

export async function backgroundApp(session: Session) {
  await sendToBackground(deviceOf(session));
  return { message: "App sent to the background." };
}

export async function foregroundApp(session: Session) {
  await bringToForeground(deviceOf(session));
  // A launch that restarted the app would have replaced the VM we are connected to.
  const pid = await getVmPid(session.dartMcp, session.appUri).catch(() => undefined);
  if (!pid) throw new Error("The app is in front, but it was restarted: the previous connection is gone. Launch it again.");
  return { message: "App brought to the foreground." };
}

export async function lockDevice(session: Session, locked: boolean) {
  await setLocked(deviceOf(session), locked);
  return { message: locked ? "Screen locked." : "Screen unlocked." };
}

/**
 * Observes sessions at the same moment. One failing does not lose the others'
 * evidence, and the timeline interleaves their logs and requests on one clock.
 */
export async function observeAll(includeBodies = false, sessionIds?: string[]) {
  const ids = sessionIds ?? [...sessions.keys()];
  if (ids.length === 0) throw new Error("No active session. Call launch_app or attach_app first.");
  const results = await Promise.all(
    ids.map(async (id) => {
      try {
        const { session, value } = await withSession(id, (s) => observe(s, includeBodies));
        return { id, value, entries: timelineEntries(value.nativeLog, value.networkActivity, id, session.clockOffsetMs) };
      } catch (err) {
        return { id, error: err instanceof Error ? err.message : String(err), entries: [] as TimelineEntry[] };
      }
    }),
  );
  return {
    sessions: Object.fromEntries(results.map((r) => [r.id, "error" in r ? { error: r.error } : r.value])),
    timeline: formatTimeline(results.flatMap((r) => r.entries)),
  };
}

/** The same scenario as `reproduce`, across several apps; see flow.ts. */
export async function reproduceAcross(steps: FlowStep[], expected: Expectation[] = [], goal?: string) {
  const ids = flowSessionIds(steps, expected);
  return withSessions(ids, async (held) => {
    const apps = Object.fromEntries(held.map((s) => [s.id, s]));
    const offsets = Object.fromEntries(held.map((s) => [s.id, s.clockOffsetMs]));
    const result = await reproduceFlow(apps, steps, expected, offsets);
    for (const s of held) {
      s.logMarker = await s.log.mark();
      s.networkSince = undefined;
      await takeOutput(s); // the runs' output is not "since the last observe"
    }
    return { ...result, report: generateFlowReport(result, goal) };
  });
}
