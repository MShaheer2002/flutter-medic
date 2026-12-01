import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DUMP = { maxBuffer: 64 * 1024 * 1024 };

interface UiNode {
  text: string;
  contentDesc: string;
  bounds: string;
  clickable: boolean;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (whole, e: string) => {
    if (!e.startsWith("#")) return ENTITIES[e] ?? whole;
    return String.fromCodePoint(Number(e[1] === "x" ? `0${e.slice(1)}` : e.slice(1)));
  });
}

function parseAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of tag.matchAll(/(\w[\w-]*)="([^"]*)"/g)) {
    attrs[m[1]] = decodeEntities(m[2]);
  }
  return attrs;
}

/** uiautomator's dump is a flat list of self-describing `<node ... />` tags — no nesting-aware parsing needed. */
export function parseUiNodes(xml: string): UiNode[] {
  return [...xml.matchAll(/<node\b[^>]*>/g)].map((m) => {
    const a = parseAttrs(m[0]);
    return {
      text: a.text ?? "",
      contentDesc: a["content-desc"] ?? "",
      bounds: a.bounds ?? "",
      clickable: a.clickable === "true",
    };
  });
}

interface Rect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export function parseBounds(bounds: string): Rect | null {
  const m = bounds.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
  if (!m) return null;
  const [x1, y1, x2, y2] = m.slice(1).map(Number);
  return { x1, y1, x2, y2 };
}

export function centerOf(bounds: string): { x: number; y: number } | null {
  const r = parseBounds(bounds);
  return r && { x: Math.round((r.x1 + r.x2) / 2), y: Math.round((r.y1 + r.y2) / 2) };
}

function contains(outer: Rect, inner: Rect): boolean {
  return outer.x1 <= inner.x1 && outer.y1 <= inner.y1 && outer.x2 >= inner.x2 && outer.y2 >= inner.y2;
}

function area(r: Rect): number {
  return (r.x2 - r.x1) * (r.y2 - r.y1);
}

const normalizeLabel = (s: string) => s.toLowerCase().replace(/[\u2018\u2019]/g, "'").trim();

