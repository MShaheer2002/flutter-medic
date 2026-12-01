// Keeps secrets and personal data out of evidence handed to the model.
// Limit: on-screen text (widget tree) and screenshots are NOT redacted.

const HIDDEN = "[redacted]";

const CONTAINS =
  /authorization|cookie|token|secret|password|passwd|apikey|otp|signature|phone|mobile|email|latitude|longitude|address|polyline|cvv|cardnumber/;
const EQUALS = new Set(["lat", "lng", "lon", "pin", "auth", "sig", "location", "coordinates", "pickup", "dropoff"]);

const normalize = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

/** `code` is only secret when it looks like an OTP, so error codes survive. */
function isSensitive(name: string, value: unknown): boolean {
  const n = normalize(name);
  if (n === "code") return /^["']?\d{4,8}["']?$/.test(String(value));
  return CONTAINS.test(n) || EQUALS.has(n);
}

const PAIR = /([A-Za-z_][\w-]*)["']?[ \t]*[:=][ \t]*/g;
const VALUE = /"(?:\\.|[^"\\\n])*"?|'[^'\n]*'?|\[[^\]\n]*\]?|[^\s&#,;}\]\[{"']+/y;
// A cookie or authorization header carries several secrets: take the whole line.
const REST_OF_LINE = /"(?:\\.|[^"\\\n])*"?|[^\n]+/y;

/** Redacts the value after `name:` / `name=` wherever the name is sensitive. */
function redactPairs(text: string): string {
  let out = "";
  let done = 0;
  for (const match of text.matchAll(PAIR)) {
    const start = match.index + match[0].length;
    if (start < done) continue;
    const pattern = /cookie|authorization/.test(normalize(match[1])) ? REST_OF_LINE : VALUE;
    pattern.lastIndex = start;
    const value = pattern.exec(text)?.[0];
    if (!value || !isSensitive(match[1], value)) continue;
    const quote = value.startsWith('"') ? '"' : "";
    out += text.slice(done, start) + quote + HIDDEN + quote;
    done = start + value.length;
  }
  return out + text.slice(done);
}

/** For free text: logs, error dumps, URLs, non-JSON or truncated bodies. */
export function redactText(text: string): string {
  try {
    return redactPairs(
      text
        .replace(/\bBearer\s+[^\s"',\]}]+/gi, `Bearer ${HIDDEN}`)
        .replace(/\beyJ[\w-]{5,}(?:\.[\w-]*)*/g, HIDDEN)
        .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}/g, HIDDEN)
        .replace(/\+\d(?:[ ().-]?\d){7,14}/g, HIDDEN),
    );
  } catch {
    return HIDDEN; // never fall back to the raw value
  }
}

/** For parsed JSON: sensitive field names lose their whole value, at any depth. */
export function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, isSensitive(k, v) ? HIDDEN : redactValue(v)]),
  );
}

/** A request/response body: redacted as JSON when it is JSON, as text otherwise. */
export function redactBody(body: string): string {
  try {
    return JSON.stringify(redactValue(JSON.parse(body)));
  } catch {
    return redactText(body);
  }
}
