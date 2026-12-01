import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

import {
  detectBaselineDrift,
  detectMissingExpectedElement,
  detectNativeLogException,
  detectRuntimeException,
  type AnomalySignal,
} from "./anomaly-detection.js";
import { loadBaseline, saveBaseline } from "./baseline.js";
import { assertOneSelector, enterTextInto, type Selector } from "./interaction.js";
import {
  callChecked,
  clearNetworkActivity,
  enableHttpProfiling,
  getNetworkActivity,
  getRuntimeErrors,
  hotRestartTwice,
  toolText,
} from "./mcp-clients.js";
import type { NativeLog } from "./platform-support.js";

/** A connected, running app — everything needed to drive it and collect evidence. */
export interface AppTarget {
  marionette: Client;
  dartMcp: Client;
  appUri: string;
  appPath: string;
  log: NativeLog;
  deviceId?: string;
  /** How this build was launched (target, flavor, defines): part of what a baseline is valid for. */
  variant?: string;
}

const REPRODUCTION_RUNS = 3;

export interface InvestigationStep extends Selector {
  action: "tap" | "enter_text" | "wait_for";
  /** Required for "enter_text". */
  input?: string;
  /** "wait_for" only: how long to wait for the target to appear (default 10000). */
  timeoutMs?: number;
}

export type Verdict = "confirmed" | "not-reproduced" | "inconclusive";

export interface RunResult {
  anomalyDetected: boolean;
  signals: AnomalySignal[];
  interactiveElements: string;
  networkActivity: string;
  nativeLog: string;
  /** false: the screen was still changing when read, so it may be a half-drawn frame. */
  uiSettled?: boolean;
}

export interface ReproductionResult {
  reproductionCount: number;
  reproductionRuns: number;
  verdict: Verdict;
  runs: RunResult[];
}

// "Element not found / not laid out yet" happens during a route transition or
// while the app is still booting after a restart. Anything else is not transient.
const TRANSIENT_STEP_ERROR = /\bnot found\b|RenderBox/;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What the element listing shows once the step's target is on screen, if it can be told. */
function listedAs({ key, identifier, text }: Selector): string[] {
  if (key !== undefined) return [`Key: "${key}"`];
  if (identifier !== undefined) return [`identifier: "${identifier}"`];
  if (text !== undefined) return [`Text: "${text}"`, `label: "${text}"`];
  return [];
}

/**
 * Waits for the target to be listed before acting. Retrying the action itself
 * is not free: every failed one is logged by Flutter as a runtime error and
 * evicts real ones. If it never shows up, we still try (not everything is
 * listed).
 */
async function waitForTarget(marionette: Client, step: Selector, forMs: number, everyMs: number) {
  const marks = listedAs(step);
  const deadline = Date.now() + forMs;
  while (marks.length > 0 && Date.now() < deadline) {
    try {
      const elements = toolText(await callChecked(marionette, "get_interactive_elements"));
      if (marks.some((mark) => elements.includes(mark))) return;
    } catch {
      // still booting; the action below reports a lasting problem
    }
    await sleep(everyMs);
  }
}

/** wait_for ran out of time: the thing that should have appeared did not. That is a finding, not a broken step. */
export class WaitTimeoutError extends Error {}

async function waitUntilListed(marionette: Client, selector: Selector, timeoutMs: number, everyMs: number) {
  const marks = listedAs(selector);
  if (marks.length === 0) throw new Error("wait_for needs a key, identifier or text.");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const elements = toolText(await callChecked(marionette, "get_interactive_elements"));
      if (marks.some((mark) => elements.includes(mark))) return;
    } catch {
      // the app may be busy; keep waiting until the deadline
    }
    if (Date.now() >= deadline) {
      throw new WaitTimeoutError(`Waited ${timeoutMs}ms for ${JSON.stringify(selector)} to appear.`);
    }
    await sleep(everyMs);
  }
}

/** One step against one app. */
export async function runStep(marionette: Client, step: InvestigationStep, waitForMs = 5000, pollEveryMs = 300) {
  const { action, input, timeoutMs, ...selector } = step;
  assertOneSelector(selector);
  if (action === "wait_for") return waitUntilListed(marionette, selector, timeoutMs ?? 10_000, pollEveryMs);
  await waitForTarget(marionette, selector, waitForMs, pollEveryMs);
  const act = () =>
    action === "enter_text" ? enterTextInto(marionette, selector, input ?? "") : callChecked(marionette, "tap", { ...selector });
  try {
    await act();
  } catch (err) {
    if (!TRANSIENT_STEP_ERROR.test(String(err))) throw err;
    await sleep(pollEveryMs); // listed but not hittable yet: one more try
    await act();
  }
}

