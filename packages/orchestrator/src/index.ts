#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { INSTRUCTIONS } from "./instructions.js";
import { VERSION } from "./version.js";
import { releaseAllDeviceLocks } from "./device-lock.js";
import { revertAll } from "./instrumentation.js";
import { runInvestigation } from "./investigate.js";
import { killLaunchedApps } from "./mcp-clients.js";
import { stopIdbCompanion } from "./native-tap.js";
import { resetBaselines } from "./baseline.js";
import { checkEndpoint } from "./network-check.js";
import {
  closeApp,
  doubleTap,
  enterText,
  getLogs,
  hotReload,
  hotRestart,
  instrumentCode,
  attachAppSession,
  backgroundApp,
  foregroundApp,
  launchAppSession,
  lockDevice,
  observeAll,
  reproduceAcross,
  playDeviceRoute,
  setDeviceLocation,
  setDeviceNetwork,
  stopDeviceRoute,
  listSessions,
  withSession,
  type Session,
  longPress,
  observe,
  pinchZoom,
  pressBackButton,
  tapNative,
  takeDeviceScreenshot,
  pressKey,
  reproduce,
  revertInstrumentation,
  scrollTo,
  secondaryTap,
  swipe,
  takeScreenshots,
  tap,
  verifyFix,
} from "./session.js";

// `npx flutter-medic doctor` checks the machine and exits.
if (process.argv[2] === "doctor") {
  const { formatDoctor, runDoctor } = await import("./doctor.js");
  const checks = await runDoctor();
  console.log(formatDoctor(checks));
  process.exit(checks.some((c) => c.status === "fail") ? 1 : 0);
}

