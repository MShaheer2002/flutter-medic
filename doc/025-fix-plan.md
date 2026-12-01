# 025 — Fix plan: trustworthy results, safety, launch options, multi-session

**Date:** 2026-12-01
**Branch at time of writing:** dev (flutter-medic 0.1.3, flutter_medic_bridge 0.1.2)
**Status:** implemented except the items listed under "Open" at the end of section 17; see there for what was verified on a device.

Self-contained handoff: an engineer or model with no earlier context can execute
this top to bottom. Paths are relative to `packages/orchestrator/src/` unless they
start with another folder. Line numbers are from commit `7f4b521`; trust the
function names if they have moved.

## 1. Rules for whoever executes this

1. Do the phases in order. Build after each task:
   `npm run build --workspace=packages/orchestrator`.
2. Read every caller before editing a shared function. Fix the root cause once.
3. No new npm dependencies, no refactors beyond the task. Everything here is
   possible with Node built-ins, adb, simctl and the two spawned MCP servers.
4. Do not commit, push, publish or bump versions unless the user asks.
5. Leave the user's `skills/` work alone except in task L5. It is partly staged;
   do not reset, restage or reformat it.
6. **Ask before** booting a simulator/emulator, creating a demo app, launching an
   app or installing a tool. The user rejected an unprompted attempt to do the
   first three. Never use the user's own app as a test subject without asking.
7. Never print or store real tokens, phone numbers or locations. Use fake data.
8. Keep "built" and "live-verified" separate in reports. Don't claim device
   behaviour that was not run.
9. stdout is the MCP protocol channel in server mode. Log only to stderr.

## 2. How the tool works

`index.ts` is an MCP server (stdio). It spawns two MCP servers as a client:
Marionette (`~/.pub-cache/bin/marionette_mcp`; drives the UI) and `dart mcp-server`
(runtime errors and HTTP profile through the VM service). `session.ts` holds one
global `activeSession`. `reproduction.ts` runs steps 3 times. `investigate.ts` is
launch + reproduce + close, with its own copy of the launch code and a CLI.

## 3. Verified facts (don't re-derive)

Checked against Marionette 0.7.0, Flutter 3.47.1, Dart 3.13.1:

| Fact | How we know |
|---|---|
| Marionette and Dart MCP tool failures **return** `isError: true`; `callTool` does not throw | Ran it: failed `connect`, `tap`, `get_interactive_elements`, `get_runtime_errors` |
| Marionette `enter_text` takes exactly one of `key`, `identifier`, `focused_element: true`. It has **no** `text`, `type` or `coordinates` | Tool schema + `text_tools.dart` |
| Dart MCP `vm_service` has `command: "connect"` with `appUri` = VM service URI, so DTD can be skipped | Tool schema. **Delivery of runtime errors and HTTP profile over it is untested: see C0** |
| Dart MCP `get_runtime_errors` and `vm_service` accept `appUri` to pick an app | Tool schema |
| DTD lookup matches on workspace root, so two copies of one project are ambiguous | `connectDartMcpToApp`; an IDE's DTD for the same root also appears in the list |
| Elements are formatted `Type: X, Key: "k", Text: "t"` | Marionette `formatting.dart` |
| A widget without a key can still have `Text: "k"` | same; causes C6 |
| Marionette `hot_restart` needs the app to run under `flutter run` | `system_tools.dart` |
| Marionette `press_back_button` calls `handlePopRoute`, the usual Flutter back path. `didPop: true` means "handled", even if a `PopScope` blocked it | `navigation_extensions.dart`. So "skips PopScope" is **unproven**; see H11 |
| `flutter run` supports `-t`, `--dart-define-from-file` (repeatable), `--flavor` | `flutter run --help -v` |
| `simctl location <udid> set lat,lon` and `start --speed=<m/s> lat,lon lat,lon ...` exist | `xcrun simctl location` |
| `adb emu geo fix` takes longitude first, emulator only | Android console behaviour; confirm at run time |
| `idb` is not installed; `idb_companion` is (`/opt/homebrew/bin`) | `which` |
| Machine: 8 GB RAM, no device attached, AVD `Medium_Phone_API_36.1`, iOS 18.6 and 26.2 simulators | listed |

Reproduced bugs: C1 (underlying behaviour), C2, C3, C6, C8, C9, C11, C12, H4 (single quotes), M1.
All others come from reading the code.

## 4. Target app's needs

A ride-hailing app at a path **containing a space** (e.g. "My App"), whose entry file
`dev/main_bridge.dart` initialises the bridge. It stops at `Env.validate()` without
`BASE_URL`, which arrives via `--dart-define-from-file`. One tester needs a driver
and a rider running **at the same time**, possibly from the same project. Most
fields have no ValueKey. It uses Google Maps and location.

---

## 5. Phase 1 — Core/critical: results you can trust, launches that work

### C0. Spike: direct VM service connection (decides H1, P3 and Phase 4)
With the user's OK, run any debug app with the bridge and, in a throwaway script:
connect Dart MCP with `vm_service {command:"connect", appUri}`, then check that
(a) `get_runtime_errors` reports a thrown exception, (b) the HTTP profile lists a
request, (c) both still work after a hot restart.
Try both `http://…/` and `ws://…/ws` forms of the URI.
- **Pass:** use it everywhere and delete the DTD lookup.
- **Fail:** add `--print-dtd` to `flutter run`, capture its URI, `dtd connect` to
  exactly that URI, and pass `appUri` on every call. `attach_app` (P3) then needs an
  optional `dtdUri` parameter. Never go back to matching workspace paths.

**Result (2026-12-01): PASS.** iOS 26.2 simulator (iPhone 17), throwaway app at a path
with a space. Android not tested.
- `vm_service {command:"connect", appUri}` works with the `ws://…/ws` form only; `http://` is
  rejected ("Unsupported URL scheme").
