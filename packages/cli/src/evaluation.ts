// Evaluation — Layer 1 (rules) scoring per eval/README.md. Pure: no I/O.
//
// Fact syntax (cases.yaml): "<path> <op> [value]"
//   path   — `<agent>.<field>…` into that agent's `data` (e.g. fix.recommended.targetVersion)
//   ==, != — compared as the actual value's type (number, boolean, null, else string)
//   >=, <= — numbers, or two semver strings
//   contains — string: substring; array: some element is, or deeply holds, a value equal to it
//   exists — present and not null; arrays and strings must also be non-empty
// Verdicts are scored on `summary.ruleVerdict` (the code verdict; AI is Layer 2, eval:ai).

import semver from "semver";
import { parse as parseYaml } from "yaml";
import type { RuleId, RunResult, Verdict } from "@dra/core";

export const VERDICTS: Verdict[] = ["ADOPT", "ADOPT_WITH_CONDITIONS", "AVOID"];
const RULE_IDS: RuleId[] = ["G1", "G2", "G3", "R1", "R2", "R3", "R4"];
const SETS = ["tuning", "holdout"] as const;
export type EvalSet = (typeof SETS)[number];

export interface EvalCase {
  id: string;
  package: string;
  version: string | null;
  category: string;
  set: EvalSet;
  curated: boolean;
  historical: boolean;
  expected: {
    verdict: Verdict;
    rules_must_fire: RuleId[];
    rules_must_not_fire: RuleId[];
    facts: string[];
    must_mention: string[];
  };
}

/** A case whose package or version is still TODO: labeled but not yet chosen. */
export function isPending(c: EvalCase): boolean {
  return c.package === "TODO" || c.version === "TODO";
}

// ---------- cases.yaml ----------

export function parseCases(text: string): EvalCase[] {
  const doc = parseYaml(text) as { cases?: unknown };
  if (!doc || !Array.isArray(doc.cases)) throw new Error("cases.yaml: expected a top-level `cases:` list");
  const seen = new Set<string>();
  return doc.cases.map((raw: Record<string, unknown>, i: number) => {
    const where = `cases.yaml case #${i + 1}${typeof raw?.id === "string" ? ` (${raw.id})` : ""}`;
    const bad = (msg: string): never => {
      throw new Error(`${where}: ${msg}`);
    };
    if (typeof raw?.id !== "string" || !raw.id) bad("missing id");
    const id = raw.id as string;
    if (seen.has(id)) bad("duplicate id");
    seen.add(id);
    if (typeof raw.package !== "string" || !raw.package) bad("missing package");
    if (raw.version !== null && raw.version !== undefined && typeof raw.version !== "string") {
      bad("version must be a string or null (quote numeric versions)");
    }
    if (!SETS.includes(raw.set as EvalSet)) bad(`set must be one of ${SETS.join(", ")}`);
    const e = (raw.expected ?? {}) as Record<string, unknown>;
    if (!VERDICTS.includes(e.verdict as Verdict)) bad(`expected.verdict must be one of ${VERDICTS.join(", ")}`);
    const rules = (key: string): RuleId[] => {
      const list = e[key] ?? [];
      if (!Array.isArray(list) || list.some((r) => !RULE_IDS.includes(r))) bad(`expected.${key} must list rule IDs`);
      return list as RuleId[];
    };
    const strings = (key: string): string[] => {
      const list = e[key] ?? [];
      if (!Array.isArray(list) || list.some((s) => typeof s !== "string")) bad(`expected.${key} must be a list of strings`);
      return list as string[];
    };
    const facts = strings("facts");
    for (const f of facts) {
      try {
        parseFact(f);
      } catch (err) {
        bad((err as Error).message);
      }
    }
    return {
      id,
      package: raw.package as string,
      version: (raw.version as string | null | undefined) ?? null,
      category: typeof raw.category === "string" ? raw.category : "uncategorized",
      set: raw.set as EvalSet,
      curated: raw.curated === true,
      historical: raw.historical === true,
      expected: {
        verdict: e.verdict as Verdict,
        rules_must_fire: rules("rules_must_fire"),
        rules_must_not_fire: rules("rules_must_not_fire"),
        facts,
        must_mention: strings("must_mention"),
      },
    };
  });
}

