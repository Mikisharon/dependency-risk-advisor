import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { thresholds, type RunResult } from "@dra/core";
import { parseAnalyzeArgs, parseSpec, runAnalyze } from "../src/analyze.js";

const FIXTURES = fileURLToPath(new URL("../../core/test/fixtures/parser/", import.meta.url));
const PIPELINE = fileURLToPath(new URL("../../core/test/fixtures/pipeline/", import.meta.url));

describe("parseSpec", () => {
  it.each([
    ["express", { name: "express", version: null }],
    ["lodash@4.17.15", { name: "lodash", version: "4.17.15" }],
    ["@colors/colors", { name: "@colors/colors", version: null }],
    ["@colors/colors@1.6.0", { name: "@colors/colors", version: "1.6.0" }],
    ["lodash@", { name: "lodash", version: null }],
  ])("%s", (spec, expected) => {
    expect(parseSpec(spec)).toEqual(expected);
  });
});

describe("parseAnalyzeArgs", () => {
  it("parses --only and flags in any order", () => {
    expect(parseAnalyzeArgs(["--only", "parser", "express@5.1.0"])).toEqual({
      name: "express",
      version: "5.1.0",
      only: ["parser"],
      record: null,
      replay: null,
    });
  });

  it("rejects unknown agents, options and missing spec", () => {
    expect(() => parseAnalyzeArgs(["express", "--only", "parsr"])).toThrow(/Unknown agent/);
    expect(() => parseAnalyzeArgs(["express", "--bogus"])).toThrow(/Unknown option/);
    expect(() => parseAnalyzeArgs(["--only", "parser"])).toThrow(/Usage/);
    expect(() => parseAnalyzeArgs(["x", "--record", "a", "--replay", "b"])).toThrow(/cannot be combined/);
  });
});

describe("runAnalyze", () => {
  it("--only parser prints the parser AgentResult (replayed)", async () => {
    const { output, exitCode } = await runAnalyze(["express", "--only", "parser", "--replay", FIXTURES + "express"]);
    expect(exitCode).toBe(0);
    expect(output).toMatchObject({ agent: "parser", status: "ok" });
  });

  it("exits 1 when the agent failed", async () => {
    const { exitCode } = await runAnalyze([
      "zz-no-such-pkg-xq",
      "--only",
      "parser",
      "--replay",
      FIXTURES + "not-found",
    ]);
    expect(exitCode).toBe(1);
  });

  it("no --only → a complete RunResult (replayed lodash@4.17.15)", async () => {
    const { output, exitCode } = await runAnalyze(["lodash@4.17.15", "--replay", PIPELINE + "lodash-4.17.15"]);
    expect(exitCode).toBe(0);
    const run = output as RunResult;
    expect(run).toMatchObject({
      schemaVersion: 1,
      mode: "live",
      input: { name: "lodash", version: "4.17.15" },
      rulesVersion: thresholds.rulesVersion,
    });
    for (const a of ["parser", "vulnerability", "health", "fix", "summary"] as const) expect(run[a].agent).toBe(a);
    expect(run.summary.data).toMatchObject({
      ruleVerdict: "ADOPT_WITH_CONDITIONS",
      firedRules: ["R1"],
      recommendedAction: "Upgrade to 4.18.1",
    });
  });

  it.each([
    ["express@5.3.0", "express-5.3.0", "ADOPT", []],
    ["request@2.88.2", "request-2.88.2", "AVOID", ["G3"]],
  ])("%s → %s", async (spec, dir, verdict, mustFire) => {
    const { output } = await runAnalyze([spec, "--replay", PIPELINE + dir]);
    const s = (output as RunResult).summary.data!;
    expect(s.finalVerdict).toBe(verdict);
    expect(s.firedRules).toEqual(expect.arrayContaining(mustFire));
  });

  it("--only fix runs its dependencies but prints only fix", async () => {
    const { output } = await runAnalyze(["lodash@4.17.15", "--only", "fix", "--replay", PIPELINE + "lodash-4.17.15"]);
    expect(output).toMatchObject({ agent: "fix", status: "ok" });
  });

  it("parser failure → every later agent failed, no verdict, exit 1", async () => {
    const { output, exitCode } = await runAnalyze(["zz-no-such-pkg-xq", "--replay", FIXTURES + "not-found"]);
    expect(exitCode).toBe(1);
    const run = output as RunResult;
    for (const a of ["vulnerability", "health", "fix", "summary"] as const) {
      expect(run[a]).toMatchObject({ status: "failed", data: null, sources: [] });
    }
  });

  it("skips vulnerability (failed, no network) when the parser failed", async () => {
    const { output, exitCode } = await runAnalyze([
      "zz-no-such-pkg-xq",
      "--only",
      "parser,vulnerability",
      "--replay",
      FIXTURES + "not-found",
    ]);
    expect(exitCode).toBe(1);
    expect(output).toMatchObject({
      parser: { status: "failed" },
      vulnerability: { status: "failed", sources: [], warnings: [expect.stringMatching(/^Skipped/)] },
    });
  });
});
