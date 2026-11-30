// Guardrails — enforced in code after every AI step (docs/agents/summary.md "Guardrails",
// docs/agents/fix.md "Guardrails", PRD §6). Pure: the caller supplies published versions.
//
// Order matters:
//   1. Fix grounding    — versions in breakingNotes must be published; else the note is replaced.
//   2. Rule engine      — Part A fields are recomputed; an edited ruleVerdict/firedRules is restored.
//   3. Verdict upgrade  — finalVerdict may only equal ruleVerdict or be more severe (with a reason).
//   4. Summary grounding— IDs, semver strings and SPDX IDs in the narrative must exist in the input.
//   5. Verdict word     — the narrative must name the (possibly reset) final verdict.
// Failures 4–5 drop the narrative and set aiGenerated: false. Every failure is also appended to
// the agent's warnings (prefixed "Guardrail:") so the UI and the eval report can see it.

import type { RunResult, UpgradeOption, Verdict } from "./contracts.js";
import { classifyId } from "./license.js";
import { evaluateRules } from "./rules.js";
import { thresholds as defaultThresholds, type Thresholds } from "./thresholds.js";

export const PATCH_NOTE = "Patch upgrade; no breaking changes expected under semver.";
export const REVIEW_NOTE = "Review the changelog before upgrading.";
const WARNING_PREFIX = "Guardrail: ";

export type GuardCheck =
  | "fix-grounding"
  | "fix-patch-note"
  | "rules-version"
  | "rule-engine"
  | "verdict-upgrade"
  | "downgrade-reason"
  | "summary-grounding"
  | "verdict-word";

export interface GuardFailure {
  check: GuardCheck;
  agent: "fix" | "summary";
  message: string;
}

export interface GuardOptions {
  /** Every published version of the root package; null = unavailable (notes can't be verified). */
  publishedVersions: string[] | null;
  thresholds?: Thresholds;
}

export interface GuardResult {
  /** A corrected copy; the input is never mutated. */
  run: RunResult;
  failures: GuardFailure[];
}

const VERDICT_RANK: Record<Verdict, number> = { ADOPT: 0, ADOPT_WITH_CONDITIONS: 1, AVOID: 2 };

// ---------- token extraction (exported for tests) ----------

const ADVISORY_ID = /(GHSA|CVE|MAL|OSV)-[\w-]+/g;
const SEMVER = /(?<![\w.@-])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![\w])/g;
// Same shape, but also inside `name@1.2.3` and URLs, for collecting what the input contains.
const SEMVER_ANYWHERE = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![\w])/g;

export function advisoryIds(text: string): string[] {
  return unique(text.match(ADVISORY_ID) ?? []);
}

/** Version strings written as such in prose ("4.18.1", "v5.0.0", "lodash@4.17.21"). */
export function semverStrings(text: string, anywhere = false): string[] {
  const re = anywhere ? SEMVER_ANYWHERE : SEMVER;
  const prose = anywhere ? text : text.replace(/@(?=\d)/g, " "); // "pkg@1.2.3" cites 1.2.3
  return unique([...prose.matchAll(re)].map((m) => m[1]!));
}

/** Words that are SPDX license IDs we can classify (MIT, GPL-3.0-only, Apache-2.0, …). */
export function spdxIds(text: string): string[] {
  return unique(
    text
      .split(/[^A-Za-z0-9.+-]+/)
      .map((w) => w.replace(/[.-]+$/, ""))
      // Needs a capital letter: SPDX IDs are written that way, and it skips prose like "mit".
      .filter((w) => /^[A-Za-z]/.test(w) && /[A-Z]/.test(w) && w.length > 1 && classifyId(w) !== "unknown"),
  );
}

const VERDICT_WORD: Record<Verdict, RegExp> = {
  ADOPT: /\badopt\b(?![\s_-]+with[\s_-]+conditions)/i,
  ADOPT_WITH_CONDITIONS: /\badopt[\s_-]+with[\s_-]+conditions\b/i,
  AVOID: /\bavoid\b/i,
};

export function mentionsVerdict(text: string, verdict: Verdict): boolean {
  return VERDICT_WORD[verdict].test(text);
}

// ---------- guard ----------

