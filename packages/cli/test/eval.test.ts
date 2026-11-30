import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunResult } from "@dra/core";
import { recordingTime, runEval, runEvalRecord } from "../src/eval.js";
import {
  buildReport,
  checkFact,
  parseCases,
  parseFact,
  scoreCase,
  unscoredCase,
  type CaseResult,
  type EvalCase,
  type Report,
} from "../src/evaluation.js";

const PIPELINE = fileURLToPath(new URL("../../core/test/fixtures/pipeline/", import.meta.url));
const REAL_CASES = fileURLToPath(new URL("../../../eval/cases.yaml", import.meta.url));

// ---------- a small RunResult for fact/score tests ----------

const run = {
  parser: { data: { root: { name: "lodash", version: "4.17.15" } } },
  vulnerability: {
    data: {
      findings: [{ id: "MAL-1", package: { name: "flatmap-stream", version: "0.1.1" } }],
      counts: { CRITICAL: 0, HIGH: 3 },
    },
  },
  health: { data: { licenseRisk: "permissive", weeklyDownloads: { value: 2_000_000 }, archived: { value: false } } },
  fix: { data: { recommended: { targetVersion: "4.18.1", semverJump: "minor" }, transitiveOnly: [] } },
  summary: {
    data: { ruleVerdict: "ADOPT_WITH_CONDITIONS", firedRules: ["R1"], confidence: "MEDIUM" },
    warnings: [],
  },
} as unknown as RunResult;

const yamlCase = (over = "") => `cases:
  - id: c1
    package: lodash
    version: 4.17.15
    category: fixable-vulns
    set: tuning
    expected:
      verdict: ADOPT_WITH_CONDITIONS
      rules_must_fire: [R1]
      rules_must_not_fire: [G1]
${over}`;

describe("parseCases", () => {
  it("parses the real eval/cases.yaml", async () => {
    const cases = parseCases(await readFile(REAL_CASES, "utf8"));
    expect(cases).toHaveLength(15);
    expect(cases.find((c) => c.id === "lodash-4.17.15")).toMatchObject({ version: "4.17.15", set: "tuning", curated: true });
    expect(cases.find((c) => c.id === "express-latest")!.version).toBeNull();
  });

  it("rejects malformed cases with the case named", () => {
    expect(() => parseCases(yamlCase().replace("set: tuning", "set: both"))).toThrow(/c1.*set must be/);
    expect(() => parseCases(yamlCase().replace("[R1]", "[R9]"))).toThrow(/c1.*rule IDs/);
    expect(() => parseCases(yamlCase("      facts:\n        - \"fix.recommended ~= x\"\n"))).toThrow(/c1.*fact/);
    expect(() => parseCases(`${yamlCase()}${yamlCase().replace("cases:\n", "")}`)).toThrow(/duplicate id/);
  });
});

describe("facts", () => {
  it.each([
    ["health.licenseRisk == permissive", true],
    ["health.licenseRisk == strong-copyleft", false],
    ["summary.confidence != HIGH", true],
    ["vulnerability.counts.CRITICAL == 0", true],
    ["vulnerability.counts.HIGH >= 3", true],
    ["health.weeklyDownloads.value >= 1000000", true],
    ["health.archived.value == false", true],
    ["fix.recommended.targetVersion == 4.18.1", true],
    ["fix.recommended.targetVersion >= 4.17.21", true],
    ["fix.recommended.targetVersion <= 4.17.21", false],
    ["fix.recommended.semverJump == minor", true],
    ["vulnerability.findings contains flatmap-stream", true],
    ["vulnerability.findings contains event-stream", false],
    ["summary.firedRules contains R1", true],
    ["fix.transitiveOnly exists", false], // empty list does not "exist"
    ["fix.recommended exists", true],
    ["health.nope exists", false],
    ["health.nope == null", false], // missing is not null
  ])("%s → %s", (fact, holds) => {
    expect(checkFact(run, fact) === null).toBe(holds);
  });

  it("explains a failure with the actual value", () => {
    expect(checkFact(run, "fix.recommended.targetVersion == 4.17.21")).toBe(
      'fix.recommended.targetVersion == 4.17.21 (actual: "4.18.1")',
    );
  });

  it("parseFact validates the shape", () => {
    expect(() => parseFact("a.b exists c")).toThrow(/no value/);
    expect(() => parseFact("a.b ==")).toThrow();
  });
});

// ---------- scoring and report ----------

const evalCase = (over: Partial<EvalCase["expected"]> & { id?: string; set?: "tuning" | "holdout" } = {}): EvalCase => ({
  id: over.id ?? "c",
  package: "p",
  version: null,
  category: "x",
  set: over.set ?? "tuning",
  curated: false,
  historical: false,
  expected: {
    verdict: "ADOPT_WITH_CONDITIONS",
    rules_must_fire: [],
    rules_must_not_fire: [],
    facts: [],
    must_mention: [],
    ...over,
  },
});