export async function runInteractionSteps(
  marionette: Client,
  steps: InvestigationStep[],
  waitForMs = 5000,
  pollEveryMs = 300,
) {
  for (const step of steps) await runStep(marionette, step, waitForMs, pollEveryMs);
}

/** A failed step as a signal, so the run can't pass for clean. */
export function signalFor(err: unknown): AnomalySignal {
  const message = err instanceof Error ? err.message : String(err);
  return err instanceof WaitTimeoutError
    ? { rule: "wait-timeout", description: message.slice(0, 500) }
    : { rule: "step-failed", description: `An interaction step could not be performed: ${message}`.slice(0, 500) };
}

/**
 * A fixed sleep after interaction steps isn't reliable — found live: even
 * 1500ms was sometimes too short for a route transition to finish, so
 * evidence got captured on the screen being navigated AWAY from (doc/016).
 * Polls until the UI has actually stopped changing, instead of guessing a
 * bigger constant.
 *
 * Requires `requiredStableReads` consecutive identical reads, not just two
 * (doc/024) — two was too eager: if the isolate/engine is genuinely busy or
 * blocked for longer than one poll interval (during cold-start init, or
 * right after hot_restart), get_interactive_elements can return the exact
 * same frozen, stale frame on two back-to-back polls, falsely looking
 * "stable" long before the real final frame ever renders. Requiring one
 * more consecutive match raises confidence without changing the bounded
 * worst-case wait.
 */
export async function readStableUi(
  marionette: Client,
  maxWaitMs = 5000,
  pollIntervalMs = 300,
  requiredStableReads = 3,
): Promise<{ text: string; stable: boolean }> {
  let previous: string | null = null;
  let matchStreak = 0;
  let lastError: unknown;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const current = toolText(await callChecked(marionette, "get_interactive_elements"));
      if (current === previous) {
        matchStreak++;
        if (matchStreak >= requiredStableReads - 1) return { text: current, stable: true };
      } else {
        matchStreak = 0;
      }
      previous = current;
    } catch (err) {
      lastError = err; // the app may still be restarting
      matchStreak = 0;
    }
    await sleep(pollIntervalMs);
  }
  if (previous === null && lastError) throw lastError;
  return { text: previous ?? "", stable: false };
}

export async function waitForStableUi(marionette: Client, maxWaitMs = 5000, pollIntervalMs = 300, requiredStableReads = 3) {
  return (await readStableUi(marionette, maxWaitMs, pollIntervalMs, requiredStableReads)).text;
}

/** Runs steps and turns a failure into a signal, so the run can't pass for clean. */
async function runStepsAsSignal(marionette: Client, steps: InvestigationStep[]): Promise<AnomalySignal | null> {
  try {
    await runInteractionSteps(marionette, steps);
    return null;
  } catch (err) {
    return signalFor(err);
  }
}

/** Restarts from main() and re-arms per-isolate profiling. */
export async function restartApp(app: AppTarget): Promise<void> {
  // hotRestartTwice, not a single hot_restart — works around a real
  // marionette_mcp race that stuck evidence on a dying old isolate (024).
  await hotRestartTwice(app.marionette);
  await sleep(1500);
  await enableHttpProfiling(app.dartMcp, app.appUri);
}

/** Discards evidence already collected and returns the new native-log marker. */
export async function resetEvidence(app: AppTarget): Promise<string> {
  await getRuntimeErrors(app.dartMcp, app.appUri); // reading clears
  await clearNetworkActivity(app.dartMcp, app.appUri);
  return app.log.mark();
}

export async function collectEvidence(app: AppTarget, logMarker: string, expectedElementKey: string | undefined) {
  const { text: interactiveElements, stable: uiSettled } = await readStableUi(app.marionette);
  const runtimeErrors = await getRuntimeErrors(app.dartMcp, app.appUri);
  const nativeLog = await app.log.since(logMarker);
  const networkActivity = await getNetworkActivity(app.dartMcp, app.appUri);

  const signals = [
    detectRuntimeException(runtimeErrors),
    detectNativeLogException(nativeLog),
    expectedElementKey ? detectMissingExpectedElement(interactiveElements, expectedElementKey) : null,
  ].filter((s): s is AnomalySignal => s !== null);

  return { signals, interactiveElements, runtimeErrors, nativeLog, networkActivity, uiSettled };
}