export function applyGuardrails(input: RunResult, options: GuardOptions): GuardResult {
  const t = options.thresholds ?? defaultThresholds;
  const run = structuredClone(input);
  const failures: GuardFailure[] = [];
  const fail = (f: GuardFailure) => failures.push(f);

  // 1. Fix grounding (recommended is a separate object from options[] once serialized).
  const fix = run.fix.data;
  if (fix) {
    const published = options.publishedVersions ? new Set(options.publishedVersions) : null;
    const seen = new Set<string>();
    for (const option of [fix.recommended, ...fix.options]) {
      if (!option || option.breakingNotes === null) continue;
      const failure = guardNote(option, published);
      if (failure && !seen.has(failure)) {
        seen.add(failure);
        fail({ check: failure.startsWith("Patch") ? "fix-patch-note" : "fix-grounding", agent: "fix", message: failure });
      }
    }
  }

  const summary = run.summary.data;
  if (summary) {
    // 2. Rule engine: Part A is code-owned. Recompute and restore if the AI step changed it.
    if (run.rulesVersion !== t.rulesVersion) {
      fail({
        check: "rules-version",
        agent: "summary",
        message: `Run was made with ${run.rulesVersion} but the rules are ${t.rulesVersion}; re-curate it`,
      });
    } else {
      const e = evaluateRules(run, t);
      const changed = (Object.keys(e) as (keyof typeof e)[]).filter(
        (k) => JSON.stringify(e[k]) !== JSON.stringify(summary[k]),
      );
      if (changed.length) {
        Object.assign(summary, e);
        fail({ check: "rule-engine", agent: "summary", message: `Rule-engine fields were edited and restored: ${changed.join(", ")}` });
      }
    }

    // 3. Verdict upgrade / downgrade reason.
    const rank = VERDICT_RANK[summary.finalVerdict] - VERDICT_RANK[summary.ruleVerdict];
    if (rank < 0) {
      fail({
        check: "verdict-upgrade",
        agent: "summary",
        message: `finalVerdict ${summary.finalVerdict} is less severe than ruleVerdict ${summary.ruleVerdict}; reset`,
      });
      summary.finalVerdict = summary.ruleVerdict;
      summary.downgradeReason = null;
    } else if (rank > 0 && !summary.downgradeReason?.trim()) {
      fail({
        check: "downgrade-reason",
        agent: "summary",
        message: `finalVerdict ${summary.finalVerdict} is more severe than ruleVerdict without a downgradeReason; reset`,
      });
      summary.finalVerdict = summary.ruleVerdict;
      summary.downgradeReason = null;
    } else if (rank === 0) {
      summary.downgradeReason = null;
    }

    // 4–5. Narrative grounding, then the verdict word.
    if (summary.narrative !== null) {
      const ungrounded = ungroundedTokens(summary.narrative, run);
      if (ungrounded.length) {
        fail({
          check: "summary-grounding",
          agent: "summary",
          message: `Narrative dropped: not found in the input: ${ungrounded.join(", ")}`,
        });
        summary.narrative = null;
      } else if (!mentionsVerdict(summary.narrative, summary.finalVerdict)) {
        fail({
          check: "verdict-word",
          agent: "summary",
          message: `Narrative dropped: it does not name the verdict ${summary.finalVerdict.replaceAll("_", " ")}`,
        });
        summary.narrative = null;
      }
    }
    if (summary.narrative === null) summary.aiGenerated = false;
  }

  for (const f of failures) {
    const warnings = run[f.agent].warnings;
    const line = WARNING_PREFIX + f.message;
    if (!warnings.includes(line)) warnings.push(line);
  }
  return { run, failures };
}

/** Returns a failure message (and corrects the option), or null when the note is fine. */
function guardNote(option: UpgradeOption, published: Set<string> | null): string | null {
  const note = option.breakingNotes!;
  if (option.semverJump === "patch") {
    if (note === PATCH_NOTE) return null;
    option.breakingNotes = PATCH_NOTE;
    option.breakingNotesSource = null;
    return `Patch upgrade to ${option.targetVersion}: breakingNotes replaced with the standard patch note`;
  }
  const versions = semverStrings(note);
  if (published === null) {
    return versions.length
      ? `breakingNotes for ${option.targetVersion} could not be verified (published versions unavailable)`
      : null;
  }
  const unknown = versions.filter((v) => !published.has(v));
  if (!unknown.length) return null;
  option.breakingNotes = REVIEW_NOTE;
  option.breakingNotesSource = null;
  return `breakingNotes for ${option.targetVersion} replaced: unpublished version(s) ${unknown.join(", ")}`;
}

/** Tokens the narrative cites that the input does not contain. */
function ungroundedTokens(narrative: string, run: RunResult): string[] {
  const corpus = groundingCorpus(run);
  const ids = new Set(advisoryIds(corpus));
  const versions = new Set(semverStrings(corpus, true));
  const licenses = new Set(spdxIds(corpus));
  return [
    ...advisoryIds(narrative).filter((x) => !ids.has(x)),
    ...semverStrings(narrative).filter((x) => !versions.has(x)),
    ...spdxIds(narrative).filter((x) => !licenses.has(x)),
  ];
}

/**
 * What the Summary AI was given: every agent's output except its own AI text. Guardrail warnings
 * are excluded — they quote rejected tokens and would otherwise "ground" them on the next run.
 */
function groundingCorpus(run: RunResult): string {
  const strip = <T extends { warnings: string[] }>(r: T): T => ({
    ...r,
    warnings: r.warnings.filter((w) => !w.startsWith(WARNING_PREFIX)),
  });
  const s = run.summary.data;
  return JSON.stringify({
    input: run.input,
    parser: run.parser,
    vulnerability: run.vulnerability,
    health: run.health,
    fix: strip(run.fix),
    summary: s && {
      ruleVerdict: s.ruleVerdict,
      firedRules: s.firedRules,
      confidence: s.confidence,
      reasons: s.reasons,
      recommendedAction: s.recommendedAction,
    },
  });
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}
