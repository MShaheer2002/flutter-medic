import { execFile } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { WHATS_NEW } from "./instructions.js";
import { VERSION } from "./version.js";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// The command every agent gets registered with — the published, no-clone
// path (§14). init itself is meant to be run via `npx flutter-medic init`,
// so the registration it writes should be equally portable, not a path
// into whatever local checkout init happened to run from.
const REGISTER_COMMAND = "npx";
const REGISTER_ARGS = ["-y", "flutter-medic"];

/** Works for both files and directories — readFile alone throws EISDIR on a directory that DOES exist. */
async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** ENOENT means the binary itself doesn't exist; any other failure (e.g. a non-zero exit) still means it's installed. */
async function commandExists(command: string, args: string[]): Promise<boolean> {
  try {
    await execFileAsync(command, args);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

export async function findFlutterProjectRoot(startDir: string): Promise<string> {
  let dir = startDir;
  while (true) {
    try {
      const content = await readFile(join(dir, "pubspec.yaml"), "utf-8");
      // A Flutter app depends on the SDK package; a top-level `flutter:` section alone proves nothing.
      if (/^[ \t]+flutter:[ \t]*\r?\n[ \t]+sdk:[ \t]*flutter\b/m.test(content)) return dir;
    } catch {
      // no pubspec.yaml here — keep looking upward
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(
        "No Flutter project found (no pubspec.yaml with a flutter: section, here or in any parent directory). Run `flutter-medic init` from inside your Flutter project.",
      );
    }
    dir = parent;
  }
}

interface RegisterResult {
  ok: boolean;
  detail: string;
}

async function runCli(command: string, args: string[]): Promise<RegisterResult> {
  try {
    const { stdout } = await execFileAsync(command, args);
    return { ok: true, detail: stdout.trim() };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Already-registered is a soft outcome, not a real failure — don't make
    // re-running init on an already-set-up machine look like something broke.
    if (/already exists|already registered|already added/i.test(message)) {
      return { ok: true, detail: "already registered" };
    }
    return { ok: false, detail: message.split("\n")[0] };
  }
}

/**
 * Cursor has no CLI-add command (confirmed gap, doc/research) — the only
 * supported paths are its GUI or hand-editing .cursor/mcp.json. Only
 * auto-merges into a file that's missing or already valid JSON; if it
 * exists but fails to parse, refuses to touch it rather than risk
 * clobbering content we can't understand.
 */
async function registerCursor(): Promise<RegisterResult> {
  const configPath = join(homedir(), ".cursor", "mcp.json");
  let config: { mcpServers?: Record<string, unknown> } = { mcpServers: {} };

  if (await pathExists(configPath)) {
    try {
      config = JSON.parse(await readFile(configPath, "utf-8"));
    } catch {
      return { ok: false, detail: `${configPath} exists but isn't valid JSON — won't risk overwriting it` };
    }
  }

  config.mcpServers = config.mcpServers ?? {};
  config.mcpServers["flutter-medic"] = { command: REGISTER_COMMAND, args: REGISTER_ARGS };
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf-8");
  return { ok: true, detail: configPath };
}

/** `dart pub global activate` is idempotent — re-running init on an already-set-up machine is a safe no-op. */
async function ensureMarionetteMcpInstalled(): Promise<RegisterResult> {
  try {
    // The range the bridge (^0.1.2) is built against: a newer Marionette refuses to connect to it.
    await execFileAsync("dart", ["pub", "global", "activate", "marionette_mcp", "^0.7.0"]);
    return { ok: true, detail: "device bridge installed/up to date" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, detail: message.split("\n")[0] };
  }
}

const BRIDGE_VERSION = "^0.1.2";

/**
 * Depends on flutter_medic_bridge (our own thin wrapper around
 * marionette_flutter, published separately) rather than marionette_flutter
 * directly, so the target app's own pubspec.yaml/main.dart never say
 * "marionette". Under `dependencies`, not `dev_dependencies`: it's imported from
 * main.dart, real app source (`flutter analyze` flags a dev_dependency imported
 * from lib/). Edits only a pubspec shaped the usual way, and says so otherwise.
 */
export async function ensureBridgeInPubspec(root: string): Promise<RegisterResult> {
  const pubspecPath = join(root, "pubspec.yaml");
  const content = await readFile(pubspecPath, "utf-8");

  const existing = content.match(/^([ \t]*flutter_medic_bridge:[ \t]*)(\S+)[ \t]*$/m);
  if (existing) {
    // Older constraints cannot connect to the Marionette that init installs.
    if (/^\^?0\.1\.[01]$/.test(existing[2])) {
      await writeFile(pubspecPath, content.replace(existing[0], `${existing[1]}${BRIDGE_VERSION}`), "utf-8");
      return { ok: true, detail: `updated flutter_medic_bridge ${existing[2]} -> ${BRIDGE_VERSION} in pubspec.yaml` };
    }
    return { ok: true, detail: "already in pubspec.yaml" };
  }
  if (/^[ \t]*flutter_medic_bridge:/m.test(content)) return { ok: true, detail: "already in pubspec.yaml" };

  const header = /^dependencies:[ \t]*(#.*)?$/gm;
  const found = [...content.matchAll(header)];
  if (found.length !== 1 || /^dependencies:[ \t]*[{\[]/m.test(content)) {
    return { ok: false, detail: "pubspec.yaml has no plain `dependencies:` section to add to" };
  }
  await writeFile(pubspecPath, content.replace(header, (line) => `${line}\n  flutter_medic_bridge: ${BRIDGE_VERSION}`), "utf-8");
  return { ok: true, detail: "added flutter-medic's device bridge to pubspec.yaml" };
}

/**
 * Wires in flutter_medic_bridge (never marionette_flutter directly — see
 * ensureBridgeInPubspec). Only auto-patches a narrow, near-universal pattern: a bare
 * `WidgetsFlutterBinding.ensureInitialized();` line, standing alone. Verified
 * against a real, non-trivial app's main.dart (async main(), Firebase/Stripe/
 * dotenv init, MultiProvider) — that line is there verbatim regardless of
 * everything else going on around it. Replacing it with the kDebugMode-guarded
 * version leaves release/profile builds calling the exact same original line,
 * so this can't change production behavior. Anything that doesn't match this
 * exact shape falls back to manual instructions rather than guessing.
 */
export async function patchMainDart(root: string): Promise<RegisterResult> {
  const mainDartPath = join(root, "lib", "main.dart");
  let content: string;
  try {
    content = await readFile(mainDartPath, "utf-8");
  } catch {
    return { ok: false, detail: "lib/main.dart not found" };
  }

  if (content.includes("flutter_medic_bridge") || content.includes("FlutterMedicBridge")) {
    return { ok: true, detail: "already wired" };
  }

  const bindingLine = /^([ \t]*)WidgetsFlutterBinding\.ensureInitialized\(\);[ \t]*$/m;
  const match = content.match(bindingLine);
  if (!match) {
    return {
      ok: false,
      detail: "couldn't find a bare `WidgetsFlutterBinding.ensureInitialized();` line to safely replace",
    };
  }

  const indent = match[1];
  const replacement =
    `${indent}if (kDebugMode) {\n` +
    `${indent}  FlutterMedicBridge.ensureInitialized();\n` +
    `${indent}} else {\n` +
    `${indent}  WidgetsFlutterBinding.ensureInitialized();\n` +
    `${indent}}`;
  let patched = content.replace(bindingLine, replacement);

  const imports = [`import 'package:flutter_medic_bridge/flutter_medic_bridge.dart';`];
  if (!patched.includes("package:flutter/foundation.dart")) {
    imports.push(`import 'package:flutter/foundation.dart';`);
  }
  // Whole directives, up to the ";" — `show`/`hide`/`if` can span lines.
  const importLines = [...patched.matchAll(/^import\s+['"][^'"]+['"][^;]*;(?:[ \t]*\/\/[^\n]*)?/gm)];
  if (importLines.length > 0) {
    const last = importLines[importLines.length - 1];
    const at = last.index! + last[0].length;
    const rest = patched.slice(at);
    patched = patched.slice(0, at) + "\n" + imports.join("\n") + "\n\n" + rest.replace(/^\n+/, "");
  } else {
    patched = imports.join("\n") + "\n\n" + patched;
  }

  await writeFile(mainDartPath, patched, "utf-8");
  return { ok: true, detail: "wired flutter-medic's device bridge into lib/main.dart — review the diff" };
}

interface AgentSpec {
  name: string;
  check: () => Promise<boolean>;
  register: () => Promise<RegisterResult>;
  manualInstructions: string;
}

const AGENTS: AgentSpec[] = [
  {
    name: "Claude Code",
    check: () => commandExists("claude", ["--version"]),
    register: () =>
      runCli("claude", ["mcp", "add", "flutter-medic", "-s", "local", "--", REGISTER_COMMAND, ...REGISTER_ARGS]),
    manualInstructions: `claude mcp add flutter-medic -s local -- ${REGISTER_COMMAND} ${REGISTER_ARGS.join(" ")}`,
  },
  {
    name: "Gemini CLI",
    check: () => commandExists("gemini", ["--version"]),
    register: () => runCli("gemini", ["mcp", "add", "flutter-medic", REGISTER_COMMAND, ...REGISTER_ARGS]),
    manualInstructions: `gemini mcp add flutter-medic ${REGISTER_COMMAND} -- ${REGISTER_ARGS.join(" ")}`,
  },
  {
    name: "Codex CLI",
    check: () => commandExists("codex", ["--version"]),
    register: () => runCli("codex", ["mcp", "add", "flutter-medic", "--", REGISTER_COMMAND, ...REGISTER_ARGS]),
    manualInstructions: `codex mcp add flutter-medic -- ${REGISTER_COMMAND} ${REGISTER_ARGS.join(" ")}`,
  },
  {
    name: "Cursor",
    check: () => pathExists(join(homedir(), ".cursor")),
    register: registerCursor,
    manualInstructions: `Add to ~/.cursor/mcp.json:\n${JSON.stringify(
      { mcpServers: { "flutter-medic": { command: REGISTER_COMMAND, args: REGISTER_ARGS } } },
      null,
      2,
    )}`,
  },
];

/** "a"/"all", or numbers such as "1,3" that all exist. Anything else is not a choice (null). */
export function chooseAgents(detected: AgentSpec[], answer: string): AgentSpec[] | null {
  const text = answer.trim().toLowerCase();
  if (text === "a" || text === "all") return detected;
  const picks = text.split(",").map((s) => detected[parseInt(s.trim(), 10) - 1]);
  return text !== "" && picks.every((p) => p !== undefined) ? [...new Set(picks)] : null;
}

export interface InitFlags {
  /** Names of the agents to register with (--agent=claude), or all of them (--all). */
  agents: string[];
  all: boolean;
}

/**
 * With more than one agent detected, never register them all by surprise: take
 * --agent/--all, else ask (again, until the answer is understood) — and refuse
 * outright when there is nobody to ask.
 */
async function selectAgents(detected: AgentSpec[], flags: InitFlags): Promise<AgentSpec[]> {
  if (flags.all) return detected;
  if (flags.agents.length > 0) {
    const chosen = detected.filter((a) => flags.agents.some((name) => a.name.toLowerCase().includes(name.toLowerCase())));
    if (chosen.length === 0) {
      throw new Error(`None of --agent=${flags.agents.join(",")} matches the agents found: ${detected.map((a) => a.name).join(", ")}.`);
    }
    return chosen;
  }
  if (!process.stdin.isTTY) {
    throw new Error(
      `Several agents found (${detected.map((a) => a.name).join(", ")}) and no one to ask: pass --agent=<name> (repeatable) or --all.`,
    );
  }
  console.log("\nMultiple AI agents found. Register flutter-medic with which one(s)?");
  detected.forEach((agent, i) => console.log(`  [${i + 1}] ${agent.name}`));
  console.log("  [a] All");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const chosen = chooseAgents(detected, await rl.question('Choose (e.g. "1", "1,3", or "a"): '));
      if (chosen) return chosen;
      console.log("Not understood — try again.");
    }
  } finally {
    rl.close();
  }
}

/**
 * `npx flutter-medic init`, run from a Flutter project root. Detects the
 * project and which supported AI agents are installed, asks which to
 * register with if more than one was found, and registers flutter-medic
 * with each chosen one — the single-command setup path, no cloning this
 * repo required. Never touches an agent it can't confirm is actually
 * installed, and never silently overwrites a config file it can't safely
 * parse.
 */
export async function runInit(projectPath: string = process.cwd(), flags: InitFlags = { agents: [], all: false }): Promise<void> {
  const root = await findFlutterProjectRoot(projectPath);
  console.log(`Flutter project found: ${root}`);

  console.log("\nSetting up flutter-medic's device bridge in this app...");
  const bridgeSteps: [string, RegisterResult][] = [
    ["Device bridge tooling", await ensureMarionetteMcpInstalled()],
    ["App dependency", await ensureBridgeInPubspec(root)],
    ["App wiring", await patchMainDart(root)],
  ];
  for (const [label, result] of bridgeSteps) {
    console.log(result.ok ? `  ${label}: ${result.detail}.` : `  ${label}: skipped — ${result.detail}.`);
  }
  if (bridgeSteps.some(([, r]) => !r.ok)) {
    console.log("  Some steps need a manual touch — see the README's Installing section.");
  }

  const detected: AgentSpec[] = [];
  for (const agent of AGENTS) {
    if (await agent.check()) detected.push(agent);
  }

  if (detected.length === 0) {
    throw new Error(
      "No supported AI agent found (checked Claude Code, Gemini CLI, Codex CLI, Cursor). Install one, or register flutter-medic manually.",
    );
  }

  console.log(`Found: ${detected.map((a) => a.name).join(", ")}`);
  const toRegister = detected.length === 1 ? detected : await selectAgents(detected, flags);

  let anyRegistered = false;
  for (const agent of toRegister) {
    const result = await agent.register();
    if (result.ok) {
      console.log(`${agent.name}: registered (${result.detail}).`);
      anyRegistered = true;
    } else {
      console.log(`${agent.name}: could not register automatically — ${result.detail}`);
      console.log(`  Manual: ${agent.manualInstructions}`);
    }
  }

  if (anyRegistered) {
    console.log(`\nWhat's new in flutter-medic ${VERSION}:`);
    for (const line of WHATS_NEW) console.log(`  - ${line}`);
    console.log("\nRestart your AI agent — new MCP tools only appear after a fresh session starts.");
    console.log('Then try: "Use flutter-medic to launch my app and check that <the feature> works."');
  }
}
