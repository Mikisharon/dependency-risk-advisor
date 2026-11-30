import { describe, expect, it } from "vitest";
import type {
  AgentName,
  AgentResult,
  Finding,
  FixOutput,
  HealthOutput,
  ParserOutput,
  VulnerabilityOutput,
} from "../src/contracts.js";
import { analyze as summarize } from "../src/agents/summary.js";
import { evaluateRules, mostSevere, type RuleInput } from "../src/rules.js";
import { thresholds } from "../src/thresholds.js";
import type { Fetcher } from "../src/fetcher.js";

// ---------- builders: a clean, healthy run that fires no rules ----------

const NOW = () => new Date("2026-11-30T00:00:00.000Z");

function result<T>(agent: AgentName, data: T | null, status: AgentResult<T>["status"] = "ok"): AgentResult<T> {
  return {
    agent,
    status: data === null ? "failed" : status,
    startedAt: NOW().toISOString(),
    durationMs: 0,
    data,
    warnings: [],
    sources: [],
  };
}

const parserData: ParserOutput = {
  root: { name: "pkg", version: "1.0.0" },
  requestedVersion: "1.0.0",
  nodes: [{ name: "pkg", version: "1.0.0", relation: "SELF", depth: 0 }],
  edges: [],
  truncated: false,
};

function finding(over: Partial<Finding> & { id: string }): Finding {
  return {
    aliases: [],
    package: { name: "pkg", version: "1.0.0" },
    relation: "SELF",
    severity: "HIGH",
    malicious: false,
    summary: "test",
    fixedVersions: ["1.0.1"],
    url: `https://osv.dev/vulnerability/${over.id}`,
    ...over,
  };
}

function vulnData(findings: Finding[]): VulnerabilityOutput {
  const counts = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0, malicious: 0 };
  for (const f of findings) {
    counts[f.severity]++;
    if (f.malicious) counts.malicious++;
  }
  return { findings, counts, scannedNodes: 1 };
}

function healthData(over: Partial<HealthOutput> = {}): HealthOutput {
  return {
    license: { value: "MIT", source: "deps.dev" },
    licenseRisk: "permissive",
    deprecated: { value: null, source: "npm-registry" },
    lastReleaseAt: { value: "2026-06-01T00:00:00.000Z", source: "npm-registry" },
    monthsSinceRelease: 5,
    weeklyDownloads: { value: 1_000_000, source: "npm-downloads" },
    maintainersCount: { value: 3, source: "npm-registry" },
    repo: { value: "github.com/o/pkg", source: "deps.dev" },
    archived: { value: false, source: "github" },
    openIssues: { value: 4, source: "deps.dev" },
    lastCommitAt: { value: "2026-11-01T00:00:00.000Z", source: "github" },
    scorecard: { value: 7, source: "deps.dev" },
    ...over,
  };
}

const cleanFix: FixOutput = { fixable: true, recommended: null, options: [], unfixable: [], transitiveOnly: [] };

function run(over: Partial<{ findings: Finding[]; health: Partial<HealthOutput>; fix: FixOutput }> = {}): RuleInput {
  return {
    parser: result("parser", parserData),
    vulnerability: result("vulnerability", vulnData(over.findings ?? [])),
    health: result("health", healthData(over.health)),
    fix: result("fix", over.fix ?? cleanFix),
  };
}

const evaluate = (input: RuleInput) => evaluateRules(input, thresholds);

// ---------- rules ----------