describe("scoreCase", () => {
  it("passes when verdict, rules and facts all match", () => {
    const r = scoreCase(evalCase({ rules_must_fire: ["R1"], rules_must_not_fire: ["G1"], facts: ["fix.recommended.semverJump == minor"] }), run);
    expect(r).toMatchObject({ status: "scored", pass: true, failures: [] });
  });

  it("reports every failed check", () => {
    const r = scoreCase(
      evalCase({ verdict: "AVOID", rules_must_fire: ["G1"], rules_must_not_fire: ["R1"], facts: ["fix.recommended.semverJump == patch"] }),
      run,
    );
    expect(r.checks).toEqual({ verdict_match: false, required_rules: false, forbidden_rules: false, facts: false });
    expect(r.failures).toHaveLength(4);
  });

  it("a run with no verdict is an error, not a score", () => {
    const failed = { ...run, summary: { data: null, warnings: ["Skipped: parser failed"] } } as unknown as RunResult;
    expect(scoreCase(evalCase(), failed)).toMatchObject({ status: "error", pass: false });
  });
});

function scored(id: string, set: "tuning" | "holdout", expected: CaseResult["expectedVerdict"], actual: CaseResult["expectedVerdict"]): CaseResult {
  const verdict_match = expected === actual;
  return {
    id,
    set,
    category: "x",
    status: "scored",
    expectedVerdict: expected,
    actual: { ruleVerdict: actual, firedRules: [], confidence: "HIGH" },
    checks: { verdict_match, required_rules: true, forbidden_rules: true, facts: true },
    failures: verdict_match ? [] : ["verdict"],
    pass: verdict_match,
  };
}
const meta = { rulesVersion: "rules-v1", generatedAt: "2026-11-30T00:00:00.000Z", set: "all" as const };
const bar = (r: Report, prefix: string) => r.releaseBar.find((b) => b.metric.startsWith(prefix))!;

describe("buildReport", () => {
  it("confusion matrix, false Adopt / false Avoid, per-set accuracy", () => {
    const r = buildReport(
      [
        scored("a", "tuning", "ADOPT", "ADOPT"),
        scored("b", "tuning", "AVOID", "ADOPT"), // false Adopt (critical)
        scored("c", "tuning", "ADOPT_WITH_CONDITIONS", "AVOID"), // false Avoid (minor)
        scored("d", "holdout", "AVOID", "AVOID"),
      ],
      meta,
    );
    expect(r.metrics.confusion).toEqual({
      ADOPT: { ADOPT: 1, ADOPT_WITH_CONDITIONS: 0, AVOID: 0 },
      ADOPT_WITH_CONDITIONS: { ADOPT: 0, ADOPT_WITH_CONDITIONS: 0, AVOID: 1 },
      AVOID: { ADOPT: 1, ADOPT_WITH_CONDITIONS: 0, AVOID: 1 },
    });
    expect(r.metrics.falseAdopt).toEqual(["b"]);
    expect(r.metrics.falseAvoid).toEqual(["c"]);
    expect(r.metrics.tuning).toMatchObject({ cases: 3, scored: 3, verdictAccuracy: 1 / 3 });
    expect(r.metrics.holdout.verdictAccuracy).toBe(1);
    expect(bar(r, "False Adopt").pass).toBe(false);
    expect(r.passed).toBe(false);
  });

  it("passes the bar when every case is scored and the targets are met", () => {
    const results = [
      ...Array.from({ length: 10 }, (_, i) => scored(`t${i}`, "tuning", "AVOID", i === 0 ? "ADOPT_WITH_CONDITIONS" : "AVOID")),
      ...Array.from({ length: 5 }, (_, i) => scored(`h${i}`, "holdout", "ADOPT", i === 0 ? "AVOID" : "ADOPT")),
    ];
    const r = buildReport(results, meta);
    expect(bar(r, "Verdict accuracy, tuning").pass).toBe(true); // 90%
    expect(bar(r, "Verdict accuracy, holdout").pass).toBe(true); // 80%
    expect(r.releaseBar.filter((b) => b.metric.startsWith("AI")).every((b) => b.pass === null)).toBe(true);
    expect(r.passed).toBe(true);
  });

  it("unscored cases (TODO, no fixtures) fail the bar", () => {
    const r = buildReport([scored("a", "tuning", "ADOPT", "ADOPT"), unscoredCase(evalCase({ id: "todo" }), "pending", "TODO")], meta);
    expect(bar(r, "Every case scored").pass).toBe(false);
    expect(r.passed).toBe(false);
  });

  it("--set tuning does not judge the holdout metric", () => {
    const r = buildReport([scored("a", "tuning", "ADOPT", "ADOPT")], { ...meta, set: "tuning" });
    expect(bar(r, "Verdict accuracy, holdout")).toMatchObject({ pass: null, actual: "not in this run" });
    expect(r.passed).toBe(true);
  });
});

