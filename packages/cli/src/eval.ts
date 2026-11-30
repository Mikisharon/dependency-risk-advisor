// `eval:record <case-id>… [--force]` — run the pipeline live, saving every upstream response to
//   eval/fixtures/<case-id>/. Refuses to overwrite existing fixtures without --force (refresh
//   deliberately — eval/README.md).
// `eval [--set tuning|holdout]` — replay every case's fixtures, score Layer 1, write
//   eval/results/<rulesVersion>/report.json, print the scorecard. Exit 1 if the release bar fails.
//
// Replays use the recording time as "now" (the latest fetchedAt in the fixtures), so time-based
// rules (R3 staleness) give the same answer on every replay.

import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { replayFetcher, thresholds, type AgentDeps } from "@dra/core";
import { buildRun, makeFetcher } from "./analyze.js";
import {
  buildReport,
  formatScorecard,
  isPending,
  parseCases,
  scoreCase,
  unscoredCase,
  type CaseResult,
  type EvalCase,
  type EvalSet,
} from "./evaluation.js";

export interface EvalDeps {
  /** The eval folder (cases.yaml, fixtures/, results/). Default: ./eval */
  root?: string;
  /** Clock for the report's generatedAt. */
  now?: () => Date;
}

export async function loadCases(root: string): Promise<EvalCase[]> {
  return parseCases(await readFile(join(root, "cases.yaml"), "utf8"));
}

// ---------- eval:record ----------

export async function runEvalRecord(argv: string[], deps: EvalDeps = {}): Promise<{ report: string; exitCode: number }> {
  const root = deps.root ?? "eval";
  const force = argv.includes("--force");
  const ids = argv.filter((a) => a !== "--force");
  const unknownOpt = ids.find((a) => a.startsWith("--"));
  if (unknownOpt) throw new Error(`Unknown option ${unknownOpt}`);
  if (!ids.length) throw new Error("Usage: eval:record <case-id>… [--force]");

  const cases = await loadCases(root);
  const lines: string[] = [];
  let failed = 0;
  for (const id of ids) {
    const c = cases.find((x) => x.id === id);
    if (!c) throw new Error(`No case "${id}" in cases.yaml`);
    if (isPending(c)) throw new Error(`Case "${id}" still has a TODO package or version; choose one in cases.yaml first`);
    const dir = join(root, "fixtures", id);
    if (existsSync(dir) && (await readdir(dir)).length) {
      if (!force) throw new Error(`${dir} already has fixtures. Re-recording changes results; pass --force to refresh.`);
      await rm(dir, { recursive: true });
    }

    const run = await buildRun(
      { name: c.package, version: c.version, replay: null },
      { fetcher: makeFetcher({ record: dir, replay: null }), now: () => new Date() },
      "live",
    );
    const s = run.summary.data;
    const statuses = (["parser", "vulnerability", "health", "fix", "summary"] as const)
      .map((a) => `${a}:${run[a].status}`)
      .join(" ");
    if (!s) failed++;
    const root_ = run.parser.data?.root;
    lines.push(
      s
        ? `✓ ${id}: recorded ${root_!.name}@${root_!.version} → ${s.ruleVerdict} [${s.firedRules.join(", ") || "no rules"}] (${statuses})`
        : `✗ ${id}: no verdict (${statuses}) — ${run.parser.warnings.join("; ")}`,
    );
  }
  return { report: lines.join("\n"), exitCode: failed ? 1 : 0 };
}

// ---------- eval ----------

export function parseEvalArgs(argv: string[]): { set: EvalSet | "all" } {
  let set: EvalSet | "all" = "all";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--set") {
      const v = argv[++i];
      if (v !== "tuning" && v !== "holdout") throw new Error("--set must be tuning or holdout");
      set = v;
    } else throw new Error(`Unknown option ${argv[i]}`);
  }
  return { set };
}

export async function runEval(argv: string[], deps: EvalDeps = {}): Promise<{ report: string; exitCode: number }> {
  const root = deps.root ?? "eval";
  const { set } = parseEvalArgs(argv);
  const cases = (await loadCases(root)).filter((c) => set === "all" || c.set === set);

  const results: CaseResult[] = [];
  for (const c of cases) results.push(await evaluateCase(c, join(root, "fixtures", c.id)));

  const report = buildReport(results, {
    rulesVersion: thresholds.rulesVersion,
    generatedAt: (deps.now ?? (() => new Date()))().toISOString(),
    set,
  });
  const outDir = join(root, "results", thresholds.rulesVersion);
  await mkdir(outDir, { recursive: true });
  const outPath = join(outDir, "report.json");
  await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  return { report: `${formatScorecard(report)}\nReport: ${outPath}`, exitCode: report.passed ? 0 : 1 };
}

async function evaluateCase(c: EvalCase, dir: string): Promise<CaseResult> {
  if (isPending(c)) return unscoredCase(c, "pending", "Package or version is still TODO in cases.yaml");
  const recordedAt = await recordingTime(dir);
  if (!recordedAt) return unscoredCase(c, "no-fixtures", `No fixtures in ${dir}; run npm run eval:record -- ${c.id}`);
  try {
    const deps: AgentDeps = { fetcher: replayFetcher(dir), now: () => recordedAt };
    const run = await buildRun({ name: c.package, version: c.version, replay: dir }, deps, "live");
    return scoreCase(c, run);
  } catch (err) {
    return unscoredCase(c, "error", `Replay failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Latest `fetchedAt` across a fixture folder; null if the folder is missing or empty. */
export async function recordingTime(dir: string): Promise<Date | null> {
  if (!existsSync(dir)) return null;
  let latest: number | null = null;
  for (const file of await readdir(dir)) {
    if (!file.endsWith(".json")) continue;
    try {
      const t = Date.parse(JSON.parse(await readFile(join(dir, file), "utf8"))?.fetchedAt);
      if (!Number.isNaN(t) && (latest === null || t > latest)) latest = t;
    } catch {
      // Not a fixture file; the replay itself will report real problems.
    }
  }
  return latest === null ? null : new Date(latest);
}
