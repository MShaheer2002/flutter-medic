# flutter-medic

**Turn a running Flutter app into something an AI coding agent can autonomously test, debug, and fix — evidence first, guesses never.**

Instead of writing:
```
Tap login → enter email → enter password → tap submit → assert dashboard.
```
you tell your AI agent:
```
Make sure users can log in and reach a fully loaded dashboard. If something's wrong, find it.
```

flutter-medic is an MCP orchestration layer that sits between your AI coding agent (Claude Code, and — per its own MCP standard — any other MCP-compatible agent) and the existing free/open-source Flutter tooling (Dart MCP, Marionette MCP). It drives the app on a simulator, emulator or device, correlates UI state with logs and network traffic, reproduces failures three times to rule out flakiness, and hands back a structured, evidence-backed diagnosis. Paired with a coding agent it closes the loop: apply a fix, then re-verify it against the same running app.

It can run **several apps at once** — a driver and a rider on two devices, say — and test a scenario that spans them.

## Status

Built and live-verified end to end on **iOS simulators**, including two apps at once. **Android** is covered by unit tests and one live session; its device-control commands, back button, screenshots, permission dialogs and cleanup have not been run on a device yet. See [`doc/`](./doc) for the build log, every decision, and every live-verification result — [`doc/025-fix-plan.md`](./doc/025-fix-plan.md) states exactly what was and was not run on a device.

## What it can actually do

- **Run and drive the app** — launch it (with your entry file, `--dart-define-from-file` and flavor), tap, type, swipe, scroll, pinch, go back, take screenshots, tap native dialogs.
- **Gather real evidence** — widget tree, runtime exceptions, native logs, what the app printed (`print`/`debugPrint`), and HTTP traffic, cross-referenced into one timeline.
- **Prove it's a real bug** — reproduces a failure three times (restarting before every run) before calling it confirmed.
- **Test across apps** — one ordered scenario over several apps, with `wait_for` between them ("the rider books, the driver sees it").
- **Hand off to a coding agent and verify the fix** on the same running app.
- **Control the device** — GPS location and routes, network on/off, background/foreground, lock screen.
- **Dig deeper** — temporarily insert debug prints into your source (always reverted), or call an endpoint independently of the app.

## How it works

| Layer | Role |
|---|---|
| **Dart MCP** (official) | Runtime errors and the HTTP profile, through the app's VM service |
| **Marionette MCP** | Tap, type, scroll, screenshot, widget tree |
| **flutter-medic** | Sessions, evidence capture and redaction, reproduction, flows across apps, fix-and-verify, device control |

The orchestrator is an MCP server to your agent and an MCP client to Dart MCP and Marionette, which it starts itself. Your agent only ever sees `flutter-medic`.

## Installing

Check the machine first:

```sh
npx flutter-medic doctor
```

It lists what is missing (Flutter, Dart 3.9+, Marionette, adb, simulators, idb) and how to fix it. Run it from your app's folder to also check the bridge.

Then, from inside the Flutter project:

```sh
npx flutter-medic init
```

`init` detects the project and which of Claude Code / Gemini CLI / Codex CLI / Cursor you have. With one agent it registers automatically. With several it asks which — or pass `--agent=claude` (repeatable) or `--all`; it refuses to guess when there is nothing to ask. Claude Code scopes the registration to the project directory, so run `init` once per app; the others register globally.

It also wires the app: installs Marionette (`marionette_mcp ^0.7.0`), adds `flutter_medic_bridge: ^0.1.2` to `pubspec.yaml` (upgrading an older version) and patches `lib/main.dart` when it finds a plain `WidgetsFlutterBinding.ensureInitialized();`. Otherwise it tells you, and you wire it by hand:

```dart
import 'package:flutter/foundation.dart';
import 'package:flutter_medic_bridge/flutter_medic_bridge.dart';

void main() {
  if (kDebugMode) {
    FlutterMedicBridge.ensureInitialized();
  } else {
    WidgetsFlutterBinding.ensureInitialized();
  }
  runApp(const MyApp());
}
```

If your bridge lives in a separate entry file (e.g. `dev/main_bridge.dart`), pass it as `target` when launching.

**Restart your agent** afterwards: new MCP tools appear only in a fresh session.

