import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AppLog } from "./app-log.js";
import { VERSION } from "./version.js";
import { FLUTTER_BIN } from "./device-detection.js";
import { redactBody, redactText, redactValue } from "./redact.js";

const execFileAsync = promisify(execFile);

export const MARIONETTE_MCP_BIN = join(homedir(), ".pub-cache/bin/marionette_mcp");

/** The `flutter run` arguments for these launch options. Always an array, never a shell string. */
export function flutterRunArgs(
  deviceId: string,
  appPath: string,
  options: { target?: string; dartDefineFromFile?: string | string[]; flavor?: string },
): string[] {
  const file = (label: string, path: string) => {
    const full = resolve(appPath, path);
    if (!existsSync(full)) throw new Error(`${label} file not found: ${full}`);
    return full;
  };
  const args = ["run", "-d", deviceId, "--debug"];
  if (options.target) args.push("-t", file("target", options.target));
  for (const path of [options.dartDefineFromFile ?? []].flat()) {
    args.push(`--dart-define-from-file=${file("dartDefineFromFile", path)}`);
  }
  if (options.flavor) args.push("--flavor", options.flavor);
  return args;
}

const running = new Set<ChildProcessWithoutNullStreams>();
const logs = new WeakMap<ChildProcessWithoutNullStreams, AppLog>();

export function launchApp(args: string[], appPath: string): ChildProcessWithoutNullStreams {
  const proc = spawn(FLUTTER_BIN, args, { cwd: appPath });
  running.add(proc);
  const log = new AppLog();
  logs.set(proc, log);
  log.follow(proc.stdout);
  log.follow(proc.stderr);
  // Without a listener a spawn failure would crash the server.
  proc.on("error", () => running.delete(proc));
  proc.once("exit", () => running.delete(proc));
  return proc;
}

/** The last output of a launched app, redacted — for "why did it exit". */
export function outputTail(proc: ChildProcessWithoutNullStreams): string {
  return redactText(logs.get(proc)?.tail() ?? "");
}

/** What the app printed since this was last called, redacted. */
export function takeAppLog(proc: ChildProcessWithoutNullStreams): string {
  return redactText(logs.get(proc)?.take() ?? "");
}

/**
 * Asks `flutter run` to quit with its own `q` key first, so it stops the app and
 * its helpers (on Android its `adb logcat` reader is otherwise orphaned), then
 * SIGTERM, then SIGKILL. Resolves once it is gone.
 */
export function stopProcess(proc: ChildProcessWithoutNullStreams, graceMs = 5000, quitMs = 2000): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null || proc.pid === undefined) return Promise.resolve();
  return new Promise((done) => {
    const timers: NodeJS.Timeout[] = [];
    proc.once("exit", () => {
      timers.forEach(clearTimeout);
      done();
    });
    const terminate = () => {
      proc.kill("SIGTERM");
      timers.push(setTimeout(() => proc.kill("SIGKILL"), graceMs));
    };
    if (proc.stdin.writable) {
      proc.stdin.on("error", () => {}); // it may already be closing
      proc.stdin.write("q\n");
      timers.push(setTimeout(terminate, quitMs));
    } else {
      terminate();
    }
  });
}

/** Last resort on server exit, so no `flutter run` is left behind. */
export function killLaunchedApps(): void {
  for (const proc of running) proc.kill();
}

/**
 * Root cause of the doc/016 "evidence stuck after hot_restart" bug, found by
 * reading marionette_mcp's own source (VmServiceConnector.hotRestart, 0.6.0):
 * after the restart RPC succeeds, it re-resolves which isolate to bind to by
 * scanning getVM()'s isolate list for the first one with the Marionette
 * extension registered — with NO delay before the very first attempt. If the
 * just-torn-down old isolate hasn't been pruned from that list yet at that
 * exact instant, it can grab the dying old isolate instead of the new one.
 * This happens synchronously inside Marionette's own hot_restart call,
 * before it ever returns control to us — so no amount of waiting or polling
 * on our side afterward can fix it once the wrong isolate is cached (matches
 * exactly what was observed: stale, but perfectly stable, evidence).
 *
 * We can't patch marionette_mcp itself. Workaround: call hot_restart a
 * second time immediately after the first. By the time the second call's
 * internal isolate search runs, real wall-clock time has passed (the first
 * call's own execution, its internal retry loop, our round trip) — enough,
 * empirically, for the truly-dead old isolate to have actually disappeared,
 * so the second search finds only the genuinely new one.
 */
