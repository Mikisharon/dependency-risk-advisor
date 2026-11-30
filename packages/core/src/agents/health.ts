// Agent 3 — Health. Spec: docs/agents/health.md.
// Maintenance, popularity and license signals for the ROOT package only (transitive health is v2).
//
// Signal conventions (health.md "Failure handling"):
//   { value: X,    source: S }    → known
//   { value: null, source: S }    → S was checked and the answer is "none" (not deprecated, …)
//   { value: null, source: null } → unknown (source failed, skipped, or not applicable)

import type { AgentResult, HealthOutput, HealthSignal, PackageRef, SourceRef } from "../contracts.js";
import { classifyLicense } from "../license.js";
import { describeFetchError, runAgent, type AgentDeps } from "./shared.js";
import { encodeName } from "./parser.js";

type SourceName = SourceRef["name"];

export interface HealthOptions {
  /** GitHub is called only when a token is given (health.md). Never logged or recorded. */
  githubToken: string | null;
}

const DEPS_DEV = "https://api.deps.dev/v3";
const NPM_REGISTRY = "https://registry.npmjs.org";
const NPM_DOWNLOADS = "https://api.npmjs.org/downloads/point/last-week";
const GITHUB_API = "https://api.github.com";
/** Hosts deps.dev has project data for. */
const DEPS_DEV_PROJECT_HOSTS = new Set(["github.com", "gitlab.com", "bitbucket.org"]);

const known = <T>(value: T, source: SourceName): HealthSignal<T> => ({ value, source });
const none = <T>(source: SourceName): HealthSignal<T> => ({ value: null, source });
const unknown = <T>(): HealthSignal<T> => ({ value: null, source: null });

// ---------- Pure helpers (exported for tests) ----------

/**
 * Normalizes a repository reference to `host/owner/repo`, or null if it isn't one.
 * Handles npm's forms: git+https://…, git://…, git+ssh://git@…, git@host:owner/repo, github:o/r,
 * gitlab:o/r, bitbucket:o/r and the bare `owner/repo` GitHub shorthand.
 */
