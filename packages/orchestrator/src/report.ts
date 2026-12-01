import type { AnomalySignal } from "./anomaly-detection.js";
import { buildTimeline } from "./log-correlation.js";
import type { FlowResult } from "./flow.js";
import type { ReproductionResult, RunResult } from "./reproduction.js";

const RULE_LABELS: Record<string, string> = {
  "expected-element-missing": "Expected element missing",
  "runtime-exception": "Runtime exception",
  "native-log-exception": "Native log exception (logcat)",
  "baseline-drift": "Baseline drift",
  "step-failed": "Step could not be performed",
  "wait-timeout": "Waited for something that never appeared",
};

function dedupeSignals(runs: RunResult[]): { signal: AnomalySignal; count: number }[] {
  const byKey = new Map<string, { signal: AnomalySignal; count: number }>();
  for (const run of runs) {
    for (const signal of run.signals) {
      const key = `${signal.rule}:${signal.description}`;
      const existing = byKey.get(key);
      if (existing) existing.count++;
      else byKey.set(key, { signal, count: 1 });
    }
  }
  return [...byKey.values()];
}

/**
 * Turns a reproduction run's raw evidence (RunResult[]) into a human-readable
 * markdown summary — the raw JSON already carries everything a calling agent
 * needs to reason over, but a person reading the result shouldn't have to
 * re-derive "so what actually happened" from a pile of per-run objects.
 */
export function generateReport(result: ReproductionResult, goal?: string): string {
  const lines: string[] = [];
  lines.push(`# ${goal ?? "Investigation report"}`);
  lines.push("");
  const { reproductionCount: count, reproductionRuns: total } = result;
  lines.push(
    {
      confirmed: `**Confirmed** — the same anomaly reproduced in ${count}/${total} runs.`,
      "not-reproduced": `**Not reproduced** — no single anomaly appeared in all runs (most frequent: ${count}/${total}).`,
      inconclusive: "**Inconclusive** — an interaction step failed in at least one run, so nothing is proven either way.",
    }[result.verdict],
  );
  lines.push("");

  const driftOnly = result.verdict === "not-reproduced" && result.runs.some((r) => r.signals.some((s) => s.rule === "baseline-drift"));
  if (driftOnly) {
    lines.push("The screen differs from its baseline. That is not counted as a bug on its own: if the change is intended, call reset_baseline.", "");
  }
  const signals = dedupeSignals(result.runs);
  if (signals.length === 0) {
    lines.push("No anomalies detected in any run.");
    return lines.join("\n");
  }

  lines.push("## Findings");
  lines.push("");
  for (const { signal, count } of signals) {
    const label = RULE_LABELS[signal.rule] ?? signal.rule;
    lines.push(`- **${label}** (${count}/${result.reproductionRuns} runs): ${signal.description}`);
  }

  // One representative timeline (the first anomalous run, so it lines up
  // with the findings above) — not one per run, which would just repeat the
  // same cross-referenced evidence reproductionRuns times.
  const representativeRun = result.runs.find((r) => r.anomalyDetected) ?? result.runs[0];
  const timeline = buildTimeline(representativeRun.nativeLog, representativeRun.networkActivity);
  if (timeline.length > 0) {
    lines.push("");
    lines.push("## Timeline (native log + network, cross-referenced)");
    lines.push("");
    for (const entry of timeline) lines.push(`- ${entry}`);
  }

  return lines.join("\n");
}

/** The same summary for a flow across apps: findings name the app, and the timeline interleaves them. */
export function generateFlowReport(result: FlowResult, goal?: string): string {
  const lines = [`# ${goal ?? "Flow report"}`, ""];
  const { reproductionCount: count, reproductionRuns: total } = result;
  lines.push(
    {
      confirmed: `**Confirmed** — the same finding, in the same app, in ${count}/${total} runs.`,
      "not-reproduced": `**Not reproduced** — no single finding appeared in all runs (most frequent: ${count}/${total}).`,
      inconclusive: "**Inconclusive** — a step failed in at least one run, so nothing is proven either way.",
    }[result.verdict],
    "",
  );

  const found = new Map<string, { description: string; runs: number }>();
  for (const run of result.runs) {
    for (const { rule, description } of run.signals) {
      const key = `${rule}:${description}`;
      found.set(key, { description: `${RULE_LABELS[rule.split("@")[0]] ?? rule}: ${description}`, runs: (found.get(key)?.runs ?? 0) + 1 });
    }
  }
  if (found.size === 0) return [...lines, "No anomalies detected in any run."].join("\n");
  lines.push("## Findings", "");
  for (const { description, runs } of found.values()) lines.push(`- (${runs}/${total} runs) ${description}`);
  if (result.timeline.length > 0) lines.push("", "## Timeline (all apps, on one clock)", "", ...result.timeline.map((t) => `- ${t}`));
  return lines.join("\n");
}