describe("rule engine — one fixture per rule", () => {
  it("no rules fire → ADOPT, HIGH confidence, factual reason", () => {
    const e = evaluate(run());
    expect(e).toMatchObject({ ruleVerdict: "ADOPT", firedRules: [], confidence: "HIGH" });
    expect(e.reasons).toEqual([
      {
        text: "No known vulnerabilities, active maintenance, permissive license.",
        evidence: ["vulnerability.counts", "health.lastReleaseAt", "health.licenseRisk"],
      },
    ]);
    expect(e.recommendedAction).toBe("Adopt pkg@1.0.0");
  });

  it("G1 — malicious node anywhere in the tree → AVOID", () => {
    const mal = finding({
      id: "MAL-2018-1",
      package: { name: "flatmap-stream", version: "0.1.1" },
      relation: "INDIRECT",
      severity: "CRITICAL",
      malicious: true,
      fixedVersions: [],
    });
    const e = evaluate(run({ findings: [mal] }));
    expect(e.firedRules).toContain("G1");
    expect(e.ruleVerdict).toBe("AVOID");
    expect(e.reasons[0]).toEqual({
      text: "Malicious code reported in flatmap-stream@0.1.1 (MAL-2018-1).",
      evidence: ["MAL-2018-1"],
    });
    expect(e.recommendedAction).toBe("Do not install; remove if present");
  });

  it("G2 — direct High with no fixed version → AVOID", () => {
    const e = evaluate(run({ findings: [finding({ id: "GHSA-aaaa", fixedVersions: [] })] }));
    expect(e.firedRules).toEqual(["G2"]);
    expect(e.ruleVerdict).toBe("AVOID");
    expect(e.reasons[0]!.text).toBe("1 unfixed high vulnerability in this version (GHSA-aaaa).");
  });

  it("G2 does not fire for unfixed Medium, transitive, or fixed findings", () => {
    const e = evaluate(
      run({
        findings: [
          finding({ id: "A", severity: "MEDIUM", fixedVersions: [] }),
          finding({ id: "B", relation: "INDIRECT", fixedVersions: [], package: { name: "dep", version: "1.0.0" } }),
        ],
      }),
    );
    expect(e.firedRules).not.toContain("G2");
  });

  it("G3 — deprecated → AVOID; action points at a named replacement", () => {
    const e = evaluate(run({ health: { deprecated: { value: "Use pkg2 instead", source: "npm-registry" } } }));
    expect(e.firedRules).toEqual(["G3"]);
    expect(e.ruleVerdict).toBe("AVOID");
    expect(e.reasons[0]!.text).toBe('Deprecated by the maintainer: "Use pkg2 instead".');
    expect(e.recommendedAction).toMatch(/replacement named in the deprecation message/);
  });

  it("R1 — fixed vulnerabilities → ADOPT_WITH_CONDITIONS, upgrade to the recommended target", () => {
    const fix: FixOutput = {
      ...cleanFix,
      recommended: {
        targetVersion: "1.0.1",
        resolves: ["GHSA-a", "GHSA-b"],
        remaining: [],
        semverJump: "patch",
        breakingNotes: null,
        breakingNotesSource: null,
      },
    };
    fix.options = [fix.recommended!];
    const e = evaluate(run({ findings: [finding({ id: "GHSA-a" }), finding({ id: "GHSA-b" })], fix }));
    expect(e.firedRules).toEqual(["R1"]);
    expect(e.ruleVerdict).toBe("ADOPT_WITH_CONDITIONS");
    expect(e.reasons[0]!.text).toBe("2 known vulnerabilities are fixed in 1.0.1.");
    expect(e.recommendedAction).toBe("Upgrade to 1.0.1");
  });

  it("R1 — transitive-only fixes still fire R1", () => {
    const dep = finding({ id: "GHSA-t", relation: "INDIRECT", package: { name: "dep", version: "1.0.0" } });
    const e = evaluate(run({ findings: [dep], fix: { ...cleanFix, transitiveOnly: ["GHSA-t"] } }));
    expect(e.firedRules).toEqual(["R1"]);
    expect(e.recommendedAction).toMatch(/npm ls/);
  });

  it("R2 — strong copyleft → legal review", () => {
    const e = evaluate(
      run({ health: { license: { value: "GPL-3.0-only", source: "deps.dev" }, licenseRisk: "strong-copyleft" } }),
    );
    expect(e.firedRules).toEqual(["R2"]);
    expect(e.ruleVerdict).toBe("ADOPT_WITH_CONDITIONS");
    expect(e.reasons[0]!.text).toBe("License GPL-3.0-only may impose obligations on your code.");
    expect(e.recommendedAction).toBe("Get legal review of GPL-3.0-only");
  });

  it("R2 — missing license → legal review", () => {
    const e = evaluate(run({ health: { license: { value: null, source: "npm-registry" }, licenseRisk: "none" } }));
    expect(e.firedRules).toEqual(["R2"]);
  });

  it("R2 does not fire for weak copyleft or an unknown license", () => {
    expect(evaluate(run({ health: { licenseRisk: "weak-copyleft" } })).firedRules).toEqual([]);
    expect(evaluate(run({ health: { licenseRisk: "unknown" } })).firedRules).toEqual([]);
  });

  it("R3 — archived repo → maintenance risk", () => {
    const e = evaluate(run({ health: { archived: { value: true, source: "github" } } }));
    expect(e.firedRules).toEqual(["R3"]);
    expect(e.reasons[0]!.text).toBe("5 months since the last release; repo archived.");
  });

  it("R3 — stale and no linked repo → maintenance risk", () => {
    const e = evaluate(
      run({ health: { monthsSinceRelease: 30, repo: { value: null, source: "npm-registry" } } }),
    );
    expect(e.firedRules).toEqual(["R3"]);
    expect(e.reasons[0]!.text).toBe("30 months since the last release; no linked source repository.");
  });

  it("R3 — stale with open vulnerabilities → fires (with R1)", () => {
    const e = evaluate(run({ health: { monthsSinceRelease: 24 }, findings: [finding({ id: "X", severity: "LOW" })] }));
    expect(e.firedRules).toEqual(["R1", "R3"]);
  });

  it("R3 does not fire for a finished, stable package (stale, repo linked, no vulns)", () => {
    expect(evaluate(run({ health: { monthsSinceRelease: 60 } })).firedRules).toEqual([]);
  });

  it("R3 does not fire when the repo is merely unknown (lookup failed)", () => {
    const e = evaluate(run({ health: { monthsSinceRelease: 60, repo: { value: null, source: null } } }));
    expect(e.firedRules).not.toContain("R3");
  });

  it("R4 — two partial agents → LOW confidence, ADOPT_WITH_CONDITIONS", () => {
    const input = run();
    input.health = result("health", healthData(), "partial");
    input.fix = result("fix", cleanFix, "partial");
    const e = evaluate(input);
    expect(e.firedRules).toEqual(["R4"]);
    expect(e.confidence).toBe("LOW");
    expect(e.ruleVerdict).toBe("ADOPT_WITH_CONDITIONS");
    expect(e.reasons[0]!.evidence).toEqual(["health.status", "fix.status"]);
  });

  it("R4 — one failed agent → LOW confidence", () => {
    const input = run();
    input.vulnerability = result<VulnerabilityOutput>("vulnerability", null);
    const e = evaluate(input);
    expect(e.firedRules).toEqual(["R4"]);
    expect(e.confidence).toBe("LOW");
  });
});