**Prerequisites:** Flutter with Dart 3.9+; an Android emulator or device (USB debugging) **or** a booted iOS Simulator. For `tap_native` and `lock_screen` on iOS only: [`idb`](https://github.com/facebook/idb) (`pipx install fb-idb`) and `brew install facebook/fb/idb-companion`.

**Building from source** (contributing, or testing a local change):
```sh
git clone https://github.com/MShaheer2002/flutter-medic.git
cd flutter-medic
npm install
npm run build --workspace=packages/orchestrator
npm test --workspace=packages/orchestrator
claude mcp add flutter-medic -s local -- node "$(pwd)/packages/orchestrator/dist/index.js"
```

## A first session

> Use flutter-medic to launch my app with target `dev/main_bridge.dart` and dartDefineFromFile `dev/env.json`, log in as the test user, and find out why the tasks aren't showing on Home.

## Driving several apps at once

One session per app, one app per device. Give each a name:

> Launch the app twice: `driver` on the Pixel emulator and `rider` on the iPhone simulator. Rider books a trip, then check the driver sees it.

- Every session tool takes `sessionId` — optional while one session is open, **required** with several (it never guesses).
- `list_sessions` shows what is open; `close_app` takes a `sessionId`, or `all: true`.
- `attach_app` connects to an app you already started with `flutter run`; closing it leaves your app running.
- `observe_all` observes every session at once, plus one timeline of their logs and requests on a single clock.
- `reproduce_flow` runs an ordered scenario across sessions three times, restarting every app before each run. Use `wait_for` to wait for something to appear in another app. Confirmed means the same finding, in the same app, in every run.
- Builds run one after another; a second agent window cannot take a device that is in use. Backend state (an open ride) is **not** reset between runs: end your flow in a clean state.
- After editing shared code, `hot_reload` in **each** session.

## Tool surface

| Group | Tools |
|---|---|
| Sessions | `launch_app`, `attach_app`, `list_sessions`, `close_app` |
| Investigate | `investigate` (self-contained), `reproduce`, `reproduce_flow`, `verify_fix`, `reset_baseline` |
| See | `observe`, `observe_all`, `take_screenshots`, `device_screenshot`, `get_logs` |
| Act | `tap`, `enter_text`, `double_tap`, `long_press`, `secondary_tap`, `swipe`, `pinch_zoom`, `scroll_to`, `press_key`, `press_back_button`, `tap_native` |
| Reload | `hot_reload`, `hot_restart` |
| Device | `set_location`, `play_route`, `stop_route`, `set_network`, `app_background`, `app_foreground`, `lock_screen` |
| Debug aids | `instrument_code`, `revert_instrumentation`, `check_endpoint` |

Targets are `key` (ValueKey), `identifier` (Semantics), `text`, `type` or `coordinates` — exactly one. `enter_text` also finds an unkeyed field by its label and refuses anything that is not a text field.

## Safety and privacy

- Local-first: everything runs on your machine, no cloud account, nothing uploaded.
- The bridge is initialised only behind `kDebugMode` by `init`; release builds don't contain it.
- Tokens, cookies, passwords, OTPs, phone numbers, emails and coordinates are **redacted** in network evidence, native logs, runtime errors and what the app printed — by field name and common formats, so a secret under an unusual name can get through. HTTP bodies are left out unless you ask for them (`observe` with `includeBodies`).
- **Not redacted:** on-screen text (the widget tree) and screenshots. Test with test accounts.
- Instrumented source is backed up to disk and restored on close, on exit, and on the next launch after a crash; a file you edited meanwhile is never overwritten.
- `~/.flutter-medic/` holds baselines (screen text), backups and device locks, readable only by you.

## Limits

- **Debug builds only.** The bridge is not in release builds.
- **iOS: simulators only.** A physical iPhone is rejected with a clear message. Android: emulators and devices, but see Status.
- Dart MCP keeps only the **newest ~2 runtime errors**: call `observe` after each action.
- Marionette's tap by `text` ignores a field's *label*; `enter_text` handles that for you.
- `set_network` is Android only (an iOS Simulator shares the Mac's network); `set_location` needs an Android *emulator* or an iOS Simulator.
- `lock_screen` cannot enter a PIN. `tap_native` cannot see inside a web view.
- Runs on a small Mac are slow: two simulators plus an emulator can exhaust 8 GB of memory.

## Using it in CI

`investigate` also runs from the command line, headless:

```sh
npm install --save-dev flutter-medic
node node_modules/flutter-medic/dist/investigate.js <app-path> medic.json [device-id] --ci
```

```json
{
  "goal": "Log in and reach the dashboard",
  "target": "dev/main_bridge.dart",
  "dartDefineFromFile": ["dev/env.json"],
  "flavor": "dev",
  "steps": [
    { "action": "enter_text", "text": "Email", "input": "qa@example.com" },
    { "action": "tap", "key": "login_button" },
    { "action": "wait_for", "key": "dashboard", "timeoutMs": 15000 }
  ],
  "expectedElementKey": "dashboard"
}
```

With `--ci` it exits **1 if any run saw an anomaly**, and 1 if the verdict is inconclusive (a step could not be performed). Without it, it exits 0 when a bug is confirmed — the convention for testing flutter-medic itself. Wiring this into a workflow file is up to each project.

## Why

Flutter developers have `integration_test`, Patrol, DevTools, crash reporting, and AI coding assistants — but nothing that closes the loop from "something is broken" to "here is proof of what's wrong and why". AI agents can already edit code; they had no reliable, evidence-based way to see what a running mobile app is actually doing.

Core principles: evidence over claims; reproduce before reporting; correlate, don't guess; verify the fix, not just the claim.

## License

MIT — see [LICENSE](./LICENSE).
