import { existsSync, readdirSync } from "node:fs";
import {
  health,
  liveFetcher,
  parser,
  recordingFetcher,
  replayFetcher,
  vulnerability,
  type AgentDeps,
  type AgentName,
  type AgentResult,
  type Fetcher,
} from "@dra/core";

const AGENTS: AgentName[] = ["parser", "vulnerability", "health", "fix", "summary"];
const IMPLEMENTED: AgentName[] = ["parser", "vulnerability", "health"];

export interface AnalyzeArgs {
  name: string;
  version: string | null;
  only: AgentName[] | null;
  record: string | null;
  replay: string | null;
}

/** `lodash@4.17.15` → { lodash, 4.17.15 }; `@colors/colors` → { @colors/colors, null }. */
export function parseSpec(spec: string): { name: string; version: string | null } {
  const at = spec.lastIndexOf("@");
  if (at <= 0) return { name: spec, version: null };
  return { name: spec.slice(0, at), version: spec.slice(at + 1) || null };
}

export function parseAnalyzeArgs(argv: string[]): AnalyzeArgs {
  let spec: string | null = null;
  let only: AgentName[] | null = null;
  let record: string | null = null;
  let replay: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === "--only") {
      only = value()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean) as AgentName[];
      const unknown = only.filter((a) => !AGENTS.includes(a));
      if (unknown.length) throw new Error(`Unknown agent(s): ${unknown.join(", ")}. Valid: ${AGENTS.join(", ")}`);
    } else if (arg === "--record") {
      record = value();
    } else if (arg === "--replay") {
      replay = value();
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option ${arg}`);
    } else if (spec === null) {
      spec = arg;
    } else {
      throw new Error(`Unexpected argument ${arg}`);
    }
  }

  if (spec === null) throw new Error("Usage: analyze <name>[@version] [--only parser] [--record <dir> | --replay <dir>]");
  if (record && replay) throw new Error("--record and --replay cannot be combined");
  return { ...parseSpec(spec), only, record, replay };
}

function makeFetcher(args: AnalyzeArgs): Fetcher {
  if (args.replay) return replayFetcher(args.replay);
  if (args.record) return recordingFetcher(args.record);
  return liveFetcher();
}

/** Runs the requested agents and returns the JSON to print plus the process exit code. */
export async function runAnalyze(argv: string[]): Promise<{ output: unknown; exitCode: number }> {
  const args = parseAnalyzeArgs(argv);
  const only = args.only ?? AGENTS;
  const missing = only.filter((a) => !IMPLEMENTED.includes(a));
  if (missing.length) {
    throw new Error(
      `Not implemented yet: ${missing.join(", ")}. Available now: --only ${IMPLEMENTED.join(",")}`,
    );
  }

  const deps: AgentDeps = { fetcher: makeFetcher(args), now: () => new Date() };
  const results: Partial<Record<AgentName, AgentResult<unknown>>> = {};

  // Parser always runs: every other agent needs its tree.
  const parsed = await parser.analyze({ name: args.name, version: args.version }, deps);
  results.parser = parsed;

  // Vulnerability ∥ Health (PRD §5 data flow).
  const tree = parsed.data;
  const noTree = "Skipped: the parser failed, so there is no resolved package to analyze";
  const [vulns, healthResult] = await Promise.all([
    only.includes("vulnerability")
      ? tree
        ? vulnerability.analyze(tree, deps)
        : skipped("vulnerability", deps, noTree)
      : undefined,
    only.includes("health")
      ? tree
        ? health.analyze(tree.root, deps, { githubToken: githubTokenFor(args) })
        : skipped("health", deps, noTree)
      : undefined,
  ]);
  if (vulns) results.vulnerability = vulns;
  if (healthResult) results.health = healthResult;

  const shown = only.map((a) => [a, results[a]] as const);
  const output = shown.length === 1 ? shown[0]![1] : Object.fromEntries(shown);
  const exitCode = shown.some(([, r]) => r?.status === "failed") ? 1 : 0;
  return { output, exitCode };
}

/**
 * Live/record: GITHUB_TOKEN from the environment (CLAUDE.md rule 5). Replay: GitHub is "available"
 * exactly when the fixture folder holds recorded GitHub responses, so a replay reproduces its
 * recording regardless of the current environment. The placeholder is never sent anywhere.
 */
function githubTokenFor(args: AnalyzeArgs): string | null {
  if (args.replay) {
    const recorded = existsSync(args.replay) && readdirSync(args.replay).some((f) => f.startsWith("api.github.com_"));
    return recorded ? "replay" : null;
  }
  return process.env.GITHUB_TOKEN?.trim() || null;
}

function skipped(agent: AgentName, deps: AgentDeps, warning: string): AgentResult<never> {
  return {
    agent,
    status: "failed",
    startedAt: deps.now().toISOString(),
    durationMs: 0,
    data: null,
    warnings: [warning],
    sources: [],
  };
}