export async function hotRestartTwice(marionette: Client): Promise<void> {
  await callChecked(marionette, "hot_restart");
  await callChecked(marionette, "hot_restart");
}

/**
 * Killing the local `flutter run` wrapper process doesn't reliably stop the
 * app on the device itself — force-stop it explicitly so a stale instance
 * doesn't linger and confuse the next run.
 */
export async function forceStopApp(deviceId: string, applicationId: string): Promise<void> {
  await execFileAsync("adb", ["-s", deviceId, "shell", "am", "force-stop", applicationId]).catch(() => {});
}

/**
 * If `flutter run` dies before the app ever starts, the useful diagnostic
 * (an Xcode/Gradle/pub error) is sitting in its stdout/stderr — surfacing
 * that tail instead of a bare exit code is what lets the calling coding
 * agent actually diagnose and fix a build failure itself, then retry
 * launch_app, rather than flutter-medic needing to guess at a fix.
 */
export function waitForVmServiceUri(proc: ChildProcessWithoutNullStreams, timeoutMs = 600_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let settled = false;
    const tail = () => redactText(buffer.trim().split("\n").slice(-40).join("\n"));

    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.stdout.off("data", onOutput);
      proc.stderr.off("data", onOutput);
      proc.stdout.resume(); // keep draining, or a chatty app blocks on a full pipe
      proc.stderr.resume();
      finish();
    };
    const onOutput = (chunk: Buffer) => {
      buffer += chunk.toString();
      const match = buffer.match(/A Dart VM Service .* is available at: (http:\/\/[^\s]+)/);
      if (match) settle(() => resolve(match[1].replace("http://", "ws://") + "ws"));
    };
    const timer = setTimeout(
      () =>
        settle(() =>
          reject(new Error(`flutter run did not start the app within ${timeoutMs / 1000}s. Last output:\n${tail()}`)),
        ),
      timeoutMs,
    );
    proc.stdout.on("data", onOutput);
    proc.stderr.on("data", onOutput);

    proc.once("error", (err: NodeJS.ErrnoException) =>
      settle(() =>
        reject(new Error(err.code === "ENOENT" ? `"${proc.spawnfile}" was not found on PATH.` : `flutter run failed to start: ${err.message}`)),
      ),
    );
    proc.once("exit", (code) =>
      settle(() =>
        reject(
          new Error(
            `flutter run exited before the app started (code ${code}) — a build or install failure, not a flutter-medic bug.` +
              (/INSTALL_FAILED_INSUFFICIENT_STORAGE/.test(buffer)
                ? " The device is out of storage: free space or uninstall the old copy of this app."
                : "") +
              ` Last output:\n${tail()}`,
          ),
        ),
      ),
    );
  });
}

export function toolText(result: unknown): string {
  const content = (result as { content: Array<{ type: string; text?: string }> }).content;
  return content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
}

/**
 * Marionette and Dart MCP report a failed tool call by RETURNING isError, not
 * by throwing. Every tool call goes through here so a failure can't pass for
 * success.
 */
export async function callChecked(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name} failed: ${redactText(toolText(result))}`);
  return result;
}

const TOOL_SERVERS = {
  marionette: { command: MARIONETTE_MCP_BIN, args: [], install: "Run `npx flutter-medic init` (or `dart pub global activate marionette_mcp`)." },
  dart: { command: "dart", args: ["mcp-server"], install: "Install the Flutter SDK (Dart 3.9+) and put `dart` on PATH." },
};

export async function connectStdioClient(server: keyof typeof TOOL_SERVERS): Promise<Client> {
  const { command, args, install } = TOOL_SERVERS[server];
  const client = new Client({ name: "flutter-medic-orchestrator", version: VERSION });
  try {
    await client.connect(new StdioClientTransport({ command, args }));
  } catch (err) {
    throw new Error(`Could not start ${command}: ${err instanceof Error ? err.message : err}. ${install}`);
  }
  return client;
}

/**
 * Any form of a VM service address to the ws://…/ws one Dart MCP accepts.
 * Loopback only: whoever reaches a VM service can run code in the app.
 */
export function normalizeVmUri(uri: string): string {
  const url = new URL(uri);
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) throw new Error(`Not a VM service URL: ${uri}`);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error(`Only a local VM service address is accepted, not ${url.hostname}.`);
  }
  const path = url.pathname.replace(/\/ws\/?$/, "").replace(/\/?$/, "/");
  return `ws://${url.host}${path}ws`;
}

