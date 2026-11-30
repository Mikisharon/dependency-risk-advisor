// `publish-runs [--from runs] [--to web/public/data/runs]` (PRD §7)
// Copies every curated runs/<pkg>@<ver>/run.json to <to>/<pkg>@<ver>.json for the static site,
// plus <to>/index.json (the Home page's list of curated packages: a static host can't list a
// folder). A run is published only if it is curated and passes the guardrails unchanged; a run
// that fails is reported and its previously published copy is left alone. Published files whose
// run no longer exists are removed, so the folder mirrors runs/.

import { existsSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type { RunResult } from "@dra/core";
import { guardRun, readRun, serializeRun, type GuardDeps } from "./guard.js";

export interface IndexEntry {
  name: string;
  version: string;
  path: string; // relative to the index, e.g. "lodash@4.17.15.json"
  finalVerdict: string | null;
  confidence: string | null;
  firedRules: string[];
  aiGenerated: boolean;
  generatedAt: string;
}

export function parsePublishArgs(argv: string[]): { from: string; to: string } {
  const args = { from: "runs", to: join("web", "public", "data", "runs") };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const v = argv[++i];
    if (v === undefined || v.startsWith("--")) throw new Error(`${arg} needs a value`);
    if (arg === "--from") args.from = v;
    else if (arg === "--to") args.to = v;
    else throw new Error(`Unknown option ${arg}`);
  }
  return args;
}

export async function runPublish(argv: string[], deps: GuardDeps = {}): Promise<{ report: string; exitCode: number }> {
  const { from, to } = parsePublishArgs(argv);
  if (!existsSync(from)) throw new Error(`${from} does not exist; run curate first`);

  const lines: string[] = [];
  const index: IndexEntry[] = [];
  const keep = new Set<string>(); // published paths (relative to `to`) to keep
  let failed = 0;

  for (const runPath of await findRunFiles(from)) {
    const label = relative(from, dirname(runPath)).split(sep).join("/");
    const fileRel = `${label}.json`;
    keep.add(fileRel); // never delete the copy of a run that still exists, even if it fails now
    let run: RunResult;
    try {
      run = await readRun(runPath);
    } catch (err) {
      failed++;
      lines.push(`✗ ${label}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (run.mode !== "curated") {
      failed++;
      lines.push(`✗ ${label}: mode is "${run.mode}", not "curated"`);
      continue;
    }
    const { failures } = await guardRun(run, deps);
    if (failures.length) {
      failed++;
      lines.push(`✗ ${label}: guardrails failed — run npm run guard -- ${runPath}`);
      for (const f of failures) lines.push(`    [${f.agent}/${f.check}] ${f.message}`);
      continue;
    }

    const dest = join(to, fileRel);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, serializeRun(run), "utf8");
    const s = run.summary.data;
    const root = run.parser.data?.root ?? { name: run.input.name, version: run.input.version ?? "" };
    index.push({
      name: root.name,
      version: root.version,
      path: fileRel,
      finalVerdict: s?.finalVerdict ?? null,
      confidence: s?.confidence ?? null,
      firedRules: s?.firedRules ?? [],
      aiGenerated: s?.aiGenerated ?? false,
      generatedAt: run.generatedAt,
    });
    lines.push(`✓ ${label}${s?.aiGenerated ? "" : " (no AI narrative)"}`);
  }

  // Mirror: remove published runs whose source run is gone.
  await mkdir(to, { recursive: true });
  for (const file of await listJson(to)) {
    const rel = relative(to, file).split(sep).join("/");
    if (rel !== "index.json" && !keep.has(rel)) {
      await rm(file);
      lines.push(`- removed ${rel} (no matching run)`);
    }
  }
  index.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  await writeFile(join(to, "index.json"), `${JSON.stringify(index, null, 2)}\n`, "utf8");

  lines.push(`Published ${index.length} run(s) to ${to}${failed ? `; ${failed} not published` : ""}.`);
  return { report: lines.join("\n"), exitCode: failed ? 1 : 0 };
}

async function findRunFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await findRunFiles(p)));
    else if (e.name === "run.json") out.push(p);
  }
  return out.sort();
}

async function listJson(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listJson(p)));
    else if (e.name.endsWith(".json")) out.push(p);
  }
  return out;
}