export function normalizeRepo(raw: unknown): string | null {
  const url = typeof raw === "string" ? raw : (raw as { url?: unknown } | null)?.url;
  if (typeof url !== "string") return null;
  let s = url.trim();
  if (!s) return null;

  const shorthand = s.match(/^(github|gitlab|bitbucket):([^/\s]+)\/([^/\s#]+)/i);
  if (shorthand) {
    const host = { github: "github.com", gitlab: "gitlab.com", bitbucket: "bitbucket.org" }[
      shorthand[1]!.toLowerCase() as "github" | "gitlab" | "bitbucket"
    ];
    return `${host}/${shorthand[2]}/${stripGit(shorthand[3]!)}`;
  }
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) return `github.com/${s.split("/")[0]}/${stripGit(s.split("/")[1]!)}`;

  const scp = s.match(/^[\w.-]+@([\w.-]+):([^/\s]+)\/([^/\s#]+)/); // git@github.com:owner/repo.git
  if (scp) return `${scp[1]!.toLowerCase()}/${scp[2]}/${stripGit(scp[3]!)}`;

  s = s.replace(/^git\+/, "");
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    return null;
  }
  const [owner, repo] = parsed.pathname.split("/").filter(Boolean);
  if (!parsed.hostname || !owner || !repo) return null;
  return `${parsed.hostname.toLowerCase()}/${owner}/${stripGit(repo)}`;
}

function stripGit(repo: string): string {
  return repo.replace(/\.git$/i, "");
}

/** Latest publish time from npm `time`, excluding `created`/`modified` (health.md). */
export function latestPublish(time: unknown): string | null {
  if (!time || typeof time !== "object") return null;
  let max: number | null = null;
  for (const [key, value] of Object.entries(time as Record<string, unknown>)) {
    if (key === "created" || key === "modified" || typeof value !== "string") continue;
    const t = Date.parse(value);
    if (!Number.isNaN(t) && (max === null || t > max)) max = t;
  }
  return max === null ? null : new Date(max).toISOString();
}

/** Whole calendar months between two instants (UTC), never negative. */
export function monthsBetween(fromIso: string, to: Date): number {
  const from = new Date(fromIso);
  let months = (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + (to.getUTCMonth() - from.getUTCMonth());
  const toRest = [to.getUTCDate(), to.getUTCHours(), to.getUTCMinutes(), to.getUTCSeconds()];
  const fromRest = [from.getUTCDate(), from.getUTCHours(), from.getUTCMinutes(), from.getUTCSeconds()];
  if (compareTuples(toRest, fromRest) < 0) months--;
  return Math.max(0, months);
}

function compareTuples(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

/** License string from an npm document: version-level first, then top-level; legacy forms too. */
export function npmLicense(doc: NpmDoc, version: string): string | null {
  for (const holder of [doc.versions?.[version], doc]) {
    if (!holder) continue;
    const l = holder.license;
    if (typeof l === "string" && l.trim()) return l.trim();
    if (l && typeof l === "object" && typeof (l as { type?: unknown }).type === "string") {
      return ((l as { type: string }).type).trim() || null;
    }
    // Legacy `licenses: [{ type }]` meant a choice of licenses → SPDX OR.
    if (Array.isArray(holder.licenses)) {
      const types = holder.licenses
        .map((x) => (typeof x === "string" ? x : (x as { type?: unknown })?.type))
        .filter((t): t is string => typeof t === "string" && t.trim() !== "");
      if (types.length === 1) return types[0]!;
      if (types.length > 1) return `(${types.join(" OR ")})`;
    }
  }
  return null;
}

/** deps.dev `licenses[]` → one expression; multiple entries all apply (AND). */
export function depsDevLicense(licenses: unknown): string | null {
  if (!Array.isArray(licenses)) return null;
  const usable = licenses.filter(
    (l): l is string => typeof l === "string" && l.trim() !== "" && l.toLowerCase() !== "non-standard",
  );
  if (usable.length === 0) return null;
  if (usable.length === 1) return usable[0]!;
  return usable.map((l) => (/\s/.test(l) ? `(${l})` : l)).join(" AND ");
}

// ---------- upstream shapes (only fields we read) ----------

interface NpmVersionDoc {
  license?: unknown;
  licenses?: unknown[];
  repository?: unknown;
  deprecated?: unknown;
}
interface NpmDoc extends NpmVersionDoc {
  versions?: Record<string, NpmVersionDoc>;
  time?: Record<string, unknown>;
  maintainers?: unknown;
}

type Got<T> = { ok: true; value: T } | { ok: false };

// ---------- Agent ----------

export function analyze(
  root: PackageRef,
  deps: AgentDeps,
  options: HealthOptions,
): Promise<AgentResult<HealthOutput>> {
  return runAgent<HealthOutput>("health", deps, async (ctx) => {
    let attempted = 0;
    let failedSources = 0;
    let undetermined = false; // a signal is null because it couldn't be determined → partial

    /** Fetches JSON; on any failure adds a warning and returns { ok: false }. */
    const getJson = async <T>(url: string, what: string, headers?: Record<string, string>): Promise<Got<T>> => {
      attempted++;
      try {
        const res = await ctx.fetch({ url, headers });
        if (!res.ok) {
          failedSources++;
          ctx.warnings.push(`${what} returned HTTP ${res.status}`);
          return { ok: false };
        }
        return { ok: true, value: res.json<T>() };
      } catch (err) {
        failedSources++;
        ctx.warnings.push(describeFetchError(err, what));
        return { ok: false };
      }
    };
    const warnUnknown = (msg: string) => {
      ctx.warnings.push(msg);
      undetermined = true;
    };

    const name = encodeName(root.name);
    const version = encodeURIComponent(root.version);

    // Phase 1 — independent sources, in parallel.
    const [depsDevVersion, npm, downloads] = await Promise.all([
      getJson<{ licenses?: unknown; relatedProjects?: unknown }>(
        `${DEPS_DEV}/systems/npm/packages/${name}/versions/${version}`,
        "deps.dev version lookup",
      ),
      getJson<NpmDoc>(`${NPM_REGISTRY}/${name}`, "npm registry"),
      getJson<{ downloads?: unknown }>(`${NPM_DOWNLOADS}/${name}`, "npm downloads"),
    ]);

    const npmDoc = npm.ok && npm.value && typeof npm.value === "object" ? npm.value : null;
    const npmVersion = npmDoc?.versions?.[root.version] ?? null;
    if (npmDoc && !npmVersion) warnUnknown(`npm registry has no entry for version ${root.version}`);

    // license (deps.dev → npm fallback) and licenseRisk
    let license: HealthSignal<string> = unknown();
    let licenseRisk: HealthOutput["licenseRisk"] = "unknown";
    const fromDepsDev = depsDevVersion.ok ? depsDevLicense(depsDevVersion.value?.licenses) : null;
    if (fromDepsDev !== null) {
      license = known(fromDepsDev, "deps.dev");
      licenseRisk = classifyLicense(fromDepsDev);
    } else if (npmDoc) {
      const fromNpm = npmLicense(npmDoc, root.version);
      license = fromNpm === null ? none("npm-registry") : known(fromNpm, "npm-registry");
      licenseRisk = classifyLicense(fromNpm); // null → "none" (no license declared)
    } else {
      undetermined = true; // both sources failed; warnings already added
    }

    // deprecated
    let deprecated: HealthSignal<string> = unknown();
    if (npmVersion) {
      const d = npmVersion.deprecated;
      deprecated = typeof d === "string" && d.trim() ? known(d.trim(), "npm-registry") : none("npm-registry");
    }

    // lastReleaseAt / monthsSinceRelease
    let lastReleaseAt: HealthSignal<string> = unknown();
    if (npmDoc) {
      const latest = latestPublish(npmDoc.time);
      if (latest) lastReleaseAt = known(latest, "npm-registry");
      else warnUnknown("npm registry document has no publish times");
    }
    const monthsSinceRelease = lastReleaseAt.value ? monthsBetween(lastReleaseAt.value, deps.now()) : null;

    // maintainersCount
    let maintainersCount: HealthSignal<number> = unknown();
    if (npmDoc) {
      if (Array.isArray(npmDoc.maintainers)) maintainersCount = known(npmDoc.maintainers.length, "npm-registry");
      else warnUnknown("npm registry document has no maintainers list");
    }

    // weeklyDownloads
    let weeklyDownloads: HealthSignal<number> = unknown();
    if (downloads.ok) {
      const n = downloads.value?.downloads;
      if (typeof n === "number" && Number.isFinite(n)) weeklyDownloads = known(n, "npm-downloads");
      else warnUnknown("npm downloads response has no download count");
    }

    // repo (deps.dev SOURCE_REPO → npm repository.url fallback)
    let repo: HealthSignal<string> = unknown();
    const related = depsDevVersion.ok ? depsDevVersion.value?.relatedProjects : null;
    const sourceRepo = Array.isArray(related)
      ? related.find((p) => p?.relationType === "SOURCE_REPO" && typeof p?.projectKey?.id === "string")
      : undefined;
    if (sourceRepo) {
      repo = known(sourceRepo.projectKey.id as string, "deps.dev");
    } else if (npmDoc) {
      const fromNpm = normalizeRepo(npmVersion?.repository) ?? normalizeRepo(npmDoc.repository);
      if (fromNpm) repo = known(fromNpm, "npm-registry");
      else if (depsDevVersion.ok) repo = none("npm-registry"); // both checked: no repo linked
    }

    // Phase 2 — repository signals.
    let openIssues: HealthSignal<number> = unknown();
    let scorecard: HealthSignal<number> = unknown();
    let archived: HealthSignal<boolean> = unknown();
    let lastCommitAt: HealthSignal<string> = unknown();

    if (repo.value === null) {
      warnUnknown(
        repo.source === null
          ? "Source repository unknown (lookups failed); repository signals not checked"
          : "No source repository linked; openIssues, scorecard, archived and lastCommitAt are unknown",
      );
    } else {
      const [host, owner, repoName] = repo.value.split("/");
      const isGithub = host === "github.com" && owner && repoName;

      const projectP = DEPS_DEV_PROJECT_HOSTS.has(host!)
        ? getJson<{ openIssuesCount?: unknown; scorecard?: { overallScore?: unknown } }>(
            `${DEPS_DEV}/projects/${encodeURIComponent(repo.value)}`,
            "deps.dev project lookup",
          )
        : Promise.resolve<Got<never>>({ ok: false });

      let githubP: Promise<Got<{ archived?: unknown; pushed_at?: unknown; open_issues_count?: unknown }>> =
        Promise.resolve({ ok: false });
      if (!isGithub) {
        warnUnknown(`Repository ${repo.value} is not on github.com; archived and lastCommitAt are unknown`);
      } else if (!options.githubToken) {
        warnUnknown("GITHUB_TOKEN not set; archived and lastCommitAt were not checked");
      } else {
        githubP = getJson(`${GITHUB_API}/repos/${owner}/${repoName}`, "GitHub repository lookup", {
          authorization: `Bearer ${options.githubToken}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "dependency-risk-advisor",
        });
      }

      const [project, github] = await Promise.all([projectP, githubP]);

      if (project.ok) {
        const issues = project.value?.openIssuesCount;
        if (typeof issues === "number") openIssues = known(issues, "deps.dev");
        const score = project.value?.scorecard?.overallScore;
        if (typeof score === "number") scorecard = known(score, "deps.dev"); // no Scorecard ≠ partial
      }
      if (github.ok) {
        const g = github.value;
        if (typeof g?.archived === "boolean") archived = known(g.archived, "github");
        else warnUnknown("GitHub response has no archived flag");
        if (typeof g?.pushed_at === "string" && !Number.isNaN(Date.parse(g.pushed_at))) {
          lastCommitAt = known(new Date(g.pushed_at).toISOString(), "github");
        } else warnUnknown("GitHub response has no pushed_at date");
        // Fallback for openIssues (GitHub's count includes open pull requests).
        if (openIssues.value === null && typeof g?.open_issues_count === "number") {
          openIssues = known(g.open_issues_count, "github");
        }
      }
    }

    if (attempted > 0 && failedSources === attempted) {
      return { status: "failed", data: null };
    }

    const data: HealthOutput = {
      license,
      licenseRisk,
      deprecated,
      lastReleaseAt,
      monthsSinceRelease,
      weeklyDownloads,
      maintainersCount,
      repo,
      archived,
      openIssues,
      lastCommitAt,
      scorecard,
    };
    return { status: failedSources > 0 || undetermined ? "partial" : "ok", data };
  });
}