/**
 * Marionette looks for the app's bridge only once, so an app that initialises
 * it late would fail at random: retry for a while. The window is long because a
 * slow emulator took over 10 s to reach main() after the VM service appeared.
 */
export async function connectMarionette(marionette: Client, appUri: string, retryForMs = 60_000, everyMs = 500) {
  const deadline = Date.now() + retryForMs;
  for (;;) {
    try {
      await callChecked(marionette, "connect", { uri: appUri });
      return;
    } catch (err) {
      const noBridge = /No isolate found/.test(String(err));
      if (noBridge && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, everyMs));
        continue;
      }
      if (!noBridge) throw err;
      throw new Error(
        `${err instanceof Error ? err.message : err}\nThe entry file that was launched may not initialise flutter_medic_bridge. ` +
          `If another one does (e.g. dev/main_bridge.dart), pass it as "target".`,
      );
    }
  }
}

async function vmService(dartMcp: Client, appUri: string, method: string, params: Record<string, unknown> = {}) {
  return toolText(
    await callChecked(dartMcp, "vm_service", { command: "callMethod", method, appUri, ...params }),
  );
}

/**
 * Disconnect Marionette first: while connected it ignores stdin closing, and
 * its launcher is a shell script, so killing that would orphan the real process.
 * In parallel, because an agent that disconnects kills us within seconds.
 */
export async function closeClients(marionette: Client | undefined, dartMcp: Client | undefined): Promise<void> {
  await Promise.all([
    marionette && callChecked(marionette, "disconnect").catch(() => {}).then(() => marionette.close()),
    dartMcp?.close(),
  ]);
}

/**
 * Connects Dart MCP straight to the app's VM service (doc/025 C0) — no DTD
 * lookup by folder path. Must happen BEFORE anything you want
 * get_runtime_errors to see: it only captures exceptions raised while connected
 * (doc/007). The connection survives hot_restart.
 */
export async function connectDartMcpToApp(dartMcp: Client, appUri: string): Promise<void> {
  await callChecked(dartMcp, "vm_service", { command: "connect", appUri });
  await enableHttpProfiling(dartMcp, appUri);
}

// Flutter reports a FAILED Marionette action (e.g. tap on a missing key) as an
// app runtime error. That is our own noise, not a bug in the app.
const MARIONETTE_FAILURE = /thrown during a service extension callback for "ext\.flutter\.marionette\./;

/**
 * ponytail: Dart MCP keeps only the newest ~2 errors and reading clears them, so
 * two failed manual actions without an observe() between them can push a real
 * error out. Drain into a per-session buffer before each action if that bites.
 */
export async function getRuntimeErrors(dartMcp: Client, appUri: string): Promise<string> {
  const result = await callChecked(dartMcp, "get_runtime_errors", { clearRuntimeErrors: true, appUri });
  const parts = (result as { content: Array<{ text?: string }> }).content.map((c) => c.text ?? "");
  if (!parts.some((p) => MARIONETTE_FAILURE.test(p))) return redactText(parts.join("\n"));
  // parts[0] is the "Found N errors:" header, then one part per error.
  const real = parts.slice(1).filter((p) => !MARIONETTE_FAILURE.test(p));
  return real.length === 0 ? "No runtime errors found." : redactText([`Found ${real.length} error(s):`, ...real].join("\n"));
}

/**
 * The isolate running the UI — not isolates[0], which can be a background one
 * (push messaging, location). HTTP profiling is per isolate, so look it up
 * again after every restart.
 */