// `npx flutter-medic init` runs setup (detect project + agents, register
// itself) instead of starting the MCP server — branch before building any
// of the server below, since init mode never needs it.
if (process.argv[2] === "init") {
  const { runInit } = await import("./init.js");
  try {
    const args = process.argv.slice(3);
    const flags = {
      agents: args.filter((a) => a.startsWith("--agent=")).map((a) => a.slice("--agent=".length)),
      all: args.includes("--all"),
    };
    await runInit(args.find((a) => !a.startsWith("--")), flags);
    process.exit(0);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

const stepsSchema = z.array(
  z.object({
    action: z.enum(["tap", "enter_text", "wait_for"]),
    key: z.string().optional().describe("The widget's ValueKey — give exactly one way to target"),
    identifier: z.string().optional().describe("Semantics identifier"),
    text: z.string().optional().describe("Visible text; for enter_text, the field's label or current text"),
    type: z.string().optional().describe("Widget type name"),
    coordinates: z.object({ x: z.number(), y: z.number() }).optional(),
    focused: z.boolean().optional().describe("enter_text only: the focused field"),
    input: z.string().optional().describe("Required for enter_text"),
    timeoutMs: z.number().optional().describe("wait_for only: how long to wait for the target (default 10000)"),
  }),
);

const server = new McpServer({ name: "flutter-medic", version: VERSION }, { instructions: INSTRUCTIONS });

function textResult(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

const newSessionId = z
  .string()
  .optional()
  .describe('A name for this session, e.g. "driver" or "rider". Generated (s1, s2…) if omitted.');

const sessionIdField = z
  .string()
  .optional()
  .describe("Which session. Optional with one open session; required with several.");

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** A tool that acts on one session: adds sessionId in, runs in that session's queue, and labels the result. */
function sessionTool(
  name: string,
  config: { title: string; description: string; inputSchema: Record<string, z.ZodTypeAny> },
  handler: (session: Session, args: any) => Promise<object | Array<{ data: string; mimeType: string }>>,
) {
  server.registerTool(
    name,
    { ...config, inputSchema: { ...config.inputSchema, sessionId: sessionIdField } },
    async ({ sessionId, ...args }: any) => {
      const { session, value } = await withSession(sessionId, (s) => handler(s, args));
      return Array.isArray(value) ? imageResult(session.id, value) : textResult({ sessionId: session.id, ...value });
    },
  );
}

// Shared by launch_app and investigate.
const launchSchema = {
  appPath: z.string().describe("Absolute path to the Flutter project root"),
  deviceId: z
    .string()
    .optional()
    .describe("Device ID from `flutter devices`. Auto-detected if exactly one Android device or iOS Simulator."),
  target: z
    .string()
    .optional()
    .describe('Entry file if not lib/main.dart, e.g. "dev/main_bridge.dart". Relative to appPath.'),
  dartDefineFromFile: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe("File(s) passed as --dart-define-from-file, relative to appPath"),
  flavor: z.string().optional().describe("Build flavor"),
  launchTimeoutSeconds: z.number().positive().optional().describe("Build and start time limit (default 600)"),
};

function imageResult(sessionId: string, images: Array<{ data: string; mimeType: string }>) {
  const label: Content = {
    type: "text",
    text: JSON.stringify({ sessionId, ...(images.length === 0 && { message: "No screenshot was returned." }) }),
  };
  return { content: [label, ...images.map((i): Content => ({ type: "image", ...i }))] };
}

// Shared by every gesture tool that targets an element the way Marionette
// itself does: exactly one of key / text / type / coordinates.
const matcherSchema = {
  key: z.string().optional().describe("The widget's ValueKey — prefer this when known"),
  identifier: z.string().optional().describe("The Semantics identifier"),
  text: z.string().optional().describe("The element's visible text content"),
  type: z.string().optional().describe('The widget\'s Flutter type name (e.g. "ListTile")'),
  coordinates: z
    .object({ x: z.number(), y: z.number() })
    .optional()
    .describe("Screen coordinates, if no other selector applies"),
};

server.registerTool(
  "investigate",
  {
    title: "Investigate a Flutter app",
    description:
      "Launches a Flutter app fresh and runs the given interaction steps, checking " +
      "for tier-1 anomaly signals (a runtime exception, or an expected widget that " +
      "never appeared). Reproduces the flow 3x before reporting, then closes the " +
      "app. Every run starts with a hot restart, so steps must begin at the app's first screen; a step that " +
      "cannot be performed makes the verdict inconclusive. Works against any Flutter project — the caller supplies the steps and, " +
      "optionally, what widget key it expects to see afterward. Best when you " +
      "already know exactly what to do and check and don't have a session open " +
      "yet. If you've already explored with launch_app, use reproduce instead — " +
      "it verifies against the app that's already running, without a full terminate-and-relaunch.",
    inputSchema: {
      ...launchSchema,
      goal: z.string().describe("Human-readable description of what's being verified"),
      steps: stepsSchema
        .describe("Interaction steps to reach the state worth observing"),
      expectedElementKey: z
        .string()
        .optional()
        .describe("If given, its absence after the steps run is treated as an anomaly"),
    },
  },
  async (params) => {
    const report = await runInvestigation(params);
    return textResult(report);
  },
);

server.registerTool(
  "launch_app",
  {
    title: "Launch a Flutter app for exploration",
    description:
      "Starts a Flutter app on a device and keeps the session open for tap, enter_text, observe and the rest. " +
      "Several apps can run at once, one per device — e.g. a driver and a rider, even from the same project: " +
      "give each a sessionId. Builds run one after another. Needs flutter_medic_bridge initialised by the " +
      "entry file that is launched.",
    inputSchema: { ...launchSchema, sessionId: newSessionId },
  },
  async (options) => textResult(await launchAppSession(options)),
);

server.registerTool(
  "attach_app",
  {
    title: "Attach to an app that is already running",
    description:
      "Connects to a debug app someone else started, without relaunching it. close_app only disconnects. " +
      "hot_reload, hot_restart and reproduce need the app to be running under `flutter run`.",
    inputSchema: {
      appPath: z.string().describe("Absolute path to the Flutter project root"),
      deviceId: z.string().describe("The device the app is running on"),
      vmServiceUri: z.string().describe("The local Dart VM service URL that `flutter run` printed"),
      sessionId: newSessionId,
    },
  },
  async (options) => textResult(await attachAppSession(options)),
);

server.registerTool(
  "observe_all",
  {
    title: "Observe several sessions at once",
    description:
      "observe on every open session (or the ones in sessionIds) at the same moment, plus one `timeline` that " +
      "interleaves their native logs and network requests, tagged by session and ordered on a single clock. " +
      "One session failing does not lose the others: it shows as { error } in its place.",
    inputSchema: {
      includeBodies: z.boolean().optional().describe("Include (redacted) HTTP request/response bodies"),
      sessionIds: z.array(z.string()).optional(),
    },
  },
  async ({ includeBodies, sessionIds }) => textResult(await observeAll(includeBodies, sessionIds)),
);

server.registerTool(
  "reproduce_flow",
  {
    title: "Reproduce a scenario across several apps",
    description:
      "Runs one ordered scenario against several open sessions — e.g. the rider books, the driver sees the " +
      "request — 3x, hot-restarting EVERY involved app before each run. Each step names its sessionId; " +
      "use action wait_for (with key, identifier or text, and timeoutMs) to wait for something to show up in " +
      "another app. A wait_for that times out is a finding (wait-timeout) and ends that run. `expected` lists " +
      "keys that must be on screen at the end, per session. Confirmed = the same finding, in the same app, in " +
      "every run. The involved sessions are locked for the whole flow. Backend state such as an open ride is " +
      "NOT reset between runs: end the flow in a clean state or the runs won't be equal.",
    inputSchema: {
      steps: z.array(
        z.object({
          sessionId: z.string(),
          action: z.enum(["tap", "enter_text", "wait_for"]),
          key: z.string().optional(),
          identifier: z.string().optional(),
          text: z.string().optional(),
          type: z.string().optional(),
          coordinates: z.object({ x: z.number(), y: z.number() }).optional(),
          input: z.string().optional().describe("Required for enter_text"),
          timeoutMs: z.number().optional().describe("wait_for only (default 10000)"),
        }),
      ),
      expected: z.array(z.object({ sessionId: z.string(), key: z.string() })).optional(),
      goal: z.string().optional().describe("Title for the report"),
    },
  },
  async ({ steps, expected, goal }) => textResult(await reproduceAcross(steps, expected, goal)),
);

server.registerTool(
  "list_sessions",
  {
    title: "List open sessions",
    description: "Every open or launching session: its id, app, device and state.",
    inputSchema: {},
  },
  async () => textResult(listSessions()),
);

server.registerTool(
  "close_app",
  {
    title: "Close a session",
    description:
      "Stops the app and releases its session (an attached app is left running). With several sessions open, " +
      "pass sessionId, or all: true. Safe to call when none is open.",
    inputSchema: { sessionId: sessionIdField, all: z.boolean().optional().describe("Close every session") },
  },
  async ({ sessionId, all }) => textResult(await closeApp(sessionId, all)),
);

sessionTool(
  "tap",
  {
    title: "Tap a widget",
    description:
      "Taps the matched element — by key, text, type, or screen coordinates (for widgets with no key or " +
      "own accessible label, e.g. an icon-only social-sign-in button).",
    inputSchema: matcherSchema,
  },
  async (s, matcher) => tap(s, matcher),
);

sessionTool(
  "enter_text",
  {
    title: "Enter text into a field",
    description:
      "Replaces a text field's value. Target it with exactly one of: key, identifier, text (the field's label or " +
      "current text), type, coordinates, or focused: true. For text/type/coordinates the field is tapped first and " +
      "anything that is not a text field is refused; `verified` says whether the value was confirmed on that field.",
    inputSchema: { ...matcherSchema, focused: z.boolean().optional().describe("Type into the focused field"), input: z.string().describe("Text to type") },
  },
  async (s, { input, ...selector }) => enterText(s, selector, input),
);

sessionTool(
  "observe",
  {
    title: "Observe the current app state",
    description:
      "Returns the widget tree, VM-service runtime exceptions, `appLog` (what the app printed, including " +
      "print/debugPrint), network requests added or updated since the last call, and any " +
      "native-log exceptions since the last observe call (or since launch_app, on " +
      "the first call). Raw evidence, no judgment applied — you decide what it means. Secrets and " +
      "personal data in logs and network traffic are redacted; request/response bodies are left out " +
      "unless includeBodies is true. On-screen text is not redacted.",
    inputSchema: {
      includeBodies: z.boolean().optional().describe("Include (redacted) HTTP request/response bodies"),
    },
  },
  async (s, { includeBodies }) => observe(s, includeBodies),
);

sessionTool(
  "hot_restart",
  {
    title: "Hot restart the app",
    description: "Restarts the currently launched app from main(), resetting all state.",
    inputSchema: {},
  },
  async (s) => hotRestart(s),
);

sessionTool(
  "reproduce",
  {
    title: "Reproduce and verify steps against the running app",
    description:
      "Runs the given steps against the app already open from launch_app, 3x, " +
      "hot-restarting before EVERY run — so steps must start from the app's first screen, not from where " +
      "exploration left off. Verdict: confirmed (same anomaly in all runs), not-reproduced, or inconclusive " +
      "(a step could not be performed). Never terminates or relaunches the app. Use investigate instead if " +
      "you don't have a session open yet.",
    inputSchema: {
      steps: stepsSchema
        .describe("Interaction steps to reach the state worth observing"),
      expectedElementKey: z
        .string()
        .optional()
        .describe("If given, its absence after the steps run is treated as an anomaly"),
    },
  },
  async (s, { steps, expectedElementKey }) => reproduce(s, steps, expectedElementKey),
);

sessionTool(
  "double_tap",
  {
    title: "Double-tap a widget",
    description: "Double-taps the matched element — text selection, zoom, or anything responding to double tap.",
    inputSchema: { ...matcherSchema, delay: z.number().optional().describe("Time between taps in ms (default 100)") },
  },
  async (s, { delay, ...matcher }) => doubleTap(s, matcher, delay),
);

sessionTool(
  "long_press",
  {
    title: "Long-press (hold) a widget",
    description: "Holds a press on the matched element — context menus, reorderable lists, etc.",
    inputSchema: {
      ...matcherSchema,
      duration: z.number().optional().describe("How long to hold, in ms (default 600)"),
    },
  },
  async (s, { duration, ...matcher }) => longPress(s, matcher, duration),
);

sessionTool(
  "secondary_tap",
  {
    title: "Secondary-tap (right-click) a widget",
    description: "Desktop only. Dispatches a right-button pointer event — for onSecondaryTap / context menus.",
    inputSchema: matcherSchema,
  },
  async (s, matcher) => secondaryTap(s, matcher),
);

sessionTool(
  "swipe",
  {
    title: "Swipe or drag",
    description:
      "Element-based: key/text + direction (+ optional distance). Or coordinate-based: startX/startY/endX/endY " +
      "together, for exact control. For PageView, Dismissible, Drawer, Slider, and similar swipe-based widgets.",
    inputSchema: {
      key: z.string().optional(),
      identifier: z.string().optional(),
      text: z.string().optional(),
      direction: z.enum(["left", "right", "up", "down"]).optional(),
      distance: z.number().optional().describe("Pixels, element-based mode only (default 200)"),
      startX: z.number().optional(),
      startY: z.number().optional(),
      endX: z.number().optional(),
      endY: z.number().optional(),
    },
  },
  async (s, params) => swipe(s, params),
);

sessionTool(
  "pinch_zoom",
  {
    title: "Pinch-zoom a widget",
    description: "Pinch gesture on the matched element — maps, images, PDFs, anything zoomable.",
    inputSchema: {
      ...matcherSchema,
      scale: z.number().describe("> 1.0 zooms in, < 1.0 zooms out"),
      startDistance: z.number().optional().describe("Initial finger distance in pixels (default 200)"),
    },
  },
  async (s, { scale, startDistance, ...matcher }) => pinchZoom(s, matcher, scale, startDistance),
);

sessionTool(
  "scroll_to",
  {
    title: "Scroll until an element is visible",
    description: "Scrolls the view until the element matching key or text becomes visible.",
    inputSchema: {
      key: z.string().optional().describe("The widget's ValueKey"),
      identifier: z.string().optional().describe("The Semantics identifier"),
      text: z.string().optional().describe("The element's visible text content"),
    },
  },
  async (s, target) => scrollTo(s, target),
);

sessionTool(
  "press_back_button",
  {
    title: "Press the system back button",
    description:
      "Android: a real system back key press. iOS: pops through Flutter. Use observe to see the result — " +
      "a screen may legitimately block it.",
    inputSchema: {},
  },
  async (s) => pressBackButton(s),
);

sessionTool(
  "tap_native",
  {
    title: "Tap a native OS dialog element",
    description:
      "Taps a native (non-Flutter) UI element by its visible text or accessibility label — a permission " +
      "prompt, a system sign-in sheet — that lives outside the Flutter widget tree, where Marionette's tap " +
      "can't reach. Works on Android (adb/uiautomator) and iOS (idb) for native alerts and dialogs. Can't " +
      "reach content rendered inside a web view (e.g. the account picker inside an OAuth flow) — that's a " +
      "platform limitation, not something this tool can currently work around.",
    inputSchema: {
      label: z.string().describe('Visible text or accessibility label of the element to tap, e.g. "Allow" or "Continue"'),
    },
  },
  async (s, { label }) => tapNative(s, label),
);

const pointSchema = z.object({ lat: z.number().describe("-90..90"), lng: z.number().describe("-180..180") });

sessionTool(
  "set_location",
  {
    title: "Set the device's GPS location",
    description:
      "Android emulator or iOS Simulator only. Stops any route that is playing. Coordinates are lat then lng.",
    inputSchema: { lat: pointSchema.shape.lat, lng: pointSchema.shape.lng },
  },
  async (s, { lat, lng }) => setDeviceLocation(s, { lat, lng }),
);

sessionTool(
  "play_route",
  {
    title: "Move the device along a route",
    description:
      "Moves the simulated location along the points at a constant speed, in the background — the call returns " +
      "at once, so you can drive another session meanwhile. Android emulator or iOS Simulator only. Replaces any " +
      "route already playing. A failure is reported by the next observe as routeError.",
    inputSchema: {
      points: z.array(pointSchema).describe("2 to 1000 waypoints"),
      speedMps: z.number().describe("Metres per second, e.g. 14 for ~50 km/h"),
    },
  },
  async (s, { points, speedMps }) => playDeviceRoute(s, points, speedMps),
);

sessionTool(
  "stop_route",
  {
    title: "Stop a playing route",
    description: "Stops the route. On Android the device stays at its last position; an iOS Simulator loses its location.",
    inputSchema: {},
  },
  async (s) => stopDeviceRoute(s),
);

sessionTool(
  "set_network",
  {
    title: "Turn the device's network on or off",
    description:
      "Android only: Wi-Fi and mobile data together. Turning it off on a real phone affects everything on that phone, " +
      "and is refused over wireless adb. Restored when the session closes. An iOS Simulator shares the Mac's network.",
    inputSchema: { on: z.boolean() },
  },
  async (s, { on }) => setDeviceNetwork(s, on),
);

sessionTool(
  "app_background",
  { title: "Send the app to the background", description: "Like pressing Home.", inputSchema: {} },
  async (s) => backgroundApp(s),
);

sessionTool(
  "app_foreground",
  {
    title: "Bring the app back to the front",
    description: "Brings the running app forward without restarting it; fails if it had to be restarted.",
    inputSchema: {},
  },
  async (s) => foregroundApp(s),
);

sessionTool(
  "lock_screen",
  {
    title: "Lock or unlock the screen",
    description:
      "Android: sleep/wake, and unlock works only without a PIN. iOS Simulator: needs idb. Use app_foreground afterwards.",
    inputSchema: { locked: z.boolean() },
  },
  async (s, { locked }) => lockDevice(s, locked),
);

sessionTool(
  "press_key",
  {
    title: "Press a keyboard key",
    description:
      "Sends a real key event through the focus system (unlike enter_text, which just replaces a field's " +
      "value) — submit with enter, move focus with tab, dismiss with escape, edit with backspace/arrows, or " +
      "trigger shortcuts via modifiers. Sent to whatever currently has focus — tap a target first if needed.",
    inputSchema: {
      key: z
        .string()
        .describe(
          "enter, tab, escape, backspace, delete, space, arrowUp/Down/Left/Right, home, end, pageUp, pageDown, or a single a-z/0-9 character",
        ),
      modifiers: z
        .string()
        .optional()
        .describe('Comma-separated: control, shift, alt, meta (e.g. "control,shift")'),
    },
  },
  async (s, { key, modifiers }) => pressKey(s, key, modifiers),
);

sessionTool(
  "take_screenshots",
  {
    title: "Take screenshots",
    description:
      "PNG of every Flutter view, as drawn by Flutter. Native views (maps, web views, system dialogs) are " +
      "missing — use device_screenshot for those. Screenshots are NOT redacted.",
    inputSchema: {},
  },
  async (s) => takeScreenshots(s),
);

sessionTool(
  "device_screenshot",
  {
    title: "Screenshot the device screen",
    description:
      "PNG of the whole device screen, including native views such as maps, system dialogs and the status bar. " +
      "Not redacted.",
    inputSchema: {},
  },
  async (s) => takeDeviceScreenshot(s),
);

sessionTool(
  "get_logs",
  {
    title: "Get Marionette's app logs",
    description:
      "Marionette's own collected app logs since launch or the last hot reload — separate from observe()'s " +
      "VM-service/native-log evidence. Needs a marionette_logging/marionette_logger adapter wired into the " +
      "target app to work; errors with setup instructions otherwise.",
    inputSchema: {},
  },
  async (s) => getLogs(s),
);

sessionTool(
  "hot_reload",
  {
    title: "Hot reload the app",
    description: "Reloads Dart code without restarting — preserves current state, unlike hot_restart.",
    inputSchema: {},
  },
  async (s) => hotReload(s),
);

sessionTool(
  "instrument_code",
  {
    title: "Temporarily instrument app source",
    description:
      "For bugs that don't show up in any existing evidence stream (interactive elements, runtime " +
      "errors, native log, network activity): temporarily inserts a line of code (e.g. a print statement) " +
      "into the app's own source, so a hot_reload/hot_restart + observe afterward can see something the " +
      "passive evidence doesn't capture. filePath is relative to the app root and must resolve inside it. " +
      "Always call revert_instrumentation when done — close_app also reverts automatically as a safety net.",
    inputSchema: {
      filePath: z.string().describe("Path to the file, relative to the app root, e.g. \"lib/home_screen.dart\""),
      atLine: z
        .number()
        .describe(
          "0-indexed insert position: the new line becomes line atLine+1 (1-indexed), pushing the " +
            "existing line at that position and everything after it down by one. atLine=0 inserts as the " +
            "new first line. Read the file first to pick the right position — e.g. to insert right after " +
            "the file's 1-indexed line 23, pass atLine=23.",
        ),
      code: z.string().describe("The line of code to insert, e.g. 'print(\"DEBUG: tasks=$_tasks\");'"),
    },
  },
  async (s, { filePath, atLine, code }) => instrumentCode(s, filePath, atLine, code),
);

sessionTool(
  "revert_instrumentation",
  {
    title: "Revert temporary code instrumentation",
    description: "Restores a file instrument_code touched back to its original content. Omit filePath to revert everything.",
    inputSchema: {
      filePath: z.string().optional().describe("Path relative to the app root. Omit to revert all instrumented files."),
    },
  },
  async (s, { filePath }) => revertInstrumentation(s, filePath),
);

sessionTool(
  "verify_fix",
  {
    title: "Verify a fix (hot-reload-and-reverify)",
    description:
      "Phase 4's hot-reload-and-reverify cycle: after a coding agent edits the app's source to fix a bug " +
      "found by investigate/reproduce, call this to check whether it worked. Re-checks the same tier-1 " +
      "rules (runtime exception, native log exception, and the expected element if given). Returns " +
      "fixed: true when no signal fires. Two reload modes — pick based on where the bug lives: " +
      "'hot_reload' (default) verifies in place, preserving navigation state, but does NOT re-trigger " +
      "lifecycle methods like initState — useless for a fix inside a function that already ran once " +
      "(e.g. an initState-triggered fetch), since the fixed code just won't execute again. For that case " +
      "use 'hot_restart' with the original `steps` — it resets state and replays them, so the fixed code " +
      "actually runs.",
    inputSchema: {
      expectedElementKey: z
        .string()
        .optional()
        .describe("If given, its continued absence is treated as the fix not having worked"),
      reloadMode: z
        .enum(["hot_reload", "hot_restart"])
        .optional()
        .describe(
          "'hot_reload' (default): verify in place, preserves state, but won't re-run lifecycle methods " +
            "like initState. 'hot_restart': resets state and replays `steps` — required for bugs inside " +
            "one-shot init logic that already executed.",
        ),
      steps: stepsSchema
        .optional()
        .describe("Only used with reloadMode: 'hot_restart' — the original steps to replay after restarting"),
    },
  },
  async (s, { expectedElementKey, reloadMode, steps }) => verifyFix(s, expectedElementKey, reloadMode, steps),
);

server.registerTool(
  "check_endpoint",
  {
    title: "Independently check an API endpoint",
    description:
      "Phase 7 (§13, scoped down from backend log tailing): makes a real, independent HTTP request outside " +
      "the app's own network stack entirely — for cross-checking whether an endpoint genuinely behaves the " +
      "way the app's observed network evidence (networkActivity, now including actual body content) " +
      "suggests, or whether something app-side (auth headers, cookies, request formatting) is the real " +
      "cause. On-demand only — call this when independent verification is actually useful, not on every " +
      "investigation. No active launch_app session required.",
    inputSchema: {
      url: z.string().describe("Full URL to request"),
      method: z.string().optional().describe("HTTP method (default GET)"),
      headers: z.record(z.string(), z.string()).optional().describe("Request headers"),
      body: z.string().optional().describe("Request body, for methods that take one"),
      raw: z.boolean().optional().describe("Return the response unredacted (default: redacted like other evidence)"),
    },
  },
  async ({ url, method, headers, body, raw }) => textResult(await checkEndpoint(url, method, headers, body, raw)),
);

server.registerTool(
  "reset_baseline",
  {
    title: "Forget the known-good screens of an app",
    description:
      "Deletes the baselines reproduce/investigate compare screens against, for one app. Use it after an intended " +
      "UI change, which otherwise shows up as baseline drift. The next clean, identical set of runs banks a new one.",
    inputSchema: { appPath: z.string().describe("Absolute path to the Flutter project root") },
  },
  async ({ appPath }) => textResult({ removed: await resetBaselines(appPath) }),
);

// Never leave the app running or its source instrumented when we go away.
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const limit = new Promise((r) => setTimeout(r, 5000));
  await Promise.race([closeApp(undefined, true).catch((err) => console.error(err)), limit]);
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("end", shutdown);
process.on("exit", () => {
  killLaunchedApps();
  stopIdbCompanion();
  revertAll();
  releaseAllDeviceLocks();
});

const transport = new StdioServerTransport();
await server.connect(transport);
