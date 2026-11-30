// `guard <run.json> [--check]` — applies the guardrails to a run after an AI step and writes the
// corrected run back (CLAUDE.md "AI steps"). Exit 1 when any guardrail failed. `--check` reports
// without writing.

import { readFile, writeFile } from "node:fs/promises";
import { applyGuardrails, fix, liveFetcher, type Fetcher, type GuardResult, type RunResult } from "@dra/core";

const DEPS_DEV_NPM = "https://api.deps.dev/v3/systems/npm/packages/";

export interface GuardDeps {
  fetcher?: Fetcher;
}

/** Reads and minimally validates a RunResult file. */
export async function readRun(path: string): Promise<RunResult> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    throw new Error(`Cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const r = parsed as Partial<RunResult> | null;
  if (r?.schemaVersion !== 1 || !r.input || !r.summary || !r.fix) throw new Error(`${path} is not a RunResult (schemaVersion 1)`);
  return r as RunResult;
}

export function serializeRun(run: RunResult): string {
  return `${JSON.stringify(run, null, 2)}\n`;
}

/** Published versions of the root, fetched only when some non-patch breakingNotes need checking. */
export async function publishedVersionsFor(run: RunResult, fetcher: Fetcher): Promise<string[] | null> {
  const f = run.fix.data;
  const needed = f && [f.recommended, ...f.options].some((o) => o && o.breakingNotes !== null && o.semverJump !== "patch");
  if (!needed) return [];
  const name = run.parser.data?.root.name ?? run.input.name;
  try {
    const res = await fetcher.fetch({ url: DEPS_DEV_NPM + encodeURIComponent(name) });
    if (!res.ok) return null;
    return fix.readVersions(res.json())?.map((v) => v.version) ?? null;
  } catch {
    return null;
  }
}

export async function guardRun(run: RunResult, deps: GuardDeps = {}): Promise<GuardResult> {
  const publishedVersions = await publishedVersionsFor(run, deps.fetcher ?? liveFetcher());
  return applyGuardrails(run, { publishedVersions });
}

export async function runGuard(argv: string[], deps: GuardDeps = {}): Promise<{ report: string; exitCode: number }> {
  const check = argv.includes("--check");
  const paths = argv.filter((a) => a !== "--check");
  const unknown = paths.filter((a) => a.startsWith("--"));
  if (unknown.length) throw new Error(`Unknown option ${unknown[0]}`);
  if (paths.length !== 1) throw new Error("Usage: guard <run.json> [--check]");
  const path = paths[0]!;

  const before = await readRun(path);
  const { run, failures } = await guardRun(before, deps);
  const changed = serializeRun(run) !== serializeRun(before);
  if (changed && !check) await writeFile(path, serializeRun(run), "utf8");

  if (!failures.length) return { report: `guard passed: ${path}`, exitCode: 0 };
  const lines = [
    `guard FAILED: ${path} (${failures.length} failure${failures.length === 1 ? "" : "s"})`,
    ...failures.map((f) => `  - [${f.agent}/${f.check}] ${f.message}`),
    changed ? (check ? "  (--check: corrections not written)" : "  Corrections written to the file.") : "",
  ].filter(Boolean);
  return { report: lines.join("\n"), exitCode: 1 };
}
