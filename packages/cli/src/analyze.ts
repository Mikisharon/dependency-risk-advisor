import { existsSync, readdirSync } from "node:fs";
import {
  fix,
  health,
  summary,
  thresholds,
  type RunResult,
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

export function makeFetcher(args: Pick<AnalyzeArgs, "record" | "replay">): Fetcher {
  if (args.replay) return replayFetcher(args.replay);
  if (args.record) return recordingFetcher(args.record);
  return liveFetcher();
}

/** Runs the requested agents and returns the JSON to print plus the process exit code. */
export async function runAnalyze(argv: string[]): Promise<{ output: unknown; exitCode: number }> {
  const args = parseAnalyzeArgs(argv);
  const only = args.only ?? AGENTS;
  const deps: AgentDeps = { fetcher: makeFetcher(args), now: () => new Date() };
  const run = await runPipeline(args, deps, needed(only));

  if (args.only === null) {
    const result = toRunResult(args, deps, run, "live");
    const exitCode = AGENTS.some((a) => result[a].status === "failed") ? 1 : 0;
    return { output: result, exitCode };
  }

  const shown = only.map((a) => [a, run[a]] as const);
  const output = shown.length === 1 ? shown[0]![1] : Object.fromEntries(shown);
  const exitCode = shown.some(([, r]) => r?.status === "failed") ? 1 : 0;
  return { output, exitCode };
}

/** The full pipeline as a RunResult (used by analyze and curate). */
export async function buildRun(
  args: Pick<AnalyzeArgs, "name" | "version" | "replay">,
  deps: AgentDeps,
  mode: RunResult["mode"],
): Promise<RunResult> {
  return toRunResult(args, deps, await runPipeline(args, deps, needed(AGENTS)), mode);
}

function toRunResult(
  args: Pick<AnalyzeArgs, "name" | "version">,
  deps: AgentDeps,
  run: PipelineResults,
  mode: RunResult["mode"],
): RunResult {
  return {
    schemaVersion: 1,
    mode,
    input: { name: args.name, version: args.version },
    parser: run.parser!,
    vulnerability: run.vulnerability!,
    health: run.health!,
    fix: run.fix!,
    summary: run.summary!,
    generatedAt: deps.now().toISOString(),
    rulesVersion: thresholds.rulesVersion,
  };
}

/** Requested agents plus everything they depend on (PRD §5: Parser → (Vuln ∥ Health) → Fix → Summary). */
function needed(only: AgentName[]): Set<AgentName> {
  const set = new Set<AgentName>(["parser", ...only]);
  if (set.has("summary")) ["vulnerability", "health", "fix"].forEach((a) => set.add(a as AgentName));
  if (set.has("fix")) set.add("vulnerability");
  return set;
}

type PipelineResults = Partial<{ [K in AgentName]: RunResult[K] }>;

async function runPipeline(args: Pick<AnalyzeArgs, "name" | "version" | "replay">, deps: AgentDeps, agents: Set<AgentName>): Promise<PipelineResults> {
  const out: PipelineResults = {};
  out.parser = await parser.analyze({ name: args.name, version: args.version }, deps);
  const tree = out.parser.data;
  const noTree = "Skipped: the parser failed, so there is no resolved package to analyze";

  const [vulns, healthResult] = await Promise.all([
    agents.has("vulnerability")
      ? tree
        ? vulnerability.analyze(tree, deps)
        : skipped("vulnerability", deps, noTree)
      : undefined,
    agents.has("health")
      ? tree
        ? health.analyze(tree.root, deps, { githubToken: githubTokenFor(args) })
        : skipped("health", deps, noTree)
      : undefined,
  ]);
  if (vulns) out.vulnerability = vulns;
  if (healthResult) out.health = healthResult;

  if (agents.has("fix")) {
    const v = out.vulnerability?.data;
    out.fix =
      tree && v
        ? await fix.analyze({ tree, vulnerabilities: v }, deps)
        : skipped("fix", deps, tree ? "Skipped: the vulnerability agent failed, so there are no findings to fix" : noTree);
  }

  if (agents.has("summary")) {
    out.summary = await summary.analyze(
      { parser: out.parser, vulnerability: out.vulnerability!, health: out.health!, fix: out.fix! },
      deps,
    );
  }
  return out;
}

/**
 * Live/record: GITHUB_TOKEN from the environment (CLAUDE.md rule 5). Replay: GitHub is "available"
 * exactly when the fixture folder holds recorded GitHub responses, so a replay reproduces its
 * recording regardless of the current environment. The placeholder is never sent anywhere.
 */
export function githubTokenFor(args: Pick<AnalyzeArgs, "replay">): string | null {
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