export async function getMainIsolateId(dartMcp: Client, appUri: string): Promise<string> {
  const vm = JSON.parse(await vmService(dartMcp, appUri, "getVM")) as { isolates?: Array<{ id: string; name?: string }> };
  const isolates = vm.isolates ?? [];
  for (const { id } of isolates) {
    try {
      const isolate = JSON.parse(await vmService(dartMcp, appUri, "getIsolate", { isolateId: id })) as { extensionRPCs?: string[] };
      if (isolate.extensionRPCs?.includes("ext.flutter.marionette.getLogs")) return id;
    } catch {
      // an isolate can exit between getVM and getIsolate
    }
  }
  const main = isolates.find((i) => i.name === "main");
  if (!main) throw new Error("No UI isolate found on the connected VM");
  return main.id;
}

/** The app's process ID: the device's on Android, the Mac's for an iOS simulator. */
export async function getVmPid(dartMcp: Client, appUri: string): Promise<number | undefined> {
  return (JSON.parse(await vmService(dartMcp, appUri, "getVM")) as { pid?: number }).pid;
}

/**
 * Must be enabled BEFORE the HTTP request fires, or it's silently missed.
 * Best-effort: enrichment evidence, so an older SDK must not break the flow —
 * getNetworkActivity reports "unavailable" if profiling really doesn't work.
 */
export async function enableHttpProfiling(dartMcp: Client, appUri: string): Promise<void> {
  try {
    const isolateId = await getMainIsolateId(dartMcp, appUri);
    await vmService(dartMcp, appUri, "ext.dart.io.httpEnableTimelineLogging", { isolateId, arguments: { enabled: true } });
  } catch (err) {
    console.error(`HTTP profiling not enabled: ${err instanceof Error ? err.message : err}`);
  }
}

/** Drops recorded requests, so later evidence only contains what happened afterwards. Best-effort. */
export async function clearNetworkActivity(dartMcp: Client, appUri: string): Promise<void> {
  try {
    const isolateId = await getMainIsolateId(dartMcp, appUri);
    await vmService(dartMcp, appUri, "ext.dart.io.clearHttpProfile", { isolateId });
  } catch (err) {
    console.error(`HTTP profile not cleared: ${err instanceof Error ? err.message : err}`);
  }
}

function decodeBodyBytes(bytes: unknown): string | undefined {
  if (!Array.isArray(bytes) || bytes.length === 0) return undefined;
  return Buffer.from(bytes as number[]).toString("utf-8");
}

/**
 * The HTTP profile, redacted. Bodies are left out unless asked for: they need
 * one extra call per request (doc/023) and are where personal data lives.
 */
export async function getNetworkActivity(
  dartMcp: Client,
  appUri: string,
  includeBodies = false,
  /** Only requests added or updated after this profile `timestamp`. */
  since?: number,
): Promise<string> {
  try {
    const isolateId = await getMainIsolateId(dartMcp, appUri);
    const raw = await vmService(dartMcp, appUri, "ext.dart.io.getHttpProfile", {
      isolateId,
      ...(since !== undefined && { arguments: { updatedSince: since } }),
    });
    const profile = JSON.parse(raw) as { requests?: Array<Record<string, unknown>> };

    const requests: unknown[] = [];
    for (const request of profile.requests ?? []) {
      const { requestBody: _sent, responseBody: _received, ...metadata } = request;
      const safe = redactValue(metadata) as Record<string, unknown>;
      requests.push(safe);
      if (!includeBodies || !request.response) continue; // in flight: nothing to fetch yet
      try {
        const detail = JSON.parse(
          await vmService(dartMcp, appUri, "ext.dart.io.getHttpProfileRequest", {
            isolateId,
            arguments: { id: request.id },
          }),
        ) as { requestBody?: unknown; responseBody?: unknown };
        // Redact BEFORE truncating, so a cut can't leave half a secret behind.
        const requestBody = decodeBodyBytes(detail.requestBody);
        const responseBody = decodeBodyBytes(detail.responseBody);
        if (requestBody) safe.requestBodyText = redactBody(requestBody).slice(0, 10000);
        if (responseBody) safe.responseBodyText = redactBody(responseBody).slice(0, 10000);
      } catch {
        // Best-effort — a missing body must not break the rest of the evidence.
      }
    }

    return JSON.stringify({ ...profile, requests });
  } catch (err) {
    // Not "": that would read as "the app made no requests".
    return `HTTP profile unavailable: ${redactText(err instanceof Error ? err.message : String(err))}`;
  }
}
