import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { startApp, stopApp, type LaunchOptions } from "./app-launch.js";
import { restoreLeftovers } from "./instrumentation.js";
import { reproduce, type InvestigationStep, type ReproductionResult, type Verdict } from "./reproduction.js";
import { generateReport } from "./report.js";

export type { InvestigationStep };

export interface InvestigateParams extends LaunchOptions {
  /** Human-readable description of what's being verified — carried through to the report. */
  goal: string;
  /** Interaction steps to reach the state worth observing. */
  steps: InvestigationStep[];
  /** If given, its absence after `steps` run is treated as a tier-1 anomaly signal. */
  expectedElementKey?: string;
}

export interface EvidenceReport {
  goal: string;
  deviceId: string;
  deviceName?: string;
  reproductionCount: number;
  reproductionRuns: number;
  verdict: Verdict;
  runs: import("./reproduction.js").RunResult[];
  /** Human-readable markdown summary of the findings above. */
  report: string;
}

/** Process exit code for the CLI. */
export function exitCodeFor(verdict: Verdict, anomalousRuns: number, ci: boolean): number {
  if (verdict === "inconclusive") return 1; // proves nothing either way
  if (ci) return anomalousRuns > 0 ? 1 : 0; // a bug seen in only some runs is still a bug on a gate
  return verdict === "confirmed" ? 0 : 1; // self-test convention: did we find the bug we expected?
}

export async function runInvestigation(params: InvestigateParams): Promise<EvidenceReport> {
  restoreLeftovers(params.appPath); // from a server that died mid-instrumentation
  const app = await startApp(params);
  let result: ReproductionResult;
  try {
    result = await reproduce(app, params.steps, params.expectedElementKey);
  } finally {
    await stopApp(app);
  }

  return {
    goal: params.goal,
    deviceId: app.deviceId,
    deviceName: app.deviceName,
    ...result,
    report: generateReport(result, params.goal),
  };
}

// CLI entry point — only runs when this file is executed directly, not when imported.
// Deliberately app-agnostic: what to check comes entirely from the config file,
// not a hardcoded default — the tool doesn't know or care what bug it's looking
// for until it's told.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rawArgs = process.argv.slice(2);
  // --ci flips exit-code polarity (Phase 6, §13). Without it, this CLI's
  // historical convention is "confirmed = 0" — useful for self-testing
  // flutter-medic itself against a known bug (did it correctly confirm what
  // we expected?). That's the wrong polarity for an actual CI gate on a real
  // project: there, a confirmed bug must FAIL the check, not pass it. Two
  // different questions ("did the tool work?" vs "is the app healthy?")
  // sharing one exit code would silently break one of them — --ci exists so
  // callers say which question they're asking instead of guessing.
  const ci = rawArgs.includes("--ci");
  const [appPath, configPath, deviceId] = rawArgs.filter((a) => a !== "--ci");
  if (!appPath || !configPath) {
    console.error("Usage: investigate <app-path> <config.json> [device-id] [--ci]");
    console.error('config.json shape: { "goal": string, "steps": InvestigationStep[], "expectedElementKey"?: string, "target"?: string, "dartDefineFromFile"?: string | string[], "flavor"?: string } — see the README');
    console.error("--ci: exit 1 if ANY run saw an anomaly, or the verdict is inconclusive (CI gate). Without it, exit 0 on confirmed (self-test convention).");
    process.exit(1);
  }

  // May also hold target, dartDefineFromFile, flavor and launchTimeoutSeconds.
  const config: Omit<InvestigateParams, "appPath" | "deviceId"> = JSON.parse(
    await readFile(configPath, "utf-8"),
  );

  runInvestigation({ ...config, deviceId, appPath })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = exitCodeFor(report.verdict, report.runs.filter((run) => run.anomalyDetected).length, ci);
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