// ---------- facts ----------

type Op = "==" | "!=" | ">=" | "<=" | "contains" | "exists";
interface Fact {
  path: string[];
  op: Op;
  value: string | null;
}

export function parseFact(text: string): Fact {
  const m = text.trim().match(/^(\S+)\s+(==|!=|>=|<=|contains|exists)(?:\s+(.+))?$/);
  if (!m) throw new Error(`fact "${text}" is not "<path> <op> <value>"`);
  const op = m[2] as Op;
  const value = m[3]?.trim() ?? null;
  if ((op === "exists") !== (value === null)) {
    throw new Error(op === "exists" ? `fact "${text}": exists takes no value` : `fact "${text}": missing value`);
  }
  return { path: m[1]!.split("."), op, value };
}

/** Resolves `<agent>.<field>…` against `run[agent].data`. */
export function resolvePath(run: RunResult, path: string[]): unknown {
  const [agent, ...rest] = path;
  const result = (run as unknown as Record<string, { data?: unknown } | undefined>)[agent!];
  let cur: unknown = result?.data;
  for (const key of rest) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** null when the fact holds, else a description of why not. */
export function checkFact(run: RunResult, text: string): string | null {
  const { path, op, value } = parseFact(text);
  const actual = resolvePath(run, path);
  const shown = actual === undefined ? "missing" : JSON.stringify(actual);
  const failure = `${text} (actual: ${shown.length > 120 ? `${shown.slice(0, 117)}…` : shown})`;
  const v = value!;

  switch (op) {
    case "exists":
      if (actual === undefined || actual === null) return failure;
      if ((Array.isArray(actual) || typeof actual === "string") && actual.length === 0) return failure;
      return null;
    case "==":
    case "!=": {
      if (actual === undefined) return failure;
      const equal = equals(actual, v);
      return equal === (op === "==") ? null : failure;
    }
    case ">=":
    case "<=": {
      const cmp = compare(actual, v);
      if (cmp === null) return failure;
      return (op === ">=" ? cmp >= 0 : cmp <= 0) ? null : failure;
    }
    case "contains":
      if (typeof actual === "string") return actual.includes(v) ? null : failure;
      if (Array.isArray(actual)) return actual.some((x) => deepHolds(x, v)) ? null : failure;
      return failure;
  }
}

function equals(actual: unknown, v: string): boolean {
  if (actual === null) return v === "null";
  if (typeof actual === "number") return v.trim() !== "" && actual === Number(v);
  if (typeof actual === "boolean") return String(actual) === v;
  if (typeof actual === "string") return actual === v;
  return false;
}

function compare(actual: unknown, v: string): number | null {
  if (typeof actual === "number" && v.trim() !== "" && !Number.isNaN(Number(v))) return actual - Number(v);
  if (typeof actual === "string" && semver.valid(actual) && semver.valid(v)) return semver.compare(actual, v);
  return null;
}

function deepHolds(x: unknown, v: string): boolean {
  if (x === null || typeof x !== "object") return equals(x, v);
  return Object.values(x as object).some((y) => deepHolds(y, v));
}

// ---------- scoring ----------

export type CaseStatus = "scored" | "pending" | "no-fixtures" | "error";

export interface CaseResult {
  id: string;
  set: EvalSet;
  category: string;
  status: CaseStatus;
  expectedVerdict: Verdict;
  actual: { ruleVerdict: Verdict; firedRules: RuleId[]; confidence: string } | null;
  checks: { verdict_match: boolean; required_rules: boolean; forbidden_rules: boolean; facts: boolean } | null;
  failures: string[];
  pass: boolean;
}

export function unscoredCase(c: EvalCase, status: Exclude<CaseStatus, "scored">, why: string): CaseResult {
  return {
    id: c.id,
    set: c.set,
    category: c.category,
    status,
    expectedVerdict: c.expected.verdict,
    actual: null,
    checks: null,
    failures: [why],
    pass: false,
  };
}

export function scoreCase(c: EvalCase, run: RunResult): CaseResult {
  const s = run.summary.data;
  if (!s) return unscoredCase(c, "error", `No verdict: ${run.summary.warnings.join("; ") || "summary failed"}`);
  const failures: string[] = [];

  const verdict_match = s.ruleVerdict === c.expected.verdict;
  if (!verdict_match) failures.push(`verdict: expected ${c.expected.verdict}, got ${s.ruleVerdict}`);
  const missing = c.expected.rules_must_fire.filter((r) => !s.firedRules.includes(r));
  if (missing.length) failures.push(`rules that should fire but did not: ${missing.join(", ")}`);
  const forbidden = c.expected.rules_must_not_fire.filter((r) => s.firedRules.includes(r));
  if (forbidden.length) failures.push(`rules that must not fire but did: ${forbidden.join(", ")}`);
  const factFailures = c.expected.facts.map((f) => checkFact(run, f)).filter((f): f is string => f !== null);
  failures.push(...factFailures.map((f) => `fact failed: ${f}`));

  const checks = {
    verdict_match,
    required_rules: missing.length === 0,
    forbidden_rules: forbidden.length === 0,
    facts: factFailures.length === 0,
  };
  return {
    id: c.id,
    set: c.set,
    category: c.category,
    status: "scored",
    expectedVerdict: c.expected.verdict,
    actual: { ruleVerdict: s.ruleVerdict, firedRules: s.firedRules, confidence: s.confidence },
    checks,
    failures,
    pass: failures.length === 0,
  };
}

// ---------- aggregate ----------

export type Confusion = Record<Verdict, Record<Verdict, number>>; // expected → actual → count

export interface SetMetrics {
  cases: number;
  scored: number;
  verdictAccuracy: number | null; // verdict_match / scored
  casePassRate: number | null; // all checks pass / scored
}

export interface BarItem {
  metric: string;
  target: string;
  actual: string;
  pass: boolean | null; // null = not evaluated in this run
}

export interface Report {
  rulesVersion: string;
  generatedAt: string;
  set: EvalSet | "all";
  cases: CaseResult[];
  metrics: {
    tuning: SetMetrics;
    holdout: SetMetrics;
    all: SetMetrics;
    falseAdopt: string[]; // case IDs: expected ≠ ADOPT, rules said ADOPT (critical)
    falseAvoid: string[]; // case IDs: expected ≠ AVOID, rules said AVOID (minor)
    confusion: Confusion;
  };
  releaseBar: BarItem[];
  passed: boolean;
}

/** PRD §9 "Release bar (v1)". AI rows belong to eval:ai and are reported as not evaluated. */
export const RELEASE_BAR = { falseAdopt: 0, tuningAccuracy: 0.9, holdoutAccuracy: 0.8 };

export function buildReport(
  results: CaseResult[],
  meta: { rulesVersion: string; generatedAt: string; set: EvalSet | "all" },
): Report {
  const scored = results.filter((r) => r.status === "scored");
  const confusion = Object.fromEntries(
    VERDICTS.map((e) => [e, Object.fromEntries(VERDICTS.map((a) => [a, 0]))]),
  ) as Confusion;
  for (const r of scored) confusion[r.expectedVerdict][r.actual!.ruleVerdict]++;

  const falseAdopt = scored.filter((r) => r.expectedVerdict !== "ADOPT" && r.actual!.ruleVerdict === "ADOPT").map((r) => r.id);
  const falseAvoid = scored.filter((r) => r.expectedVerdict !== "AVOID" && r.actual!.ruleVerdict === "AVOID").map((r) => r.id);
  const tuning = setMetrics(results.filter((r) => r.set === "tuning"));
  const holdout = setMetrics(results.filter((r) => r.set === "holdout"));
  const unscored = results.filter((r) => r.status !== "scored");

  const inRun = (set: EvalSet) => meta.set === "all" || meta.set === set;
  const accuracyItem = (set: EvalSet, m: SetMetrics, target: number): BarItem => ({
    metric: `Verdict accuracy, ${set} set`,
    target: `≥ ${pct(target)}`,
    actual: inRun(set) ? (m.verdictAccuracy === null ? "no scored cases" : `${pct(m.verdictAccuracy)} (${m.scored}/${m.cases} scored)`) : "not in this run",
    pass: inRun(set) ? m.verdictAccuracy !== null && m.verdictAccuracy >= target : null,
  });
  const releaseBar: BarItem[] = [
    {
      metric: meta.set === "all" ? "False Adopt on all cases" : `False Adopt (${meta.set} set)`,
      target: `${RELEASE_BAR.falseAdopt}`,
      actual: falseAdopt.length ? `${falseAdopt.length} (${falseAdopt.join(", ")})` : "0",
      pass: falseAdopt.length <= RELEASE_BAR.falseAdopt,
    },
    accuracyItem("tuning", tuning, RELEASE_BAR.tuningAccuracy),
    accuracyItem("holdout", holdout, RELEASE_BAR.holdoutAccuracy),
    {
      metric: "Every case scored (no TODO, missing fixtures or errors)",
      target: "all",
      actual: unscored.length ? `${results.length - unscored.length}/${results.length} (${unscored.map((r) => `${r.id}: ${r.status}`).join(", ")})` : `${results.length}/${results.length}`,
      pass: unscored.length === 0,
    },
    { metric: "AI grounding check", target: "100% pass", actual: "not evaluated (eval:ai)", pass: null },
    { metric: "AI rubric score (curated runs)", target: "≥ 4/5 average", actual: "not evaluated (eval:ai)", pass: null },
  ];

  return {
    rulesVersion: meta.rulesVersion,
    generatedAt: meta.generatedAt,
    set: meta.set,
    cases: results,
    metrics: { tuning, holdout, all: setMetrics(results), falseAdopt, falseAvoid, confusion },
    releaseBar,
    passed: releaseBar.every((b) => b.pass !== false),
  };
}

function setMetrics(results: CaseResult[]): SetMetrics {
  const scored = results.filter((r) => r.status === "scored");
  const ratio = (n: number) => (scored.length ? n / scored.length : null);
  return {
    cases: results.length,
    scored: scored.length,
    verdictAccuracy: ratio(scored.filter((r) => r.checks!.verdict_match).length),
    casePassRate: ratio(scored.filter((r) => r.pass).length),
  };
}

function pct(x: number): string {
  return `${Math.round(x * 1000) / 10}%`;
}

// ---------- scorecard ----------

const SHORT: Record<Verdict, string> = { ADOPT: "ADOPT", ADOPT_WITH_CONDITIONS: "ADOPT_W/C", AVOID: "AVOID" };

export function formatScorecard(report: Report): string {
  const out: string[] = [`Evaluation — ${report.rulesVersion} — set: ${report.set}`, ""];
  const idW = Math.max(4, ...report.cases.map((c) => c.id.length));
  out.push(`${"case".padEnd(idW)}  set      expected   actual     result`);
  for (const c of report.cases) {
    const actual = c.actual ? SHORT[c.actual.ruleVerdict] : "—";
    const result = c.status !== "scored" ? c.status.toUpperCase() : c.pass ? "PASS" : "FAIL";
    out.push(`${c.id.padEnd(idW)}  ${c.set.padEnd(7)}  ${SHORT[c.expectedVerdict].padEnd(9)}  ${actual.padEnd(9)}  ${result}`);
    if (c.status === "scored" && !c.pass) for (const f of c.failures) out.push(`${" ".repeat(idW + 2)}- ${f}`);
  }

  out.push("", "Confusion matrix (rows = expected, columns = actual rule verdict)");
  out.push(`${"".padEnd(11)}${VERDICTS.map((v) => SHORT[v].padStart(11)).join("")}`);
  for (const e of VERDICTS) {
    out.push(`${SHORT[e].padEnd(11)}${VERDICTS.map((a) => String(report.metrics.confusion[e][a]).padStart(11)).join("")}`);
  }

  const m = report.metrics;
  out.push("", `False Adopt (critical): ${m.falseAdopt.length}${m.falseAdopt.length ? ` — ${m.falseAdopt.join(", ")}` : ""}`);
  out.push(`False Avoid (minor):    ${m.falseAvoid.length}${m.falseAvoid.length ? ` — ${m.falseAvoid.join(", ")}` : ""}`);

  out.push("", "Release bar (PRD §9)");
  for (const b of report.releaseBar) {
    const mark = b.pass === null ? "  -  " : b.pass ? " PASS" : " FAIL";
    out.push(`${mark}  ${b.metric}: ${b.actual} (target ${b.target})`);
  }
  out.push("", report.passed ? "Release bar: PASSED" : "Release bar: FAILED");
  return out.join("\n");
}