describe("rule engine — combination and confidence", () => {
  it("one partial agent → MEDIUM, R4 does not fire", () => {
    const input = run();
    input.health = result("health", healthData(), "partial");
    const e = evaluate(input);
    expect(e.confidence).toBe("MEDIUM");
    expect(e.firedRules).toEqual([]);
  });

  it("the most severe verdict wins and the top rule sets the action", () => {
    const e = evaluate(
      run({
        health: {
          deprecated: { value: "no longer maintained", source: "npm-registry" },
          licenseRisk: "strong-copyleft",
          license: { value: "AGPL-3.0", source: "deps.dev" },
        },
      }),
    );
    expect(e.firedRules).toEqual(["G3", "R2"]);
    expect(e.ruleVerdict).toBe("AVOID");
    expect(e.recommendedAction).toBe("Do not install; find a maintained alternative");
  });

  it("keeps at most 3 reasons, most severe first", () => {
    const input = run({
      findings: [finding({ id: "MAL-1", malicious: true, severity: "CRITICAL", fixedVersions: [] }), finding({ id: "H", fixedVersions: [] })],
      health: {
        deprecated: { value: "gone", source: "npm-registry" },
        licenseRisk: "none",
        license: { value: null, source: "npm-registry" },
      },
    });
    const e = evaluate(input);
    expect(e.firedRules).toEqual(["G1", "G2", "G3", "R2"]);
    expect(e.reasons).toHaveLength(3);
  });

  it("missing health data never fires G3/R2/R3 on its own", () => {
    const input = run();
    input.health = result<HealthOutput>("health", null);
    expect(evaluate(input).firedRules).toEqual(["R4"]);
  });

  it("no-rules reason never claims more than the data shows", () => {
    const e = evaluate(
      run({
        findings: [finding({ id: "M", severity: "MEDIUM", fixedVersions: [] })],
        health: { monthsSinceRelease: 40, licenseRisk: "weak-copyleft", license: { value: "MPL-2.0", source: "deps.dev" } },
      }),
    );
    expect(e.firedRules).toEqual(["R3"]); // stale + open vuln
    const noVulnsStale = evaluate(run({ health: { monthsSinceRelease: 40 } }));
    expect(noVulnsStale.reasons[0]!.text).toBe("No known vulnerabilities, no release in 40 months, permissive license.");
  });

  it("mostSevere", () => {
    expect(mostSevere([])).toBe("ADOPT");
    expect(mostSevere(["ADOPT_WITH_CONDITIONS", "AVOID", "ADOPT"])).toBe("AVOID");
  });
});

describe("summary agent (Part A)", () => {
  const deps = { fetcher: { sources: [], fetch: () => Promise.reject(new Error("no network")) } as Fetcher, now: NOW };

  it("wraps the rule evaluation; finalVerdict = ruleVerdict; no AI fields", async () => {
    const r = await summarize(run({ health: { archived: { value: true, source: "github" } } }), deps);
    expect(r).toMatchObject({ agent: "summary", status: "ok", sources: [] });
    expect(r.data).toMatchObject({
      ruleVerdict: "ADOPT_WITH_CONDITIONS",
      finalVerdict: "ADOPT_WITH_CONDITIONS",
      firedRules: ["R3"],
      downgradeReason: null,
      narrative: null,
      aiGenerated: false,
    });
  });

  it("fails (no verdict) when the parser failed", async () => {
    const input = run();
    input.parser = result<ParserOutput>("parser", null);
    const r = await summarize(input, deps);
    expect(r.status).toBe("failed");
    expect(r.data).toBeNull();
    expect(r.warnings[0]).toMatch(/^Skipped/);
  });
});
