// One scenario across several apps at once: the rider books, the driver sees it.
import { detectMissingExpectedElement, type AnomalySignal } from "./anomaly-detection.js";
import { formatTimeline, timelineEntries } from "./log-correlation.js";
import {
  collectEvidence,
  judge,
  resetEvidence,
  restartApp,
  runStep,
  signalFor,
  type AppTarget,
  type InvestigationStep,
  type Verdict,
} from "./reproduction.js";

export interface FlowStep extends InvestigationStep {
  sessionId: string;
}

export interface Expectation {
  sessionId: string;
  /** This ValueKey must be on screen at the end. */
  key: string;
}

export interface SessionEvidence {
  interactiveElements: string;
  runtimeErrors: string;
  nativeLog: string;
  networkActivity: string;
}

export interface FlowRun {
  anomalyDetected: boolean;
  signals: AnomalySignal[];
  sessions: Record<string, SessionEvidence>;
}

export interface FlowResult {
  reproductionCount: number;
  reproductionRuns: number;
  verdict: Verdict;
  runs: FlowRun[];
  /** The first anomalous run (else the first), apps interleaved on the Mac's clock. */
  timeline: string[];
}

export const FLOW_RUNS = 3;

export function flowSessionIds(steps: FlowStep[], expected: Expectation[] = []): string[] {
  const missing = steps.findIndex((s) => !s.sessionId);
  if (missing >= 0) throw new Error(`Step ${missing + 1} has no sessionId: in a flow every step says which app it is for.`);
  return [...new Set([...steps.map((s) => s.sessionId), ...expected.map((e) => e.sessionId)])];
}

/** The rule carries the session, so "rider crashed" and "driver crashed" are never the same finding. */
const tagged = (signal: AnomalySignal, sessionId: string): AnomalySignal => ({
  rule: `${signal.rule}@${sessionId}`,
  description: `[${sessionId}] ${signal.description}`,
});

async function runOnce(
  apps: Record<string, AppTarget>,
  steps: FlowStep[],
  expected: Expectation[],
): Promise<FlowRun> {
  const ids = Object.keys(apps);
  // Reset BEFORE the restart, so errors thrown during startup belong to this run.
  const markers = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await resetEvidence(apps[id])])));
  await Promise.all(ids.map((id) => restartApp(apps[id])));

  const signals: AnomalySignal[] = [];
  for (const { sessionId, ...step } of steps) {
    try {
      await runStep(apps[sessionId].marionette, step);
    } catch (err) {
      signals.push(tagged(signalFor(err), sessionId));
      break; // later steps depend on this one
    }
  }

  const sessions: Record<string, SessionEvidence> = {};
  await Promise.all(
    ids.map(async (id) => {
      const evidence = await collectEvidence(apps[id], markers[id], undefined);
      for (const { key } of expected.filter((e) => e.sessionId === id)) {
        const missing = detectMissingExpectedElement(evidence.interactiveElements, key);
        if (missing) evidence.signals.push(missing);
      }
      signals.push(...evidence.signals.map((s) => tagged(s, id)));
      const { signals: _own, ...raw } = evidence;
      sessions[id] = raw;
    }),
  );
  return { anomalyDetected: signals.length > 0, signals, sessions };
}

/**
 * Runs the scenario 3 times, restarting every app before each run so they all
 * start equal. Confirmed means the same finding, in the same app, in every run.
 * Backend state (an open ride, say) is NOT reset: the flow must leave it clean.
 */
export async function reproduceFlow(
  apps: Record<string, AppTarget>,
  steps: FlowStep[],
  expected: Expectation[] = [],
  offsets: Record<string, number> = {},
): Promise<FlowResult> {
  const runs: FlowRun[] = [];
  for (let i = 0; i < FLOW_RUNS; i++) runs.push(await runOnce(apps, steps, expected));

  const representative = runs.find((r) => r.anomalyDetected) ?? runs[0];
  const timeline = formatTimeline(
    Object.entries(representative.sessions).flatMap(([id, e]) => timelineEntries(e.nativeLog, e.networkActivity, id, offsets[id] ?? 0)),
  );
  return { ...judge(runs), reproductionRuns: FLOW_RUNS, runs, timeline };
}
