import { VERSION } from "./version.js";

/**
 * What an agent (Claude Code, Cursor, …) is told when it connects, so it knows
 * how to use flutter-medic without anyone explaining it. Keep it in step with
 * the tools: a test fails if a registered tool is missing from here.
 */
export const INSTRUCTIONS = `flutter-medic ${VERSION} drives a running Flutter app (debug build) on an Android emulator/device or an iOS Simulator, gathers evidence, and proves bugs before reporting them. Evidence first, guesses never.

WORKFLOW
1. launch_app (appPath absolute; deviceId if several devices; target = the entry file that initialises flutter_medic_bridge, e.g. dev/main_bridge.dart; dartDefineFromFile for apps that read String.fromEnvironment; flavor). Or attach_app to an app already started with \`flutter run\`.
2. observe after EVERY action. It returns the widget tree, runtime exceptions, native-log errors, appLog (what the app printed), and network requests since the last call. Only the newest ~2 runtime errors are kept, and reading clears them.
3. Act: tap, enter_text, swipe, scroll_to, press_key, press_back_button, double_tap, long_press, pinch_zoom, tap_native (native dialogs). Target with exactly one of key (ValueKey, preferred), identifier, text, type, coordinates. enter_text also finds unkeyed fields by label.
4. A suspected bug is only a bug once reproduced: reproduce (steps, 3 runs, hot restart before EVERY run, so steps start from the first screen). Verdicts: confirmed (same finding every run), not-reproduced, inconclusive (a step failed). Steps are tap / enter_text / wait_for (+ timeoutMs).
5. Fix the code, then verify_fix (reloadMode hot_reload, or hot_restart + steps for initState-style fixes). A failed reload throws; it never reports "fixed" for old code.
6. close_app when done (an attached app is left running).

SEVERAL APPS AT ONCE (e.g. driver and rider)
One session per app, one app per device. Give each launch_app a sessionId ("driver", "rider"). With more than one session open, sessionId is REQUIRED on every session tool: it is never guessed. list_sessions shows what is open; close_app takes sessionId or all:true. observe_all observes every session and returns one merged timeline. reproduce_flow runs one scenario across sessions (steps carry a sessionId; wait_for waits for something to appear in another app; expected lists keys that must end up on screen); confirmed means the same finding in the same app in every run. Backend state is NOT reset between runs: end the flow clean. After editing shared code, hot_reload in EACH session.

DEVICE CONTROL
set_location, play_route / stop_route (Android emulator or iOS Simulator), set_network (Android only; restored on close), app_background / app_foreground, lock_screen (cannot enter a PIN; iOS needs idb). take_screenshots (Flutter's drawing only) and device_screenshot (whole screen: maps, native dialogs).

OTHER TOOLS
investigate (self-contained: launch, steps, 3 runs, close), instrument_code / revert_instrumentation (temporary debug lines, always reverted, restored even after a crash), check_endpoint (independent HTTP call, redacted), reset_baseline (after an intended UI change), hot_reload, hot_restart, get_logs, secondary_tap.

EVIDENCE AND SAFETY
Tokens, cookies, passwords, OTPs, phone numbers, emails and coordinates are redacted in network evidence, logs and errors; HTTP bodies are off unless observe is called with includeBodies:true. On-screen text and screenshots are NOT redacted: use test accounts. A screen that merely differs from its baseline is reported as drift, not as a confirmed bug.

LIMITS
Debug builds only. iOS: simulators only. Android is only partly verified on real devices: if something odd happens there, treat it as a possible flutter-medic problem and say so. A launch can take minutes (builds run one at a time). Run \`npx flutter-medic doctor\` for setup problems.

WHAT CHANGED IN 0.2.0 (your knowledge of older versions may differ)
Failed actions now return errors instead of success. reproduce restarts before every run. observe no longer returns HTTP bodies by default and returns appLog. enter_text works without a ValueKey. launch_app takes target / dartDefineFromFile / flavor. Several sessions can run at once (sessionId). New tools: attach_app, list_sessions, observe_all, reproduce_flow, device_screenshot, set_location, play_route, stop_route, set_network, app_background, app_foreground, lock_screen, reset_baseline.`;

/** Printed at the end of `init`, so the person (and the agent reading the terminal) sees what is new. */
export const WHATS_NEW: string[] = [
  "Several apps at once (driver + rider): give each launch a sessionId; observe_all and reproduce_flow work across them.",
  "launch_app takes target, dartDefineFromFile and flavor; attach_app connects to an app you already started.",
  "Failed actions are errors now; reproduce restarts before every run; secrets are redacted and HTTP bodies are opt-in.",
  "enter_text works without a ValueKey; observe returns what the app printed; screenshots are real images.",
  "Device control: location and routes, network, background/foreground, lock. `npx flutter-medic doctor` checks your setup.",
];