// ---------- commands (temporary eval folder over recorded pipeline fixtures) ----------

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dra-eval-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const CASES = `cases:
  - id: lodash-4.17.15
    package: lodash
    version: 4.17.15
    category: fixable-vulns
    set: tuning
    expected:
      verdict: ADOPT_WITH_CONDITIONS
      rules_must_fire: [R1]
      rules_must_not_fire: [G1, G2]
      facts:
        - "fix.recommended.targetVersion == 4.18.1"
        - "fix.recommended.semverJump == minor"
  - id: express
    package: express
    version: 5.3.0
    category: healthy-popular
    set: tuning
    expected:
      verdict: ADOPT
      facts:
        - "health.licenseRisk == permissive"
  - id: request
    package: request
    version: 2.88.2
    category: deprecated
    set: holdout
    expected:
      verdict: AVOID
      rules_must_fire: [G3]
  - id: todo-case
    package: TODO
    version: null
    category: license
    set: holdout
    expected:
      verdict: ADOPT_WITH_CONDITIONS
`;

async function setup(cases = CASES) {
  await writeFile(join(root, "cases.yaml"), cases);
  for (const [id, dir] of [["lodash-4.17.15", "lodash-4.17.15"], ["express", "express-5.3.0"], ["request", "request-2.88.2"]]) {
    await mkdir(join(root, "fixtures"), { recursive: true });
    await cp(join(PIPELINE, dir!), join(root, "fixtures", id!), { recursive: true });
  }
}
const NOW = () => new Date("2026-12-01T00:00:00.000Z");

describe("eval command", () => {
  it("replays every case, writes report.json, prints the scorecard, exits 1 while a case is TODO", async () => {
    await setup();
    const { report, exitCode } = await runEval([], { root, now: NOW });
    expect(exitCode).toBe(1);
    expect(report).toMatch(/lodash-4\.17\.15\s+tuning\s+ADOPT_W\/C\s+ADOPT_W\/C\s+PASS/);
    expect(report).toMatch(/todo-case.*PENDING/);
    expect(report).toMatch(/FAIL {2}Every case scored/);
    expect(report).toMatch(/Release bar: FAILED/);

    const json: Report = JSON.parse(await readFile(join(root, "results", "rules-v1", "report.json"), "utf8"));
    expect(json).toMatchObject({ rulesVersion: "rules-v1", set: "all", generatedAt: "2026-12-01T00:00:00.000Z" });
    expect(json.cases.map((c) => [c.id, c.status, c.pass])).toEqual([
      ["lodash-4.17.15", "scored", true],
      ["express", "scored", true],
      ["request", "scored", true],
      ["todo-case", "pending", false],
    ]);
    expect(json.metrics.falseAdopt).toEqual([]);
  });

  it("exits 0 when the release bar passes", async () => {
    await setup(CASES.slice(0, CASES.indexOf("  - id: todo-case")));
    const { exitCode, report } = await runEval([], { root, now: NOW });
    expect(report).toMatch(/Release bar: PASSED/);
    expect(exitCode).toBe(0);
  });

  it("a false Adopt fails the bar (critical)", async () => {
    await setup(CASES.replace("verdict: AVOID\n      rules_must_fire: [G3]", "verdict: AVOID").replace("verdict: ADOPT\n", "verdict: AVOID\n"));
    const { exitCode, report } = await runEval([], { root, now: NOW });
    expect(exitCode).toBe(1);
    expect(report).toMatch(/FAIL {2}False Adopt on all cases: 1 \(express\)/);
  });

  it("--set filters cases and is recorded in the report", async () => {
    await setup();
    const { report } = await runEval(["--set", "tuning"], { root, now: NOW });
    expect(report).not.toMatch(/request/);
    expect(report).toMatch(/Verdict accuracy, holdout set: not in this run/);
    const json: Report = JSON.parse(await readFile(join(root, "results", "rules-v1", "report.json"), "utf8"));
    expect(json.set).toBe("tuning");
    await expect(runEval(["--set", "both"], { root })).rejects.toThrow(/tuning or holdout/);
  });

  it("a labeled case without fixtures is reported, not silently skipped", async () => {
    await setup();
    await rm(join(root, "fixtures", "express"), { recursive: true });
    const { report } = await runEval([], { root, now: NOW });
    expect(report).toMatch(/express.*NO-FIXTURES/);
  });

  it("replays use the recording time as now (deterministic)", async () => {
    await setup();
    expect((await recordingTime(join(root, "fixtures", "lodash-4.17.15")))!.toISOString()).toMatch(/^2026-11-30/);
    expect(await recordingTime(join(root, "fixtures", "nope"))).toBeNull();
    const a = await runEval([], { root, now: NOW });
    const b = await runEval([], { root, now: NOW });
    expect(a.report).toBe(b.report);
  });
});

describe("eval:record guards (no network)", () => {
  it("refuses TODO cases, unknown cases and existing fixtures without --force", async () => {
    await setup();
    await expect(runEvalRecord(["todo-case"], { root })).rejects.toThrow(/TODO/);
    await expect(runEvalRecord(["nope"], { root })).rejects.toThrow(/No case "nope"/);
    await expect(runEvalRecord(["lodash-4.17.15"], { root })).rejects.toThrow(/already has fixtures.*--force/);
    await expect(runEvalRecord([], { root })).rejects.toThrow(/Usage/);
  });
});
