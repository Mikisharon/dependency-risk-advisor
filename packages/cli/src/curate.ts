// `curate <pkg>[@ver] [--out runs] [--force] [--record dir | --replay dir]`
// Runs the full pipeline as a curated run and writes the working files the skills read:
//   runs/<pkg>@<ver>/run.json       — RunResult, mode "curated" (Part A only; AI fields empty)
//   runs/<pkg>@<ver>/changelog.txt  — release notes between current and target (fix.md Part B)
// Scoped packages nest naturally: runs/@scope/name@1.2.3/.

import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import semver from "semver";
import { PATCH_NOTE, type AgentDeps, type Fetcher, type RunResult } from "@dra/core";
import { buildRun, githubTokenFor, makeFetcher, parseSpec } from "./analyze.js";
import { serializeRun } from "./guard.js";

const GITHUB_API = "https://api.github.com";
const CHANGELOG_FILES = ["CHANGELOG.md", "History.md", "HISTORY.md", "CHANGES.md", "changelog.md"];
const MAX_CHANGELOG_CHARS = 200_000;

export interface CurateArgs {
  name: string;
  version: string | null;
  out: string;
  force: boolean;
  record: string | null;
  replay: string | null;
}

export function parseCurateArgs(argv: string[]): CurateArgs {
  let spec: string | null = null;
  const args = { out: "runs", force: false, record: null as string | null, replay: null as string | null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === "--out") args.out = value();
    else if (arg === "--force") args.force = true;
    else if (arg === "--record") args.record = value();
    else if (arg === "--replay") args.replay = value();
    else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}`);
    else if (spec === null) spec = arg;
    else throw new Error(`Unexpected argument ${arg}`);
  }
  if (spec === null) throw new Error("Usage: curate <name>[@version] [--out runs] [--force] [--record <dir> | --replay <dir>]");
  if (args.record && args.replay) throw new Error("--record and --replay cannot be combined");
  return { ...parseSpec(spec), ...args };
}

export async function runCurate(argv: string[]): Promise<{ report: string; exitCode: number }> {
  const args = parseCurateArgs(argv);
  const fetcher = makeFetcher(args);
  const deps: AgentDeps = { fetcher, now: () => new Date() };
  const run = await buildRun(args, deps, "curated");

  const root = run.parser.data?.root;
  if (!root) {
    return { report: `curate failed: ${run.parser.warnings.join("; ") || "parser failed"}. Nothing written.`, exitCode: 1 };
  }
  const dir = join(args.out, `${root.name}@${root.version}`);
  const runPath = join(dir, "run.json");
  if (existsSync(runPath) && !args.force) {
    throw new Error(`${runPath} already exists (it may hold AI output). Re-run with --force to overwrite.`);
  }

  const changelog = await buildChangelog(run, fetcher, githubTokenFor(args));
  await mkdir(dir, { recursive: true });
  await writeFile(runPath, serializeRun(run), "utf8");
  await writeFile(join(dir, "changelog.txt"), changelog, "utf8");

  const s = run.summary.data;
  const failed = (["vulnerability", "health", "fix", "summary"] as const).filter((a) => run[a].status === "failed");
  return {
    report: [
      `Wrote ${runPath} and changelog.txt`,
      s ? `Rule verdict: ${s.ruleVerdict} [${s.firedRules.join(", ") || "no rules"}], confidence ${s.confidence}` : "",
      failed.length ? `Warning: failed agents: ${failed.join(", ")}` : "",
      `Next: run the fix-explainer and summary-agent skills on ${runPath}, then npm run guard -- ${runPath}`,
    ]
      .filter(Boolean)
      .join("\n"),
    exitCode: failed.length ? 1 : 0,
  };
}

// ---------- changelog ----------

/**
 * Release notes between the current and recommended version (fix.md Part B input). GitHub releases
 * first, then a changelog file in the repo. GitHub is called only with a token (as in Health).
 * Never throws: an unavailable changelog is written as a one-line explanation.
 */
export async function buildChangelog(run: RunResult, fetcher: Fetcher, token: string | null): Promise<string> {
  const rec = run.fix.data?.recommended;
  const root = run.parser.data?.root;
  if (!rec || !root) return "No upgrade is recommended for this run; no changelog needed.\n";
  const range = `${root.name} ${root.version} → ${rec.targetVersion}`;
  if (rec.semverJump === "patch") return `${range}: ${PATCH_NOTE}\n`;

  const repo = run.health.data?.repo.value ?? null;
  const [host, owner, name] = repo?.split("/") ?? [];
  if (host !== "github.com" || !owner || !name) {
    return `${range}: changelog unavailable (no GitHub repository linked: ${repo ?? "unknown"}).\n`;
  }
  if (!token) return `${range}: changelog unavailable (GITHUB_TOKEN not set).\n`;

  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "dependency-risk-advisor",
  };
  const get = async (url: string, accept?: string) => {
    try {
      const res = await fetcher.fetch({ url, headers: accept ? { ...headers, accept } : headers });
      return res.ok ? res : null;
    } catch {
      return null;
    }
  };
  const header = `Changelog for ${range}\nRepository: https://${repo}\n`;

  // 1. GitHub releases in (current, target].
  const releasesRes = await get(`${GITHUB_API}/repos/${owner}/${name}/releases?per_page=100`);
  const releases = releasesRes ? releasesInRange(releasesRes.json(), root.name, root.version, rec.targetVersion) : [];
  if (releases.length) {
    const body = releases
      .map((r) => `## ${r.tag}${r.publishedAt ? ` (${r.publishedAt.slice(0, 10)})` : ""}\nSource: ${r.url}\n\n${r.body.trim()}\n`)
      .join("\n");
    return cap(`${header}\n${body}`);
  }

  // 2. A changelog file in the repository (the skill reads only the relevant sections).
  for (const file of CHANGELOG_FILES) {
    const res = await get(`${GITHUB_API}/repos/${owner}/${name}/contents/${file}`, "application/vnd.github.raw");
    if (res && res.text.trim()) {
      return cap(`${header}Source: https://github.com/${owner}/${name}/blob/HEAD/${file}\n\n${res.text}`);
    }
  }
  return `${range}: changelog unavailable (no GitHub releases in range and no changelog file found in ${repo}).\n`;
}

