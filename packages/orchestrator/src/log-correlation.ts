export interface TimelineEntry {
  epochMs: number;
  source: "native-log" | "network";
  description: string;
  /** Which session, when several apps are on one timeline. */
  session?: string;
}

/**
 * "-v epoch" native-log lines start with a raw epoch-seconds timestamp
 * (e.g. "1787426661.324  1234  1234 E flutter: message"). Using this instead
 * of parsing the default no-year local-clock format is what makes merging
 * against networkActivity's own epoch timestamps safe — both are the same
 * absolute clock, no guessing about device vs. host timezone.
 */
function parseNativeLogEntries(nativeLog: string): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  for (const line of nativeLog.split("\n")) {
    if (line.trim() === "" || line.startsWith("---------")) continue;
    const epoch = line.match(/^\s*(\d+\.\d+)\s+(.*)$/);
    if (epoch) {
      entries.push({ epochMs: parseFloat(epoch[1]) * 1000, source: "native-log", description: epoch[2].trim() });
      continue;
    }
    // iOS `log show --style compact`: "2026-12-01 22:13:18.840 Df Runner[…] message", host local time.
    const compact = line.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+(.*)$/);
    const at = compact && new Date(`${compact[1]}T${compact[2]}`).getTime();
    if (compact && at && !Number.isNaN(at)) entries.push({ epochMs: at, source: "native-log", description: compact[3].trim() });
  }
  return entries;
}

interface HttpProfileEvent {
  timestamp: number;
  event: string;
}
interface HttpProfileRequest {
  method: string;
  uri: string;
  events?: HttpProfileEvent[];
  response?: { statusCode?: number };
}

/** networkActivity's own timestamps are epoch MICROSECONDS. */
function parseNetworkEntries(networkActivity: string): TimelineEntry[] {
  if (!networkActivity.trim()) return [];
  let parsed: { requests?: HttpProfileRequest[] };
  try {
    parsed = JSON.parse(networkActivity);
  } catch {
    return [];
  }

  // One line per request, at the moment it started (a request has four or more events).
  const entries: TimelineEntry[] = [];
  for (const request of parsed.requests ?? []) {
    const started = Math.min(...(request.events ?? []).map((e) => e.timestamp));
    if (!Number.isFinite(started)) continue;
    const status = request.response?.statusCode;
    entries.push({
      epochMs: started / 1000,
      source: "network",
      description: `${request.method} ${request.uri}${status ? ` (status ${status})` : " (no response)"}`,
    });
  }
  return entries;
}

/** Entries from one app, moved onto the Mac's clock (`offsetMs` = device clock minus Mac clock). */
export function timelineEntries(nativeLog: string, networkActivity: string, session?: string, offsetMs = 0): TimelineEntry[] {
  return [...parseNativeLogEntries(nativeLog), ...parseNetworkEntries(networkActivity)].map((e) => ({
    ...e,
    epochMs: e.epochMs - offsetMs,
    ...(session && { session }),
  }));
}

/** Chronological, as elapsed ms from the first event (so no timezone is ever shown). */
export function formatTimeline(entries: TimelineEntry[], max = 200): string[] {
  if (entries.length === 0) return [];
  const sorted = [...entries].sort((a, b) => a.epochMs - b.epochMs);
  const t0 = sorted[0].epochMs;
  const lines = sorted.map((e) => `+${Math.round(e.epochMs - t0)}ms [${e.session ? `${e.session}/` : ""}${e.source}] ${e.description}`);
  // Polling can bury what matters: keep the newest.
  return lines.length > max ? [`(${lines.length - max} earlier entries omitted)`, ...lines.slice(-max)] : lines;
}

/**
 * Merges native-log and network evidence for one run into a single
 * chronologically-ordered timeline. This is Phase 3's "log correlation".
 */
export function buildTimeline(nativeLog: string, networkActivity: string): string[] {
  return formatTimeline(timelineEntries(nativeLog, networkActivity));
}