- With `appUri` passed on every call, `get_runtime_errors` and the HTTP profile worked
  without any DTD connection, before and after a hot restart (PID unchanged, new isolate group).
  **Use this; delete the DTD lookup** (do it with C2). `attach_app` needs no `dtdUri`.
- H4: `getVM().pid` is the host PID on a simulator; `ps -o comm=` gives `…/Runner.app/Runner`.
- H7: `getIsolate().extensionRPCs` lists `ext.flutter.marionette.getLogs`.
- H8: `updatedSince` is accepted as number or string and filters (0 returned with nothing new).
  Not yet checked: that newer requests do come back.
- H9: **open problem.** After `tap {text: <hint text>}`, `enter_text {focused_element: true}` failed
  with "No element is currently focused". The tap's own result wasn't captured, so find out
  whether the tap or the focus failed (try coordinates and type) before building H9.

### C1. One checked call for every tool call
**Problem:** `isError` is never read. `tap` says "Tapped." when it failed,
`launch_app` succeeds without a connection, and `verify_fix` can report
`fixed: true` when the hot reload failed and old code is still running.
**Where:** every `.callTool(` in `session.ts`, `reproduction.ts`, `mcp-clients.ts`, `investigate.ts`.
**Fix:** in `mcp-clients.ts`:
```ts
export async function callChecked(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name} failed: ${toolText(result)}`);
  return result;
}
```
Replace all calls. Best-effort evidence (HTTP bodies) may catch, but must surface
"unavailable: <reason>" rather than an empty string that looks like "no traffic".
**Side effect to handle:** steps that used to fail silently now throw. A tap fired
during a route transition, or during boot after a restart, must be retried: in
`runInteractionSteps`, retry a failed step every 300 ms for up to 5 s, then fail.
Retrying is safe only for "element not found/not hittable" errors; rethrow others at once.
`waitForStableUi` should likewise tolerate errors until its deadline, then throw.
**Accept:** `grep -rn '\.callTool(' src` shows only `callChecked`; a tap on a missing
key returns an MCP error.

### C2. Connection errors are not app bugs
**Where:** `anomaly-detection.ts:detectRuntimeException`.
**Problem:** anything except the exact "no runtime errors found." is an exception,
including "" and "Not connected to the DTD".
**Fix:** C1 makes connection errors throw. Also return null for blank text and
match `/^no runtime errors found/i`.
`connectDartMcpToApp` must throw when it can't connect, not return `false`.
**Accept:** `""` and "No runtime errors found." produce no signal; an actual error does.

### C3. iOS log lines are not exceptions
**Where:** `ios-support.ts:readIosLogSince`, `detectNativeLogException`.
**Problem:** every log line of the process counts as an error.
**Fix:** in the iOS reader keep only entries matching
`/\[ERROR:flutter|Unhandled Exception|\*\*\* Terminating app/` plus their
continuation lines (up to the next line starting with a timestamp). Keep the
detector platform-neutral. Filter by process ID once H4 provides it, not "Runner".
**Accept:** `… Df Runner[1:2] normal boot message` yields nothing; an unhandled
exception with a three-line stack yields all its lines.

### C4. `verify_fix` must only judge what happens after the reload
**Where:** `session.ts:verifyFix`.
**Fix:** before reloading, call `getRuntimeErrors` (it clears) and reset the log
marker and network cursor. A failed reload must throw (C1), never `fixed: true`.
Failed replay steps give `fixed: false` with a `step-failed` signal.
**Accept:** an error logged before the call doesn't make it `fixed: false`; a compile
error in the edited source doesn't make it `fixed: true`.

### C5. `reproduce` must run three equal attempts
**Where:** `reproduction.ts:reproduce`, `runOnce`.
**Problems:** in a session, run 1 starts from wherever exploration stopped, but runs
2 and 3 start after a restart. Three *different* anomalies count as "confirmed".
**Fix:** parameter `restartFirst` (true from `session.reproduce`, false right after a
fresh launch). Clear runtime errors and reset markers before each run's steps.
- `confirmed`: some single rule fired in **all** runs.
- `inconclusive` (new verdict): any run had `step-failed`. Never bank a baseline from it.
- otherwise `not-reproduced`.
Update `EvidenceReport`, `generateReport` and the CLI (`inconclusive` exits 1 with or
without `--ci`). Re-enable HTTP profiling after each restart, as the isolate is new.

### C6. Match keys as keys
**Where:** `detectMissingExpectedElement`.
**Fix:** look for `` `Key: "${key}"` ``, not `"${key}"`.
**Accept:** `Type: Text, Text: "home"` doesn't satisfy key `home`.

### C7. Redact secrets and personal data
**Where:** `mcp-clients.ts:getNetworkActivity`, and every place evidence leaves the
server: `observe`, `get_logs`, `reproduce`, `investigate`, `verify_fix`, and error text
containing `flutter run` output.
**Fix:** new `redact.ts` with `redactValue(value)` (recursive over JSON) and
`redactText(text)`.
- Normalise field names (lowercase, strip non-alphanumerics). Redact if the name
  **contains** authorization, cookie, token, secret, password, passwd, apikey, otp,
  signature, phone, mobile, email, latitude, longitude, address, polyline, cvv,
  cardnumber; or **equals** lat, lng, lon, pin, auth, sig, location, coordinates,
  pickup, dropoff. Redact `code` only when its value is 4–8 digits, so error codes
  survive.
- Applies to headers (including array values), cookies, query parameters and JSON bodies.
- Text: `Bearer …`, JWTs (`eyJ…`), `name: value`, `name=value` and `"name":"value"`
  forms of those names, and numbers in international phone format.
- Bodies are **omitted by default**. `observe` gets `includeBodies?: boolean`; when
  true, parse and redact **before** truncating to 10,000 characters. Delete raw
  `requestBody`/`responseBody` byte arrays always.
- Redact before building reports and timelines.
- If redaction throws, drop the value. Never fall back to the raw one.
**Accept:** self-check with nested JSON, header arrays, a query string, a JWT in a log
line, a truncated body and non-JSON text; no fake secret survives in the output.
**Limit to document:** on-screen text and screenshots can't be redacted.

### C8. `tap_native` must not tap the opposite button
**Where:** `native-tap.ts` (`findTappableNode`, `findIosNode`, `parseAttrs`).
**Problem:** "Allow" matches "Don't allow" if it comes first.
**Fix:** exact case-insensitive match first (including the clickable-ancestor
fallback). Use substring only if exactly one distinct candidate matches; otherwise
throw and list the candidates. Decode XML entities (`&amp; &lt; &gt; &quot; &apos;`
and numeric). Normalise curly apostrophes.
**Accept:** extend the existing self-check: "Allow" beside "Don't allow" in both
orders, "While using the app" vs "Only this time", and `Terms &amp; OK`.

### C9. `init` must not corrupt `main.dart`
**Where:** `init.ts:185`.
**Problem:** the regex's `;?` matches the first line of a multi-line
`import … show …;`, so new imports are inserted inside that statement.
**Fix:** match whole directives: `/^import\s+['"][^'"]+['"][^;]*;/gm`. Keep blank-line handling.
**Accept:** self-check with multi-line `show`, `as`, `hide`, conditional imports, and no imports.

### C10. Never leave the user's source modified
**Where:** `instrumentation.ts`, `session.ts:closeApp`, `index.ts`.
**Problems:** backups live only in memory, nothing handles exit, and one failing
step in `closeApp` skips the rest.
**Fix:**
- Share one backup map **per appPath**, not per session; otherwise a second session's
  "original" would contain the first one's edits (required for Phase 4). Revert
  automatically only when the last session for that appPath closes.
- Persist each backup to `~/.flutter-medic/backups/` before the first edit; on the next
  launch or attach for that appPath, restore leftovers. Compare the file with a stored hash
  of the instrumented content first. If the user edited it since, don't overwrite:
  warn and give the backup path. Apply the same check in normal revert. If another
  live server process owns the backup (store its PID), leave it alone.
- `closeApp`: run every cleanup step even if an earlier one fails, and report failures.
- `index.ts`: on SIGINT, SIGTERM and stdin `end`, close all sessions (5 s limit) then
  exit. Synchronous revert and child kill in `process.on("exit")`.
- `resolveInstrumentedPath`: also check `realpath`, so a symlink can't escape the app.
**Accept:** self-check in a temp dir: revert byte-for-byte; leftover restore; user-edited
file not overwritten; symlink escape refused.

### C11. Handle spawn errors
**Where:** `mcp-clients.ts:launchApp`, `waitForVmServiceUri`.
**Problem:** a missing `flutter` emits an unhandled `error` event and crashes the server.
**Fix:** `proc.once("error", reject)`, with a message saying `flutter` isn't on PATH.
Also give a clear error when `marionette_mcp` or `dart` is missing.

### C12. Launch timeout and full cleanup
**Where:** `waitForVmServiceUri`, `launchAppSession`, `runInvestigation`.
**Fix:** `launchTimeoutSeconds` (default 600), with the (redacted) output tail in the
error. Wrap everything after spawn in try/catch that closes both clients, kills the
process (SIGTERM, then SIGKILL after 5 s) and force-stops the app. The same applies
to `investigate`; ideally implement it as launch session → reproduce → close in
`finally`, which deletes the duplicated launch code.
Detect `flutter run` exiting later and mark the session dead, so the next call says
"app process exited (code N)" with the output tail.
**Accept:** self-checks with a missing binary, `sleep 30` and a 1 s timeout, and a
process exiting 1. After each, no child process remains.

### C13. Launch options
**Where:** `launchApp`, the `launch_app` and `investigate` schemas, the CLI config.
**Fix:** add `target`, `dartDefineFromFile` (string or string[]) and `flavor`. Build an
argument array; never a shell string. Resolve relative paths against `appPath`
and fail early if a file is missing. If Marionette can't connect, the error should say
the bridge may not be initialised by this entry file and suggest `target`.
Put all launch options in one object shared by both tools.
**Accept:** argument-builder self-check; live: the app reads a define and starts from
`dev/main_bridge.dart` at a path with a space.

---

## 6. Phase 2 — High: evidence you can see

### H1. Paths with spaces
If C0 passes, the DTD lookup disappears and this is solved. If any `file://` URI
remains, use `pathToFileURL(appPath).href`. Normalise `appPath` with `resolve` once, at launch.

### H2. App output in `observe`
Rolling buffer of `flutter run` stdout+stderr per session (last 5,000 lines), attached at
spawn and drained for the process's whole life. `observe` returns `appLog`: redacted
lines since the last `observe`, capped at 500 with a "N lines omitted" note. Buffer
partial lines and decode UTF-8 across chunks (`StringDecoder`).
For attached sessions (P3) there is no process: use logcat `flutter:V` for the app's PID
on Android and the log show output on iOS. Keep `flutter:E` for the error detector.

### H3. Screenshots as images
- `take_screenshots`: return MCP `{ type: "image", data, mimeType }` content, not JSON text.
- New `device_screenshot`: Android `adb -s <id> exec-out screencap -p`; iOS
  `xcrun simctl io <udid> screenshot --type=png <temp file>` (delete it after). Use
  `encoding: "buffer"`, and check the PNG signature. It includes native views such
  as Google Maps.

### H4. Real application ID and PID
**Where:** `native-log.ts:getAndroidApplicationId`, `ios-support.ts:getIosBundleId`.
**Problem:** single-quoted Gradle `applicationId` fails, and flavor suffixes are ignored.
**Fix:** take `pid` from VM `getVM`. Android: `adb shell ps -p <pid> -o NAME=`.
iOS simulator: `ps -o comm= -p <pid>` on the host gives the path inside the `.app`;
`plutil -extract CFBundleIdentifier raw <app>/Info.plist`. Android process names may have a
`:suffix`; strip it. Fall back to the current file parsing, accepting both quote types.
Use the PID for log filtering, and look it up again if the process changed.

### H5. Platforms
**Where:** `device-detection.ts`.
**Fix:** only `android*` and `ios*` are supported; throw a clear error for
macOS, web, Linux and Windows, instead of calling them Android. Reject physical
iPhones at launch, before the build. Allow Android emulators in auto-detection.
Skip devices already used by a session.

### H6. Output limits
Set `maxBuffer: 64 * 1024 * 1024` for logcat, `log show`, uiautomator and idb dumps.

### H7. Main isolate
**Where:** `getMainIsolateId` takes `isolates[0]`, which may be a background isolate
(Firebase messaging, location services).
**Fix:** pick the isolate whose `getIsolate().extensionRPCs` contains
`ext.flutter.marionette.getLogs`; fall back to the one named `main`, then throw.

### H8. Network activity since the last call
Pass `updatedSince` (microseconds, from the previous response's `timestamp`) to
`ext.dart.io.getHttpProfile`. Verify how Dart MCP encodes the argument; otherwise
filter locally. A request still in flight must appear again once completed. Reset after a restart.

### H9. `enter_text` without a ValueKey
Accept `key`, `identifier`, `text`, `type`, `coordinates`, or `focused: true`; require exactly one.
`key` and `identifier` go straight to Marionette. For text, type and coordinates:
tap, wait 300 ms, then call it with `focused_element: true`.
**Danger:** tapping a non-field leaves the old field focused, so text goes to the wrong
field silently. After typing, read the elements and check that the input appears
on the tapped field; if it can't be verified, say so in the result (obscured
fields can't be). Do the same for `reproduce`/`investigate`/`verify_fix` steps: allow
the same selectors in step schemas, keeping key-only steps working. Expose
`identifier` on the other selector tools too.

### H10. One validation for selectors
Share a Zod refinement: exactly one selector. For `swipe`: element mode xor all four coordinates.

### H11. Real system back on Android
`press_back_button`: Android `adb shell input keyevent KEYCODE_BACK`; iOS keeps Marionette.
Test a blocking `PopScope` with **both** methods and record the truth in `medic-tools.md`
limit 8. Don't report "popped"; say "Back pressed" and let `observe` show the result.

### H12. iOS native taps
Install only with the user's OK: `pipx install fb-idb` (companion already present).
In code: give an actionable error when `idb` is missing, and one `--grpc-port` per
simulator, since 10882 is hardcoded and two simulators collide. Track the companion
that we started and stop it on close; poll for readiness instead of sleeping 3 s.
Update the stale "Android only" comments in `native-tap.ts` and `session.ts`.

---

## 7. Phase 3 — High: device control for trip tests

New `device-control.ts`, using `execFile` with argument arrays. Every tool takes `sessionId`
and errors clearly when the platform can't do it. Restore changes on close.

| # | Tool | Android | iOS simulator |
|---|---|---|---|
| D1 | `set_location {lat, lng}` | Emulator: `adb -s <id> emu geo fix <lng> <lat>`. Physical: error | `simctl location <udid> set lat,lng` |
| D2 | `play_route {points, speedMps}` / `stop_route` | Timer, interpolating once a second, in the background | `simctl location <udid> start --speed=… …` |
| D3 | `set_network {on}` | `svc wifi` and `svc data`. Save the originals first | Error: shares the Mac's network |
| D4 | `app_background` | `input keyevent KEYCODE_HOME` | `simctl launch <udid> com.apple.Preferences` |
| D5 | `app_foreground` | Resolve the launcher activity, then `am start -a MAIN -c LAUNCHER -n …` | `simctl launch <udid> <bundle>` |
| D6 | `lock_screen {locked}` | `KEYCODE_SLEEP`; `KEYCODE_WAKEUP` + `wm dismiss-keyguard` | `idb ui button LOCK`, else a clear error |

Details:
- Validate lat −90..90, lng −180..180, at least 2 and at most 1,000 points, speed > 0.
- `play_route` returns immediately, so the other session can be observed meanwhile.
  A new `set_location`, `play_route`, `stop_route` or close cancels the old route.
  A timer error is stored and reported by the next `observe`. `unref()` the timer.
- `adb emu` can exit 0 and print `KO`: treat that as failure.
- D3: refuse on wireless adb (serial contains `:` or `_adb-tls-connect`), because it
  would cut our own connection. Turning a physical device's network off may
  affect anything else on it, so describe that in the tool text.
- D5 must bring back the same process, not restart it. Check the PID before and after.
- D6: a PIN-protected device can't be unlocked; say so.
- Don't reuse `android_env.sh` from the server: it isn't in the npm package.

---

## 8. Phase 4 — Core: several apps at once (driver + rider)

The requirement: one agent drives a driver app and a rider app **at the same time**, from one
server, whether they are two projects or the same project on two devices.

### P1. Session map
Replace `activeSession` with `Map<string, Session>`. Each session owns its Marionette
client, Dart MCP client, process, log buffer, markers, network cursor, route timer and
saved device settings. Nothing about a session may remain in module-level state
(except the shared instrumentation backups, C10, and the launch queue, P4).

### P2. `sessionId` everywhere
- `launch_app` and `attach_app` accept an optional `sessionId` label (`driver`, `rider`),
  `/^[A-Za-z0-9_-]{1,32}$/`; generated as `s1`, `s2`… if omitted. Return it.
- Every session tool accepts optional `sessionId`. One open session: optional. More than
  one: **required**, and the error lists them. Never guess or use "last used".
- Include `sessionId` in every result, so evidence can't be confused.
- New `list_sessions`: id, app, device, platform, state. `close_app` takes a `sessionId`,
  or `all: true`.
- Define the common field once in `index.ts` and add it through a helper; don't copy it
  into 25 schemas.

### P3. `attach_app`
Parameters: `vmServiceUri`, `appPath`, `deviceId`, `sessionId?`. Accept http/ws, with or without
`/ws`; normalise. Only accept loopback hosts: VM service access is code execution.
Closing an attached session must **not** kill the app; it only disconnects.
Check `getVM().pid` against the device to catch a wrong `deviceId`. Hot restart works
only if the app runs under `flutter run`; surface that error. Without it `reproduce` is unavailable.

### P4. Concurrency
- **One session per device.** Reserve the device and session ID synchronously, before the
  first `await`, so two parallel launches can't both pass the check. Release on failure.
- **Serialise builds**: a promise queue around spawn → VM URI. Two builds of one project
  share `build/`, Gradle and Xcode locks; also, this Mac has 8 GB. The timeout starts
  when the build does, not while queued. A failed launch must not block the queue.
  `ponytail:` global queue; make it per project if launches are too slow.
- **Serialise calls within a session** with a per-session queue (a `tap` mustn't
  interleave with `observe`). Different sessions run in parallel. `close_app` must not wait
  behind a hung call: reject queued calls, then close.
- **Two server processes** (two agent windows) must not share a device: lock file
  `~/.flutter-medic/locks/<device>.json` with the PID, created with the `wx` flag; take over if
  that PID is dead; remove on close and exit.
- An edit to shared source needs `hot_reload` in **each** session; the result should say so.

### P5. Cross-session evidence
`observe_all`: observe every session in parallel and return a per-session result, plus one merged
timeline tagged `[driver]` / `[rider]` (extend `buildTimeline`). One session failing
must not lose the other's evidence. Android log times are device time: measure each device's
clock offset at launch and correct for it, or the merged order is wrong. The same goes for
network times, which are taken on the device.

### P6. Multi-session reproduction
`reproduce` stays single-session. For ride flows add `reproduce_flow`: ordered steps, each with
`sessionId` and an action (`tap`, `enter_text`, `wait_for {selector, timeoutMs}`), plus
`expected: [{sessionId, key}]`. Per run: restart all the sessions, clear evidence, run the steps in
order, then judge each session. Verdict rules as in C5. `wait_for` is what makes "driver sees
the request after the rider books" reliable; add it to the single-session steps too.
Backend state (an open ride, for example) persists between runs: say in the tool text that the flow must
end in a clean state, otherwise runs aren't equal.

**Accept for Phase 4 (live, 2 devices):**
1. The same project on two devices: separate counters, logs, errors and HTTP traffic. An exception in
   `driver` never appears in `rider`.
2. Two different projects, same checks.
3. Two parallel `launch_app` calls for one device: exactly one succeeds.
4. Two sessions and no `sessionId`: an error, with nothing tapped.
5. Closing `driver` leaves `rider` working; killing the server leaves no processes, locks or edits.
6. A route plays in `driver` while `rider` is tapped and observed.
7. A `reproduce_flow` across both: 3 equal runs.

---

## 9. Phase 5 — Medium

| # | Problem | Where | Fix |
|---|---|---|---|
| M1 | Indented epoch log lines are dropped from timelines | `log-correlation.ts:18` | `/^\s*(\d+\.\d+)\s+(.*)$/` |
| M2 | iOS logs never reach the timeline | `ios-support.ts` | Parse the compact format's timestamp to epoch |
| M3 | `--ci` passes a bug seen in 2 of 3 runs | `investigate.ts:114` | Exit 1 if any run had an anomaly, or on `inconclusive`. Tell the user: this changes CI behaviour |
| M4 | Baselines ignore device and build; intended changes look like bugs; no reset | `baseline.ts` | Add device, screen size, target and flavor to the hash; `reset_baseline` tool; report drift, but don't let drift alone make `confirmed` |
| M5 | A first run can bank a half-loaded screen | `reproduction.ts` | Bank only when all runs are clean and identical |
| M6 | Baselines store raw screen text | `baseline.ts` | Directory 0700, files 0600, and document it |
| M7 | `check_endpoint` can hang; output unredacted | `network-check.ts` | `AbortSignal.timeout(30_000)`; only http/https; redact unless `raw: true` |
| M8 | `waitForStableUi` returns an unstable frame as if stable | `reproduction.ts` | Return `{ text, stable }`; report `stable: false` |
| M9 | `pubspec` patch adds a second `dependencies:` if the line has a comment | `init.ts:131` | Accept a trailing comment; refuse odd shapes |
| M10 | `init` pins bridge `^0.1.0`, though Marionette 0.7 needs 0.1.2 | `init.ts:132` | `^0.1.2`; also update an existing older constraint, with notice |
| M11 | `init` installs whatever Marionette is newest | `init.ts:105` | Pin the range matching the bridge (`^0.7.0`) |
| M12 | `init` mistakes any indented `flutter:` for a Flutter app | `init.ts:42` | Require `sdk: flutter` under dependencies |
| M13 | Invalid agent choice registers **all** agents | `init.ts:264` | Ask again. Non-interactive stdin: require a flag |
| M14 | Log marker drops events in the same second / repeats them | `native-log.ts:30`, `ios-support.ts` | Android: millisecond time (`date +%s.%N` where supported) and de-duplicate; iOS: filter by parsed time |
| M15 | `closeApp` right after a crash reads no PID and logs unscoped | `native-log.ts` | Remember the last known PID and use it |

## 10. Phase 6 — Low

| # | Task |
|---|---|
| L1 | Server and client versions are hardcoded `0.0.1`: read them from `package.json` |
| L2 | Tool text still says "single connected physical Android device": update |
| L3 | README: multi-session guide, new tools, corrected privacy claims, real limits; remove "never automatically exposed" until C7 ships |
| L4 | `flutter-medic doctor`: flutter/dart/adb/simctl/idb presence, Marionette-bridge version match, devices. Read-only |
| L5 | Skills (ask first): `android_env.sh` `rotate auto` doesn't save the original; `reset` restores the locale of only the first app; `medic-tools.md` limits 3, 4, 6, 8, 9 become outdated; document the multi-session flow |
| L6 | Add `npm test` that runs every self-check (below); use `node:test` |
| L7 | `doc/README.md`: add rows 025 and up, with the results of each phase |
| L8 | Move `npm run investigate` usage errors to the README, with `target`/`dartDefineFromFile` examples |

---

## 11. Tests

Use `node:test` + `node:assert` in `src/*.test.ts` (no new dependency; exclude compiled tests
from the npm `files`). Move `native-tap.ts`'s inline check there. Minimum coverage:
`callChecked`, detectors, verdict rules, redaction, launch arguments, VM URI normalisation,
spawn/timeout/exit, native matching, import patching, instrumentation, log parsing, session lookup,
device reservation, launch queue, route interpolation, network cursor.

To test without a device, run `callChecked`/session code against a **fake Client**
(an object with `callTool`). Write the failing test first for every bug that can be tested this way.

### Live matrix (ask the user first)

| Check | Android emulator | Android phone | iOS simulator |
|---|---|---|---|
| Launch with target + defines, path with a space | ☐ | ☐ | ☐ |
| Errors, app log, HTTP; also after a hot restart | ☐ | ☐ | ☐ |
| Redaction with fake secrets | ☐ | ☐ | ☐ |
| Both kinds of screenshot (map visible) | ☐ | ☐ | ☐ |
| Back with a blocking PopScope | ☐ | ☐ | n/a |
| Text by key / text / coordinates | ☐ | ☐ | ☐ |
| Location and route | ☐ | n/a | ☐ |
| Network off and restored | ☐ | ☐ (USB) | n/a |
| Background / foreground / lock | ☐ | ☐ | ☐ |
| Attach, then close: the app survives | ☐ | ☐ | ☐ |
| Two sessions (Phase 4 list) | ☐ with a phone or simulator | ☐ | ☐ two simulators |
| Kill the server mid-session: nothing left behind | ☐ | ☐ | ☐ |

On 8 GB, prefer one phone plus one simulator, or two small simulators, over an emulator plus a simulator.

## 12. Order and checkpoints

| Step | Tasks | Stop and report when |
|---|---|---|
| 1 | L6 (test runner only), C0 | The connection method is decided. If no device is approved, continue and mark C0 open; don't build P3 on an assumption |
| 2 | C1–C6 | Detectors and verdicts tested with a fake client |
| 3 | C7–C10 | Redaction, native match, init, instrumentation tested |
| 4 | C11–C13, H1, H4, H5 | **Milestone: the user can safely test the app with one session** |
| 5 | H2, H3, H6–H12 | Evidence complete |
| 6 | P1–P4 | **Milestone: driver + rider run together** |
| 7 | D1–D6 | Trip can be driven |
| 8 | P5, P6 | Two-app reproduction |
| 9 | M1–M15 | — |
| 10 | L1–L5, L7, L8, live matrix | Final report |

P1–P4 come before D1–D6 so the device tools are written with `sessionId` from the start
and don't need rework.

## 13. Done means

- Build clean, `npm test` green, every Accept line checked or listed as not verified and why.
- No `.callTool(` outside `callChecked`; no module-level session state.
- No secret from the fake-data tests appears in any tool output.
- The driver + rider scenario has run live on two devices.
- `git diff` contains no unrelated edits, and the user's staged `skills/` work is intact.

## 14. Decisions for the user

Defaults apply unless the user says otherwise:

1. Bodies hidden by default, `includeBodies` to opt in (**default: yes**).
2. `sessionId` required when two or more sessions are open (**default: yes**).
3. M3 makes CI stricter (**default: yes, mention in the changelog**).
4. Installing `fb-idb` (**default: no, ask**).
5. Physical iPhone support (**default: out of scope**).
6. Releases to npm and pub.dev (**default: no, ask**).

## 15. Source-request cross-reference

The user's 17 items → tasks: 1→C13, 2→C13, 3→C1 (C4, C5), 4→C11/C12, 5→C7, 6→H1/C0, 7→H2,
8→H3, 9→H3, 10→H11, 11→H9, 12→H12, 13→D1/D2, 14→D3, 15→D4–D6, 16→P1–P6, 17→P3.

The review's 23 items → tasks: 1→C1, 2→C2, 3→C3, 4→C4, 5→C5, 6→C6, 7→C7, 8→C8, 9→C9, 10→C10,
11→C11, 12→C12, 13→C12, 14→C13, 15→H4, 16→H5, 17→H6, 18→H3, 19→H8, 20→M1, 21→H9, 22→M3, 23→M4.

## 16. Prompt for the executing model

> Read doc/025-fix-plan.md fully, then the source files it names. Execute section 12 in order,
> following section 1. Write a failing test first where possible, build and test after each task,
> and tick the task in a checklist at the end of the plan. Stop at each milestone and report what
> is done, what is live-verified, and what isn't. Ask before booting devices, launching apps,
> installing tools, committing or publishing.

## 17. Progress

- [x] C0 (passed on iOS simulator)
- [x] C1
- [x] C2 (includes the direct VM connection from C0)
- [x] C3
- [x] C4 (HTTP cursor is `clearHttpProfile` until H8)
- [x] C5 (changed: no `restartFirst`; EVERY run restarts, so startup errors count equally)
- [x] C6
- [x] C7 (live-checked with fake secrets; `get_logs` redaction not exercised)
- [x] C8 (not run on a device)
- [x] C9
- [x] C10 (disk backups are the only record, no in-memory map; "revert only when the LAST session of an app closes" done with P1)
- [x] C11
- [x] C12
- [x] C13 (target + define live-checked; flavor not)
- [x] H1
- [x] H2
- [x] H3
- [x] H4 (runtime lookup live on iOS; Android and flavor suffixes not)
- [x] H5 ("skip devices in use" done with P4)
- [x] H6
- [x] H7
- [x] H8
- [x] H9 (fields matched by label/value; refuses non-fields)
- [x] H10 (checked in session/interaction code, not Zod: the SDK takes a raw shape)
- [x] H11 (Android key event NOT run; PopScope comparison and medic-tools.md limit 8 still open; Android emulator was ready but out of storage)
- [x] H12 (idb not installed: only the "missing" message was run)
- [x] P1
- [x] P2
- [x] P3 (live on iOS simulator only)
- [x] P4
- [x] P5 (iOS live; per-session clock offset measured via `adb shell date`, unit-tested only)
- [x] P6 (iOS live; Android untested)
- [x] D1 (iOS live; Android emulator command unit-tested only)
- [x] D2 (iOS live; Android timer unit-tested only)
- [x] D3 (iOS refusal live; Android unit-tested only)
- [x] D4 (iOS live; Android unit-tested only)
- [x] D5 (iOS live; "same process" is checked by the VM connection surviving; Android unit-tested only)
- [x] D6 (iOS: only the "needs idb" error ran; Android unit-tested only)
- [x] M1 (done with the timeline work in step 8; tested)
- [x] M2 (done with P5: iOS compact-format timestamps reach the timeline)
- [x] M3 (CHANGES CI BEHAVIOUR: `--ci` now fails when any run saw an anomaly)
- [x] M4 (device, launch variant, reset_baseline done; screen size NOT included; drift alone no longer confirms)
- [x] M5
- [x] M6
- [x] M7
- [x] M8 (`uiSettled` in observe and run results)
- [x] M9
- [x] M10
- [x] M11
- [x] M12
- [x] M13 (`init --agent=<name>` / `--all`; refuses when stdin is not a terminal)
- [x] M14 (Android `%3N` millisecond marker with a safe fallback: NOT verified on a device; iOS filter unit-tested only)
- [x] M15 (unit-tested with a fake adb only)
- [x] L1
- [x] L2 (the tool text was already updated in steps 4–5; only the two version strings remained)
- [x] L3 (README rewritten; tool table checked against the server's registered tools)
- [x] L4 (`flutter-medic doctor`, read-only)
- [x] L5 (user approved; medic-tools.md rewritten, SKILL.md and android_env.sh fixed; the shell loops were tested in isolation, not against a device)
- [x] L6 (runner added; coverage grows with each task)
- [x] L7
- [x] L8 (README CI section; the CLI usage text names the launch options)

Steps 1–2: `npm test` (21 tests) plus a live run through the MCP server on an iOS 26.2
simulator (2026-12-01): launch, observe, tap failure, all three verdicts, `verify_fix` (stale
evidence ignored, compile error fails the call, hot_restart replay), close, investigate, no
leftover processes. **Android not tested.**

Found live and fixed:
- A failed Marionette action is logged by Flutter as an app runtime error. `getRuntimeErrors`
  now filters these, and steps wait for the key to be listed instead of retrying the action.
- Dart MCP keeps only the newest ~2 runtime errors; two failed manual actions without an
  `observe` between them can still evict a real one (`ponytail:` note in `mcp-clients.ts`).
  H9 must not retry failing actions either. Mention the 2-error limit in L3.

Step 3 (2026-12-01): `npm test` 37 tests; server exits on stdin end, SIGTERM and SIGINT with no
session open. Not live-checked. Redaction does not cover the widget tree, screenshots, or
`check_endpoint` (M7). README still describes bodies as always included (L3).

Step 3 live check (2026-12-01, iOS simulator): no fake secret survived in observe (with and without
bodies), runtime errors, native log or reproduce report; instrumentation restored on revert,
close_app, disconnect, SIGTERM and next launch after SIGKILL; user edits kept.
Fixed from it: an agent disconnect SIGKILLs the server after ~4 s, which orphaned `flutter run`,
Marionette and dart mcp-server (`closeClients` in `mcp-clients.ts`). SIGKILL of the server still
orphans them; nothing can run then.
- H12: without idb, `tap_native` on iOS says only "spawn idb ENOENT". Make it actionable.
- When checking for leftovers, match by process ancestry: the IDE runs its own Dart processes.

Step 4 (2026-12-01): `npm test` 46 tests, including `startApp` against a stand-in `flutter` script.
New `app-launch.ts` (`startApp`/`stopApp`) is the one launch path for `launch_app` and `investigate`.
Marionette checks for the bridge only once on connect, so medic retries for 10 s.
`processIdentifier` is the valid `log show` predicate.
Live (iOS 26.2 simulator, path with a space): bridge-less entry suggests `target`; 5 s timeout;
missing define file; target + define with auto-detected device; define survives restarts; app ID
from the running process; PID-filtered native log; app exit reported; investigate and CLI with the
options; no surviving processes. NOT live-checked: `--flavor`, Android, physical devices.

Step 5 (2026-12-01): `npm test` 56 tests. Live (iOS simulator): typing by label/key/coordinates,
refusal of non-fields and ambiguity, app log with redaction, network cursor including an in-flight
request, both screenshot tools, steps without keys.
Found live:
- `Pickup` was a field LABEL, which Marionette's text matcher ignores (the C0 open problem).
- A single `get_interactive_elements` right after an action returns the previous frame;
  `observe` now uses `waitForStableUi` (max 2 s). `verify_fix`/`reproduce` already did.
NOT live-checked: anything Android, idb, a native map in `device_screenshot`.

Step 6 (2026-12-01): `npm test` 66 tests. Live on two iOS simulators (iPhone 17 + 16e, 8 GB Mac):
Phase 4 accept items 1-5 pass; items 6 and 7 passed in steps 7 and 8.
Two parallel launches of one project took ~5 min in total (builds are queued). `attach_app` live:
wrong device and non-local address refused, hot reload/restart/reproduce work, close leaves the app
running. Baselines are now keyed by device as well (part of M4).
Design: the device lock file is the only device reservation; `restoreLeftovers` never touches this
process's own backups. NOT live-checked: Android.

Android (2026-12-02, emulator-5554, Android 16, 8 GB Mac): ONE successful session verified: auto-detect
refusal with two devices, flavor `dev` (applicationId from the running process = `.ride_app.dev`),
target + define, app log `[WARN]` with token redacted, redacted network body, async error in native
log, runtime error, text entry by label. NOT verified on Android: back button/PopScope, both
screenshots, tap_native, reproduce/verify_fix, close_app stopping the app, instrumentation restore,
attach_app, two sessions across Android + iOS.
Blockers found: the emulator's /data is ~92% full, so the 144 MB debug APK installs only about half
the time (INSTALL_FAILED_INSUFFICIENT_STORAGE, now named in the error); with the Mac at 19 GB swap a
launch can hang past 10 minutes. Close the iOS simulator before Android runs. The user's own app was
installed on that emulator: do not touch it.
Fixed from it: the bridge wait is 60 s (a slow emulator needed >10 s to reach main()); `tap_native`
no longer treats "Don't allow" as a match for "Allow" (Android's permission dialog has no plain
"Allow"), and a no-match error lists the tappable labels.

2026-12-02: on Android `flutter run` starts an `adb logcat -v time -T <time>` reader that is ORPHANED
when `flutter run` is killed with SIGTERM (ppid 1, one per session). `stopProcess` now writes `q`
first (Flutter's own quit key), waits 2 s, then SIGTERM, then SIGKILL. Unit-tested only: not yet
confirmed live that the logcat reader is gone. A failed install also leaves one (Flutter's own exit
path). Leftover checks must match `adb` processes too, not just flutter/dart/marionette.
Android is still blocked by emulator storage: two of the user's own apps
were still installed and /data still had ~520 MB free after the user said Flutter apps were removed.

Step 7 (2026-12-02): `npm test` 79 tests (every Android and iOS command line asserted via an injected
`exec`). Live on the iOS simulator with a geolocator test app: set_location and play_route reached the
app (it displayed the positions), bad coordinates refused, route stopped and replaced, background and
foreground showed the lifecycle states with the connection intact, set_network and lock_screen gave
their documented errors, closing during a route left nothing running. NOT run on Android (emulator out
of storage): `emu geo fix` (longitude first), `svc wifi/data`, keyevents, `am start`, keyguard check.
Note: an iOS route's speed is simctl's; Android's is interpolated once a second, so `speedMps` above
~30 m/s jumps further than a real phone would between fixes.

Step 8 (2026-12-02): `npm test` 91 tests. Live on two iOS simulators with a driver app and a rider app
talking through a local backend: `reproduce_flow` (book -> wait_for -> accept -> wait_for -> reset)
came back not-reproduced when healthy, left the backend clean, and with a deliberate crash in the
driver's accept came back confirmed 3/3 as `wait-timeout@rider` + `runtime-exception@driver`.
`observe_all` returned both apps and one timeline. Found and fixed from it: a failed step in a flow was
judged "confirmed" (tagged rule `step-failed@app` was not recognised); the timeline printed four lines
per request and polling buried the booking (now one line per request, newest 200 kept); the same crash
was listed once per run because its text carried internal ids (now the ErrorSummary message).
Flows do not use tier-2 baselines. NOT run on Android.

Step 9 (2026-12-02): `npm test` 103 tests; every M item has a test, none ran on a device (the Android
emulator was shut down, so `date +%3N` / `logcat -T` with milliseconds is unverified). Baselines moved
from `<hash>.txt` to `<hash>.json` (old ones are simply ignored: the next clean set banks a new one).
README and `npx flutter-medic init` flags are for step 10 (L3).

Step 10 (2026-12-02): `npm test` 107 tests. `doctor` ran for real on this machine. L5 (skill files) is waiting
for the user's OK: those files are partly staged by the user.

### Open

- L5: skill files (`android_env.sh` `rotate auto` / locale reset; `medic-tools.md` limits 3, 4, 6, 8, 9
  now outdated; document the multi-session flow).
- Everything marked "NOT run on Android" above, and `--flavor` on iOS, `idb` taps, screen size in the
  baseline key (M4).
- Not built, by decision: physical iPhone support; releases (npm / pub.dev) and version bumps.

2026-12-02: at the user's request the whole `skills/` folder (their staged files plus my L5 edits) was
stashed: `stash@{0}` "skills: flutter-feature-qa". Restore with `git checkout stash@{0} -- skills && git stash drop`
(this git also recorded the other staged files in that stash, so a plain `git stash pop` can clash if
they changed since; the `checkout` form never does).