/**
 * Phase 4's re-verify. Judges only what happens AFTER the reload: earlier errors
 * and traffic are discarded first, and a failed reload throws rather than
 * reporting on old code.
 */
export async function verifyAfterReload(
  app: AppTarget,
  expectedElementKey: string | undefined,
  reloadMode: "hot_reload" | "hot_restart",
  steps: InvestigationStep[] | undefined,
) {
  const logMarker = await resetEvidence(app);
  let stepFailure: AnomalySignal | null = null;
  if (reloadMode === "hot_restart") {
    await restartApp(app);
    if (steps) stepFailure = await runStepsAsSignal(app.marionette, steps);
  } else {
    await callChecked(app.marionette, "hot_reload");
    await sleep(500);
  }

  const evidence = await collectEvidence(app, logMarker, expectedElementKey);
  const signals = stepFailure ? [stepFailure, ...evidence.signals] : evidence.signals;
  return { ...evidence, fixed: signals.length === 0, signals };
}

async function runOnce(app: AppTarget, steps: InvestigationStep[], expectedElementKey: string | undefined): Promise<RunResult> {
  // Reset BEFORE the restart, so errors thrown during startup belong to this run.
  const logMarker = await resetEvidence(app);
  await restartApp(app);
  const stepFailure = await runStepsAsSignal(app.marionette, steps);

  const { signals, interactiveElements, nativeLog, networkActivity, uiSettled } = await collectEvidence(app, logMarker, expectedElementKey);
  if (stepFailure) {
    signals.unshift(stepFailure);
  } else {
    // Tier-2: every run diffs against the banked baseline, if there is one.
    const baseline = await loadBaseline(app, steps, expectedElementKey);
    const driftSignal = baseline === null ? null : detectBaselineDrift(interactiveElements, baseline);
    if (driftSignal) signals.push(driftSignal);
  }

  return { anomalyDetected: signals.length > 0, signals, interactiveElements, networkActivity, nativeLog, uiSettled };
}

/**
 * Confirmed means the SAME rule fired in every run; three different anomalies
 * are not one reproduced bug. A run whose steps failed proves nothing.
 */
export function judge(runs: Array<Pick<RunResult, "signals">>): { reproductionCount: number; verdict: Verdict } {
  // A flow's rules are tagged with their app ("step-failed@driver").
  const base = (rule: string) => rule.split("@")[0];
  const stepFailed = (rule: string) => base(rule) === "step-failed";
  const counts = new Map<string, number>();
  for (const run of runs) {
    for (const rule of new Set(run.signals.map((s) => s.rule))) {
      // Drift alone only says the screen changed: that is not a bug until someone says so.
      if (!stepFailed(rule) && base(rule) !== "baseline-drift") counts.set(rule, (counts.get(rule) ?? 0) + 1);
    }
  }
  const reproductionCount = Math.max(0, ...counts.values());
  if (runs.some((r) => r.signals.some((s) => stepFailed(s.rule)))) {
    return { reproductionCount, verdict: "inconclusive" };
  }
  return { reproductionCount, verdict: reproductionCount === runs.length ? "confirmed" : "not-reproduced" };
}

/**
 * Runs `steps` against an ALREADY-connected app REPRODUCTION_RUNS times,
 * hot-restarting before every attempt so all runs start from the same state —
 * never launches or closes anything. Shared by investigate() and session.ts's
 * reproduce().
 */
export async function reproduce(
  app: AppTarget,
  steps: InvestigationStep[],
  expectedElementKey: string | undefined,
): Promise<ReproductionResult> {
  const hadBaseline = (await loadBaseline(app, steps, expectedElementKey)) !== null;
  const runs: RunResult[] = [];
  for (let i = 0; i < REPRODUCTION_RUNS; i++) {
    runs.push(await runOnce(app, steps, expectedElementKey));
  }
  // The first known-good state is banked only when EVERY run was clean and they all
  // agree: one run can catch a half-loaded screen.
  const [first] = runs;
  const bankable =
    !hadBaseline && runs.every((r) => r.signals.length === 0 && r.uiSettled !== false && r.interactiveElements === first.interactiveElements);
  if (bankable) await saveBaseline(app, steps, expectedElementKey, first.interactiveElements).catch(() => {});
  return { ...judge(runs), reproductionRuns: REPRODUCTION_RUNS, runs };
}
