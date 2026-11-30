// Rule engine — Summary agent Part A (docs/agents/summary.md, PRD §6). Pure: no I/O, no clock.
// Every rule fires only on data that is present; missing data never fires a rule by itself, it
// lowers confidence instead (R4).

import type { Finding, RuleId, RunResult, SummaryOutput, Verdict } from "./contracts.js";
import type { Thresholds } from "./thresholds.js";

export type RuleInput = Pick<RunResult, "parser" | "vulnerability" | "health" | "fix">;

export type RuleEvaluation = Pick<
  SummaryOutput,
  "ruleVerdict" | "firedRules" | "confidence" | "reasons" | "recommendedAction"
>;

type Reason = SummaryOutput["reasons"][number];
interface Fired {
  id: RuleId;
  reason: Reason;
  action: string;
}

export const RULE_VERDICT: Record<RuleId, Verdict> = {
  G1: "AVOID",
  G2: "AVOID",
  G3: "AVOID",
  R1: "ADOPT_WITH_CONDITIONS",
  R2: "ADOPT_WITH_CONDITIONS",
  R3: "ADOPT_WITH_CONDITIONS",
  R4: "ADOPT_WITH_CONDITIONS",
};
const RULE_ORDER: RuleId[] = ["G1", "G2", "G3", "R1", "R2", "R3", "R4"];
const VERDICT_RANK: Record<Verdict, number> = { ADOPT: 0, ADOPT_WITH_CONDITIONS: 1, AVOID: 2 };
const DATA_AGENTS = ["parser", "vulnerability", "health", "fix"] as const;
const MAX_REASONS = 3;

/** The most severe of the given verdicts (AVOID > ADOPT_WITH_CONDITIONS > ADOPT). */
export function mostSevere(verdicts: Verdict[]): Verdict {
  return verdicts.reduce<Verdict>((a, b) => (VERDICT_RANK[b] > VERDICT_RANK[a] ? b : a), "ADOPT");
}

export function evaluateRules(run: RuleInput, t: Thresholds): RuleEvaluation {
  const fired = [g1(run), g2(run, t), g3(run), r1(run), r2(run, t), r3(run, t), r4(run, t)].filter(
    (f): f is Fired => f !== null,
  );
  fired.sort((a, b) => RULE_ORDER.indexOf(a.id) - RULE_ORDER.indexOf(b.id));

  return {
    ruleVerdict: mostSevere(fired.map((f) => RULE_VERDICT[f.id])),
    firedRules: fired.map((f) => f.id),
    confidence: confidence(run, t),
    reasons: fired.length ? fired.slice(0, MAX_REASONS).map((f) => f.reason) : [noRulesReason(run, t)],
    recommendedAction: fired[0]?.action ?? noRulesAction(run),
  };
}

// ---------- Confidence (summary.md "Confidence") ----------

export function confidence(run: RuleInput, t: Thresholds): SummaryOutput["confidence"] {
  const statuses = DATA_AGENTS.map((a) => run[a].status);
  const notFailed = statuses.filter((s) => s !== "failed").length;
  const partial = statuses.filter((s) => s === "partial").length;
  if (notFailed < t.minAgentsForConfidence || partial >= t.partialAgentsForLowConfidence) return "LOW";
  return partial > 0 ? "MEDIUM" : "HIGH";
}

// ---------- Rules ----------

/** G1 — any node flagged malicious. */
function g1(run: RuleInput): Fired | null {
  const malicious = findings(run).filter((f) => f.malicious);
  if (!malicious.length) return null;
  const byPkg = new Map<string, string[]>();
  for (const f of malicious) {
    const key = `${f.package.name}@${f.package.version}`;
    byPkg.set(key, [...new Set([...(byPkg.get(key) ?? []), f.id])]);
  }
  const where = [...byPkg].map(([pkg, ids]) => `${pkg} (${ids.join(", ")})`).join("; ");
  return {
    id: "G1",
    reason: { text: `Malicious code reported in ${where}.`, evidence: uniqueIds(malicious) },
    action: "Do not install; remove if present",
  };
}

/** G2 — direct package has a blocking-severity vulnerability with no fixed version. */
function g2(run: RuleInput, t: Thresholds): Fired | null {
  const unfixed = findings(run).filter(
    (f) =>
      f.relation === "SELF" && !f.malicious && t.blockingSeverities.includes(f.severity) && f.fixedVersions.length === 0,
  );
  if (!unfixed.length) return null;
  const ids = uniqueIds(unfixed);
  const severities = [...new Set(unfixed.map((f) => f.severity.toLowerCase()))].join(" and ");
  return {
    id: "G2",
    reason: {
      text: `${ids.length} unfixed ${severities} ${plural(ids.length, "vulnerability", "vulnerabilities")} in this version (${ids.join(", ")}).`,
      evidence: ids,
    },
    action: "Do not install; no fixed version exists, so choose an alternative package",
  };
}

/** G3 — deprecated on npm. */
function g3(run: RuleInput): Fired | null {
  const message = run.health.data?.deprecated.value?.trim();
  if (!message) return null;
  // PRD: suggest the replacement if the message names one. We point at the message rather than
  // extracting a name from free text, which could misname it.
  const namesReplacement = /\b(use|switch to|replaced by|migrate to|moved to|renamed to|superseded by|instead)\b/i.test(
    message,
  );
  return {
    id: "G3",
    reason: { text: `Deprecated by the maintainer: "${message}".`, evidence: ["health.deprecated"] },
    action: namesReplacement
      ? "Do not install; use the replacement named in the deprecation message"
      : "Do not install; find a maintained alternative",
  };
}

