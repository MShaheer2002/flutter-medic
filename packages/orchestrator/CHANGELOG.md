# Changelog

## 0.2.0

A large reliability and capability release. See `doc/025-fix-plan.md` for what was verified on a device and what was not (Android is only partly verified).

### Behaviour changes to know about

- **`--ci` is stricter.** `investigate --ci` now exits 1 if *any* run saw an anomaly (previously only a bug seen in every run failed the gate). An `inconclusive` verdict (a step could not be performed) always exits 1.
- **`reproduce` / `investigate` restart the app before every run**, including the first, so steps must start from the app's first screen. A new `inconclusive` verdict means a step failed.
- **HTTP request/response bodies are no longer returned by default.** Pass `includeBodies: true` to `observe`. Tokens, cookies, passwords, OTPs, phone numbers, emails and coordinates are redacted in network evidence, logs and errors; on-screen text and screenshots are not.
- **Several tools now require `sessionId` when more than one session is open.** `close_app` needs `sessionId` or `all: true`.
- A screen that merely differs from its baseline is no longer a confirmed bug; baselines are banked only from a clean, identical set of runs and are per device and launch setup. New `reset_baseline` tool. Old baselines are ignored.
- `check_endpoint` redacts its output unless `raw: true`, times out after 30 s and accepts http(s) only.
- `init` installs `marionette_mcp ^0.7.0` and `flutter_medic_bridge ^0.1.2`, upgrades an older bridge constraint, and with several agents installed needs `--agent=<name>` or `--all` when it cannot ask.

### Fixed

- Failed tool calls were reported as success (a missed tap said "Tapped.", a failed hot reload let `verify_fix` say "fixed"); connection errors counted as app bugs; any iOS log line counted as an exception; visible text satisfied an expected *key*.
- Marionette's own failed actions showed up as app runtime errors and evicted real ones.
- `observe` right after an action returned the previous frame.
- `tap_native("Allow")` could press "Don't allow".
- `init` could insert imports inside a multi-line `import … show …`.
- A failed or hung launch left processes behind; there was no launch timeout; a missing `flutter` crashed the server.
- Instrumented source could stay modified after a crash; it is now backed up on disk and restored on close, on exit and on the next launch.
- Closing a session left `flutter run`'s `adb logcat` reader running on Android.

### Added

- **The server tells the agent how to use it.** On connect it sends instructions (workflow, the `sessionId` rule, flows across apps, evidence and redaction, limits, and what changed in this version); a test fails if a tool is missing from them. `init` now ends by printing what is new.
- `launch_app` / `investigate`: `target`, `dartDefineFromFile`, `flavor`, `launchTimeoutSeconds`.
- **Several apps at once**: `sessionId`, `attach_app`, `list_sessions`, `observe_all`, `reproduce_flow`, `wait_for` steps; one app per device; builds run one at a time.
- `observe` returns `appLog` (what the app printed) and only new network requests; `device_screenshot`; real image screenshots; `enter_text` finds unkeyed fields by label, type or coordinates and refuses non-fields.
- Device control: `set_location`, `play_route`, `stop_route`, `set_network` (Android), `app_background`, `app_foreground`, `lock_screen`.
- `npx flutter-medic doctor`.
- Android: real system back key, flavor-aware application ID, millisecond log markers.