interface Release {
  tag: string;
  version: string;
  url: string;
  publishedAt: string | null;
  body: string;
}

/** Releases whose tag is a version in (current, target], ascending. Handles v1.2.3 and pkg@1.2.3. */
export function releasesInRange(body: unknown, pkg: string, current: string, target: string): Release[] {
  if (!Array.isArray(body)) return [];
  const out: Release[] = [];
  for (const r of body) {
    if (!r || typeof r.tag_name !== "string" || r.draft === true) continue;
    const tag: string = r.tag_name;
    const at = tag.lastIndexOf("@");
    if (at > 0 && tag.slice(0, at) !== pkg) continue; // monorepo tag for another package
    const version = semver.valid(tag.slice(at + 1).replace(/^v/i, ""));
    if (!version || !semver.gt(version, current) || !semver.lte(version, target)) continue;
    out.push({
      tag,
      version,
      url: typeof r.html_url === "string" ? r.html_url : "",
      publishedAt: typeof r.published_at === "string" ? r.published_at : null,
      body: typeof r.body === "string" ? r.body : "",
    });
  }
  return out.sort((a, b) => semver.compare(a.version, b.version));
}

function cap(text: string): string {
  const t = text.endsWith("\n") ? text : `${text}\n`;
  return t.length <= MAX_CHANGELOG_CHARS ? t : `${t.slice(0, MAX_CHANGELOG_CHARS)}\n[truncated at ${MAX_CHANGELOG_CHARS} characters]\n`;
}