/** R1 — fixed vulnerabilities exist (an upgrade resolves them). */
function r1(run: RuleInput): Fired | null {
  const fixedIds = uniqueIds(findings(run).filter((f) => f.fixedVersions.length > 0));
  if (!fixedIds.length) return null;

  const recommended = run.fix.data?.recommended ?? null;
  if (recommended && recommended.resolves.length > 0) {
    const n = recommended.resolves.length;
    return {
      id: "R1",
      reason: {
        text: `${n} known ${plural(n, "vulnerability is", "vulnerabilities are")} fixed in ${recommended.targetVersion}.`,
        evidence: [...recommended.resolves, "fix.recommended"],
      },
      action: `Upgrade to ${recommended.targetVersion}`,
    };
  }
  const transitive = run.fix.data?.transitiveOnly ?? [];
  if (transitive.length > 0) {
    const n = transitive.length;
    return {
      id: "R1",
      reason: {
        text: `${n} ${plural(n, "vulnerability", "vulnerabilities")} in dependencies ${plural(n, "has", "have")} fixed versions upstream.`,
        evidence: [...transitive, "fix.transitiveOnly"],
      },
      action: "Update the affected dependencies to fixed versions and verify with npm ls",
    };
  }
  const n = fixedIds.length;
  return {
    id: "R1",
    reason: {
      text: `${n} known ${plural(n, "vulnerability has", "vulnerabilities have")} fixed versions, but no single upgrade target was computed.`,
      evidence: fixedIds,
    },
    action: "Review the advisories and upgrade to a fixed version",
  };
}

/** R2 — strong-copyleft or missing license. */
function r2(run: RuleInput, t: Thresholds): Fired | null {
  const h = run.health.data;
  if (!h) return null;
  const spdx = h.license.value;
  if (h.licenseRisk === "strong-copyleft" && t.strongCopyleft) {
    return {
      id: "R2",
      reason: { text: `License ${spdx} may impose obligations on your code.`, evidence: ["health.license"] },
      action: `Get legal review of ${spdx}`,
    };
  }
  if (h.licenseRisk === "none" && t.noneLicense) {
    return {
      id: "R2",
      reason: {
        text: spdx
          ? `License "${spdx}" grants no rights to use the code.`
          : "No license is declared, so no rights to use the code are granted.",
        evidence: ["health.license"],
      },
      action: "Get legal review: no license is granted",
    };
  }
  return null;
}

/** R3 — archived, OR (stale AND (open vulnerabilities OR no linked repo)). */
function r3(run: RuleInput, t: Thresholds): Fired | null {
  const h = run.health.data;
  if (!h) return null;
  const archived = h.archived.value === true;
  const months = h.monthsSinceRelease;
  const stale = months !== null && months >= t.staleMonths;
  const openVulns = findings(run).length > 0;
  const noRepo = h.repo.value === null && h.repo.source !== null; // checked: none linked
  if (!archived && !(stale && (openVulns || noRepo))) return null;

  const parts: string[] = [];
  const evidence: string[] = [];
  if (months !== null) {
    parts.push(`${months} months since the last release`);
    evidence.push("health.lastReleaseAt");
  }
  if (archived) {
    parts.push("repo archived");
    evidence.push("health.archived");
  } else if (noRepo) {
    parts.push("no linked source repository");
    evidence.push("health.repo");
  } else {
    parts.push("open vulnerabilities");
    evidence.push("vulnerability.findings");
  }
  return {
    id: "R3",
    reason: { text: `${capitalize(parts.join("; "))}.`, evidence },
    action: "Accept maintenance risk: pin the version and identify a maintained alternative",
  };
}

/** R4 — data missing (low confidence). */
function r4(run: RuleInput, t: Thresholds): Fired | null {
  if (confidence(run, t) !== "LOW") return null;
  const missing = DATA_AGENTS.filter((a) => run[a].status !== "ok");
  return {
    id: "R4",
    reason: {
      text: `Data missing from the ${missing.join(", ")} ${plural(missing.length, "agent", "agents")}; confidence is low.`,
      evidence: missing.map((a) => `${a}.status`),
    },
    action: "Re-run the analysis before deciding; key data was unavailable",
  };
}

// ---------- No rules fired ----------

/** Built from the actual data, so it never claims more than is known. */
function noRulesReason(run: RuleInput, t: Thresholds): Reason {
  const parts: string[] = [];
  const evidence: string[] = [];
  const v = run.vulnerability.data;
  if (v) {
    const n = new Set(v.findings.map((f) => f.id)).size;
    parts.push(n === 0 ? "no known vulnerabilities" : `${n} known ${plural(n, "vulnerability", "vulnerabilities")} without a fix`);
    evidence.push("vulnerability.counts");
  }
  const h = run.health.data;
  if (h) {
    const months = h.monthsSinceRelease;
    if (months !== null) {
      parts.push(months < t.staleMonths ? "active maintenance" : `no release in ${months} months`);
      evidence.push("health.lastReleaseAt");
    }
    const license =
      h.licenseRisk === "permissive"
        ? "permissive license"
        : h.licenseRisk === "weak-copyleft"
          ? `weak-copyleft license (${h.license.value})`
          : "license could not be classified";
    parts.push(license);
    evidence.push("health.licenseRisk");
  }
  return { text: parts.length ? `${capitalize(parts.join(", "))}.` : "No rule fired.", evidence };
}

function noRulesAction(run: RuleInput): string {
  const root = run.parser.data?.root;
  return root ? `Adopt ${root.name}@${root.version}` : "Adopt";
}

// ---------- helpers ----------

function findings(run: RuleInput): Finding[] {
  return run.vulnerability.data?.findings ?? [];
}

function uniqueIds(list: Finding[]): string[] {
  return [...new Set(list.map((f) => f.id))];
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