// "Allow" must not match "Don't allow" just because that is the only button containing it.
const NEGATION = /\b(don't|dont|do not|never|not|deny|no)\b/;

/**
 * An exact label always wins. A substring is only accepted when it points at one
 * target: "Allow" must never land on "Don't allow".
 */
function pickByLabel<T>(
  items: T[],
  labels: (item: T) => string[],
  target: (item: T) => T | undefined,
  position: (item: T) => string,
  label: string,
): T | undefined {
  const needle = normalizeLabel(label);
  const matching = (test: (s: string) => boolean) => items.filter((i) => labels(i).some((l) => test(normalizeLabel(l))));
  const targetsOf = (found: T[]) => {
    const unique = new Map<string, T>();
    for (const item of found) {
      const t = target(item);
      if (t && !unique.has(position(t))) unique.set(position(t), t);
    }
    return [...unique.values()];
  };

  const exact = matching((s) => s === needle);
  if (exact.length > 0) {
    // An item that is itself the target beats one that needs an ancestor.
    return targetsOf([...exact].sort((a, b) => Number(target(b) === b) - Number(target(a) === a)))[0];
  }
  const asksForNegative = NEGATION.test(needle);
  const partial = matching((s) => s.includes(needle) && (asksForNegative || !NEGATION.test(s)));
  const targets = targetsOf(partial);
  if (targets.length > 1) {
    const names = partial.map((i) => `"${labels(i).find(Boolean)}"`).join(", ");
    throw new Error(`"${label}" matches several elements: ${names}. Pass the exact label.`);
  }
  return targets[0];
}

/**
 * Matches visible text or accessibility label. A matching node that isn't
 * clickable resolves to its smallest clickable ancestor by bounds containment —
 * Android's list-row pattern, found live against a real account picker.
 */
export function findTappableNode(nodes: UiNode[], label: string): UiNode | undefined {
  const clickableFor = (node: UiNode): UiNode | undefined => {
    if (node.clickable) return node;
    const inner = parseBounds(node.bounds);
    if (!inner) return undefined;
    let best: UiNode | undefined;
    let bestArea = Infinity;
    for (const n of nodes) {
      const b = n.clickable ? parseBounds(n.bounds) : null;
      if (!b || !contains(b, inner) || area(b) >= bestArea) continue;
      bestArea = area(b);
      best = n;
    }
    return best;
  };
  return pickByLabel(nodes, (n) => [n.text, n.contentDesc], clickableFor, (n) => n.bounds, label);
}

/** What could have been tapped, for an error that helps. */
export function tappableLabels(nodes: UiNode[]): string[] {
  return [...new Set(nodes.filter((n) => n.clickable).map((n) => n.text || n.contentDesc).filter(Boolean))];
}

/**
 * Taps a native (non-Flutter) UI element by visible text or accessibility
 * label. `uiautomator dump` and `input tap` both operate at the Android
 * window-manager level, not scoped to any one app — they see system dialogs
 * (permission prompts, Chrome Custom Tab sign-in sheets) the same as normal
 * app content, no target-app changes required. Doesn't touch the Dart VM at
 * all, so it can't conflict with a live Marionette session the way Patrol did.
 *
 */
export async function tapNativeAndroid(
  deviceId: string,
  label: string,
): Promise<{ x: number; y: number; matchedLabel: string }> {
  await execFileAsync("adb", ["-s", deviceId, "shell", "uiautomator", "dump", "/sdcard/window_dump.xml"]);
  const { stdout: xml } = await execFileAsync("adb", ["-s", deviceId, "shell", "cat", "/sdcard/window_dump.xml"], DUMP);

  const node = findTappableNode(parseUiNodes(xml), label);
  if (!node) {
    const labels = tappableLabels(parseUiNodes(xml));
    throw new Error(
      `No tappable native element matching "${label}" found on screen.` +
        (labels.length > 0 ? ` Tappable labels: ${labels.join(", ")}.` : ""),
    );
  }
  const center = centerOf(node.bounds);
  if (!center) {
    throw new Error(`Matched "${label}" but couldn't parse its bounds ("${node.bounds}").`);
  }

  await execFileAsync("adb", ["-s", deviceId, "shell", "input", "tap", String(center.x), String(center.y)]);
  return { x: center.x, y: center.y, matchedLabel: label };
}

// --- iOS (idb) ---
//
// idb (Meta's iOS Development Bridge) exposes the same kind of accessibility
// dump as uiautomator, via `idb ui describe-all`/`idb ui tap`. Verified live
// against a real booted Simulator: works for native system dialogs (alerts,
// permission prompts) and the ASWebAuthenticationSession consent sheet —
// but NOT for content rendered inside a WKWebView (e.g. the actual Google
// account picker that sheet opens into), which returns zero accessibility
// nodes even after retrying. That's a real platform difference from
// Android's equivalent (a native Activity there), not a gap in this code.
//
// Requires `idb` on PATH (deliberately not hardcoded to any one install
// method — pip, pipx, or brew's facebook/fb/idb-cli all put it on PATH) and
// idb_companion for the target simulator: started on demand, one port each.

const IDB_BIN = "idb";

interface IosUiNode {
  label: string;
  frame: { x: number; y: number; width: number; height: number } | null;
  enabled: boolean;
}

/** idb's describe-all is a flat JSON array — accessibility labels sit directly on the interactive element itself (no Android-style ancestor-walk needed, confirmed against real dialogs). */
export function parseIosUiNodes(json: string): IosUiNode[] {
  const raw: unknown[] = JSON.parse(json);
  return raw.map((n) => {
    const o = n as Record<string, unknown>;
    const label = (o.AXLabel as string) || (o.title as string) || "";
    const frame = o.frame as IosUiNode["frame"];
    return { label: typeof label === "string" ? label : "", frame, enabled: o.enabled !== false };
  });
}

export function centerOfFrame(frame: NonNullable<IosUiNode["frame"]>): { x: number; y: number } {
  return { x: Math.round(frame.x + frame.width / 2), y: Math.round(frame.y + frame.height / 2) };
}

export function findIosNode(nodes: IosUiNode[], label: string): IosUiNode | undefined {
  return pickByLabel(
    nodes.filter((n) => n.enabled),
    (n) => [n.label],
    (n) => n,
    (n) => JSON.stringify(n.frame),
    label,
  );
}

const IDB_MISSING =
  "tap_native on iOS needs idb, which is not installed: `brew install facebook/fb/idb-companion` and `pipx install fb-idb`.";

/** Companions we started, by simulator, so we can stop them again. */
const companions = new Map<string, ChildProcess>();

export function stopIdbCompanion(udid?: string): void {
  for (const [id, companion] of companions) {
    if (udid && id !== udid) continue;
    companion.kill();
    companions.delete(id);
  }
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().on("error", reject);
    server.listen(0, () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

/** Connects idb to this simulator's companion, starting one on its own port if needed. */
async function ensureIdbConnected(udid: string): Promise<void> {
  const { stdout } = await execFileAsync(IDB_BIN, ["list-targets"]).catch((err: NodeJS.ErrnoException) => {
    throw err.code === "ENOENT" ? new Error(IDB_MISSING) : err;
  });
  const line = stdout.split("\n").find((l) => l.includes(udid));
  if (line && !line.includes("No Companion Connected")) return;

  stopIdbCompanion(udid);
  const port = await freePort();
  const companion = spawn("idb_companion", ["--udid", udid, "--grpc-port", String(port)], { stdio: "ignore" });
  companion.unref();
  companion.on("error", () => {}); // missing binary: reported below
  companions.set(udid, companion);

  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await execFileAsync(IDB_BIN, ["connect", "localhost", String(port)]);
      return;
    } catch (err) {
      if (companion.pid === undefined) throw new Error(IDB_MISSING);
      if (Date.now() >= deadline) throw err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

export async function tapNativeIos(
  udid: string,
  label: string,
): Promise<{ x: number; y: number; matchedLabel: string }> {
  await ensureIdbConnected(udid);

  const { stdout: json } = await execFileAsync(IDB_BIN, ["ui", "describe-all", "--udid", udid], DUMP);
  const node = findIosNode(parseIosUiNodes(json), label);
  if (!node || !node.frame) {
    throw new Error(
      `No tappable native element matching "${label}" found on screen. If this is inside a web-rendered ` +
        `sign-in flow (e.g. Google/Facebook OAuth), that's a known idb limitation, not a bug — it can't see ` +
        `into a WKWebView's content.`,
    );
  }
  const center = centerOfFrame(node.frame);

  await execFileAsync(IDB_BIN, ["ui", "tap", String(center.x), String(center.y), "--udid", udid]);
  return { x: center.x, y: center.y, matchedLabel: label };
}
