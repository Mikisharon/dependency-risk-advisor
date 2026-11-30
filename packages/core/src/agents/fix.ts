// Agent 4 — Fix, Part A (code). Spec: docs/agents/fix.md.
// Computes upgrade targets for the root package. The AI never chooses a target (Part B only
// explains the one chosen here), so `breakingNotes` / `breakingNotesSource` are always null here.

import semver from "semver";
import type {
  AgentResult,
  Finding,
  FixOutput,
  ParserOutput,
  UpgradeOption,
  VulnerabilityOutput,
} from "../contracts.js";
import { thresholds as defaultThresholds, type Thresholds } from "../thresholds.js";
import { encodeName } from "./parser.js";
import { describeFetchError, runAgent, type AgentDeps } from "./shared.js";

const DEPS_DEV_NPM = "https://api.deps.dev/v3/systems/npm/packages/";

export const TRANSITIVE_NOTE =
  "Fixed by updating the dependency, or by a newer root version that pulls a fixed one — verify with `npm ls`.";

export interface FixInput {
  tree: ParserOutput;
  vulnerabilities: VulnerabilityOutput;
}

export interface PublishedVersion {
  version: string;
  deprecated: boolean;
}

type Jump = UpgradeOption["semverJump"];
const JUMPS: Jump[] = ["patch", "minor", "major"];

// ---------- Pure core (exported for tests) ----------

/** semver jump from current to target (fix.md step 7). */
export function semverJump(current: string, target: string): Jump {
  const diff = semver.diff(current, target);
  if (diff === "major" || diff === "premajor") return "major";
  if (diff === "minor" || diff === "preminor") return "minor";
  return "patch";
}

/** A target resolves a finding when it is ≥ every (valid) fixed version listed for it. */
export function resolvesFinding(target: string, finding: Finding): boolean {
  const fixed = finding.fixedVersions.filter((v) => semver.valid(v) !== null);
  return fixed.length > 0 && fixed.every((v) => semver.gte(target, v));
}

/**
 * Part A steps 1–7. `versions` null means the published-version list is unavailable: options are
 * then not computed (empty) rather than guessed.
 */
export function computeFix(
  current: string,
  findingList: Finding[],
  versions: PublishedVersion[] | null,
  t: Thresholds = defaultThresholds,
): FixOutput {
  const findings = uniqueById(findingList);
  const direct = findings.filter((f) => f.relation === "SELF");
  const directIds = new Set(direct.map((f) => f.id));
  const blocking = direct.filter((f) => t.blockingSeverities.includes(f.severity));

  const unfixable = findings.filter((f) => f.fixedVersions.length === 0).map((f) => f.id);
  const transitiveOnly = findings
    .filter((f) => f.relation !== "SELF" && f.fixedVersions.length > 0 && !directIds.has(f.id))
    .map((f) => f.id);

  // Step 2: published, non-prerelease, non-deprecated versions above current that fix ≥1 direct finding.
  const candidates =
    versions === null || semver.valid(current) === null
      ? []
      : versions
          .filter(
            (v) =>
              semver.valid(v.version) !== null &&
              semver.prerelease(v.version) === null &&
              !v.deprecated &&
              semver.gt(v.version, current) &&
              direct.some((f) => resolvesFinding(v.version, f)),
          )
          .map((v) => v.version)
          .sort(semver.compare);

  const toOption = (target: string): UpgradeOption => ({
    targetVersion: target,
    resolves: direct.filter((f) => resolvesFinding(target, f)).map((f) => f.id),
    remaining: direct.filter((f) => !resolvesFinding(target, f)).map((f) => f.id),
    semverJump: semverJump(current, target),
    breakingNotes: null,
    breakingNotesSource: null,
  });

  // Step 3: the smallest patch, minor and major that resolve all High/Critical direct findings.
  const qualifying = candidates.filter((v) => blocking.every((f) => resolvesFinding(v, f)));
  const options = JUMPS.map((jump) => qualifying.find((v) => semverJump(current, v) === jump))
    .filter((v): v is string => v !== undefined)
    .sort(semver.compare)
    .map(toOption);

  // fixable: every finding has a fix path (direct: some installable target; transitive: upstream).
  const fixable =
    unfixable.length === 0 && direct.every((f) => candidates.some((v) => resolvesFinding(v, f)));

  return {
    fixable,
    recommended: options[0] ?? null, // step 4: smallest jump (options are ascending)
    options,
    unfixable,
    transitiveOnly,
  };
}

// ---------- Agent ----------

export function analyze(
  input: FixInput,
  deps: AgentDeps,
  t: Thresholds = defaultThresholds,
): Promise<AgentResult<FixOutput>> {
  return runAgent<FixOutput>("fix", deps, async (ctx) => {
    const { root } = input.tree;
    const findings = input.vulnerabilities.findings;
    const hasFixableDirect = findings.some((f) => f.relation === "SELF" && f.fixedVersions.length > 0);

    let versions: PublishedVersion[] | null = [];
    if (hasFixableDirect) {
      // Only fetched when needed (saves a Worker subrequest for clean packages).
      versions = null;
      const what = "deps.dev package versions lookup";
      try {
        const res = await ctx.fetch({ url: `${DEPS_DEV_NPM}${encodeName(root.name)}` });
        if (!res.ok) ctx.warnings.push(`${what} returned HTTP ${res.status}`);
        else {
          versions = readVersions(res.json());
          if (versions === null) ctx.warnings.push(`Unexpected response from ${what}`);
        }
      } catch (err) {
        ctx.warnings.push(describeFetchError(err, what));
      }
      if (versions === null) ctx.warnings.push("Published versions unavailable; upgrade options were not computed");
    }

    if (semver.valid(root.version) === null) {
      ctx.warnings.push(`Version ${root.version} is not valid semver; upgrade options were not computed`);
      versions = null;
    }

    const data = computeFix(root.version, findings, versions, t);
    const invalid = findings.filter(
      (f) => f.fixedVersions.length > 0 && f.fixedVersions.every((v) => semver.valid(v) === null),
    );
    for (const f of uniqueById(invalid)) {
      ctx.warnings.push(`${f.id}: fixed versions are not valid semver (${f.fixedVersions.join(", ")})`);
    }
    if (data.transitiveOnly.length) ctx.warnings.push(`Transitive findings: ${TRANSITIVE_NOTE}`);

    return { status: versions === null && hasFixableDirect ? "partial" : "ok", data };
  });
}

// ---------- helpers ----------

function uniqueById(findings: Finding[]): Finding[] {
  const seen = new Map<string, Finding>();
  for (const f of findings) {
    const prev = seen.get(f.id);
    // Prefer the SELF entry if the same advisory hits the root and a dependency.
    if (!prev || (f.relation === "SELF" && prev.relation !== "SELF")) seen.set(f.id, f);
  }
  return [...seen.values()];
}

/** Reads deps.dev `GET /v3/systems/npm/packages/{name}`; unexpected shape → null. */
export function readVersions(body: unknown): PublishedVersion[] | null {
  const list = (body as { versions?: unknown })?.versions;
  if (!Array.isArray(list)) return null;
  const out: PublishedVersion[] = [];
  for (const v of list) {
    const version = v?.versionKey?.version;
    if (typeof version !== "string") return null;
    out.push({ version, deprecated: v.isDeprecated === true });
  }
  return out;
}
