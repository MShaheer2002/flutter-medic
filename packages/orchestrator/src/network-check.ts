import { redactBody, redactValue } from "./redact.js";

export interface EndpointCheckResult {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * Independent HTTP request, outside the app's own network stack entirely —
 * for cross-checking whether an endpoint genuinely behaves the way the
 * app's observed network evidence suggests, or whether something app-side
 * (auth headers, cookies, request formatting) is the actual cause. Uses
 * Node's built-in fetch. On-demand only: the calling agent decides when
 * independent verification is worth a real network request. The response is
 * redacted like every other evidence unless `raw` is asked for.
 */
export async function checkEndpoint(
  url: string,
  method = "GET",
  headers?: Record<string, string>,
  body?: string,
  raw = false,
  timeoutMs = 30_000,
): Promise<EndpointCheckResult> {
  if (!/^https?:$/.test(new URL(url).protocol)) throw new Error("Only http and https URLs can be checked.");
  const response = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) }).catch((err) => {
    if (err?.name === "TimeoutError") throw new Error(`No response from ${url} within ${timeoutMs / 1000}s.`);
    throw err;
  });
  const text = await response.text();
  const responseHeaders = Object.fromEntries(response.headers.entries());
  return {
    status: response.status,
    statusText: response.statusText,
    headers: raw ? responseHeaders : (redactValue(responseHeaders) as Record<string, string>),
    // Redacted BEFORE truncating, so a cut can't leave half a secret behind.
    body: (raw ? text : redactBody(text)).slice(0, 10000),
  };
}
